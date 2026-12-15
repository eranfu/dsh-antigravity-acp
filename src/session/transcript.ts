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

// [dsh-bundle-antigravity-acp 2026-12-14 -06:00] 现象：(1) 用户粘贴超长崩溃日志（>100KB）时，
// `<dsh-current-request>` 原样复制全文导致 `fixedBytes` 单独占满甚至突破 150KB 预算，挤压并触发上游截断；
// (2) 上一条 `assistant` 回复之后连续排队多条用户补充输入时，`currentRequestBlock` 仅取最后一条，漏掉同轮前一条补充指令；
// (3) 用户中途 `steer` 插入新请求后紧跟已回填 `tool` 结果时，仍套用无在途步骤的提示词。
// 证据与触发条件：多会话「只有之前对话的重放，没有新的指令」冷重放预算分析与排队输入轨迹。
// 为什么需要/选择：对 `<dsh-current-request>` 正文做 16KB UTF-8 码点安全头尾节选（60% 头 + 40% 尾，完整原文仍由上方对应消息块按预算承载），
// 合并最后一条 `assistant` 之后的全部真实任务输入，并按末尾是否已有 `tool` 步骤切换 `MID_TURN_CURRENT_REQUEST_NOTICE_TEXT`。
// 验证：临时 `.local` 回归探针覆盖 110KB 用户日志粘贴与多条排队用户输入。
const MAX_CURRENT_REQUEST_BODY_BYTES = 16_000
const CURRENT_REQUEST_EXCERPT_MARKER = '\n\n[... 当前请求长正文已在此处节选头尾关键指令，详见上方对应消息块 ...]\n\n'

function excerptPlainTextByUtf8(text: string, maxBytes: number, marker: string): string {
  if (utf8Bytes(text) <= maxBytes) return text
  const markerBytes = utf8Bytes(marker)
  const avail = maxBytes - markerBytes
  if (avail < 128) return clampUtf8Text(text, maxBytes)
  const cps = Array.from(text)
  const headBudget = Math.floor(avail * 0.6)
  const tailBudget = avail - headBudget
  const head = sliceHeadCodePointsByUtf8(cps, headBudget)
  const tail = sliceTailCodePointsByUtf8(cps, tailBudget, head.endIndex)
  return `${head.text}${marker}${tail}`
}

export function currentRequestBlock(messages: readonly RequestMessage[]): ContentBlock | undefined {
  const latestTaskIdx = messages.findLastIndex(isUserTaskInput)
  const lastAssistantIdx = messages.findLastIndex((message) => message.role === 'assistant')
  if (latestTaskIdx >= 0 && latestTaskIdx > lastAssistantIdx) {
    const postAssistantTasks = messages
      .slice(lastAssistantIdx + 1)
      .filter((message) => isUserTaskInput(message))
    const hasTrailingTools = messages
      .slice(latestTaskIdx + 1)
      .some((message) => message.role === 'tool')
    const rendered = excerptPlainTextByUtf8(
      postAssistantTasks.map((message) => renderMessageBody(message)).join('\n\n'),
      MAX_CURRENT_REQUEST_BODY_BYTES,
      CURRENT_REQUEST_EXCERPT_MARKER,
    )
    return textBlock([
      CURRENT_REQUEST_OPEN,
      hasTrailingTools ? MID_TURN_CURRENT_REQUEST_NOTICE_TEXT : CURRENT_REQUEST_NOTICE_TEXT,
      rendered,
      CURRENT_REQUEST_CLOSE,
    ].join('\n'))
  }

  const wakeupStart = findPostAssistantWakeupStart(messages)
  if (wakeupStart >= 0) {
    const wakeupMessages = messages.slice(wakeupStart).filter((message) => isActionableTurnWakeup(message))
    const rendered = excerptPlainTextByUtf8(
      wakeupMessages.map((message) => renderMessageBody(message)).join('\n\n'),
      MAX_CURRENT_REQUEST_BODY_BYTES,
      CURRENT_REQUEST_EXCERPT_MARKER,
    )
    return textBlock([
      CURRENT_REQUEST_OPEN,
      WAKEUP_EVENT_CURRENT_REQUEST_NOTICE_TEXT,
      rendered,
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
        const rendered = excerptPlainTextByUtf8(
          initialWakeups.map((message) => renderMessageBody(message)).join('\n\n'),
          MAX_CURRENT_REQUEST_BODY_BYTES,
          CURRENT_REQUEST_EXCERPT_MARKER,
        )
        return textBlock([
          CURRENT_REQUEST_OPEN,
          WAKEUP_EVENT_CURRENT_REQUEST_NOTICE_TEXT,
          rendered,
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
  const rendered = excerptPlainTextByUtf8(
    renderMessageBody(latest),
    MAX_CURRENT_REQUEST_BODY_BYTES,
    CURRENT_REQUEST_EXCERPT_MARKER,
  )
  return textBlock([
    CURRENT_REQUEST_OPEN,
    hasInProgressSteps ? MID_TURN_CURRENT_REQUEST_NOTICE_TEXT : CURRENT_REQUEST_NOTICE_TEXT,
    rendered,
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

const OFFLOADED_IMAGE_PLACEHOLDER_TEXT = '[此图像已由 DSH 卸载，本次没有发送图像像素。]'

async function imageContent(block: ImageBlock, options: ImageContentOptions): Promise<ContentBlock> {
  if (options.signal?.aborted) throw new LlmError('图像读取已取消', 'AGY_ABORTED')
  if (block.offloaded) return textBlock(OFFLOADED_IMAGE_PLACEHOLDER_TEXT)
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

function midTurnDroppedMarker(count: number): RequestMessage {
  return {
    role: 'user',
    content: [{
      type: 'text',
      text: `[DSH 冷重放字节预算：此处已省略本轮较早的 ${count} 条已结算步骤与中间上下文消息，仅保留本轮近期工具轨迹与当前请求。切勿重放本轮已完成或带副作用的操作；如仅需核对较早步骤输出，请使用只读会话历史或只读查看工具确认。]`,
    }],
  } as unknown as RequestMessage
}

function isTimeContext(message: RequestMessage): boolean {
  return message.role === 'user' && messageSourceKind(message) === 'time-context'
}

function encodedMessageTextBytes(message: RequestMessage): number {
  let bytes = utf8Bytes(encodeMessage(message))
  for (const block of message.content) {
    if (block.type === 'image' && block.offloaded) {
      bytes += utf8Bytes(OFFLOADED_IMAGE_PLACEHOLDER_TEXT)
    }
  }
  return bytes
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

const SUMMARY_EXCERPT_MARKER = '\n\n[... DSH 冷重放字节预算：摘要/请求中段已节选，保留头尾关键目标与最新进展 ...]\n\n'
const GENERIC_EXCERPT_MARKER = '\n\n[... DSH 冷重放字节预算：长上下文中段已节选，保留头尾关键约束与状态 ...]\n\n'
const TOOL_OUTPUT_EXCERPT_MARKER = '\n\n[... DSH 冷重放字节预算：工具输出中段已节选，保留头尾关键输出；切勿借此重放已完成或带副作用的操作 ...]\n\n'
const MIN_EXCERPT_ENCODED_BYTES = 1_024
const RUNTIME_SNAPSHOT_SOFT_CAP_BYTES = 48_000
const RUNTIME_SNAPSHOT_MIN_CAP_BYTES = 12_000
const LATEST_REQUEST_SOFT_CAP_BYTES = 24_000

// [dsh-bundle-antigravity-acp 2026-12-14 -06:00] 现象：多个会话在 Turn 1 Step 2 短对话、200+ 步长回合切账号冷重放、
// 大日志工具回包以及热会话增量续轮（`buildDeltaPrompt`）中反复出现模型回复「这条消息里只有之前对话的重放，没有新的指令」。
// 证据与触发条件：实机会话轨迹与 `.local/replay-budget-regression.mjs` 复现确认：
// (1) 装有统一交互与团队规则的会话中，宿主在最新用户消息之后（`index > latestIndex`）注入 `agent-instructions`（~25KB）与
//     `runtime-context`（~138KB），仅 Turn 1 Step 2 即达 ~181KB、热会话单步 `delta` 亦可达 ~184KB，超过 `agy acp` 单次
//     `USER_INPUT` ~178KB 静默尾部截断阈值，直接把位于最末尾的 `<dsh-current-request>` 或增量用户指令截断；
// (2) 200+ 步长回合中，`index > latestIndex` 累积数百条已结算 `assistant`（含长 `reasoning` 与数十 KB `tool-call.arguments`）、
//     `tool` 与 `time-context` 消息（总计 400–600KB+），旧版 `fitMessagesToBudget` 完全豁免 `>= latestIndex` 的 `assistant`
//     与最新 `runtime-context` / 超长末步工具输出，导致冷重放必超 178KB 并被上游削去尾部 `<dsh-current-request>`；
// (3) 中途压缩后若经历一步已闭合 `assistant` 小结并由 `ptc-mode` / `orchestrator-handoff` / `developer` 驱动下一步，
//     `isCompactionMidTurnContinuation` 因末尾非 `tool` 返回 `false`，导致漏发 `<dsh-current-request>` 并误发停工提示。
// 为什么需要与方案选择：
// - 扩展通用码点安全头尾节选 `excerptMessageTextBlocksToMaxBytes`（精确校核 JSON/信封编码与卸载图片占位字节数）及
//   `compactAssistantMessage`（剥离历史已结算步骤的 `reasoning` 并对超长 `tool-call.arguments` 生成合法 JSON 摘要预览，保持
//   `tool-call.id/name` 配对完整）；
// - 在 `fitMessagesToBudget` 中建立覆盖全区间（含 `>= latestIndex`）的 6 阶段严格 150KB 预算收敛：
//   1) 丢弃被后续同类块取代的旧 `runtime-context`、`agent-instructions` 与 `time-context`；
//   2) 将非末批工具结果替换为防重放省略标记；
//   3) 丢弃 `latestIndex` 之前的非保护中间步骤（保护 `system`、实质任务输入、`compact-checkpoint`、最新指令与最新环境快照）；
//   4) 对仍超预算的本轮区间（`>= latestIndex`）：先将超大最新 `runtime-context` 头尾节选至软上限（>=48KB），再压缩本轮较早
//      已结算 `assistant` 的 `reasoning`/大参数，随后按 `assistant + 配对 tool` 成对丢弃本轮最旧已结算步骤（插入专用本轮省略说明，
//      保护最后一步活跃批次与紧邻近期上下文），并对 >24KB 的超大当前请求原消息做头尾节选；
//   5) 仍超预算时对 `latestIndex` 之前的受保护消息先头尾节选再兜底省略；
//   6) 最终硬上限安全网：按当前最大非 `system` 消息优先折半/精确头尾节选（覆盖 140KB 末步工具输出、多路并行大工具回包等），
//      极端小预算下再按优先级丢弃非核心块或节选超大 `system`，确保任何输入下 `finalBytes <= budget` 且不破坏末步工具配对；
// - `buildDeltaPrompt` 与 `buildCompactionDeltaPrompt` 同步接入 150KB 字节预算保护（热增量先静默去重同批旧快照/指令/时间块，不插冷重放提示）；
// - `isCompactionMidTurnContinuation` 放行压缩后已闭合 `assistant` 之后紧跟 `orchestrator-handoff` / `ptc-mode` / 非空 `developer`
//   步骤引导的中途续接，严格保留压缩后已完成空闲态返回 `undefined` 的负例边界。
// 验证：`.local/replay-budget-regression.mjs` 覆盖上述全部 5 类复现场景与既有负例边界，`npm run check` 通过（纯 TS/Node ESM，Windows/macOS 通用）。
function excerptMessageTextBlocksToMaxBytes(
  message: RequestMessage,
  targetMaxBytes: number,
  marker: string,
): RequestMessage | undefined {
  if (targetMaxBytes < MIN_EXCERPT_ENCODED_BYTES) return undefined
  const textBlocks: Extract<DshContentBlock, { type: 'text' }>[] = []
  const nonTextBlocks: DshContentBlock[] = []
  for (const block of message.content) {
    if (block.type === 'text') textBlocks.push(block)
    else nonTextBlocks.push(block)
  }
  if (textBlocks.length === 0) return undefined

  const shellCandidate = {
    ...message,
    content: [...nonTextBlocks, { type: 'text', text: marker }],
  } as RequestMessage
  const shellBytes = encodedMessageTextBytes(shellCandidate)
  let avail = targetMaxBytes - shellBytes
  if (avail < 256) return undefined

  const fullText = textBlocks.map((block) => block.text).join('\n\n')
  const cps = Array.from(fullText)

  for (let attempt = 0; attempt < 10 && avail >= 128; attempt += 1) {
    const headBudget = Math.floor(avail * 0.6)
    const tailBudget = avail - headBudget
    const head = sliceHeadCodePointsByUtf8(cps, headBudget)
    const tail = sliceTailCodePointsByUtf8(cps, tailBudget, head.endIndex)
    const candidate = {
      ...message,
      content: [...nonTextBlocks, { type: 'text', text: `${head.text}${marker}${tail}` }],
    } as RequestMessage
    const encodedSize = encodedMessageTextBytes(candidate)
    if (encodedSize <= targetMaxBytes) return candidate
    const overshoot = encodedSize - targetMaxBytes
    avail -= Math.max(overshoot + 64, Math.ceil(avail * 0.12))
  }
  return undefined
}

function compactAssistantMessage(
  message: RequestMessage,
  maxArgBytes = 320,
  maxTextBlockBytes?: number,
): RequestMessage {
  if (message.role !== 'assistant') return message
  const nextContent: DshContentBlock[] = []
  for (const block of message.content) {
    if (block.type === 'reasoning') continue
    if (block.type === 'tool-call') {
      const argBytes = utf8Bytes(block.arguments)
      if (argBytes > maxArgBytes) {
        const previewBudget = Math.max(48, maxArgBytes - 96)
        const truncatedArgs = JSON.stringify({
          _dshBudgetElidedArgsBytes: argBytes,
          preview: clampUtf8Text(block.arguments, previewBudget),
        })
        nextContent.push({ ...block, arguments: truncatedArgs })
      } else {
        nextContent.push(block)
      }
      continue
    }
    if (block.type === 'text' && maxTextBlockBytes !== undefined && utf8Bytes(block.text) > maxTextBlockBytes) {
      nextContent.push({
        ...block,
        text: excerptPlainTextByUtf8(block.text, maxTextBlockBytes, GENERIC_EXCERPT_MARKER),
      })
      continue
    }
    nextContent.push(block)
  }
  if (nextContent.length === 0) {
    nextContent.push({ type: 'text', text: '[DSH 冷重放字节预算：已省略较早步骤的内部推理文本]' })
  }
  return { ...message, content: nextContent } as RequestMessage
}

/**
 * 在字节预算内挑选要重放的消息（严格保证 `finalBytes <= budget`，防止 `agy acp` ~178KB 尾部截断丢失 `<dsh-current-request>`）：
 * 1. 优先省略已被后续同类块替换的旧运行环境快照、旧 `agent-instructions` 与旧 `time-context`；
 * 2. 将当前请求之前及本轮较早批次的工具结果替换为防重放省略标记；
 * 3. 省略当前请求之前的非保护中间步骤（保留 `system`、实质任务输入、`compact-checkpoint`、最新指令与最新环境快照）；
 * 4. 压缩本轮区间（`>= latestIndex`）超预算中间负载：头尾节选超大最新 `runtime-context`、剥离较早步骤 `assistant` 的
 *    `reasoning`/超大工具参数、成对省略本轮最旧已结算 `assistant + tool` 步骤（保护最新活跃批次），并节选超大当前请求原消息；
 * 5. 仍超出则对当前请求之前的受保护消息先头尾节选、再按最旧回退省略；
 * 6. 最终硬上限安全网：按当前最大非 `system` 消息优先头尾节选（含超大末步工具输出），极端超限下兜底收敛至 `<= budget`。
 */
export function fitMessagesToBudget(
  messages: readonly RequestMessage[],
  fixedBytes: number,
  budget: number,
): { messages: RequestMessage[]; report: FullPromptBudgetReport } {
  const sizes = messages.map((message) => encodedMessageTextBytes(message))
  const originalBytes = fixedBytes + sizes.reduce((sum, size) => sum + size, 0)
  const report: FullPromptBudgetReport = { originalBytes, finalBytes: originalBytes, elidedToolResults: 0, droppedMessages: 0 }
  if (!Number.isFinite(budget) || originalBytes <= budget) return { messages: [...messages], report }

  const latestTaskIdx = messages.findLastIndex(isUserTaskInput)
  const latestCompactionIdx = messages.findLastIndex(isCompactionSummary)
  const wakeupStart = findPostAssistantWakeupStart(messages)
  const finalAssistantIndex = messages.findLastIndex((message) => message.role === 'assistant')
  let latestIndex = -1
  if (wakeupStart >= 0) {
    latestIndex = wakeupStart
  } else if (latestCompactionIdx >= 0 && latestCompactionIdx > latestTaskIdx && isCompactionMidTurnContinuation(messages)) {
    latestIndex = latestCompactionIdx
  } else if (latestTaskIdx >= 0) {
    latestIndex = latestTaskIdx
  } else {
    // 会话无显式直接用户请求（例如仅含子智能体/宿主事件驱动的消息）时，回退锚定到最后一条 user 或 assistant，
    // 绝不令 latestIndex = messages.length 导致整段对话被清空。
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const role = messages[index]?.role
      if (role === 'user' || role === 'assistant') {
        latestIndex = index
        break
      }
    }
    if (latestIndex < 0) latestIndex = 0
    // 宿主通知可能穿插在最新工具批次中；回退锚定不能切开该批次。
    if (finalAssistantIndex >= 0 && finalAssistantIndex < latestIndex
      && messages.slice(finalAssistantIndex + 1).some((message) => message.role === 'tool')) {
      latestIndex = finalAssistantIndex
    }
  }
  const working: (RequestMessage | undefined)[] = [...messages]
  const workingSizes = [...sizes]
  let total = originalBytes
  let droppedBefore = 0
  let droppedMidTurn = 0

  const drop = (index: number): void => {
    if (working[index] === undefined) return
    total -= workingSizes[index] ?? 0
    working[index] = undefined
    workingSizes[index] = 0
    if (index < latestIndex) droppedBefore += 1
    else droppedMidTurn += 1
  }
  const replace = (index: number, candidate: RequestMessage): boolean => {
    if (working[index] === undefined) return false
    const curSize = workingSizes[index] ?? 0
    const nextSize = encodedMessageTextBytes(candidate)
    if (nextSize >= curSize) return false
    total -= curSize - nextSize
    working[index] = candidate
    workingSizes[index] = nextSize
    return true
  }
  const markerBytes = (): number => (
    (droppedBefore > 0 ? encodedMessageTextBytes(droppedMarker(droppedBefore)) : 0)
    + (droppedMidTurn > 0 ? encodedMessageTextBytes(midTurnDroppedMarker(droppedMidTurn)) : 0)
  )
  const neededBytes = (): number => total + markerBytes() - budget
  const overBudget = (): boolean => neededBytes() > 0

  const lastAssistant = Math.max(latestIndex, finalAssistantIndex)

  // Stage 1: 全区间省略被后续同类块取代的旧环境快照、旧基线指令块（保留 baseline:false 子目录增量）与旧时间采样。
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
  if (primaryInstructionsIndex >= 0) {
    protectedInstructionIndices.add(primaryInstructionsIndex)
    const lastSeenByPayload = new Map<string, number>()
    for (let i = primaryInstructionsIndex + 1; i < working.length; i += 1) {
      const msg = working[i]
      if (msg && isAgentInstructions(msg)) lastSeenByPayload.set(encodeMessage(msg), i)
    }
    for (let i = primaryInstructionsIndex + 1; i < working.length; i += 1) {
      const msg = working[i]
      if (!msg || !isAgentInstructions(msg)) continue
      const latestDup = lastSeenByPayload.get(encodeMessage(msg))
      if (latestDup !== undefined && latestDup > i && overBudget()) drop(i)
      else protectedInstructionIndices.add(i)
    }
  }

  const newestTimeContext = messages.findLastIndex(isTimeContext)
  for (let i = 0; i < newestTimeContext && overBudget(); i += 1) {
    const message = working[i]
    if (message && isTimeContext(message)) drop(i)
  }

  // Stage 2: 将当前请求之前与本轮较早步骤的工具结果替换为只读防重放省略标记。
  const elide = (index: number): void => {
    const message = working[index]
    if (!message || message.role !== 'tool') return
    const replaced = elidedToolMessage(message, sizes[index] ?? workingSizes[index] ?? 0)
    if (replace(index, replaced)) {
      report.elidedToolResults += 1
    }
  }

  for (let index = 0; index < latestIndex && overBudget(); index += 1) elide(index)
  for (let index = latestIndex + 1; index < lastAssistant && overBudget(); index += 1) elide(index)

  // Stage 3: 原子化省略 latestIndex 之前的非保护中间消息（assistant 与其配对 tool 一同省略，不留孤立 tool）。
  if (overBudget() && latestIndex > 0) {
    const preToolsByCallId = new Map<string, number[]>()
    for (let index = 0; index < latestIndex; index += 1) {
      const candidate = working[index]
      if (candidate?.role === 'tool' && typeof candidate.toolCallId === 'string' && candidate.toolCallId !== '') {
        const list = preToolsByCallId.get(candidate.toolCallId)
        if (list) list.push(index)
        else preToolsByCallId.set(candidate.toolCallId, [index])
      }
    }
    const pairedPreTools = new Set<number>()
    for (let index = 0; index < latestIndex; index += 1) {
      const candidate = working[index]
      if (candidate?.role !== 'assistant') continue
      for (const block of candidate.content) {
        if (block.type === 'tool-call' && typeof block.id === 'string') {
          for (const toolIdx of preToolsByCallId.get(block.id) ?? []) pairedPreTools.add(toolIdx)
        }
      }
    }
    for (let index = 0; index < latestIndex && overBudget(); index += 1) {
      const message = working[index]
      if (
        !message
        || message.role === 'system'
        || isSubstantiveTaskInput(message)
        || isCompactionSummary(message)
        || protectedInstructionIndices.has(index)
        || index === newestSnapshot
      ) continue
      if (message.role === 'tool' && pairedPreTools.has(index)) continue
      if (message.role === 'assistant') {
        const linked: number[] = []
        for (const block of message.content) {
          if (block.type === 'tool-call' && typeof block.id === 'string') {
            for (const toolIdx of preToolsByCallId.get(block.id) ?? []) linked.push(toolIdx)
          }
        }
        drop(index)
        for (const toolIdx of linked) drop(toolIdx)
        continue
      }
      drop(index)
    }
  }

  // Stage 4a: 若最新 runtime-context 快照超大（如 ~138KB），先做 60%/40% 头尾节选至软上限（>=48KB），保留首部工作目录与尾部通信规则。
  if (overBudget() && newestSnapshot >= 0 && working[newestSnapshot]) {
    const curSize = workingSizes[newestSnapshot] ?? 0
    if (curSize > RUNTIME_SNAPSHOT_SOFT_CAP_BYTES) {
      const target = Math.max(RUNTIME_SNAPSHOT_SOFT_CAP_BYTES, curSize - neededBytes())
      const excerpted = excerptMessageTextBlocksToMaxBytes(working[newestSnapshot]!, target, GENERIC_EXCERPT_MARKER)
      if (excerpted) replace(newestSnapshot, excerpted)
    }
  }

  // Stage 4b: 压缩本轮较早步骤（latestIndex < index < finalAssistantIndex）已结算 assistant 的 reasoning 与超大工具参数；
  // 优先保留紧邻最后一步的前一步（finalAssistantIndex - 1）原貌，仅当仍超预算时再一并压缩。
  if (overBudget() && finalAssistantIndex > latestIndex + 1) {
    for (let index = latestIndex + 1; index < finalAssistantIndex - 1 && overBudget(); index += 1) {
      const message = working[index]
      if (message?.role === 'assistant') {
        replace(index, compactAssistantMessage(message, 320, 1_600))
      }
    }
    if (overBudget()) {
      const prevAssistant = working[finalAssistantIndex - 1]
      if (prevAssistant?.role === 'assistant') {
        replace(finalAssistantIndex - 1, compactAssistantMessage(prevAssistant, 640, 2_400))
      }
    }
  }

  // Stage 4c: 仍超预算（如 200+ 步长回合）时，从本轮最旧步骤起将已结算的 assistant 与其配对 tool 结果成对省略，绝不留下孤立 tool 结果。
  if (overBudget() && finalAssistantIndex > latestIndex + 1) {
    const midTurnToolsByCallId = new Map<string, number[]>()
    for (let index = latestIndex + 1; index < finalAssistantIndex; index += 1) {
      const candidate = working[index]
      if (candidate?.role === 'tool' && typeof candidate.toolCallId === 'string' && candidate.toolCallId !== '') {
        const list = midTurnToolsByCallId.get(candidate.toolCallId)
        if (list) list.push(index)
        else midTurnToolsByCallId.set(candidate.toolCallId, [index])
      }
    }
    const pairedToolIndices = new Set<number>()
    for (let index = latestIndex + 1; index < finalAssistantIndex; index += 1) {
      const candidate = working[index]
      if (candidate?.role !== 'assistant') continue
      for (const block of candidate.content) {
        if (block.type === 'tool-call' && typeof block.id === 'string') {
          for (const toolIdx of midTurnToolsByCallId.get(block.id) ?? []) {
            pairedToolIndices.add(toolIdx)
          }
        }
      }
    }

    for (let index = latestIndex + 1; index < finalAssistantIndex && overBudget(); index += 1) {
      const message = working[index]
      if (!message) continue
      if (
        message.role === 'system'
        || index === newestSnapshot
        || protectedInstructionIndices.has(index)
        || isCompactionSummary(message)
        || isSubstantiveTaskInput(message)
      ) continue
      if (message.role === 'tool' && pairedToolIndices.has(index)) continue
      if (message.role === 'assistant') {
        const linkedTools: number[] = []
        for (const block of message.content) {
          if (block.type === 'tool-call' && typeof block.id === 'string') {
            for (const toolIdx of midTurnToolsByCallId.get(block.id) ?? []) {
              linkedTools.push(toolIdx)
            }
          }
        }
        drop(index)
        for (const toolIdx of linkedTools) drop(toolIdx)
        continue
      }
      drop(index)
    }
  }

  // Stage 4d: 若当前请求消息自身超大（如用户单条粘贴 110KB 日志），在误伤前序轮次用户需求/压缩摘要前先将其头尾节选至软上限（>=24KB）。
  if (overBudget() && working[latestIndex] && working[latestIndex]!.role !== 'system') {
    const curSize = workingSizes[latestIndex] ?? 0
    if (curSize > LATEST_REQUEST_SOFT_CAP_BYTES) {
      const target = Math.max(LATEST_REQUEST_SOFT_CAP_BYTES, curSize - neededBytes())
      const excerpted = excerptMessageTextBlocksToMaxBytes(working[latestIndex]!, target, SUMMARY_EXCERPT_MARKER)
      if (excerpted) replace(latestIndex, excerpted)
    }
  }

  // Stage 5: 对 latestIndex 之前仍超预算的受保护消息优先做头尾节选；压缩摘要/最新指令/最新快照至少保留可读节选，留待 Stage 6 公平收敛。
  for (let index = 0; index < latestIndex && overBudget(); index += 1) {
    const message = working[index]
    if (!message || message.role === 'system') continue
    const curSize = workingSizes[index] ?? 0
    const highPriorityAnchor = isCompactionSummary(message) || protectedInstructionIndices.has(index) || index === newestSnapshot
    const rawTarget = curSize - neededBytes()
    const target = highPriorityAnchor && rawTarget < MIN_EXCERPT_ENCODED_BYTES
      ? Math.min(curSize - 1, Math.max(MIN_EXCERPT_ENCODED_BYTES, 8_192))
      : rawTarget
    const marker = isCompactionSummary(message) || isSubstantiveTaskInput(message)
      ? SUMMARY_EXCERPT_MARKER
      : GENERIC_EXCERPT_MARKER
    const excerpted = excerptMessageTextBlocksToMaxBytes(message, target, marker)
    if (excerpted && replace(index, excerpted)) continue
    if (!highPriorityAnchor) drop(index)
  }

  // Stage 6: 最终硬上限安全网（覆盖 140KB 末步工具回包、末步超大写入参数、多路并行大回包或极端小预算）。
  if (overBudget() && newestSnapshot >= 0 && working[newestSnapshot]) {
    const curSize = workingSizes[newestSnapshot] ?? 0
    if (curSize > RUNTIME_SNAPSHOT_MIN_CAP_BYTES) {
      const target = Math.max(RUNTIME_SNAPSHOT_MIN_CAP_BYTES, curSize - neededBytes())
      const excerpted = excerptMessageTextBlocksToMaxBytes(working[newestSnapshot]!, target, GENERIC_EXCERPT_MARKER)
      if (excerpted) replace(newestSnapshot, excerpted)
    }
  }

  if (overBudget() && finalAssistantIndex >= 0 && working[finalAssistantIndex]?.role === 'assistant') {
    const finalSettled = finalAssistantIndex < messages.length - 1
    replace(
      finalAssistantIndex,
      compactAssistantMessage(working[finalAssistantIndex]!, finalSettled ? 2_048 : 16_384, 8_192),
    )
  }

  const unshrinkable = new Set<number>()
  const maxShrinkPasses = working.length * 8 + 16
  for (let pass = 0; pass < maxShrinkPasses && overBudget(); pass += 1) {
    let largestIdx = -1
    let largestSize = MIN_EXCERPT_ENCODED_BYTES
    for (let index = 0; index < working.length; index += 1) {
      const candidate = working[index]
      if (!candidate || candidate.role === 'system' || unshrinkable.has(index)) continue
      const size = workingSizes[index] ?? 0
      if (size > largestSize) {
        largestSize = size
        largestIdx = index
      }
    }
    if (largestIdx < 0) break

    const targetMsg = working[largestIdx]!
    const curSize = workingSizes[largestIdx] ?? 0
    const targetBytes = Math.max(
      MIN_EXCERPT_ENCODED_BYTES,
      Math.max(Math.floor(curSize * 0.5), curSize - neededBytes()),
    )
    let shrunk = false
    if (targetMsg.role === 'assistant') {
      shrunk = replace(
        largestIdx,
        compactAssistantMessage(targetMsg, Math.max(160, Math.floor(targetBytes * 0.25)), Math.max(512, Math.floor(targetBytes * 0.6))),
      )
    } else {
      const marker = targetMsg.role === 'tool'
        ? TOOL_OUTPUT_EXCERPT_MARKER
        : (isCompactionSummary(targetMsg) || isSubstantiveTaskInput(targetMsg) ? SUMMARY_EXCERPT_MARKER : GENERIC_EXCERPT_MARKER)
      const excerpted = excerptMessageTextBlocksToMaxBytes(targetMsg, targetBytes, marker)
      if (excerpted) shrunk = replace(largestIdx, excerpted)
      if (!shrunk && targetMsg.role === 'tool' && targetBytes <= MIN_EXCERPT_ENCODED_BYTES + 512) {
        shrunk = replace(largestIdx, elidedToolMessage(targetMsg, sizes[largestIdx] ?? curSize))
        if (shrunk) report.elidedToolResults += 1
      }
    }
    if (!shrunk) unshrinkable.add(largestIdx)
  }

  // Stage 6c: 极端预算兜底（当所有可节选正文均已缩至最小但消息总数或超大 system 仍超预算时）。
  for (let index = 0; index < latestIndex && overBudget(); index += 1) {
    const message = working[index]
    if (message && message.role !== 'system') drop(index)
  }
  for (let index = latestIndex + 1; index < working.length && overBudget(); index += 1) {
    if (index === finalAssistantIndex) continue
    const message = working[index]
    if (!message || message.role === 'system' || message.role === 'tool') continue
    drop(index)
  }
  for (let index = 0; index < working.length && overBudget(); index += 1) {
    const message = working[index]
    if (!message || message.role !== 'system') continue
    const curSize = workingSizes[index] ?? 0
    const target = Math.max(MIN_EXCERPT_ENCODED_BYTES, curSize - neededBytes())
    const excerpted = excerptMessageTextBlocksToMaxBytes(message, target, GENERIC_EXCERPT_MARKER)
    if (excerpted) replace(index, excerpted)
  }

  total += markerBytes()

  const result: RequestMessage[] = []
  let beforeMarkerInserted = false
  let midTurnMarkerInserted = false
  for (let index = 0; index < working.length; index += 1) {
    const message = working[index]
    if (message === undefined) {
      if (index < latestIndex) {
        if (!beforeMarkerInserted && droppedBefore > 0) {
          result.push(droppedMarker(droppedBefore))
          beforeMarkerInserted = true
        }
      } else if (!midTurnMarkerInserted && droppedMidTurn > 0) {
        result.push(midTurnDroppedMarker(droppedMidTurn))
        midTurnMarkerInserted = true
      }
      continue
    }
    result.push(message)
  }
  report.droppedMessages = droppedBefore + droppedMidTurn
  report.finalBytes = total
  return { messages: result, report }
}

function isCompactionMidTurnContinuation(messages: readonly RequestMessage[]): boolean {
  const latestTaskIdx = messages.findLastIndex(isUserTaskInput)
  const checkpointIdx = messages.findLastIndex(isCompactionSummary)
  if (checkpointIdx < 0 || checkpointIdx <= latestTaskIdx) return false
  let lastTurnMessage: RequestMessage | undefined
  let lastTurnMessageIdx = -1
  const calledAfterCheckpoint = new Set<string>()
  const pendingAfterCheckpoint = new Set<string>()
  let toolCountAfterCheckpoint = 0
  for (let index = checkpointIdx + 1; index < messages.length; index += 1) {
    const candidate = messages[index]
    if (!candidate) continue
    if (candidate.role === 'assistant') {
      lastTurnMessage = candidate
      lastTurnMessageIdx = index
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
      lastTurnMessageIdx = index
      toolCountAfterCheckpoint += 1
      if (typeof candidate.toolCallId !== 'string' || !pendingAfterCheckpoint.delete(candidate.toolCallId)) {
        return false
      }
    }
  }
  if (pendingAfterCheckpoint.size > 0) return false
  if (lastTurnMessage === undefined) return toolCountAfterCheckpoint === 0
  if (lastTurnMessage.role === 'tool') return toolCountAfterCheckpoint > 0
  // 压缩后已有闭合 assistant 消息时，仅当其后明确出现编排器/PTC/developer 的步内续做指令才属于进行中回合；
  // 普通被动快照（runtime-context / time-context / agent-instructions）仍视为空闲已完成态并返回 false。
  for (let index = lastTurnMessageIdx + 1; index < messages.length; index += 1) {
    const trailing = messages[index]
    if (!trailing) continue
    const kind = messageSourceKind(trailing)
    if (trailing.role === 'user' && (kind === 'orchestrator-handoff' || kind === 'ptc-mode')) {
      return true
    }
    if (trailing.role === 'developer' && extractDeveloperStepHint(trailing) !== undefined) {
      return true
    }
  }
  return false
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
    fitted.report.finalBytes < fitted.report.originalBytes
    || fitted.report.elidedToolResults > 0
    || fitted.report.droppedMessages > 0
  ) {
    options.onBudget?.(fitted.report)
  }
  await appendMessageContent(content, fitted.messages, options)
  if (current) content.push(current)
  return content
}

export async function buildDeltaPrompt(
  messages: readonly RequestMessage[],
  options: FullPromptOptions,
): Promise<ContentBlock[]> {
  const budget = options.byteBudget ?? FULL_PROMPT_BYTE_BUDGET
  const originalBytes = messages.reduce((sum, message) => sum + encodedMessageTextBytes(message), 0)
  let toSend: readonly RequestMessage[] = messages
  if (Number.isFinite(budget) && originalBytes > budget) {
    const newestSnapshot = messages.findLastIndex(isRuntimeSnapshot)
    const newestBaseline = messages.findLastIndex(isBaselineAgentInstructions)
    const newestAnyInst = messages.findLastIndex(isAgentInstructions)
    const primaryInst = newestBaseline >= 0 ? newestBaseline : newestAnyInst
    const newestTimeContext = messages.findLastIndex(isTimeContext)
    let droppedSuperseded = 0
    const deduped = messages.filter((message, index) => {
      if (isRuntimeSnapshot(message) && index < newestSnapshot) {
        droppedSuperseded += 1
        return false
      }
      if (isAgentInstructions(message) && index < primaryInst) {
        droppedSuperseded += 1
        return false
      }
      if (isTimeContext(message) && index < newestTimeContext) {
        droppedSuperseded += 1
        return false
      }
      return true
    })
    const fitted = fitMessagesToBudget(deduped, 0, budget)
    toSend = fitted.messages
    const report: FullPromptBudgetReport = {
      originalBytes,
      finalBytes: fitted.report.finalBytes,
      elidedToolResults: fitted.report.elidedToolResults,
      droppedMessages: fitted.report.droppedMessages + droppedSuperseded,
    }
    if (report.finalBytes < report.originalBytes || report.elidedToolResults > 0 || report.droppedMessages > 0) {
      options.onBudget?.(report)
    }
  }
  const content: ContentBlock[] = []
  await appendMessageContent(content, toSend, options)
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

  const scopeBytes = content.reduce((sum, block) => sum + (block.type === 'text' ? utf8Bytes(block.text) : 0), 0)
  const deltaBatch = options.extraUndeliveredMessages && options.extraUndeliveredMessages.length > 0
    ? [...options.extraUndeliveredMessages, trailing]
    : [trailing]
  const fitted = fitMessagesToBudget(deltaBatch, scopeBytes, FULL_PROMPT_BYTE_BUDGET)
  await appendMessageContent(content, fitted.messages, options)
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
