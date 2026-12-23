import { AsyncLocalStorage } from 'node:async_hooks'
import type { Context } from '@deepseek-ai/cordis'
import type { ImageAttachmentRef, StoredImageAttachment } from '@deepseek-ai/dsh-attachment'
import type { isAgentLoopRequest, RequestMessage } from '@deepseek-ai/dsh-llm'
import { createAgyLlmError } from '../core/abort.js'

export interface ImageOrigin {
  sessionId?: string
  fromSessionImageTool?: boolean
  sessionImageCalls?: ReadonlySet<string>
  isIssuedSessionImage?: (ref: ImageAttachmentRef) => boolean
  checks?: Set<() => void>
}

export type ImageReader = (
  ref: ImageAttachmentRef,
  signal?: AbortSignal,
  meta?: ImageOrigin,
) => Promise<StoredImageAttachment>

export function imageCallIds(messages: readonly RequestMessage[]) {
  const ids = new Set<string>()
  for (const msg of messages) {
    if (msg.role !== 'assistant') continue
    for (const block of msg.content) {
      if (block.type === 'tool-call' && block.name === 'read_session_image') ids.add(block.id)
    }
  }
  return ids
}

// [antigravity-acp 2026-12-24 +08:00] Deferred images lack a native call ID.
// Text in unrelated tool output can look identical; use successful issuance
// for each image instead. Tested with mixed blocks and a forged envelope.
export function imageOrigin(message: RequestMessage, options: ImageOrigin, ref?: ImageAttachmentRef): boolean {
  if (message.role === 'tool') return Boolean(options.sessionImageCalls?.has(message.toolCallId))
  return (
    !!ref &&
    (message as { source?: { kind?: string } }).source?.kind === 'ptc-mode' &&
    options.isIssuedSessionImage?.(ref) === true
  )
}

export function sessionImageCaption(image: {
  attachmentId: string
  mediaType: string
  width: number
  height: number
  bytes: number
}) {
  return `<attachment>${image.attachmentId}</attachment>\n<type>image</type>\n<content>\n${image.mediaType} image, ${image.width}x${image.height} px, ${image.bytes} bytes\n</content>`
}

// [antigravity-acp 2026-12-24 +08:00] rc.4 defers the rendered PTC result
// without a call id. After disposal/HMR its grant is gone; do not downgrade
// a pending result to a normal photo. The exact caption can only deny, never
// grant. A bare attachment tag in unrelated content has no effect.
export function imageAccess<T extends ImageOrigin>(message: RequestMessage, options: T, ref: ImageAttachmentRef) {
  const fromSessionImageTool = imageOrigin(message, options, ref)
  if (
    !fromSessionImageTool &&
    message.role === 'user' &&
    (message as { source?: { kind?: string } }).source?.kind === 'ptc-mode' &&
    message.content.some((b) => b.type === 'text' && b.text === sessionImageCaption(ref))
  ) {
    throw createAgyLlmError('Session image grant unavailable', 'AGY_IMAGE_UNAVAILABLE')
  }
  return { ...options, fromSessionImageTool }
}

export function localHostFailure(wd: unknown, session: unknown) {
  try {
    if (!wd || typeof wd !== 'object' || !('host' in wd) || typeof wd.host !== 'function')
      return 'TOOL_CONTEXT_UNAVAILABLE'
    if (wd.host(session) === undefined) return undefined
  } catch {
    return 'HOST_UNSUPPORTED'
  }
  return 'HOST_UNSUPPORTED'
}

export type LiveSession = { header?: { id?: string }; deriveMessages?(): unknown }
type Agent = { session?: LiveSession }
type Step = { agent: Agent; declares(entry: unknown): boolean }
type Assembly = { toolStep?: Step; scope?: Agent; session?: LiveSession; signal?: AbortSignal }
type Prompt = { variable(name: string, read: (context: Assembly) => undefined): () => void }
type Binding = { step: Step; session: LiveSession; signal: AbortSignal }

// [antigravity-acp 2026-12-24 +08:00] A manually streamed request can share
// the agent's session and signal. Bind only marked loop requests at the public
// waterfall, before model projection copies the options. Scope each iterator
// advance, including nested unmarked calls, not the entire agent lifetime.
// The program-only registry has no public root proof; never infer one from text.
export function bindImageStep(
  ctx: Context,
  getSession: (id: string) => LiveSession | undefined,
  provider: string,
  scrub: (text: string) => string,
  marked: typeof isAgentLoopRequest,
) {
  let steps = new WeakMap<Agent, Binding>()
  const active = new AsyncLocalStorage<Binding | undefined>()
  const getAgent = (id: string) => {
    try {
      return (ctx.get('agents') as { get(id: string): Agent | undefined } | undefined)?.get(id)
    } catch {
      return undefined
    }
  }
  ctx.inject(['systemPrompt'], (scope) => {
    const prompt = scope.get('systemPrompt') as Prompt
    scope.effect(() => {
      const off = prompt.variable('antigravity_acp_tool_step', ({ toolStep, scope: agent, session, signal }) => {
        if (agent && session && signal && toolStep?.agent === agent && agent.session === session) {
          steps.set(agent, { step: toolStep, session, signal })
        }
        return undefined
      })
      return () => {
        steps = new WeakMap()
        off()
      }
    })
  })
  const clear = (id: string) => {
    const agent = getAgent(id)
    if (agent) steps.delete(agent)
  }
  ctx.on('session/event', (session, event) => {
    if (event.type === 'assistant/message' || event.type === 'turn/end' || event.type === 'step/end') clear(session.id)
  })
  ctx.on('session/disposed', (session) => clear(session.id))
  ;(ctx as unknown as { on(name: 'agent/disposed', cb: (e: { agent: Agent }) => void): void }).on(
    'agent/disposed',
    ({ agent }) => steps.delete(agent),
  )
  ctx.on('llm/stream', async function* (options, next) {
    const id = options.sessionId
    const agent = id && marked(options) ? getAgent(id) : undefined
    const captured = agent && steps.get(agent)
    const binding =
      captured &&
      id &&
      captured.session === getSession(id) &&
      captured.signal === options.signal &&
      agent?.session === captured.session
        ? captured
        : undefined
    try {
      const iterator = active.run(binding, () => next()[Symbol.asyncIterator]())
      const source = {
        [Symbol.asyncIterator]: () => ({
          next: () => active.run(binding, () => iterator.next()),
          return: iterator.return && (() => active.run(binding, () => iterator.return!())),
        }),
      }
      for await (const chunk of source) {
        // The runtime normalizes adapter throws into finish DTOs. Project
        // only the outbound text; neither the thrown object nor its cause
        // is cloned, rewritten, or used to drive a different retry policy.
        if (
          options.provider === provider &&
          chunk.type === 'finish' &&
          chunk.reason.kind === 'error' &&
          options.messages.some((m) => m.content.some((b) => b.type === 'image'))
        ) {
          const failure = chunk.reason.failure
          const message = scrub(failure.message)
          if (message !== failure.message) {
            yield { ...chunk, reason: { ...chunk.reason, failure: { ...failure, message } } }
            continue
          }
        }
        yield chunk
      }
    } finally {
      if (agent && binding && steps.get(agent) === binding) steps.delete(agent)
    }
  })
  return (id: string, signal: AbortSignal | undefined, own: unknown) => {
    try {
      const binding = active.getStore()
      const agent = getAgent(id)
      if (
        !binding ||
        !agent ||
        !own ||
        !signal ||
        signal.aborted ||
        binding.signal !== signal ||
        steps.get(agent) !== binding ||
        binding.session !== getSession(id) ||
        binding.session !== agent.session
      )
        return false
      const entry = (ctx.get('tools') as { get(name: string, agent: Agent): unknown } | undefined)?.get(
        'read_session_image',
        agent,
      )
      if (!entry || !binding.step.declares(entry)) return false
      const seen = new Set<object>()
      let current = entry
      while (current && typeof current === 'object' && !seen.has(current)) {
        if (current === own) return true
        seen.add(current)
        current = Reflect.get(current, 'origin')
      }
    } catch {
      return false
    }
    return false
  }
}
