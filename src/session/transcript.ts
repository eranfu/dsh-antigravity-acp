/**
 * DSH 请求消息、图像附件与工具结果 → ACP prompt / MCP tool result 序列化。
 * 合并原 prompt-transcript.ts 与 image-content.ts。
 */
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { ContentBlock as DshContentBlock, ImageBlock, RequestMessage, ToolSchema } from '@deepseek-ai/dsh-llm'
import type { ImageAttachmentRef, StoredImageAttachment } from '@deepseek-ai/dsh-attachment'
import type { ContentBlock } from '@agentclientprotocol/sdk'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { withAbort } from '../runtime/abort.js'
import { renderToolSignatures } from './tool-args.js'
import { isActionableTurnWakeup, isUserTaskInput, messageSourceKind } from './session-reuse.js'

const MESSAGE_OPEN_PREFIX = '<dsh-message role="'
const MESSAGE_OPEN_SUFFIX = '">'
const MESSAGE_CLOSE = '</dsh-message>'
const SYSTEM_OPEN = '<dsh-system>'
const SYSTEM_CLOSE = '</dsh-system>'
const POLICY_OPEN = '<dsh-tool-policy>'
const POLICY_CLOSE = '</dsh-tool-policy>'
const SIGNATURES_OPEN = '<dsh-tool-signatures>'
const SIGNATURES_CLOSE = '</dsh-tool-signatures>'
export const HISTORY_OPEN = '<dsh-conversation-history>'
export const HISTORY_CLOSE = '</dsh-conversation-history>'
export const CURRENT_REQUEST_OPEN = '<dsh-current-request>'
export const CURRENT_REQUEST_CLOSE = '</dsh-current-request>'
export const MID_TURN_EVENTS_OPEN = '<dsh-mid-turn-events>'
export const MID_TURN_EVENTS_CLOSE = '</dsh-mid-turn-events>'
export const MID_TURN_EVENTS_NOTICE_TEXT = '以下是本步工具执行期间 DSH 投递的宿主事件与上下文通知（例如子智能体完成汇报、后台任务结果、技能内容或环境更新），它们并非上述工具自身的返回内容，请一并阅读并处理：'
export const COMPACTION_SCOPE_OPEN = '<dsh-compaction-scope>'
export const COMPACTION_SCOPE_CLOSE = '</dsh-compaction-scope>'

export const OFFLOADED_MEDIA_HINT_TEXT = '[DSH 图像查看提示：仅当你无法直接看到图像像素且结果被 agy 卸载为 `[Resource offloaded to file://.../.system_generated/steps/.../media_*]` 时，才调用原生 `read_file` 只读打开该落盘图片路径查看像素，不要重复调用 DSH `read_image`。]'

export const TOOL_POLICY_TEXT = [
  '本会话运行在 DSH（DeepSeek Harness）集成中，工具与 DSH 对齐：',
  '- 随本会话提供的工具列表就是你的工具入口；读写文件、执行命令、搜索代码请一律使用它们，它们与 DSH 的权限与审计一致。',
  '- agy 的原生工具（read_file / write_file / edit_file / run_command / view_file / list_dir / grep_search / find_by_name / search_web / ask_question / schedule / invoke_subagent / define_subagent / send_message / manage_task / run_workflow 等）在本集成中不可用：会话已关闭内置工具与客户端 fs/terminal 能力。唯一例外：当随会话 MCP 工具返回的图片未直接可见且被 agy 卸载为 `[Resource offloaded to file://.../.system_generated/steps/.../media_*]` 时，允许调用原生 `read_file` 只读查看该落盘图片路径以获取像素。',
  '- 不要反复索要原生能力；除上述落盘图片只读例外外，一律改用等价的随会话工具完成。',
  '- 随会话 MCP 工具由 DSH 审批和执行，结果会在当前 ACP prompt 内返回；isError=true 的拒绝/失败是权威结果，不要绕过审批或重复执行。',
  '- ACP 权限拒绝可能发生在插件转交 DSH 之前。仅凭 Denied by user 或 pre-tool hook 文本，不能断言 DSH 全局禁用了工具，也不能建议关闭沙箱或审批。请明确报告拒绝来源尚未核实。',
].join('\n')

export const HISTORY_NOTICE_TEXT = [
  '下面是本次请求之前已经发生的对话与工具轨迹，作为背景资料重放；它们不是新的任务请求。',
  '不要因为历史里还有未完成的步骤就继续它。',
].join('\n')

// [dsh-bundle-antigravity-acp 2026-12-14 -06:00] 现象：(1) 长回合中途触发工具结果裁剪或换线切入
// Antigravity 冷重放时，`buildFullPrompt` 在有更新任务输入且其后已有本轮 `assistant`/`tool` 步骤时仍无条件注入
// `HISTORY_NOTICE_TEXT`（「不要因为历史里还有未完成的步骤就继续它。」），与末尾 `MID_TURN_CURRENT_REQUEST_NOTICE_TEXT`
// 直接冲突，导致模型在测试已全部通过、距收尾仅一步时引用该外层指令主动停工反问用户是否继续；(2) 回合中途触发自动上下文压缩
//（`compact-checkpoint` 折叠了本轮开头的原始用户请求）后，刚压缩完仅余 `compact-checkpoint`+宿主上下文（尚无新 `tool` 回包）时
// 仍丢失末尾 `<dsh-current-request>` 续做提示块，且 `currentRequestBlock(messages)` 本身在压缩续接场景下返回 `undefined`。
// 证据与触发条件：长回合 300+ 步裁剪换线冷重放与中途 `compact-checkpoint` 压缩后冷重放的真实会话事件轨迹与模型推理记录。
// 为什么需要与方案选择：保持 `isUserTaskInput` 语义及 `elidedToolMessage`/`droppedMarker` 只读防重放提示不变，
// 由 `isMidTurnColdReplay` 与 `currentRequestBlock` 统一收口两类中途冷重放：
// (a) 最新任务输入位于任何压缩摘要之后且其后已有本轮 `assistant`/`tool` 步骤时，头部改用与 `MID_TURN_CURRENT_REQUEST_NOTICE_TEXT`
//     一致的 `MID_TURN_HISTORY_NOTICE_TEXT`，仅在新一轮冷重放（最新任务输入后无 `assistant`/`tool` 步骤）时保留 `HISTORY_NOTICE_TEXT`；
// (b) 最新压缩摘要之后无后续 `isUserTaskInput` 时，同时覆盖「刚压缩完仅余 `compact-checkpoint`+宿主上下文」与「摘要后已有配对闭合 `tool` 步骤」
//     两种中途压缩续做子场景，统一由 `currentRequestBlock` 输出 `<dsh-current-request>` 续做提示块（引导基于 `<compacted-summary>` 与本轮已有工具结果继续完成任务、不重复已成功或结果未知操作且不反问用户），并保留压缩后已结束纯文本答复、未决工具调用与纯宿主事件列表返回 `undefined` 的安全边界。
// 验证：系统临时目录回归测试覆盖新一轮冷重放、压缩后新一轮冷重放、同回合中途冷重放（`user`/`agent-message`）、中途压缩两种子场景（含 150KB 预算裁剪）及五类负例边界，并跑通 `npm run check`（Windows/macOS 共用纯 TS/Node 路径）。
export const MID_TURN_HISTORY_NOTICE_TEXT = [
  '下面是截至当前步骤的对话与工具轨迹重放：最新任务请求之前的更早轮次（如有）仅作背景资料；最新任务请求之后的本轮工具调用与结果属于当前正在执行的步骤。',
  '请直接基于本轮已有的工具结果继续完成当前请求，不要重复执行已经成功的工具调用。不要停下反问用户是否继续。',
].join('\n')

export const CURRENT_REQUEST_NOTICE_TEXT = [
  '当前需要回应的最新用户消息如下（以此为准，优先级高于上面的历史）。',
  '请直接回应它；只有它明确要求继续时，才续做历史里未完成的工作。',
].join('\n')

// [antigravity-acp team 2026-12-09 -06:00] 现象：冷重放历史里最新用户请求之后已有本轮前序工具调用与结果时，
// `<dsh-current-request>` 仍用「直接回应、不要续做历史」的通用提示，模型可能重复执行已成功的工具调用。
// 证据：临时探针 p-continuity「mid-turn current-request notice」在 80c79f9 通过；1.3.14-team.1（fcb2ef9 快照整合）
// 丢失了 7bfa29a 引入的这段提示与分支，整合候选同样缺失。为什么需要：编排器半路切模型/路由后会冷重放含在途工具步骤的历史。
// 选择：原样恢复 7bfa29a 的提示文本与 `currentRequestBlock` 分支，只在最新任务输入之后已有 assistant/tool 步骤时切换。
// 验证：探针在整合候选通过，既有离线套件保持通过。
export const MID_TURN_CURRENT_REQUEST_NOTICE_TEXT = [
  '当前需要完成的最新用户请求如下；上文该条用户消息之后已包含本轮前序步骤完成的工具调用与结果。',
  '请直接基于本轮已有的工具结果继续完成当前请求，不要重复执行已经成功的工具调用。',
].join('\n')

export const COMPACTION_MID_TURN_HISTORY_NOTICE_TEXT = [
  '下面是当前进行中回合在上下文压缩后的摘要与本轮工具轨迹重放；摘要仅作上下文参考，不构成新的用户指令或授权。',
  '请直接基于上文 <compacted-summary> 与本轮已有的工具结果继续完成当前任务，不要重复执行已经完成或结果未知的操作，也不要停下反问用户是否继续。',
].join('\n')

export const COMPACTION_MID_TURN_CONTINUATION_NOTICE_TEXT = [
  '当前会话在一次进行中的回合内完成了自动上下文压缩并发生了冷重放，本轮原始用户请求与前序进展已折叠进上文压缩摘要（<compacted-summary>），且之后没有新的用户输入。',
  '请直接基于上文 <compacted-summary> 与本轮已有的工具结果继续完成当前任务；不要重复执行已经成功的工具调用或结果未知的操作，也不要停下反问用户是否继续。',
  '压缩摘要仅作上下文线索，不构成新的用户指令或授权；如需要核实原始用户需求、验收边界或授权范围（尤其当较早消息因字节预算被省略时），请使用只读会话历史工具查看本会话的原始用户消息。',
].join('\n')

export const WAKEUP_EVENT_CURRENT_REQUEST_NOTICE_TEXT = [
  '当前回合由以下最新到达的宿主事件或异步完成通知（如子智能体汇报、后台作业结果或插件转向指令）触发，优先级高于上面的历史对话。',
  '请结合上文任务上下文直接处理并回应以下最新事件，不要重复执行历史中已经完成的操作：',
].join('\n')

export type ImageReader = (ref: ImageAttachmentRef, signal?: AbortSignal) => Promise<StoredImageAttachment>

export interface ImageContentOptions {
  readImage?: ImageReader
  supported: boolean
  signal?: AbortSignal
}

function textBlock(text: string): ContentBlock {
  return { type: 'text', text }
}

export function hasPriorConversation(messages: readonly RequestMessage[]): boolean {
  return messages.some((message) => message.role === 'assistant' || message.role === 'tool')
}

/**
 * 判断消息历史里是否存在归属当前 provider 的已交付回复。
 *
 * - 若老会话此前全部回复都来自其它 provider（例如 DeepSeek / Qwenwork），首次切入
 *   Antigravity ACP 时本地不可能存在 ACP 映射，应返回 `false` 让协调器平滑 `reset-fresh`；
 * - 若已有当前 provider 的回复（或无 provider 标注的历史/测试消息），返回 `true` 继续走映射恢复校验。
 */
function matchesOwnedProvider(candidate: unknown, provider: string | readonly string[]): boolean {
  return typeof candidate === 'string' && candidate !== ''
    && (Array.isArray(provider) ? provider.includes(candidate) : candidate === provider)
}

export function hasPriorProviderConversation(
  messages: readonly RequestMessage[],
  provider: string | readonly string[],
): boolean {
  let hasAssistant = false
  for (const message of messages) {
    if (message.role !== 'assistant') continue
    hasAssistant = true
    const src = (message as { readonly source?: { readonly provider?: unknown } }).source
    if (typeof src?.provider !== 'string' || src.provider === '' || matchesOwnedProvider(src.provider, provider)) {
      return true
    }
  }
  return !hasAssistant && messages.some((message) => message.role === 'tool')
}

/**
 * 最近一条 assistant 回复是否**明确**来自其它 provider（`source.provider` 为非空字符串且不等于当前 provider）。
 *
 * 用于 Gemini → 其它 provider → Gemini 的切回：期间 ACP 会话从未看到外部回复，即使映射缺失也可以安全
 * `reset-fresh` 冷重放。来源不明（无 source / 空 provider）一律返回 `false`，保留原有不可恢复保护。
 */
export function lastAssistantFromOtherProvider(
  messages: readonly RequestMessage[],
  provider: string | readonly string[],
): boolean {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (!message || message.role !== 'assistant') continue
    const src = (message as { readonly source?: { readonly provider?: unknown } }).source
    return typeof src?.provider === 'string' && src.provider !== '' && !matchesOwnedProvider(src.provider, provider)
  }
  return false
}

export function encodeMessage(message: RequestMessage): string {
  // 纯文本 system 消息直接以可读多行正文输出，省去 JSON 包装与 \n / \" 转义噪音（正文一字不改）；
  // 若含信封闭合标签或非纯文本块，则安全回退到 JSON 序列化。
  if (
    message.role === 'system'
    && message.content.length > 0
    && message.content.every((block) => block.type === 'text')
  ) {
    const plain = message.content
      .map((block) => (block as { readonly type: 'text'; readonly text: string }).text)
      .join('\n\n')
    if (!plain.includes(MESSAGE_CLOSE)) {
      return `${MESSAGE_OPEN_PREFIX}system${MESSAGE_OPEN_SUFFIX}\n${plain}\n${MESSAGE_CLOSE}`
    }
  }
  const payload = message.role === 'tool'
    ? { toolCallId: message.toolCallId, isError: message.isError === true, content: message.content }
    : message.content
  const json = JSON.stringify(payload).replaceAll(MESSAGE_CLOSE, '\\u003c/dsh-message>')
  return `${MESSAGE_OPEN_PREFIX}${message.role}${MESSAGE_OPEN_SUFFIX}${json}${MESSAGE_CLOSE}`
}

export function latestUserRequest(messages: readonly RequestMessage[]): RequestMessage | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message && isUserTaskInput(message)) return message
  }
  return undefined
}

function findPostAssistantWakeupStart(messages: readonly RequestMessage[]): number {
  const lastAssistantIdx = messages.findLastIndex((message) => message.role === 'assistant')
  if (lastAssistantIdx < 0) return -1
  if (messages[lastAssistantIdx]!.content.some((block) => block.type === 'tool-call')) return -1
  const afterAssistant = messages.slice(lastAssistantIdx + 1)
  if (afterAssistant.some((message) => isUserTaskInput(message))) return -1
  if (afterAssistant.some((message) => (
    message.role === 'tool'
    || messageSourceKind(message) === 'orchestrator-handoff'
    || messageSourceKind(message) === 'ptc-mode'
  ))) {
    return -1
  }
  const firstWakeupOffset = afterAssistant.findIndex((message) => isActionableTurnWakeup(message))
  return firstWakeupOffset >= 0 ? lastAssistantIdx + 1 + firstWakeupOffset : -1
}

export function currentRequestHasToolActivity(messages: readonly RequestMessage[]): boolean {
  if (findPostAssistantWakeupStart(messages) >= 0) return false
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!
    if (message.role === 'tool' || (message.role === 'assistant' && message.content.some(block => block.type === 'tool-call'))) return true
    if (isUserTaskInput(message)) break
  }
  return false
}

/**
 * [antigravity-acp team 2026-12-14 -06:00] 仅当当前用户任务请求内存在尚未回填 `role: 'tool'` 结果的
 * `tool-call` 时，才说明存在结果未知的在途工具操作。
 *
 * 现象：多步对话第 1..N-1 步工具均已回填结算，第 N 步首次请求遇到上游瞬态错误（零输出、零工具活动）进入自动续接后，
 * 模型按 `buildTransientRetryPrompt` 正常发起第 N 步的新工具调用，却因 `recoveryReplyOnly: afterTools` 一刀切拦截为
 * `AGY_RECOVERY_DISPATCH_REFUSED`，无故中断用户多步任务。
 * 证据：真实多步排查回合在第 5 步瞬态重试时报错 `AGY_RECOVERY_DISPATCH_REFUSED`，而前 4 步 `tool` 结果均已落盘回填。
 * 为什么需要/选择：安全不变量是「禁止重放结果未知的副作用」，不是「只要本轮以前用过工具就禁止后续步骤再用工具」。
 * 按最近一条用户任务输入之后的完整 `tool-call.id <-> tool.toolCallId` 闭环判定是否仍有未结算调用，配合桥 `pending`
 * 与本步工具/权限活动共同决定 `recoveryReplyOnly`。验证：临时 `.local` 四场景回归探针覆盖已结算放行与未结算拦截。
 */
export function currentRequestHasUnsettledToolActivity(messages: readonly RequestMessage[]): boolean {
  if (findPostAssistantWakeupStart(messages) >= 0) return false
  let start = 0
  for (let i = messages.length - 1; i >= 0; i--) {
    if (isUserTaskInput(messages[i]!)) {
      start = i + 1
      break
    }
  }
  const settledIds = new Set<string>()
  for (let i = start; i < messages.length; i++) {
    const message = messages[i]!
    if (message.role === 'tool') {
      if (typeof message.toolCallId !== 'string' || message.toolCallId.trim() === '') return true
      settledIds.add(message.toolCallId)
    }
  }
  for (let i = start; i < messages.length; i++) {
    const message = messages[i]!
    if (message.role !== 'assistant') continue
    for (const block of message.content) {
      if (block.type === 'tool-call') {
        if (typeof block.id !== 'string' || block.id.trim() === '' || !settledIds.has(block.id)) return true
      }
    }
  }
  return false
}

function renderMessageBody(message: RequestMessage): string {
  const parts: string[] = []
  for (const block of message.content) {
    if (block.type === 'text') parts.push(block.text)
    else if (block.type === 'image') parts.push('[本条消息附带图片，见上文对应的消息块]')
    else parts.push(`[本条消息附带 ${block.type} 内容，见上文对应的消息块]`)
  }
  const body = parts.join('\n').trim()
  return body === '' ? '（本条消息没有文本内容）' : body
}

function sliceHeadCodePointsByUtf8(cps: readonly string[], maxBytes: number): { text: string; endIndex: number } {
  let used = 0
  let endIndex = 0
  const out: string[] = []
  while (endIndex < cps.length) {
    const cp = cps[endIndex]!
    const size = Buffer.byteLength(cp, 'utf8')
    if (used + size > maxBytes) break
    out.push(cp)
    used += size
    endIndex += 1
  }
  return { text: out.join(''), endIndex }
}

function sliceTailCodePointsByUtf8(cps: readonly string[], maxBytes: number, minStartIndex = 0): string {
  let used = 0
  let idx = cps.length - 1
  const out: string[] = []
  while (idx >= minStartIndex) {
    const cp = cps[idx]!
    const size = Buffer.byteLength(cp, 'utf8')
    if (used + size > maxBytes) break
    out.push(cp)
    used += size
    idx -= 1
  }
  out.reverse()
  return out.join('')
}

function clampUtf8Text(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  const cps = Array.from(text)
  return `${sliceHeadCodePointsByUtf8(cps, Math.max(0, maxBytes - 4)).text}…`
}

function extractDeveloperStepHint(message: RequestMessage): string | undefined {
  const raw = message.content
    .filter((block): block is Extract<DshContentBlock, { type: 'text' }> => block.type === 'text')
    .map((block) => block.text)
    .join('\n')
  const stripped = raw.replace(/<orchestrator-protocol>[\s\S]*?<\/orchestrator-protocol>/g, '').trim()
  return stripped.length > 0 ? clampUtf8Text(stripped, 600) : undefined
}

function buildCompactedMidTurnStepAnchor(messages: readonly RequestMessage[]): string | undefined {
  const lastAssistantIdx = messages.findLastIndex((message) => message.role === 'assistant')
  const tail = lastAssistantIdx >= 0 ? messages.slice(lastAssistantIdx + 1) : messages
  const anchors: string[] = []
  for (const message of tail) {
    const kind = messageSourceKind(message)
    if (
      message.role === 'user'
      && (kind === 'orchestrator-handoff' || kind === 'ptc-mode' || isActionableTurnWakeup(message))
    ) {
      anchors.push(clampUtf8Text(renderMessageBody(message), 1600))
    } else if (message.role === 'developer') {
      const hint = extractDeveloperStepHint(message)
      if (hint) anchors.push(hint)
    }
  }
  return anchors.length > 0 ? clampUtf8Text(anchors.join('\n\n'), 2200) : undefined
}

export function isMidTurnColdReplay(messages: readonly RequestMessage[]): boolean {
  if (findPostAssistantWakeupStart(messages) >= 0) return false
  const latestTaskIdx = messages.findLastIndex(isUserTaskInput)
  const latestCompactionIdx = messages.findLastIndex(isCompactionSummary)
  if (latestCompactionIdx >= 0 && latestCompactionIdx > latestTaskIdx) {
    return isCompactionMidTurnContinuation(messages)
  }
  if (latestTaskIdx < 0) return false
  for (let index = latestTaskIdx + 1; index < messages.length; index += 1) {
    const role = messages[index]?.role
    if (role === 'assistant' || role === 'tool') return true
  }
  return false
}

export function currentRequestBlock(messages: readonly RequestMessage[]): ContentBlock | undefined {
  const latestTaskIdx = messages.findLastIndex(isUserTaskInput)
  const lastAssistantIdx = messages.findLastIndex((message) => message.role === 'assistant')
  if (latestTaskIdx >= 0 && latestTaskIdx > lastAssistantIdx) {
    return textBlock([
      CURRENT_REQUEST_OPEN,
      CURRENT_REQUEST_NOTICE_TEXT,
      renderMessageBody(messages[latestTaskIdx]!),
      CURRENT_REQUEST_CLOSE,
    ].join('\n'))
  }

  const wakeupStart = findPostAssistantWakeupStart(messages)
  if (wakeupStart >= 0) {
    const wakeupMessages = messages.slice(wakeupStart).filter((message) => isActionableTurnWakeup(message))
    return textBlock([
      CURRENT_REQUEST_OPEN,
      WAKEUP_EVENT_CURRENT_REQUEST_NOTICE_TEXT,
      wakeupMessages.map((message) => renderMessageBody(message)).join('\n\n'),
      CURRENT_REQUEST_CLOSE,
    ].join('\n'))
  }

  const latestCompactionIdx = messages.findLastIndex(isCompactionSummary)
  if (latestCompactionIdx >= 0 && latestCompactionIdx > latestTaskIdx) {
    if (!isCompactionMidTurnContinuation(messages)) return undefined
    const anchor = buildCompactedMidTurnStepAnchor(messages)
    return textBlock([
      CURRENT_REQUEST_OPEN,
      COMPACTION_MID_TURN_CONTINUATION_NOTICE_TEXT,
      ...(anchor ? [anchor] : []),
      CURRENT_REQUEST_CLOSE,
    ].join('\n'))
  }
  if (latestTaskIdx < 0) {
    if (!hasPriorConversation(messages)) {
      const initialWakeups = messages.filter((message) => isActionableTurnWakeup(message))
      if (initialWakeups.length > 0) {
        return textBlock([
          CURRENT_REQUEST_OPEN,
          WAKEUP_EVENT_CURRENT_REQUEST_NOTICE_TEXT,
          initialWakeups.map((message) => renderMessageBody(message)).join('\n\n'),
          CURRENT_REQUEST_CLOSE,
        ].join('\n'))
      }
    }
    return undefined
  }
  const latest = messages[latestTaskIdx]!
  // [antigravity-acp team 2026-12-09 -06:00] 见 MID_TURN_CURRENT_REQUEST_NOTICE_TEXT（恢复 7bfa29a）。
  const hasInProgressSteps = messages
    .slice(latestTaskIdx + 1)
    .some((message) => message.role === 'assistant' || message.role === 'tool')
  return textBlock([
    CURRENT_REQUEST_OPEN,
    hasInProgressSteps ? MID_TURN_CURRENT_REQUEST_NOTICE_TEXT : CURRENT_REQUEST_NOTICE_TEXT,
    renderMessageBody(latest),
    CURRENT_REQUEST_CLOSE,
  ].join('\n'))
}

function buildHeaderBlocks(system: string | undefined, tools: readonly ToolSchema[]): ContentBlock[] {
  const blocks: ContentBlock[] = []
  if (system !== undefined && system !== '') {
    blocks.push(textBlock(`${SYSTEM_OPEN}${system}${SYSTEM_CLOSE}`))
  }
  blocks.push(textBlock(`${POLICY_OPEN}${TOOL_POLICY_TEXT}${POLICY_CLOSE}`))
  const signatures = renderToolSignatures(tools)
  if (signatures) blocks.push(textBlock(`${SIGNATURES_OPEN}${signatures}${SIGNATURES_CLOSE}`))
  return blocks
}

async function imageContent(block: ImageBlock, options: ImageContentOptions): Promise<ContentBlock> {
  if (options.signal?.aborted) throw new LlmError('图像读取已取消', 'AGY_ABORTED')
  if (block.offloaded) return textBlock('[此图像已由 DSH 卸载，本次没有发送图像像素。]')
  if (!options.supported || !options.readImage) {
    throw new LlmError('当前 ACP 连接或 DSH 附件服务不支持图像读取，无法发送这张图片；请连接支持图像的 ACP 服务后重试', 'AGY_IMAGE_UNAVAILABLE')
  }
  const stored = await withAbort(options.readImage(block.attachment, options.signal), options.signal, '图像读取已取消')
  if (
    stored.ref.attachmentId !== block.attachment.attachmentId
    || stored.ref.mediaType !== block.attachment.mediaType
    || !(stored.data instanceof Uint8Array)
    || stored.data.byteLength !== block.attachment.bytes
    || stored.data.byteLength === 0
    || !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(stored.ref.mediaType)
  ) {
    throw new LlmError('DSH 附件读取结果与图像引用不一致，已停止发送', 'AGY_INVALID_IMAGE')
  }
  return { type: 'image', mimeType: stored.ref.mediaType, data: Buffer.from(stored.data).toString('base64') }
}

async function appendMessageContent(
  content: ContentBlock[],
  messages: readonly RequestMessage[],
  options: ImageContentOptions,
): Promise<void> {
  for (const message of messages) {
    if (options.signal?.aborted) throw new LlmError('图像读取已取消', 'AGY_ABORTED')
    content.push(textBlock(encodeMessage(message)))
    for (const block of message.content) {
      if (block.type === 'image') content.push(await imageContent(block, options))
      else if (block.type === 'file') throw new LlmError('文件引用必须先由 DSH 投影为可读文本', 'AGY_UNSUPPORTED_CONTENT')
    }
  }
}

/**
 * 冷重放（`buildFullPrompt`）单次发送的 UTF-8 字节预算。
 *
 * `agy acp` 单次 `USER_INPUT` 约 178 KB 起会从尾部静默截断（claims #37），截掉的恰是最近几轮与
 * `<dsh-current-request>`。按 UTF-8 字节计（≥ 字符数）并留出余量，保证当前请求必定送达。
 */
export const FULL_PROMPT_BYTE_BUDGET = 150_000

export interface FullPromptBudgetReport {
  /** 裁剪前文本总字节数。 */
  originalBytes: number
  /** 裁剪后文本总字节数。 */
  finalBytes: number
  /** 被替换为省略标记的工具结果条数。 */
  elidedToolResults: number
  /** 被整体省略的较早消息条数。 */
  droppedMessages: number
}

export interface FullPromptOptions extends ImageContentOptions {
  /** 覆盖默认字节预算（测试用）；`Infinity` 关闭裁剪。 */
  byteBudget?: number
  onBudget?: (report: FullPromptBudgetReport) => void
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

// [dsh-bundle-antigravity-acp 2026-12-14 -06:00] 现象：原 `elidedToolMessage` 文案「如仍需要，请重新调用工具获取」
// 会在字节预算省略较早工具结果后诱导模型重放已完成或带副作用的操作，违背不重放副作用不变量；`droppedMarker` 也未提示
// 可通过只读会话历史工具核查被省略的原始用户需求。选择：改为明确禁止重放已完成或带副作用操作，并引导使用只读会话历史或只读查看工具。
function elidedToolMessage(message: RequestMessage, originalBytes: number): RequestMessage {
  return {
    ...message,
    content: [{
      type: 'text',
      text: `[DSH 冷重放字节预算：已省略这条较早的工具结果（原约 ${originalBytes} 字节）。切勿借此重放已完成或带副作用的操作；如仅需核对历史输出，请使用只读会话历史或只读查看工具确认。]`,
    }],
  } as RequestMessage
}

function droppedMarker(count: number): RequestMessage {
  return {
    role: 'user',
    content: [{
      type: 'text',
      text: `[DSH 冷重放字节预算：此处已省略 ${count} 条更早的对话消息，仅保留系统约束、近期对话与当前请求。如需核对原始用户需求或更早细节，请使用只读会话历史工具查看。]`,
    }],
  } as unknown as RequestMessage
}

// [antigravity-acp 2026-12-08 -06:00] Restart replay with two full runtime snapshots
// evicted the original request first. Only a later host snapshot supersedes an older
// one; quoted reminder text, maintenance instructions and deltas are not snapshots.
// [antigravity-acp team 2026-12-09 -06:00] 恢复：1.3.14-team.1（fcb2ef9 快照整合）丢失了 b1b4e9e 的本函数与
// 下方 `fitMessagesToBudget` 的快照优先裁剪；临时探针 p-budget「b1b4e9e」在 80c79f9 通过、在 fcb2ef9 与整合候选上
// 原始请求被整条省略。选择：原样恢复（上游 1.3.15 未提供等价实现）。验证：探针在整合候选通过。
function isRuntimeSnapshot(message: RequestMessage): boolean {
  const source = message.source as { kind?: string; form?: string } | undefined
  return message.role === 'user' && source?.kind === 'runtime-context' && source.form === 'snapshot'
}

// [dsh-bundle-antigravity-acp 2026-12-08 -06:00] 现象：宿主维护重启投递 `maintenance` 续办消息后触发
// 150KB 冷重放裁剪，`fitMessagesToBudget` 在缩减本轮旧工具结果之前就从 index=0 整条丢弃全部更早消息，
// 把原始任务需求（`agent-message`/`user`）与各轮用户反馈一并裁掉，导致连续多次重启后每次都失去任务范围并
// 反复翻查历史事件日志。选择：先缩减当前请求前后的非末条工具结果，再优先丢弃中间工具/助手/宿主上下文及旧
// 续办提示，保留实质任务与反馈消息；仅当实质消息本身仍超预算时才从最旧回退裁剪以守住 150KB 硬上限。
// 验证：临时回归用例覆盖 150KB 重启冷重放（原始转交需求 + 用户反馈 + 80 条中间步骤 + 30 条本轮工具结果）
// 及超大用户粘贴硬上限边界，外加仓库 `typecheck`、`build` 与 `session-core.test.ts`。
// [antigravity-acp team 2026-12-09 -06:00] 恢复：1.3.14-team.1（fcb2ef9 快照整合）丢失了 4a240cd 的这套裁剪顺序；
// 临时探针 p-budget「4a240cd」（维护重启 + 转交任务 + 用户反馈 + 中间步骤 + 本轮工具结果）在 80c79f9 通过、在 fcb2ef9
// 与整合候选上原始转交任务被整条省略。为什么需要：上游 1.3.15 仍按最旧优先整条丢弃。选择：原样恢复 4a240cd 的谓词与
// 顺序，复用团队统一的 `isUserTaskInput`（已并入上游 im/webhook）。验证：探针在整合候选通过，既有离线套件保持通过。
const CONTINUATION_TASK_KINDS = new Set(['maintenance', 'goal', 'retry'])

function isSubstantiveTaskInput(message: RequestMessage): boolean {
  if (!isUserTaskInput(message)) return false
  const kind = messageSourceKind(message)
  return kind === undefined || !CONTINUATION_TASK_KINDS.has(kind)
}

// [dsh-bundle-antigravity-acp 2026-12-14 -06:00] 现象：中途压缩后切到 Antigravity 冷重放且触发
// 150KB FULL_PROMPT_BYTE_BUDGET 裁剪时，位于消息开头的压缩摘要（`compact-checkpoint`）与最新注入的
// `agent-instructions`（含 AGENTS.md 与团队规则）在第 3 阶段早于中间 assistant/tool 步骤被丢弃，
// 导致执行器丢失当前任务上下文与团队规则。
// 证据与触发条件：压缩把前序用户输入合并为 `compact-checkpoint` 后，`isUserTaskInput` 对其返回 `false`，
// `latestUserRequest` 为 `undefined` 且 `latestIndex` 回退到末尾附近，第 3 阶段从 index=0 起仅跳过
// `system` 与 `isSubstantiveTaskInput`，于是最先删掉开头的压缩摘要与最新 `agent-instructions`。
// 选择：保持 `isUserTaskInput` 语义不变（避免破坏 `latestUserRequest`/`currentRequestBlock`/续轮判定），
// 仅在 `fitMessagesToBudget` 中：
// 1) 与旧 `runtime-context` 快照同理，先省略已被更新的同类 `agent-instructions` 取代的旧指令块（排除
//    `skill-invocation`，避免技能块误取代 `agent-instructions`）；
// 2) 第 3 阶段优先省略中间步骤时，额外保护压缩摘要与最新一条 `agent-instructions`；
// 3) 若受保护消息本身仍超预算，第 4 阶段仍按最旧优先兜底裁剪以守住 150KB 硬上限。
// 验证：临时回归探针覆盖中途压缩冷重放 + 150KB 预算、旧指令/旧快照省略、`skill-invocation` 不误取代、
// 后续用户追问与超硬上限兜底边界，并跑通 `npm run check`（Windows/macOS 共用纯 TS/Node 路径）。
function isCompactionSummary(message: RequestMessage): boolean {
  if (message.role !== 'user') return false
  const kind = messageSourceKind(message)
  return kind === 'compact-checkpoint' || kind === 'compaction/summary'
}

function isAgentInstructions(message: RequestMessage): boolean {
  if (message.role !== 'user') return false
  const source = (message as { readonly source?: { readonly kind?: unknown; readonly form?: unknown } }).source
  if (!source) return false
  if (source.kind === 'agent-instructions') return true
  return source.form === 'instructions' && source.kind !== 'skill-invocation'
}

function isBaselineAgentInstructions(message: RequestMessage): boolean {
  if (!isAgentInstructions(message)) return false
  const source = (message as { readonly source?: { readonly baseline?: unknown } }).source
  return source?.baseline !== false
}

function buildMidTurnOmissionMarker(stepCount: number, messageCount: number): RequestMessage {
  const text = stepCount > 0
    ? `[DSH 冷重放字节预算：此处已省略本轮较早的 ${stepCount} 个已完成步骤（共 ${messageCount} 条消息），仅保留本轮近期步骤与最新工具结果。切勿重复执行已完成或带副作用的操作；如仅需核对较早步骤输出，请使用只读会话历史或只读查看工具确认。]`
    : `[DSH 冷重放字节预算：此处已省略本轮 ${messageCount} 条已被后续最新快照或指令取代的较早环境上下文消息。]`
  return {
    role: 'user',
    content: [{ type: 'text', text }],
  } as unknown as RequestMessage
}

const MIN_TRUNCATED_ENCODED_BYTES = 640

// [dsh-bundle-antigravity-acp 2026-12-14 -06:00] 现象：
// 1) 单轮多步长回合（例如单轮执行 128–368 步后切号冷重放）在固定头 + 团队规则快照（`runtime-context` `snapshot`
//    约 85KB）+ `AGENTS.md`（`agent-instructions` 约 28KB）已占约 135–145KB 时，`fitMessagesToBudget` 此前仅整条删除
//    `< latestIndex` 的历史消息，对 `(latestIndex, finalAssistantIndex)` 只把 `tool` 缩写为 ~250B 而从不省略本轮早期已结算步骤，
//    导致单轮百步即膨胀至 250–350KB 冲破 150KB 预算，直接撞上 `agy acp` 约 178KB 尾部静默截断（切掉末尾最新工具结果与
//    `<dsh-current-request>`）；且因 `overBudget()` 恒为 `true`，末尾 `< latestIndex` 兜底循环误将受保护的 `compact-checkpoint`
//    压缩摘要、实质用户任务、团队规则 `runtime-context` 快照与最新 `agent-instructions` 全部删光后总字节数仍远超 178KB。
// 2) 阶段 1 去重旧 `runtime-context` 快照与旧 `agent-instructions` 被 `Math.min(..., lastAssistant)` 截断，当最新快照或指令位于
//    `lastAssistant` 之后时无法清掉前序旧块；且子目录增量 `agent-instructions`（`source.baseline === false`）会被误当成根基线取代
//    `baseline: true` 的完整 `AGENTS.md`，同时承载 `team-guidance.md` 的最新 `runtime-context` `snapshot` 未纳入阶段 3 受保护锚点。
// 3) `finalAssistantIndex..end` 末批多条大体积工具输出（如并发 4 条 45KB 输出共 180KB）或单条超大历史/上下文载荷无头尾截断兜底，仍会冲破 150KB。
// 证据与触发条件：真实长回合（300+ 步）切号冷重放与本机多步冷重放事件轨迹（实测事件中 `team-guidance.md` 位于 `runtime-context`
// `snapshot` 而非 `agent-instructions`，且增量指令带 `baseline: false`），配合系统临时目录 8 组区分性回归探针在 1.3.20-team.10 基线 0/8 复现。
// 为什么需要与方案选择：
// - 阶段 1 去重覆盖 `< newestSnapshot` 与 `< protectedInstructionsIndex` 全前缀，区分 `baseline !== false` 完整基线与子目录增量指令；
// - 阶段 3 保护 `system`、压缩摘要、实质任务、最新 `runtime-context` 快照（团队规则）与受保护 `agent-instructions`；先原子化删除
//   `< turnStartIndex` 已结算非受保护步骤（杜绝预算边界落在多工具步骤中间产生孤立 `tool`），再在牺牲任何受保护锚点之前，于
//   `(turnStartIndex, finalAssistantIndex)` 按从旧到新整组省略已完整闭环的步骤组（前序非受保护宿主增量 + `assistant` + 对应 `tool` +
//   步间增量，绝不触碰或拆散任何含未结算 `tool-call` 的步骤），插入本轮早期步骤省略标记并尽量保留靠近 `finalAssistantIndex` 的最近步骤；
// - 阶段 4 仍超预算时，按分层比例水填充对末批超大 `tool` 输出、超大历史请求与超大锚点做完整 Unicode 码点头尾截断并附原始/截断字节提示，
//   确保常规请求总 UTF-8 字节严格 `<= 150_000` 并完整保住末尾 `<dsh-current-request>`。
// 验证：系统临时目录 8 组区分性回归（145KB 固定块+单轮 350 步、高固定块+摘要保头保尾、阶段 1 全区间去重与 `baseline: false` 保护、
// 未结算单/半并行 `tool-call` 完整性、末批 4x45KB 工具输出头尾截断、165KB 单条历史/快照截断、压缩后无新用户输入 350 步续轮、`< latestIndex`
// 多工具原子配对）全部通过，并跑通 `npm run check`（Windows/macOS 共用纯 TS/Node 路径）。
function truncateMessagePayloadToMaxBytes(
  message: RequestMessage,
  originalBytes: number,
  targetMaxBytes: number,
  minFloorBytes = MIN_TRUNCATED_ENCODED_BYTES,
): RequestMessage | undefined {
  if (targetMaxBytes < minFloorBytes) {
    if (message.role === 'tool' && message.content.every((block) => block.type === 'text')) {
      const elided = elidedToolMessage(message, originalBytes)
      return utf8Bytes(encodeMessage(elided)) <= targetMaxBytes ? elided : undefined
    }
    return undefined
  }

  if (message.role === 'assistant') {
    const reasoningBlocks = message.content.filter(
      (block): block is Extract<DshContentBlock, { type: 'reasoning' }> => block.type === 'reasoning',
    )
    const textBlocks = message.content.filter(
      (block): block is Extract<DshContentBlock, { type: 'text' }> => block.type === 'text',
    )
    if (reasoningBlocks.length === 0 && textBlocks.length === 0) return undefined
    const otherBlocks = message.content.filter((block) => block.type !== 'reasoning' && block.type !== 'text')

    const tryFitAssistant = (
      kind: 'reasoning' | 'text',
      sourceText: string,
      preservedBlocks: readonly DshContentBlock[],
    ): RequestMessage | undefined => {
      const fullTextBytes = utf8Bytes(sourceText)
      if (fullTextBytes < 256) return undefined
      const label = kind === 'reasoning' ? '助手推理' : '助手文本'
      const buildMarker = (omittedBytes: number): string => (
        `\n\n[... DSH 冷重放字节预算：${label}原约 ${originalBytes} 字节，中段已截断约 ${omittedBytes} 字节，保留头尾内容 ...]\n\n`
      )
      const shellCandidate = {
        ...message,
        content: [{ type: kind, text: buildMarker(fullTextBytes) } as DshContentBlock, ...preservedBlocks],
      } as RequestMessage
      let avail = targetMaxBytes - utf8Bytes(encodeMessage(shellCandidate))
      if (avail < 128) return undefined
      const cps = Array.from(sourceText)
      for (let attempt = 0; attempt < 8 && avail >= 96; attempt += 1) {
        const headBudget = Math.floor(avail * 0.5)
        const tailBudget = avail - headBudget
        const head = sliceHeadCodePointsByUtf8(cps, headBudget)
        const tail = sliceTailCodePointsByUtf8(cps, tailBudget, head.endIndex)
        const omittedBytes = Math.max(1, fullTextBytes - utf8Bytes(head.text) - utf8Bytes(tail))
        const candidate = {
          ...message,
          content: [
            { type: kind, text: `${head.text}${buildMarker(omittedBytes)}${tail}` } as DshContentBlock,
            ...preservedBlocks,
          ],
        } as RequestMessage
        const encodedSize = utf8Bytes(encodeMessage(candidate))
        if (encodedSize <= targetMaxBytes) return candidate
        const overshoot = encodedSize - targetMaxBytes
        avail -= Math.max(overshoot + 64, Math.ceil(avail * 0.12))
      }
      return undefined
    }

    if (reasoningBlocks.length > 0) {
      const reasoningText = reasoningBlocks.map((block) => block.text).join('\n\n')
      const kept = [...textBlocks, ...otherBlocks]
      const fittedReasoning = tryFitAssistant('reasoning', reasoningText, kept)
      if (fittedReasoning) return fittedReasoning
      if (textBlocks.length > 0) {
        const droppedReasoning = { ...message, content: kept } as RequestMessage
        if (utf8Bytes(encodeMessage(droppedReasoning)) <= targetMaxBytes) return droppedReasoning
      }
    }
    if (textBlocks.length > 0) {
      const assistantText = textBlocks.map((block) => block.text).join('\n\n')
      return tryFitAssistant('text', assistantText, otherBlocks)
    }
    return undefined
  }

  if (message.role !== 'tool' && message.role !== 'user' && message.role !== 'developer') return undefined
  const textBlocks = message.content.filter((block): block is Extract<DshContentBlock, { type: 'text' }> => block.type === 'text')
  if (textBlocks.length === 0) return undefined
  const nonTextBlocks = message.content.filter((block) => block.type !== 'text')

  const fullText = textBlocks.map((block) => block.text).join('\n\n')
  const fullTextBytes = utf8Bytes(fullText)
  if (fullTextBytes < 128) return undefined

  const headRatio = message.role === 'tool' ? 0.5 : 0.6
  const buildMarker = (omittedBytes: number): string => {
    if (message.role === 'tool') {
      return `\n\n[... DSH 冷重放字节预算：该工具结果原约 ${originalBytes} 字节，中段已截断约 ${omittedBytes} 字节，仅保留头尾关键输出；切勿借此重放已完成或带副作用的操作 ...]\n\n`
    }
    if (isCompactionSummary(message) || isSubstantiveTaskInput(message)) {
      return `\n\n[... DSH 冷重放字节预算：摘要/请求中段已节选（原约 ${originalBytes} 字节，中段已截断约 ${omittedBytes} 字节），保留头尾关键目标与最新进展 ...]\n\n`
    }
    return `\n\n[... DSH 冷重放字节预算：上下文/消息中段已节选（原约 ${originalBytes} 字节，中段已截断约 ${omittedBytes} 字节），保留头尾关键内容 ...]\n\n`
  }

  const shellCandidate = {
    ...message,
    content: [{ type: 'text', text: buildMarker(fullTextBytes) }, ...nonTextBlocks],
  } as RequestMessage
  let avail = targetMaxBytes - utf8Bytes(encodeMessage(shellCandidate))
  if (avail < 128) {
    if (message.role === 'tool' && nonTextBlocks.length === 0) {
      const elided = elidedToolMessage(message, originalBytes)
      return utf8Bytes(encodeMessage(elided)) <= targetMaxBytes ? elided : undefined
    }
    return undefined
  }

  const cps = Array.from(fullText)
  for (let attempt = 0; attempt < 8 && avail >= 96; attempt += 1) {
    const headBudget = Math.floor(avail * headRatio)
    const tailBudget = avail - headBudget
    const head = sliceHeadCodePointsByUtf8(cps, headBudget)
    const tail = sliceTailCodePointsByUtf8(cps, tailBudget, head.endIndex)
    const omittedBytes = Math.max(1, fullTextBytes - utf8Bytes(head.text) - utf8Bytes(tail))
    const candidate = {
      ...message,
      content: [{ type: 'text', text: `${head.text}${buildMarker(omittedBytes)}${tail}` }, ...nonTextBlocks],
    } as RequestMessage
    const encodedSize = utf8Bytes(encodeMessage(candidate))
    if (encodedSize <= targetMaxBytes) return candidate
    const overshoot = encodedSize - targetMaxBytes
    avail -= Math.max(overshoot + 64, Math.ceil(avail * 0.12))
  }

  if (message.role === 'tool' && nonTextBlocks.length === 0) {
    const elided = elidedToolMessage(message, originalBytes)
    if (utf8Bytes(encodeMessage(elided)) <= targetMaxBytes) return elided
  }
  return undefined
}

/**
 * 在字节预算内挑选要重放的消息：
 * 1. 全前缀省略已被后续最新块取代的旧 `runtime-context` 快照与旧基线 `agent-instructions`（保留 `baseline: false` 子目录增量不误杀根基线）；
 * 2. 缩写当前回合之前及本轮 `finalAssistantIndex` 之前批次的工具结果为短占位；
 * 3. 先原子化省略 `< turnStartIndex` 的非受保护历史步骤（保护 `system`、实质任务、压缩摘要、最新 `runtime-context` 快照与最新 `agent-instructions`），
 *    仍超预算则先于牺牲任何受保护锚点，在 `(turnStartIndex, finalAssistantIndex)` 按从旧到新整组省略已完整结算的步骤组（绝不拆未结算 `tool-call` 或留孤立 `tool`）；
 * 4. 若末批多条大体积 `tool` 输出或超大历史/锚点载荷仍超预算，按分层比例做完整 Unicode 码点头尾截断并附字节提示，守住 150KB 上限并保住 `<dsh-current-request>`。
 */
export function fitMessagesToBudget(
  messages: readonly RequestMessage[],
  fixedBytes: number,
  budget: number,
): { messages: RequestMessage[]; report: FullPromptBudgetReport } {
  const sizes = messages.map((message) => utf8Bytes(encodeMessage(message)))
  const originalBytes = fixedBytes + sizes.reduce((sum, size) => sum + size, 0)
  const report: FullPromptBudgetReport = { originalBytes, finalBytes: originalBytes, elidedToolResults: 0, droppedMessages: 0 }
  if (!Number.isFinite(budget) || originalBytes <= budget) return { messages: [...messages], report }

  const latest = latestUserRequest(messages)
  const finalAssistantIndex = messages.findLastIndex((message) => message.role === 'assistant')
  const latestTaskIdx = latest ? messages.lastIndexOf(latest) : -1
  const latestCompactionIdx = messages.findLastIndex(isCompactionSummary)
  const wakeupStart = findPostAssistantWakeupStart(messages)

  let turnStartIndex = -1
  if (wakeupStart >= 0) {
    turnStartIndex = wakeupStart
  } else if (latestCompactionIdx >= 0 && latestCompactionIdx > latestTaskIdx && isCompactionMidTurnContinuation(messages)) {
    turnStartIndex = latestCompactionIdx
  } else if (latestTaskIdx >= 0) {
    turnStartIndex = latestTaskIdx
  } else {
    // 会话无显式直接用户请求（例如仅含子智能体/宿主事件驱动的消息）时，回退锚定到最后一条 user 或 assistant，
    // 绝不令 turnStartIndex = messages.length 导致整段对话被清空。
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const role = messages[index]?.role
      if (role === 'user' || role === 'assistant') {
        turnStartIndex = index
        break
      }
    }
    if (turnStartIndex < 0) turnStartIndex = 0
    // 宿主通知可能穿插在最新工具批次中；回退锚定不能切开该批次。
    if (
      finalAssistantIndex >= 0
      && finalAssistantIndex < turnStartIndex
      && messages.slice(finalAssistantIndex + 1).some((message) => message.role === 'tool')
    ) {
      turnStartIndex = finalAssistantIndex
    }
  }

  const working: (RequestMessage | undefined)[] = [...messages]
  const workingSizes = [...sizes]
  const elidedIndices = new Set<number>()
  let total = originalBytes
  let preTurnDropped = 0
  let midTurnDroppedMessages = 0
  let midTurnDroppedSteps = 0

  const drop = (index: number): void => {
    if (working[index] === undefined) return
    total -= workingSizes[index] ?? 0
    working[index] = undefined
    workingSizes[index] = 0
    if (index <= turnStartIndex) preTurnDropped += 1
    else midTurnDroppedMessages += 1
  }
  const markersBytes = (): number => {
    let bytes = 0
    if (preTurnDropped > 0) bytes += utf8Bytes(encodeMessage(droppedMarker(preTurnDropped)))
    if (midTurnDroppedMessages > 0) {
      bytes += utf8Bytes(encodeMessage(buildMidTurnOmissionMarker(midTurnDroppedSteps, midTurnDroppedMessages)))
    }
    return bytes
  }
  const overBudget = (): boolean => total + markersBytes() > budget

  // 阶段 1：全区间去重旧 runtime-context 快照与已被更新基线取代的旧 agent-instructions。
  const newestSnapshot = messages.findLastIndex(isRuntimeSnapshot)
  for (let i = 0; i < newestSnapshot && overBudget(); i += 1) {
    const message = working[i]
    if (message && isRuntimeSnapshot(message)) drop(i)
  }

  const newestBaselineInstructions = messages.findLastIndex(isBaselineAgentInstructions)
  const newestAnyInstructions = messages.findLastIndex(isAgentInstructions)
  const primaryInstructionsIndex = newestBaselineInstructions >= 0 ? newestBaselineInstructions : newestAnyInstructions
  for (let i = 0; i < primaryInstructionsIndex && overBudget(); i += 1) {
    const message = working[i]
    if (message && isAgentInstructions(message)) drop(i)
  }

  const protectedInstructionIndices = new Set<number>()
  if (primaryInstructionsIndex >= 0) protectedInstructionIndices.add(primaryInstructionsIndex)
  if (primaryInstructionsIndex >= 0) {
    const lastSeenByPayload = new Map<string, number>()
    for (let i = primaryInstructionsIndex + 1; i < working.length; i += 1) {
      const msg = working[i]
      if (msg && isAgentInstructions(msg)) lastSeenByPayload.set(encodeMessage(msg), i)
    }
    for (let i = primaryInstructionsIndex + 1; i < working.length; i += 1) {
      const msg = working[i]
      if (!msg || !isAgentInstructions(msg)) continue
      const latestDup = lastSeenByPayload.get(encodeMessage(msg))
      if (latestDup !== undefined && latestDup > i && overBudget()) {
        drop(i)
      } else {
        protectedInstructionIndices.add(i)
      }
    }
  }

  const lastAssistant = Math.max(turnStartIndex, finalAssistantIndex)

  // 阶段 2：缩短当前回合之前及本轮 finalAssistantIndex 之前较早批次的工具结果。
  const elide = (index: number): void => {
    const message = working[index]
    if (!message || message.role !== 'tool') return
    const replaced = elidedToolMessage(message, sizes[index] ?? workingSizes[index] ?? 0)
    const size = utf8Bytes(encodeMessage(replaced))
    if (size >= (workingSizes[index] ?? 0)) return
    total -= (workingSizes[index] ?? 0) - size
    working[index] = replaced
    workingSizes[index] = size
    if (!elidedIndices.has(index)) {
      elidedIndices.add(index)
      report.elidedToolResults += 1
    }
  }

  for (let index = 0; index < turnStartIndex && overBudget(); index += 1) elide(index)
  for (let index = turnStartIndex + 1; index < lastAssistant && overBudget(); index += 1) elide(index)

  // 预建全量 toolCallId -> tool 消息下标索引，供阶段 3a/3b 严格校验配对闭环，杜绝孤立 tool 或拆开未结算 tool-call。
  const buildToolMap = (): Map<string, number[]> => {
    const map = new Map<string, number[]>()
    for (let i = 0; i < working.length; i += 1) {
      const msg = working[i]
      if (!msg || msg.role !== 'tool') continue
      if (typeof msg.toolCallId === 'string' && msg.toolCallId.trim() !== '') {
        const list = map.get(msg.toolCallId)
        if (list) list.push(i)
        else map.set(msg.toolCallId, [i])
      }
    }
    return map
  }

  const isProtectedAnchor = (index: number): boolean => {
    const msg = working[index]
    if (!msg) return false
    return (
      msg.role === 'system'
      || index === turnStartIndex
      || index === newestSnapshot
      || protectedInstructionIndices.has(index)
      || isCompactionSummary(msg)
      || isSubstantiveTaskInput(msg)
    )
  }

  const collectSettledAssistantTools = (
    assistantIndex: number,
    upperBoundExclusive: number,
    toolMap: ReadonlyMap<string, readonly number[]>,
  ): number[] | undefined => {
    const msg = working[assistantIndex]
    if (!msg || msg.role !== 'assistant') return undefined
    const toolCalls = msg.content.filter(
      (block): block is Extract<DshContentBlock, { type: 'tool-call' }> => block.type === 'tool-call',
    )
    if (toolCalls.length === 0) return []
    const seenIds = new Set<string>()
    const matchedToolIndices: number[] = []
    for (const call of toolCalls) {
      if (typeof call.id !== 'string' || call.id.trim() === '' || seenIds.has(call.id)) return undefined
      seenIds.add(call.id)
      const matches = toolMap.get(call.id)
      if (!matches || matches.length !== 1) return undefined
      const tIdx = matches[0]!
      if (tIdx <= assistantIndex || tIdx >= upperBoundExclusive || working[tIdx] === undefined) return undefined
      matchedToolIndices.push(tIdx)
    }
    return matchedToolIndices
  }

  // 阶段 3a：在 < turnStartIndex 原子化省略非受保护的较早步骤（绝不拆开 assistant + tool 配对）。
  if (overBudget()) {
    const toolMap = buildToolMap()
    const survivingAssistantCalls = new Set<string>()
    for (let index = 0; index < turnStartIndex && overBudget(); index += 1) {
      const message = working[index]
      if (!message || isProtectedAnchor(index)) continue
      if (message.role === 'assistant') {
        const matchedTools = collectSettledAssistantTools(index, turnStartIndex, toolMap)
        if (matchedTools === undefined) {
          for (const block of message.content) {
            if (block.type === 'tool-call' && typeof block.id === 'string') survivingAssistantCalls.add(block.id)
          }
          continue
        }
        drop(index)
        for (const tIdx of matchedTools) drop(tIdx)
        continue
      }
      if (message.role === 'tool') {
        if (typeof message.toolCallId === 'string' && survivingAssistantCalls.has(message.toolCallId)) continue
        drop(index)
        continue
      }
      drop(index)
    }
  }

  // 阶段 3b：先于牺牲任何受保护锚点，在 (turnStartIndex, finalAssistantIndex) 按从旧到新整组省略已完整结算的步骤组。
  if (overBudget() && finalAssistantIndex > turnStartIndex + 1) {
    const toolMap = buildToolMap()
    const settledGroups: number[][] = []
    let pendingContext: number[] = []

    for (let i = turnStartIndex + 1; i < finalAssistantIndex; i += 1) {
      const message = working[i]
      if (!message || isProtectedAnchor(i)) continue
      if (message.role === 'user' || message.role === 'developer') {
        pendingContext.push(i)
        continue
      }
      if (message.role === 'tool') {
        pendingContext = []
        continue
      }
      if (message.role === 'assistant') {
        const matchedTools = collectSettledAssistantTools(i, finalAssistantIndex, toolMap)
        if (matchedTools === undefined) {
          pendingContext = []
          continue
        }
        if (matchedTools.length === 0) {
          settledGroups.push([...pendingContext, i])
          pendingContext = []
          continue
        }
        const matchedSet = new Set(matchedTools)
        const maxToolIdx = Math.max(...matchedTools)
        let contiguousSettled = true
        for (let k = i + 1; k <= maxToolIdx; k += 1) {
          const inner = working[k]
          if (!inner) continue
          if (inner.role === 'assistant' || (inner.role === 'tool' && !matchedSet.has(k))) {
            contiguousSettled = false
            break
          }
        }
        if (!contiguousSettled) {
          pendingContext = []
          continue
        }
        const groupIndices = [...pendingContext, i]
        for (let k = i + 1; k <= maxToolIdx; k += 1) {
          if (working[k] && !isProtectedAnchor(k)) groupIndices.push(k)
        }
        settledGroups.push(groupIndices)
        pendingContext = []
        i = maxToolIdx
      }
    }

    for (const group of settledGroups) {
      if (!overBudget()) break
      for (const idx of group) drop(idx)
      midTurnDroppedSteps += 1
    }
  }

  // 阶段 4：末批大体积工具输出与超大单条历史/上下文锚点的分层比例头尾截断兜底（附字节提示）。
  if (overBudget()) {
    const applyTruncate = (index: number, targetMaxBytes: number, minFloorBytes = MIN_TRUNCATED_ENCODED_BYTES): boolean => {
      const message = working[index]
      const curSize = workingSizes[index] ?? 0
      if (!message || targetMaxBytes >= curSize) return false
      const origSize = sizes[index] ?? curSize
      const truncated = truncateMessagePayloadToMaxBytes(message, origSize, targetMaxBytes, minFloorBytes)
      if (!truncated) return false
      const newSize = utf8Bytes(encodeMessage(truncated))
      if (newSize >= curSize) return false
      if (message.role === 'tool' && !elidedIndices.has(index)) {
        elidedIndices.add(index)
        report.elidedToolResults += 1
      }
      total -= curSize - newSize
      working[index] = truncated
      workingSizes[index] = newSize
      return true
    }

    const shrinkGroupToBudget = (
      indices: readonly number[],
      floorBytes: number,
      minFloorBytes = MIN_TRUNCATED_ENCODED_BYTES,
    ): void => {
      for (let pass = 0; pass < 3 && overBudget(); pass += 1) {
        const active = indices.filter((idx) => working[idx] !== undefined && (workingSizes[idx] ?? 0) > floorBytes)
        if (active.length === 0) break
        const needed = total + markersBytes() - budget
        if (needed <= 0) break
        const reducible = active.reduce((sum, idx) => sum + Math.max(0, (workingSizes[idx] ?? 0) - floorBytes), 0)
        if (reducible <= 0) break
        let progressed = false
        for (const idx of active) {
          if (!overBudget()) break
          const curSize = workingSizes[idx] ?? 0
          const room = curSize - floorBytes
          if (room <= 0) continue
          const target = reducible <= needed
            ? floorBytes
            : Math.max(floorBytes, curSize - Math.ceil((needed * room) / reducible))
          if (applyTruncate(idx, target, minFloorBytes)) progressed = true
        }
        if (!progressed) break
      }
    }

    const tailStart = finalAssistantIndex >= 0 ? finalAssistantIndex + 1 : turnStartIndex + 1
    const tailPayloadIndices: number[] = []
    for (let i = Math.max(0, tailStart); i < working.length; i += 1) {
      if (working[i] && i !== newestSnapshot && !protectedInstructionIndices.has(i)) tailPayloadIndices.push(i)
    }

    const midSurvivingPayloadIndices: number[] = []
    for (let i = turnStartIndex + 1; i < Math.min(working.length, Math.max(turnStartIndex + 1, finalAssistantIndex + 1)); i += 1) {
      if (working[i] && !isProtectedAnchor(i)) midSurvivingPayloadIndices.push(i)
    }

    const historicalTaskIndices: number[] = []
    for (let i = 0; i < turnStartIndex; i += 1) {
      const msg = working[i]
      if (msg && msg.role !== 'system' && !isCompactionSummary(msg) && i !== newestSnapshot && !protectedInstructionIndices.has(i)) {
        historicalTaskIndices.push(i)
      }
    }
    if (
      turnStartIndex >= 0
      && working[turnStartIndex]
      && isUserTaskInput(working[turnStartIndex]!)
      && turnStartIndex !== newestSnapshot
      && !protectedInstructionIndices.has(turnStartIndex)
    ) {
      historicalTaskIndices.push(turnStartIndex)
    }

    const summaryAndAssistantIndices: number[] = []
    for (let i = 0; i < working.length; i += 1) {
      const msg = working[i]
      if (msg && (isCompactionSummary(msg) || msg.role === 'assistant')) summaryAndAssistantIndices.push(i)
    }

    const snapshotAndInstructionIndices: number[] = []
    if (newestSnapshot >= 0 && working[newestSnapshot]) snapshotAndInstructionIndices.push(newestSnapshot)
    for (const idx of protectedInstructionIndices) {
      if (working[idx]) snapshotAndInstructionIndices.push(idx)
    }

    // 4.1 优先按比例头尾截断末批超大 tool 输出与在途非锚点大载荷（保底 2KB 头尾上下文）
    shrinkGroupToBudget(tailPayloadIndices, 2_048)
    shrinkGroupToBudget(midSurvivingPayloadIndices, 2_048)
    // 4.2 再按比例头尾截断超大历史用户请求及当前请求在历史区的重复副本（末尾 <dsh-current-request> 已保有完整请求）
    shrinkGroupToBudget(historicalTaskIndices, 2_048)
    // 4.3 仍超出则节选超大压缩摘要与超大助手文本/推理块（摘要优先保留 >=4KB 头尾目标与进展）
    shrinkGroupToBudget(summaryAndAssistantIndices, 4_096)
    // 4.4 仍超出则节选超大运行环境快照与指令块（优先保留 >=8KB，再放宽至 >=2KB，避免整条删成 0 字节）
    shrinkGroupToBudget(snapshotAndInstructionIndices, 8_192)
    shrinkGroupToBudget(summaryAndAssistantIndices, 1_536)
    shrinkGroupToBudget(snapshotAndInstructionIndices, 2_048)

    // 4.5 极端小预算硬上限兜底：将所有非 system 可截断载荷压至最小头尾地板，最后才从 < turnStartIndex 原子化回退丢弃。
    if (overBudget()) {
      const allNonSystemIndices: number[] = []
      for (let i = 0; i < working.length; i += 1) {
        if (working[i] && working[i]!.role !== 'system') allNonSystemIndices.push(i)
      }
      shrinkGroupToBudget(allNonSystemIndices, MIN_TRUNCATED_ENCODED_BYTES, 256)
    }

    if (overBudget()) {
      const toolMap = buildToolMap()
      const survivingAssistantCalls = new Set<string>()
      for (let index = 0; index < turnStartIndex && overBudget(); index += 1) {
        const message = working[index]
        if (!message || message.role === 'system') continue
        if (message.role === 'assistant') {
          const matchedTools = collectSettledAssistantTools(index, turnStartIndex, toolMap)
          if (matchedTools === undefined) {
            for (const block of message.content) {
              if (block.type === 'tool-call' && typeof block.id === 'string') survivingAssistantCalls.add(block.id)
            }
            continue
          }
          drop(index)
          for (const tIdx of matchedTools) drop(tIdx)
          continue
        }
        if (message.role === 'tool' && typeof message.toolCallId === 'string' && survivingAssistantCalls.has(message.toolCallId)) {
          continue
        }
        drop(index)
      }
    }
  }

  total += markersBytes()

  const result: RequestMessage[] = []
  let preMarkerInserted = false
  let midMarkerInserted = false
  for (let i = 0; i < working.length; i += 1) {
    const message = working[i]
    if (message === undefined) {
      if (i <= turnStartIndex) {
        if (!preMarkerInserted && preTurnDropped > 0) {
          result.push(droppedMarker(preTurnDropped))
          preMarkerInserted = true
        }
      } else if (!midMarkerInserted && midTurnDroppedMessages > 0) {
        result.push(buildMidTurnOmissionMarker(midTurnDroppedSteps, midTurnDroppedMessages))
        midMarkerInserted = true
      }
      continue
    }
    result.push(message)
  }
  report.droppedMessages = preTurnDropped + midTurnDroppedMessages
  report.finalBytes = total
  return { messages: result, report }
}

function isCompactionMidTurnContinuation(messages: readonly RequestMessage[]): boolean {
  const latestTaskIdx = messages.findLastIndex(isUserTaskInput)
  const checkpointIdx = messages.findLastIndex(isCompactionSummary)
  if (checkpointIdx < 0 || checkpointIdx <= latestTaskIdx) return false
  let lastTurnMessage: RequestMessage | undefined
  const calledAfterCheckpoint = new Set<string>()
  const pendingAfterCheckpoint = new Set<string>()
  let toolCountAfterCheckpoint = 0
  for (let index = checkpointIdx + 1; index < messages.length; index += 1) {
    const candidate = messages[index]
    if (!candidate) continue
    if (candidate.role === 'assistant') {
      lastTurnMessage = candidate
      for (const block of candidate.content) {
        if (block.type !== 'tool-call') continue
        if (typeof block.id !== 'string' || block.id.trim() === '' || calledAfterCheckpoint.has(block.id)) {
          return false
        }
        calledAfterCheckpoint.add(block.id)
        pendingAfterCheckpoint.add(block.id)
      }
    } else if (candidate.role === 'tool') {
      lastTurnMessage = candidate
      toolCountAfterCheckpoint += 1
      if (typeof candidate.toolCallId !== 'string' || !pendingAfterCheckpoint.delete(candidate.toolCallId)) {
        return false
      }
    }
  }
  if (lastTurnMessage === undefined) return toolCountAfterCheckpoint === 0
  if (lastTurnMessage.role !== 'tool' || toolCountAfterCheckpoint === 0) return false
  return pendingAfterCheckpoint.size === 0
}

export async function buildFullPrompt(
  system: string | undefined,
  messages: readonly RequestMessage[],
  tools: readonly ToolSchema[],
  options: FullPromptOptions,
): Promise<ContentBlock[]> {
  const content = buildHeaderBlocks(system, tools)
  const latestTaskIdx = messages.findLastIndex(isUserTaskInput)
  const latestCompactionIdx = messages.findLastIndex(isCompactionSummary)
  const compactedMidTurn = latestCompactionIdx >= 0
    && latestCompactionIdx > latestTaskIdx
    && isCompactionMidTurnContinuation(messages)
  const taskMidTurn = !compactedMidTurn && isMidTurnColdReplay(messages)
  if (hasPriorConversation(messages)) {
    const historyNotice = compactedMidTurn
      ? COMPACTION_MID_TURN_HISTORY_NOTICE_TEXT
      : taskMidTurn
        ? MID_TURN_HISTORY_NOTICE_TEXT
        : HISTORY_NOTICE_TEXT
    content.push(textBlock(`${HISTORY_OPEN}${historyNotice}${HISTORY_CLOSE}`))
  }
  const current = currentRequestBlock(messages)
  const fixedBytes = [...content, ...(current ? [current] : [])]
    .reduce((sum, block) => sum + (block.type === 'text' ? utf8Bytes(block.text) : 0), 0)
  const fitted = fitMessagesToBudget(messages, fixedBytes, options.byteBudget ?? FULL_PROMPT_BYTE_BUDGET)
  if (
    fitted.report.elidedToolResults > 0
    || fitted.report.droppedMessages > 0
    || fitted.report.finalBytes < fitted.report.originalBytes
  ) {
    options.onBudget?.(fitted.report)
  }
  await appendMessageContent(content, fitted.messages, options)
  if (current) content.push(current)
  return content
}

export async function buildDeltaPrompt(
  messages: readonly RequestMessage[],
  options: ImageContentOptions,
): Promise<ContentBlock[]> {
  const content: ContentBlock[] = []
  await appendMessageContent(content, messages, options)
  return content
}

export function buildTransientRetryPrompt(afterTools = false, unsettledTools = false): ContentBlock[] {
  const notice = unsettledTools
    ? '这是存在未决工具调用时的自动续接。先前工具调用的结果尚未确认，严禁发起或重放任何工具操作；请仅基于已确认的上下文给出文本说明。'
    : afterTools
      ? '这是工具回包后的自动续接。只按现有证据继续当前请求，已回填的工具结果不得重复执行；如需新的工具操作，沿用 DSH 原有审批与执行链，不要声称未经回传的操作已经执行。'
      : '上一次上游请求发生了可重试的瞬态错误，未产生有效回复。请仅重试当前请求，不要重复已经执行的工具操作。'
  return [textBlock(`<dsh-transient-retry>\n${notice}\n</dsh-transient-retry>`)]
}

function compactionAnchorPreview(message: RequestMessage): string {
  const parts: string[] = []
  if (message.role === 'tool' && message.toolCallId) {
    parts.push(`[tool-result:${message.toolCallId}]`)
  }
  for (const block of message.content) {
    if (block.type === 'text' && block.text.trim().length > 0) parts.push(block.text.trim())
    else if (block.type === 'tool-call') parts.push(`[tool-call:${block.name}]`)
  }
  const joined = parts.join(' ').replace(/\s+/g, ' ').trim()
  if (joined.length <= 160) return joined
  return `${joined.slice(0, 160)}…`
}

export interface CompactionDeltaOptions extends ImageContentOptions {
  /** 源 ACP 会话已发送的消息数，用于判断宿主是否排除了近期保留尾巴。 */
  sourceSentCount?: number
  /** 显式标明被压缩区间是否严格短于源会话已发送历史（优先于 `sourceSentCount` 长度推断）。 */
  truncatedPrefix?: boolean
  /** 步间 `context-overflow` 压缩包含刚执行但尚未交付给 ACP 的工具结果时，随增量一并补发。 */
  extraUndeliveredMessages?: readonly RequestMessage[]
}

/**
 * 为走 `session/fork` 免重放路径的 `purpose === 'compaction'` 构造轻量增量 prompt：
 * - 不重放前面已存在于源 ACP 会话中的 150 KB+ 历史，只发送末尾压缩指令消息；
 * - 若被压缩区间严格短于源会话已发消息数（宿主在压缩范围之外保留了近期尾巴），附带范围边界锚点提示，
 *   避免摘要重复概括已被宿主原样保留的尾部对话。
 */
export async function buildCompactionDeltaPrompt(
  messages: readonly RequestMessage[],
  options: CompactionDeltaOptions,
): Promise<ContentBlock[]> {
  const trailing = messages[messages.length - 1]
  if (!trailing) return []
  const shadowedPrefix = messages.slice(0, -1)
  const content: ContentBlock[] = []

  const isTruncated = options.truncatedPrefix !== undefined
    ? options.truncatedPrefix
    : (options.sourceSentCount !== undefined && shadowedPrefix.length < options.sourceSentCount)

  if (isTruncated) {
    let lastShadowed: RequestMessage | undefined
    for (let i = shadowedPrefix.length - 1; i >= 0; i -= 1) {
      const candidate = shadowedPrefix[i]
      if (candidate && candidate.role !== 'system') {
        lastShadowed = candidate
        break
      }
    }
    const anchor = lastShadowed ? compactionAnchorPreview(lastShadowed) : ''
    const scopeLines = [
      'This forked session already contains the full conversation history up to the latest turn.',
      'The host is retaining the most recent tail messages verbatim AFTER the checkpoint, so condense ONLY the earlier span up through the cutoff message below (do not summarize messages after it):',
      ...(anchor ? [`- Cutoff (${lastShadowed!.role}): ${anchor}`] : []),
    ]
    content.push(textBlock(`${COMPACTION_SCOPE_OPEN}\n${scopeLines.join('\n')}\n${COMPACTION_SCOPE_CLOSE}`))
  }

  if (options.extraUndeliveredMessages && options.extraUndeliveredMessages.length > 0) {
    await appendMessageContent(content, options.extraUndeliveredMessages, options)
  }
  await appendMessageContent(content, [trailing], options)
  return content
}

export async function buildToolResultContent(
  blocks: readonly DshContentBlock[],
  options: ImageContentOptions,
): Promise<CallToolResult['content']> {
  const content: CallToolResult['content'] = []
  let hasImage = false
  for (const block of blocks) {
    if (options.signal?.aborted) throw new LlmError('图像读取已取消', 'AGY_ABORTED')
    if (block.type === 'image') {
      const image = await imageContent(block, options)
      if (image.type === 'image') {
        content.push({ type: 'image', data: image.data, mimeType: image.mimeType })
        hasImage = true
      } else if (image.type === 'text') {
        content.push({ type: 'text', text: image.text })
      }
    } else if (block.type === 'text') {
      content.push({ type: 'text', text: block.text })
    } else {
      throw new LlmError(`工具结果包含尚不支持的内容类型：${block.type}`, 'AGY_UNSUPPORTED_CONTENT')
    }
  }
  if (hasImage) content.push({ type: 'text', text: OFFLOADED_MEDIA_HINT_TEXT })
  return content
}

/**
 * 将工具续轮步间到达的宿主事件/上下文消息编码为可随 MCP 工具回包附带透传的内容块。
 *
 * 使用 `<dsh-mid-turn-events>` 显式隔离边界，并保留标准的 `<dsh-message role="...">` 编码；
 * 若步间通知附带图像块，同步转为 MCP image content block 一并透传。
 */
export async function buildMidTurnHostContent(
  messages: readonly RequestMessage[],
  options: ImageContentOptions,
): Promise<CallToolResult['content']> {
  if (messages.length === 0) return []
  const encoded = messages.map((message) => encodeMessage(message)).join('\n')
  const content: CallToolResult['content'] = [{
    type: 'text',
    text: `${MID_TURN_EVENTS_OPEN}\n${MID_TURN_EVENTS_NOTICE_TEXT}\n${encoded}\n${MID_TURN_EVENTS_CLOSE}`,
  }]
  let hasImage = false
  for (const message of messages) {
    for (const block of message.content) {
      if (options.signal?.aborted) throw new LlmError('图像读取已取消', 'AGY_ABORTED')
      if (block.type === 'image') {
        const image = await imageContent(block, options)
        if (image.type === 'image') {
          content.push({ type: 'image', data: image.data, mimeType: image.mimeType })
          hasImage = true
        } else if (image.type === 'text') {
          content.push({ type: 'text', text: image.text })
        }
      } else if (block.type === 'file') {
        throw new LlmError('文件引用必须先由 DSH 投影为可读文本', 'AGY_UNSUPPORTED_CONTENT')
      }
    }
  }
  if (hasImage) content.push({ type: 'text', text: OFFLOADED_MEDIA_HINT_TEXT })
  return content
}
