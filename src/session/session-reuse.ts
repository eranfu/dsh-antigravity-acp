/**
 * 统一的会话复用与工具续轮指纹判定。
 *
 * v1.0 关键修复：
 * - `ContinuationState` 与 `SessionCoordinator` 共享同一个 `routeFingerprint`；
 * - 工具目录不参与任何路由或续轮指纹，彻底解决
 *   回合中途或跨轮动态注入工具（如 `bcdp_*`）导致会话或工具续轮中断的问题；
 * - `messages` 中 `role === 'system'` 的系统提示消息只锚定槽位角色，不锁死动态内容与
 *   消息 ID，彻底避免其他插件（如搜索/技能目录）刷新系统提示时中断正在执行的工具续轮
 *   或误触发长会话全量冷重放（进而撞上上游 429）。
 */
import { createHash } from 'node:crypto'
import type { ContentBlock, GenerateOptions as LlmGenerateOptions, RequestMessage } from '@deepseek-ai/dsh-llm'
import {
  isCompactionCheckpointMessage,
  isDirectUserRequest,
  isTurnDriverRequest,
  lastAssistantFromOtherProvider,
} from './transcript.js'

type GenerateOptions = LlmGenerateOptions<string>
export const ROUTE_FINGERPRINT_VERSION = 3

/** `@deepseek-ai/dsh-compaction-tool-result-pruner` 原地替换长工具结果中段时写入的固定标记。 */
export const DSH_TOOL_RESULT_PRUNE_MARKER = '\n\n[... tool result middle pruned ...]\n\n'

export function messageId(message: RequestMessage): string {
  const id = (message as { readonly id?: unknown }).id
  return typeof id === 'string' ? id : ''
}

export function messageSourceKind(message: RequestMessage): string | undefined {
  const source = (message as { readonly source?: { readonly kind?: unknown } }).source
  return source && typeof source.kind === 'string' ? source.kind : undefined
}

export function messageSourceForm(message: RequestMessage): string | undefined {
  const source = (message as { readonly source?: { readonly form?: unknown } }).source
  return typeof source?.form === 'string' && source.form.trim() !== '' ? source.form.trim() : undefined
}

const RETIRABLE_USER_CONTEXT_FORMS = new Set(['notice', 'snapshot'])

/**
 * 判断消息是否为允许被宿主/插件原地退休而不破坏热复用的注入上下文：
 * - 全部 `role === 'developer'` 注入消息（如 `dsh-mnemon` 快照 / 工具目录增量）；
 * - `role === 'user'` 且非真实用户或子智能体驱动请求（`!isTurnDriverRequest(message)`）、
 *   非压缩检查点（`compact-checkpoint` / `spine-checkpoint` / `spine-fold`）、且 `source.form` 明确声明为 `'notice'` / `'snapshot'`
 *   的瞬态上下文（如 `dsh-world` 自动联想与闹钟快照、宿主 `runtime-context` 等）。
 */
export function isRetirableInjectedMessage(message: RequestMessage): boolean {
  if (isCompactionCheckpointMessage(message)) return false
  if (message.role === 'developer') return true
  if (message.role !== 'user') return false
  if (isTurnDriverRequest(message)) return false
  const form = messageSourceForm(message)
  return form !== undefined && RETIRABLE_USER_CONTEXT_FORMS.has(form)
}

/**
 * [antigravity-acp team 2026-12-08 -06:00] 统一识别真实任务输入 vs 宿主注入上下文。
 *
 * 现象：跨会话转交（`source.kind === 'agent-message'`）发起的新会话在冷重放触发 150KB 预算时，
 * `latestUserRequest` 返回 `undefined`，导致缺少 `<dsh-current-request>` 且首条任务请求被整体裁掉；
 * 同时 `currentRequestHasToolActivity`、`incrementalMessages` 与 `ContinuationState.isHostContext`
 * 均硬编码为 `source === undefined || source.kind === 'user'`，漏掉跨会话转交、团队消息、定时任务、
 * 目标续轮、维护自动恢复、重试 RPC 与问答回复等真实任务输入。
 * 证据：核对本机 DSH `0.2.2-rc.5` 权威 `MessageSourceMap` 及全部 `createUserMessage` 生产方，
 * 以及来源会话冷重放丢题日志与本会话首轮复现现场。
 * 选择：采用「真实任务输入白名单 + 宿主上下文 `ContextFormed` 形态（`instructions / catalog / snapshot / notice / recall`）排除」
 * 的单一共享谓词，而非黑名单——确保 `agent-instructions / runtime-context / time-context / subagent-settled / tool-jobs`
 * 及未来新增宿主注入上下文默认保持排除，不破坏既有工具续轮（Issue #10）与预算裁剪。
 * 验证：临时回归用例覆盖 `agent-message` 首条请求冷重放与 150KB 预算、多步续轮、全部 DSH `source.kind` 分类、
 * `currentRequestHasToolActivity`、`incrementalMessages` 与 `ContinuationState` 路径，并运行仓库单元测试。
 */
const USER_TASK_INPUT_KINDS = new Set<string>([
  'user',
  'agent-message',
  'team-message',
  'schedule',
  'goal',
  'maintenance',
  'retry',
  'user-question-reply',
  // [antigravity-acp team 2026-12-09 -06:00] 上游 1.3.15 在 `latestUserRequest` 中把 `im` / `webhook`
  // 纳入直接触发来源（定时/外部触发冷重放时不再把上一轮旧命令塞进 `<dsh-current-request>`）。团队版以本谓词
  // 统一判定真实任务输入，整合时把这两类并入白名单，保留上游修复；宿主上下文形态仍按 HOST_CONTEXT_FORMS 排除。
  'im',
  'webhook',
  // [dsh-bundle-antigravity-acp 2026-12-14 -06:00] 现象：远程协作（`remote-hub-local-accept` /
  // `remote-hub-collaboration`）、宿主自动恢复（`session-auto-resume`）与 `human` 来源触发的回合在冷重放时
  // `isUserTaskInput` 返回 `false`，导致缺少 `<dsh-current-request>`（模型回复“只有之前对话的重放，没有新的指令”）
  // 或在额度拦截后恢复时误抛 `AGY_SESSION_UNRECOVERABLE`。证据：核对本机 DSH `0.2.2-rc.5` `app.asar` 与已装团队包全部
  // `createUserMessage` / `followup` / `steer` 生产方。为什么需要/选择：这四类均为开启新轮次的真实任务/中继输入（其中
  // `remote-hub-collaboration` 为 `form: 'relay'`，与 `agent-message` 对偶），并入 `USER_TASK_INPUT_KINDS`；
  // 步间/空闲两用的异步完成通知（`subagent-settled`、`tool-jobs` 等 `form: 'notice'`）由下方 `isActionableTurnWakeup`
  // 独立识别，避免在途工具等待期间破坏 `ContinuationState.isHostContext`。验证：临时回归套件覆盖四类来源与续轮边界。
  'human',
  'session-auto-resume',
  'remote-hub-local-accept',
  'remote-hub-collaboration',
])

const HOST_CONTEXT_FORMS = new Set<string>(['instructions', 'catalog', 'snapshot', 'notice', 'recall', 'context'])

// [dsh-bundle-antigravity-acp 2026-12-14 -06:00] 现象：工具目录变更注入（`tool-registry`）与
// `agent-message` 被动上下文形态（`form: 'context'`，区别于真实派工 `form: 'relay'`）若落入已闭合
// `assistant` 消息之后，会被误判为可唤醒新一轮的驱动事件或真实任务输入，进而伪造 `<dsh-current-request>`。
// 证据与触发条件：对照 `@deepseek-ai/dsh-llm` `MessageSourceMap` 全部 `form` 枚举与宿主 `createUserMessage`
// 生产方。为什么需要/选择：将 `context` 并入 `HOST_CONTEXT_FORMS` 与 `PASSIVE_CONTEXT_FORMS`，并将
// `tool-registry` 并入 `PASSIVE_CONTEXT_SOURCE_KINDS`，确保被动上下文绝不触发新一轮请求块，同时保留
// `form: 'relay'` 派工与 `form: 'notice'` 异步完成事件（`subagent-settled`、`tool-jobs`、`webhook` 等）的原语义。
// 验证：临时 `.local` 回归探针覆盖 `tool-registry`、`agent-message(context/relay)` 与异步唤醒集合。
const PASSIVE_CONTEXT_SOURCE_KINDS = new Set<string>([
  // [dsh-bundle-antigravity-acp 2026-12-21 -06:00] The V3-to-V4 source rewrite can preserve
  // just the producer kind. In a parked handoff a bare clock update then cancelled the
  // pending tool as if it were new work. Treat clock records as passive even without
  // snapshot metadata; the offline handoff probe checks legacy and current producers.
  'time-context',
  'compact-checkpoint',
  'compaction/summary',
  'orchestrator-handoff',
  'ptc-mode',
  'skill-invocation',
  'model-selection',
  'user-approval',
  'working-directory',
  'repeat-tool-reminder',
  'tool-registry',
])

const PASSIVE_CONTEXT_FORMS = new Set<string>(['instructions', 'catalog', 'snapshot', 'recall', 'context'])

/**
 * 判断一条 `role === 'user'` 消息是否为真实任务/轮次输入（而非宿主或插件注入的环境上下文/事件通知）。
 *
 * - 无 `source`（手造 `RequestUserInput`）视为真实输入；
 * - 携带 `ContextFormed` 上下文形态（`instructions / catalog / snapshot / notice / recall`）一律视为宿主上下文；
 * - 仅白名单内的真实任务来源（含 `form: 'relay'` 的 `agent-message` / `remote-hub-collaboration`）返回 `true`，未知来源默认保守归为宿主上下文。
 */
export function isUserTaskInput(message: RequestMessage): boolean {
  if (message.role !== 'user') return false
  const source = (message as { readonly source?: { readonly kind?: unknown; readonly form?: unknown } }).source
  if (source === undefined) return true
  if (typeof source.kind !== 'string') return false
  if (typeof source.form === 'string' && HOST_CONTEXT_FORMS.has(source.form)) return false
  return USER_TASK_INPUT_KINDS.has(source.kind)
}

/**
 * [dsh-bundle-antigravity-acp 2026-12-14 -06:00] 识别可在上一轮 `assistant` 已结束后独立唤醒新一轮执行的宿主事件/转向通知
 * （例如 `subagent-settled`、`tool-jobs`、`action-cards`、`plan-mode`、`tool-goal`、`cordis-host-runner`、`plugin:dsh-mobile` 等）。
 *
 * 现象：子代理或后台作业在主会话结束后完成并通过 `followup` / `steer` 唤醒新一轮时，因携带 `form: 'notice'` 不属于
 * `isUserTaskInput`，冷重放要么漏发 `<dsh-current-request>`（历史已压缩时回复“没有新的指令”），要么误指向上一轮已答完的旧提问，
 * 额度拦截后恢复也会被误拒为 `AGY_SESSION_UNRECOVERABLE`。为什么需要与选择：此类消息在工具执行步间属于需经
 * `<dsh-mid-turn-events>` 透传的宿主通知（不能并入 `isUserTaskInput` 打断工具续轮），但在已闭合 `assistant` 回合之后出现时则是
 * 新一轮的真实驱动事件；排除被动快照/目录/指令/摘要与步内工具上下文后精准识别。验证：临时回归覆盖唤醒回合与步间续轮两路。
 */
export function isActionableTurnWakeup(message: RequestMessage): boolean {
  if (message.role !== 'user' || isUserTaskInput(message)) return false
  const source = (message as { readonly source?: { readonly kind?: unknown; readonly form?: unknown } }).source
  if (!source || typeof source.kind !== 'string' || source.kind === '') return false
  if (PASSIVE_CONTEXT_SOURCE_KINDS.has(source.kind)) return false
  if (typeof source.form === 'string' && PASSIVE_CONTEXT_FORMS.has(source.form)) return false
  return true
}

export function messageValue(message: RequestMessage): unknown {
  return message.role === 'tool'
    ? {
        role: message.role,
        content: message.content,
        toolCallId: message.toolCallId,
        isError: message.isError === true,
      }
    : { role: message.role, content: message.content }
}

/** 键序无关的稳定 JSON 序列化。 */
export function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item
    return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)))
  })
}

export function reusableSessionKey(options: Pick<GenerateOptions, 'sessionId' | 'purpose'>): string | undefined {
  if (options.purpose !== undefined || !options.sessionId) return undefined
  return `${options.sessionId}::chat`
}

/**
 * 唯一路由指纹：只覆盖建会话后不可热改的维度（provider / model / effort / system）。
 * 工具目录刻意不参与。
 */
function requestedRoute(options: unknown): string | undefined {
  if (!options || typeof options !== 'object') return undefined
  const value = (options as Record<string, unknown>).antigravityRoute
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

export function ownedProvidersForOptions(options: Pick<GenerateOptions, 'provider'>): string | readonly string[] {
  const route = requestedRoute(options)
  return route && route !== options.provider ? [options.provider, route] : options.provider
}

export function routeFingerprint(
  options: Pick<GenerateOptions, 'provider' | 'model' | 'reasoningEffort' | 'system'>,
): string {
  return createHash('sha256')
    .update(
      stableJson({
        provider: requestedRoute(options) ?? options.provider,
        model: options.model,
        effort: options.reasoningEffort?.toString(),
        system: options.system ?? '',
      }),
    )
    .digest('hex')
}

/**
 * 去掉思考档位的路由指纹（provider / 模型 / system）。
 *
 * 思考档位是 ACP 的运行时 `config_option`，可在复用或 `session/resume` 时通过
 * `session/set_config_option` 原位切换，无需重开会话或全量重放历史。
 */
export function routeBaseFingerprint(options: Pick<GenerateOptions, 'provider' | 'model' | 'system'>): string {
  return createHash('sha256')
    .update(
      stableJson({
        provider: requestedRoute(options) ?? options.provider,
        model: options.model,
        system: options.system ?? '',
      }),
    )
    .digest('hex')
}

/**
 * 去掉模型与思考档位的路由指纹（仅覆盖 provider / system）。
 *
 * 模型与思考档位均为 ACP 的运行时 `config_option`，只要 provider 与 system 保持一致，
 * 切换模型或档位均可在原 ACP 会话上通过 `session/set_config_option` 原位续聊（免重放）；
 * 当 system 本身变化且历史合法时，协调器走 `reset-fresh` 保留历史重建 ACP 会话。
 */
export function routeSystemFingerprint(options: Pick<GenerateOptions, 'provider' | 'system'>): string {
  return createHash('sha256')
    .update(
      stableJson({
        provider: requestedRoute(options) ?? options.provider,
        system: options.system ?? '',
      }),
    )
    .digest('hex')
}

/** 仅用于诊断日志：汇总 `messages` 中所有 `role === 'system'` 消息的内容摘要。 */
export function toolsDigest(tools: GenerateOptions['tools'] | undefined): string {
  return createHash('sha256')
    .update(stableJson([...(tools ?? [])].sort((a, b) => a.name.localeCompare(b.name))))
    .digest('hex')
}

export function systemMessagesDigest(messages: readonly RequestMessage[]): string {
  return createHash('sha256')
    .update(stableJson(messages.filter((message) => message.role === 'system').map((message) => message.content)))
    .digest('hex')
}

/** 判断消息序列是否包含宿主 `/compact` 或 `dsh-live-compact` 产生的压缩检查点。 */
export function hasCompactionCheckpoint(messages: readonly RequestMessage[]): boolean {
  return messages.some((message) => isCompactionCheckpointMessage(message))
}

// [dsh-bundle-antigravity-acp 2026-12-14 -06:00] 现象：DSH `0.2.2-rc.5` 在长会话压力下自动执行阶段 1
// `dsh-compaction-tool-result-pruner`（将历史长 `tool/result` 中段原地替换为 `\n\n[... tool result middle pruned ...]\n\n`）
// 与 `dsh-compaction-image-offload`（原地标记 `offloaded: true`）；旧严格全文哈希对比把这类确定性原地缩减当成历史篡改，
// 步间直接 abort 在途 ACP 回合、跨轮丢弃存活映射并频繁退回 150KB 冷重放，把压缩后冷重放问题在大量长会话中反复放大。
// 证据：长会话回合边界连续 22 条原地 `tool/result` 裁剪事件、DSH `0.2.2-rc.5` `app.asar` 内
// `dsh-compaction-tool-result-pruner` / `dsh-compaction-image-offload` 源码核对及上游 `v2.0.2` (`7ce98ed`) 对照。
// 选择：吸收上游 `7ce98ed` 的确定性裁剪/卸载等价校验（内存态用 `sentMessages` 逐条校验头尾前后缀与单调 offload，
// 跨进程持久化用 `coreSkeletonHash` 配合真实裁剪/卸载痕迹门禁校验），严禁任何非确定性文本篡改绕过。
// 验证：临时回归套件覆盖步间续轮、内存/跨进程复用、无标记篡改拒绝及头尾篡改拒绝。
function stripImageOffloadedBlock(block: ContentBlock): unknown {
  if (block.type !== 'image') return block
  const record = block as unknown as Record<string, unknown>
  if (!('offloaded' in record)) return block
  const { offloaded: _ignored, ...rest } = record
  return rest
}

function stripImageOffloadedContent(content: readonly ContentBlock[]): unknown[] {
  return content.map(stripImageOffloadedBlock)
}

function contentBlockMatchesWithOffload(original: ContentBlock, candidate: ContentBlock): boolean {
  if (stableJson(original) === stableJson(candidate)) return true
  if (original.type !== 'image' || candidate.type !== 'image') return false
  const origOffloaded = (original as { readonly offloaded?: unknown }).offloaded === true
  const candOffloaded = (candidate as { readonly offloaded?: unknown }).offloaded === true
  if (!candOffloaded || origOffloaded) return false
  return stableJson(stripImageOffloadedBlock(original)) === stableJson(stripImageOffloadedBlock(candidate))
}

function hasPrunedToolText(content: readonly ContentBlock[]): boolean {
  return content.some((block) => block.type === 'text' && block.text.includes(DSH_TOOL_RESULT_PRUNE_MARKER))
}

function hasOffloadedImageBlock(content: readonly ContentBlock[]): boolean {
  return content.some(
    (block) => block.type === 'image' && (block as { readonly offloaded?: unknown }).offloaded === true,
  )
}

/**
 * 判断消息切片中是否实际出现过 DSH 宿主确定性原地缩减痕迹（工具结果中段裁剪或图片 offload）。
 * 用于约束跨进程重启后 `coreSkeletonHash` 校验仅对真实宿主缩减生效，防止普通内容篡改绕过。
 */
export function hasPrunedOrOffloadedMutation(messages: readonly RequestMessage[]): boolean {
  return messages.some(
    (message) =>
      (message.role === 'tool' && (hasPrunedToolText(message.content) || hasOffloadedImageBlock(message.content))) ||
      (message.role === 'user' && hasOffloadedImageBlock(message.content)),
  )
}

/**
 * 精确校验单条历史消息是否与已发送原消息等价，或仅经历了 DSH 宿主确定性原地缩减：
 * - `system`：仅锚定槽位角色（兼容热重载刷新系统提示）；
 * - `user`：同 ID 下允许 `image/offload` 单调给图片块置 `offloaded: true`，文本不得篡改；
 * - `tool`：同 ID、同 `toolCallId`、同 `isError` 下允许 `dsh-compaction-tool-result-pruner`
 *   将文本中段替换为标准标记（且头尾严格匹配原文本前后缀）以及 `image/offload` 置 `offloaded: true`；
 * - `assistant` / `developer`：必须严格全等。
 */
export function historyMessageMatches(original: RequestMessage, candidate: RequestMessage): boolean {
  if (original.role === 'system') return candidate.role === 'system'
  if (original.role !== candidate.role) return false
  if (messageId(original) !== messageId(candidate)) return false
  if (stableJson(messageValue(original)) === stableJson(messageValue(candidate))) return true

  if (original.role === 'user' && candidate.role === 'user') {
    if (original.content.length !== candidate.content.length) return false
    return original.content.every((block, index) => contentBlockMatchesWithOffload(block, candidate.content[index]!))
  }

  if (original.role === 'tool' && candidate.role === 'tool') {
    if (original.toolCallId !== candidate.toolCallId) return false
    if ((original.isError === true) !== (candidate.isError === true)) return false

    if (
      original.content.length === candidate.content.length &&
      original.content.every((block, index) => contentBlockMatchesWithOffload(block, candidate.content[index]!))
    ) {
      return true
    }

    const origNonText = original.content.filter((block) => block.type !== 'text')
    const candNonText = candidate.content.filter((block) => block.type !== 'text')
    if (origNonText.length !== candNonText.length) return false
    for (let index = 0; index < origNonText.length; index += 1) {
      if (!contentBlockMatchesWithOffload(origNonText[index]!, candNonText[index]!)) return false
    }

    const origText = original.content
      .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
      .map((block) => block.text)
      .join('')
    const candText = candidate.content
      .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
      .map((block) => block.text)
      .join('')
    if (candText.length >= origText.length) return false

    for (
      let markerIdx = candText.indexOf(DSH_TOOL_RESULT_PRUNE_MARKER);
      markerIdx >= 0;
      markerIdx = candText.indexOf(DSH_TOOL_RESULT_PRUNE_MARKER, markerIdx + 1)
    ) {
      const head = candText.slice(0, markerIdx)
      const tail = candText.slice(markerIdx + DSH_TOOL_RESULT_PRUNE_MARKER.length)
      if (head.length + tail.length < origText.length && origText.startsWith(head) && origText.endsWith(tail)) {
        return true
      }
    }
    return false
  }

  return false
}

export function messageFingerprint(message: RequestMessage): string {
  // DSH 在插件配置变动或热重载时会用 `surfaceOp: replace` 原地替换 `messages` 中的
  // `role === 'system'` 消息（换新 id 与微调段落）。此处仅锚定槽位角色，避免把宿主动态
  // 刷新系统提示误判为前缀改写/上下文压缩，从而触发破坏性的全量冷重放。
  if (message.role === 'system') return stableJson({ role: 'system' })
  return stableJson({ id: messageId(message), value: messageValue(message) })
}

/**
 * 耐宿主原地缩减的骨架指纹：
 * - `tool` 锚定 `id / role / toolCallId / isError`，对 `dsh-compaction-tool-result-pruner`
 *   中段裁剪与 `image/offload` 保持不变；
 * - `user` 仅剥离图片块上的 `offloaded` 标记，任何文本改写仍会令指纹失效；
 * - `system / assistant / developer` 与 `messageFingerprint` 完全一致。
 */
export function messageSkeletonFingerprint(message: RequestMessage): string {
  if (message.role === 'system') return stableJson({ role: 'system' })
  if (message.role === 'tool') {
    return stableJson({
      id: messageId(message),
      role: 'tool',
      toolCallId: message.toolCallId,
      isError: message.isError === true,
    })
  }
  if (message.role === 'user') {
    return stableJson({
      id: messageId(message),
      role: 'user',
      content: stripImageOffloadedContent(message.content),
    })
  }
  return messageFingerprint(message)
}

export function prefixHash(messages: readonly RequestMessage[], count: number = messages.length): string {
  const hash = createHash('sha256')
  for (const message of messages.slice(0, count)) hash.update(messageFingerprint(message)).update('\0')
  return hash.digest('hex')
}

export function prefixMatches(messages: readonly RequestMessage[], sentCount: number, sentHash: string): boolean {
  return (
    Number.isSafeInteger(sentCount) &&
    sentCount >= 0 &&
    sentCount <= messages.length &&
    prefixHash(messages, sentCount) === sentHash
  )
}

/** 提取排除 `role === 'developer'` 后的对话主干消息（`system / user / assistant / tool`）。 */
export function coreMessages(messages: readonly RequestMessage[]): RequestMessage[] {
  return messages.filter((message) => !isRetirableInjectedMessage(message))
}

/** 计算对话主干（排除 `role === 'developer'`）的前缀哈希。 */
export function corePrefixHash(messages: readonly RequestMessage[], count?: number): string {
  const core = coreMessages(messages)
  return prefixHash(core, count ?? core.length)
}

/** 计算对话主干的耐裁剪骨架前缀哈希（供跨进程 resume 识别工具结果裁剪与图片 offload）。 */
export function coreSkeletonPrefixHash(messages: readonly RequestMessage[], count?: number): string {
  const core = coreMessages(messages)
  const hash = createHash('sha256')
  for (const message of core.slice(0, count ?? core.length)) {
    hash.update(messageSkeletonFingerprint(message)).update('\0')
  }
  return hash.digest('hex')
}

/** 单条 `developer` 消息的稳定短指纹（128 bit hex），用于检测纯退休 vs 原地改写/中插。 */
export function developerDigest(message: RequestMessage): string {
  return createHash('sha256').update(messageFingerprint(message)).digest('hex').slice(0, 32)
}

/** 按顺序提取已发送消息序列中全部 `role === 'developer'` 消息的指纹。 */
export function developerMessageDigests(messages: readonly RequestMessage[]): string[] {
  const digests: string[] = []
  for (const message of messages) {
    if (isRetirableInjectedMessage(message)) digests.push(developerDigest(message))
  }
  return digests
}

function resolveCoreOffset(
  messages: readonly RequestMessage[],
  record: {
    readonly coreSentCount?: number
    readonly expectedHash?: string
    readonly sentDeveloperDigests?: readonly string[]
  },
  hashCore: (core: readonly RequestMessage[], count: number) => string,
): number | undefined {
  const { coreSentCount, expectedHash, sentDeveloperDigests } = record
  if (coreSentCount === undefined || !Number.isSafeInteger(coreSentCount) || coreSentCount < 0) return undefined
  if (expectedHash === undefined) return undefined

  const currentCore: RequestMessage[] = []
  const coreIndices: number[] = []
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!
    if (!isRetirableInjectedMessage(message)) {
      currentCore.push(message)
      coreIndices.push(index)
    }
  }
  if (currentCore.length < coreSentCount) return undefined
  if (hashCore(currentCore, coreSentCount) !== expectedHash) return undefined

  const lastCoreIdx = coreSentCount === 0 ? -1 : coreIndices[coreSentCount - 1]!
  const known = sentDeveloperDigests ?? []
  let knownCursor = 0

  // 校验历史主干区间 [0 .. lastCoreIdx] 内的 developer 消息必须是原已发序列的严格有序子序列
  for (let index = 0; index <= lastCoreIdx; index += 1) {
    const message = messages[index]!
    if (!isRetirableInjectedMessage(message)) continue
    const digest = developerDigest(message)
    const found = known.indexOf(digest, knownCursor)
    if (found < 0) return undefined
    knownCursor = found + 1
  }

  // 越过紧邻历史主干末尾、上轮已发送且尚未退休的 developer 消息
  let deltaStartIndex = lastCoreIdx + 1
  while (deltaStartIndex < messages.length) {
    const message = messages[deltaStartIndex]!
    if (!isRetirableInjectedMessage(message)) break
    const digest = developerDigest(message)
    const found = known.indexOf(digest, knownCursor)
    if (found < 0) break
    knownCursor = found + 1
    deltaStartIndex += 1
  }

  return deltaStartIndex
}

/**
 * 尝试在「宿主/插件批量退休历史 `developer` 注入消息（如 `dsh-mnemon` 快照退休）」后原位对齐游标。
 */
export function resolveDeveloperRetirementOffset(
  messages: readonly RequestMessage[],
  record: {
    readonly coreSentCount?: number
    readonly coreSentHash?: string
    readonly sentDeveloperDigests?: readonly string[]
  },
): number | undefined {
  return resolveCoreOffset(
    messages,
    {
      coreSentCount: record.coreSentCount,
      expectedHash: record.coreSentHash,
      sentDeveloperDigests: record.sentDeveloperDigests,
    },
    (core, count) => prefixHash(core, count),
  )
}

/**
 * 统一解析已发送历史前缀在当前 `messages` 中的对齐游标（兼容 `system` 刷新、`developer` 退休、
 * `dsh-compaction-tool-result-pruner` 中段裁剪与 `image/offload`）：
 * 1. 全量哈希完全命中 → 直接返回 `sentCount`；
 * 2. 内存记录持有 `sentMessages` → 双指针逐条 `historyMessageMatches` 精确校验；
 * 3. 无裁剪仅 `developer` 退休 → `resolveDeveloperRetirementOffset`；
 * 4. 跨进程持久化记录持有 `coreSkeletonHash` 且当前前缀存在真实裁剪/offload 痕迹 → 骨架哈希校验。
 */
export function resolveAlignedPrefixOffset(
  messages: readonly RequestMessage[],
  record: {
    readonly sentCount: number
    readonly sentHash: string
    readonly coreSentCount?: number
    readonly coreSentHash?: string
    readonly coreSkeletonHash?: string
    readonly sentDeveloperDigests?: readonly string[]
    readonly sentMessages?: readonly RequestMessage[]
  },
): { readonly offset: number; readonly adjusted: boolean } | undefined {
  if (prefixMatches(messages, record.sentCount, record.sentHash)) {
    return { offset: record.sentCount, adjusted: false }
  }

  if (record.sentMessages !== undefined) {
    let sentIdx = 0
    let msgIdx = 0
    while (sentIdx < record.sentMessages.length && msgIdx < messages.length) {
      const sentMsg = record.sentMessages[sentIdx]!
      const curMsg = messages[msgIdx]!
      if (historyMessageMatches(sentMsg, curMsg)) {
        sentIdx += 1
        msgIdx += 1
        continue
      }
      if (isRetirableInjectedMessage(sentMsg)) {
        sentIdx += 1
        continue
      }
      return undefined
    }
    while (sentIdx < record.sentMessages.length && isRetirableInjectedMessage(record.sentMessages[sentIdx]!)) {
      sentIdx += 1
    }
    if (sentIdx < record.sentMessages.length) return undefined
    return { offset: msgIdx, adjusted: msgIdx !== record.sentCount }
  }

  const exactRetired = resolveDeveloperRetirementOffset(messages, record)
  if (exactRetired !== undefined) {
    return { offset: exactRetired, adjusted: exactRetired !== record.sentCount }
  }

  if (record.coreSkeletonHash !== undefined) {
    const skeletonOffset = resolveCoreOffset(
      messages,
      {
        coreSentCount: record.coreSentCount,
        expectedHash: record.coreSkeletonHash,
        sentDeveloperDigests: record.sentDeveloperDigests,
      },
      (core, count) => coreSkeletonPrefixHash(core, count),
    )
    if (skeletonOffset !== undefined && hasPrunedOrOffloadedMutation(messages.slice(0, skeletonOffset))) {
      return { offset: skeletonOffset, adjusted: skeletonOffset !== record.sentCount }
    }
  }

  return undefined
}

/**
 * 校验 `prefix` 是否是内存已发送历史 `sentMessages` 的严格有序真前缀（允许 `system` 刷新、
 * `developer` 退休、工具结果中段裁剪与图片 offload）。
 * 用于阶段 2 压缩保留近期尾巴（截断点可落在多步工具回合中间的 `tool/result` 上）时精确验证归属。
 */
export function isVerifiedSentPrefix(
  prefix: readonly RequestMessage[],
  sentMessages: readonly RequestMessage[],
): boolean {
  if (prefix.length === 0) return false
  let prefIdx = 0
  let sentIdx = 0
  while (prefIdx < prefix.length && sentIdx < sentMessages.length) {
    const sentMsg = sentMessages[sentIdx]!
    const curMsg = prefix[prefIdx]!
    if (historyMessageMatches(sentMsg, curMsg)) {
      prefIdx += 1
      sentIdx += 1
      continue
    }
    if (isRetirableInjectedMessage(sentMsg)) {
      sentIdx += 1
      continue
    }
    return false
  }
  return prefIdx === prefix.length
}

/**
 * 兜底判断：当消息条数因宿主/插件退休历史注入而 `<= sentCount`（且无 `compact-checkpoint`）时，
 * 验证当前消息尾部是否保留了上一轮已交付的 `outputHash` 连续 assistant 输出，且其后存在合法的新增量输入。
 *
 * 用于区分「历史注入被批量退休 + 新一轮用户输入（应平滑 reset-fresh）」与
 * 「重复发送旧请求 / 历史被截断回退到早期轮次（仍应保持 unrecoverable）」。
 */
export function hasMatchingTailOutputWithNewInput(
  messages: readonly RequestMessage[],
  expectedOutputHash: string | undefined,
): boolean {
  if (expectedOutputHash === undefined || messages.length === 0) return false
  let tailStart = messages.length
  while (tailStart > 0 && messages[tailStart - 1]!.role !== 'assistant') {
    tailStart -= 1
  }
  // 尾部必须存在跟在最后一段 assistant 之后的新输入，且至少包含一段 assistant 输出
  if (tailStart === messages.length || tailStart === 0) return false

  let assistantStart = tailStart
  while (assistantStart > 0 && messages[assistantStart - 1]!.role === 'assistant') {
    assistantStart -= 1
  }
  const blocks: ContentBlock[] = []
  for (let index = assistantStart; index < tailStart; index += 1) {
    blocks.push(...messages[index]!.content)
  }
  if (outputHash(blocks) !== expectedOutputHash) return false

  const tail = messages.slice(tailStart)
  // [dsh-bundle-antigravity-acp 2026-12-08 -06:00] 现象：宿主在工具步骤后同时触发 compaction/prune 与历史注入退休，
  // 若消息总条数缩减至 <= sentCount 且无 compact-checkpoint，旧实现一刀切拒绝所有含 role=tool 的尾部，导致回落为
  // 「没有严格追加的新输入」而判死会话。选择：仅放行全部精确匹配该已校验 assistant 段 tool-call 的工具结果，
  // 孤立或未匹配的工具结果仍返回 false 保持 fail-closed。验证：临时回归覆盖 prune+缩减匹配工具结果与伪造 toolCallId。
  const emittedCallIds = emittedToolCallIds(messages.slice(assistantStart, tailStart))
  if (tail.some((message) => message.role === 'tool' && !emittedCallIds.has(String(message.toolCallId)))) return false
  return incrementalMessages(messages, tailStart).length > 0
}

/**
 * 兜底判断：当消息条数因宿主/插件退休历史注入而 `<= sentCount`（且无 `compact-checkpoint`）时，
 * 验证历史中仍保留上一轮已交付的 `outputHash` 连续 assistant 输出，且其后出现明确来自其它 provider
 * 的最新回复与新输入（含跨 provider 工具续轮回包）。
 *
 * 用于区分「历史注入缩减 + 跨 provider 切回（应平滑 reset-fresh）」与
 * 「重复发送旧前缀 / 截断回退到早期轮次（仍应保持 unrecoverable）」。
 */
export function hasForeignSwitchbackAfterOutput(
  messages: readonly RequestMessage[],
  expectedOutputHash: string | undefined,
  provider: string,
): boolean {
  if (expectedOutputHash === undefined || messages.length === 0) return false
  if (!lastAssistantFromOtherProvider(messages, provider)) return false

  let tailStart = messages.length
  while (tailStart > 0 && messages[tailStart - 1]!.role !== 'assistant') {
    tailStart -= 1
  }
  if (tailStart === messages.length || tailStart === 0) return false
  if (incrementalMessages(messages, tailStart).length === 0) return false

  let index = tailStart
  while (index > 0 && messages[index - 1]!.role === 'assistant') {
    index -= 1
  }
  while (index > 0) {
    while (index > 0 && messages[index - 1]!.role !== 'assistant') {
      index -= 1
    }
    if (index === 0) break
    const spanEnd = index
    while (index > 0 && messages[index - 1]!.role === 'assistant') {
      index -= 1
    }
    const blocks: ContentBlock[] = []
    for (let cursor = index; cursor < spanEnd; cursor += 1) {
      blocks.push(...messages[cursor]!.content)
    }
    if (outputHash(blocks) === expectedOutputHash) {
      return lastAssistantFromOtherProvider(messages.slice(spanEnd), provider)
    }
  }
  return false
}

export function outputHash(blocks: readonly ContentBlock[]): string {
  return createHash('sha256').update(stableJson(blocks)).digest('hex')
}

export function outputMatches(fresh: readonly RequestMessage[], expected: string | undefined): boolean {
  if (expected === undefined) return false
  const blocks: ContentBlock[] = []
  let inputSeen = false
  for (const message of fresh) {
    if (message.role === 'assistant') {
      if (inputSeen) return false
      blocks.push(...message.content)
    } else {
      inputSeen = true
    }
  }
  return outputHash(blocks) === expected
}

/**
 * 迟到结果只能配对本次已交付输出中的调用，不能从历史其它轮次搜索同名 ID。
 * 输出必须完整命中 outputHash；调用与结果 ID 均唯一、非空且集合相等。
 * system/developer 与宿主上下文通知不开启新轮次，真实 user 输入之后的结果则不属于本次工具续轮。
 */
export function hasMatchingLateToolResults(fresh: readonly RequestMessage[], expected: string | undefined): boolean {
  if (expected === undefined) return false
  const blocks: ContentBlock[] = []
  const callIds = new Set<string>()
  const remaining = new Set<string>()
  let resultsSeen = false
  let inputSeen = false
  for (const message of fresh) {
    if (isUserTaskInput(message)) inputSeen = true
    if (message.role === 'assistant') {
      if (inputSeen || resultsSeen) return false
      blocks.push(...message.content)
      for (const block of message.content) {
        if (block.type !== 'tool-call') continue
        if (typeof block.id !== 'string' || block.id.trim() === '' || callIds.has(block.id)) return false
        callIds.add(block.id)
        remaining.add(block.id)
      }
    } else if (message.role === 'tool') {
      if (inputSeen || !remaining.delete(message.toolCallId)) return false
      resultsSeen = true
    }
  }
  return callIds.size > 0 && remaining.size === 0 && outputHash(blocks) === expected
}

/**
 * 校验一段消息切片内的 `role === 'tool'` 结果是否均与同一用户回合内紧邻前序 `assistant` 步骤
 * 发出的唯一非空 `tool-call` 一一配对（无孤立 `tool`、无未知或重复 `toolCallId`、无未结算调用即跨步进入下一段 `assistant`）。
 */
function hasPairedToolStepsInSegment(
  segment: readonly RequestMessage[],
  options: { readonly requireAllSettled: boolean },
): boolean {
  const pendingCallIds = new Set<string>()
  let stepCallIds = new Set<string>()
  let acceptingAssistantCalls = false

  for (const message of segment) {
    if (isUserTaskInput(message)) {
      pendingCallIds.clear()
      stepCallIds = new Set<string>()
      acceptingAssistantCalls = false
      continue
    }
    if (message.role === 'assistant') {
      if (!acceptingAssistantCalls) {
        if (pendingCallIds.size > 0) return false
        stepCallIds = new Set<string>()
        acceptingAssistantCalls = true
      }
      for (const block of message.content) {
        if (block.type !== 'tool-call') continue
        if (typeof block.id !== 'string' || block.id.trim() === '' || stepCallIds.has(block.id)) {
          return false
        }
        stepCallIds.add(block.id)
        pendingCallIds.add(block.id)
      }
      continue
    }
    acceptingAssistantCalls = false
    if (message.role === 'tool') {
      const callId = typeof message.toolCallId === 'string' ? message.toolCallId : ''
      if (callId.trim() === '' || !pendingCallIds.delete(callId)) {
        return false
      }
    }
  }

  return !options.requireAllSettled || pendingCallIds.size === 0
}

const EMPTY_OUTPUT_HASH = outputHash([])

/**
 * [dsh-bundle-antigravity-acp 2026-12-14 -06:00] 识别 `record` 游标之后合法配对的跨回合 / 跨线路工具步骤。
 *
 * 现象：Orchestrator 会话上一轮在 Antigravity 正常收尾落盘（`inFlight=false, cancelled=false`），
 * 下一轮用户输入后编排器先切到另一线路执行多步 `assistant(tool-call) + tool(result)`，再切回 Antigravity 时，
 * `evaluateRecordContinuity` 对整个 `fresh` 一刀切要求 `hasMatchingLateToolResults`，因 `isUserTaskInput`
 * 之后存在跨线路工具步骤而直接抛 `AGY_SESSION_UNRECOVERABLE（新增工具结果未与上一轮已交付输出中的调用一一匹配）`；
 * 同理 `registerNew` 首步在途限额/瞬态失败（`inFlight=true, outputHash=outputHash([])`）后同回合切线执行工具再切回也会撞同一门禁。
 * 证据：多线路编排回合事件链（上一轮 Antigravity 正常收尾 -> 新一轮用户请求 -> 另一线路多步工具调用与回填 -> 切回 Antigravity 报错）
 * 及 `evaluateRecordContinuity` 常规分支与 `inFlight === true` 分支的 `hasMatchingLateToolResults` 门禁对照。
 * 为什么需要与方案选择：已结束或未建成的 ACP prompt 不能通过增量 `buildDeltaPrompt` 接收跨线路助手工具回合，必须走 `reset-fresh`
 * 冷重放保留完整历史；同时绝不能放宽对孤立或失配 `tool` 结果的拒绝边界。此处按首个 `isUserTaskInput` 切分 `fresh`：
 * 1) 含新任务输入时，输入前的 `record` 自身片段若含 `tool` 必须逐条命中该片段紧邻前序 `assistant` 调用（仅允许用户新回合终止尾步未跑完的剩余调用），
 *    输入起的后续片段必须在各自用户回合内严格满足 `assistant(tool-call) <-> tool(result)` 一一闭合且当前活跃回合零悬空调用；
 * 2) 无新任务输入时：若 `inFlight` 记录尚未产出任何助手输出（`allowMissingExpectedOutput` 且 `expectedOutputHash` 为空或 `EMPTY_OUTPUT_HASH`），
 *    要求 `fresh` 整体严格满足 `assistant(tool-call) <-> tool(result)` 一一闭合；否则首步必须先完整命中
 *    `hasMatchingLateToolResults(..., expectedOutputHash)` 锚定 `record` 自身已交付输出，其后跨线路步骤同样必须全部一一配对闭合。
 *    任何孤立、跨用户边界迟到、未知/重复 ID 或悬空未结算的 `tool` 仍返回 `false`。
 * 验证：临时 `.local` 回归探针覆盖跨线路工具切回、`inFlight` 同回合/跨回合切线恢复、额度拦截切线、同回合编排切回及 16 类孤立/失配 `unrecoverable` 边界，并运行 `npm run check`。
 */
export function hasPairedCrossTurnToolSteps(
  fresh: readonly RequestMessage[],
  expectedOutputHash: string | undefined,
  options?: { readonly allowMissingExpectedOutput?: boolean },
): boolean {
  const firstTaskInputIndex = fresh.findIndex((message) => isUserTaskInput(message))
  if (firstTaskInputIndex < 0) {
    if (
      options?.allowMissingExpectedOutput === true &&
      (expectedOutputHash === undefined || expectedOutputHash === EMPTY_OUTPUT_HASH)
    ) {
      return hasPairedToolStepsInSegment(fresh, { requireAllSettled: true })
    }
    if (expectedOutputHash === undefined) return false
    let resultsSeen = false
    let nextAssistantIndex = -1
    for (let index = 0; index < fresh.length; index += 1) {
      const message = fresh[index]!
      if (message.role === 'tool') {
        resultsSeen = true
        continue
      }
      if (message.role === 'assistant' && resultsSeen) {
        nextAssistantIndex = index
        break
      }
    }
    if (nextAssistantIndex <= 0) return false
    if (!hasMatchingLateToolResults(fresh.slice(0, nextAssistantIndex), expectedOutputHash)) {
      return false
    }
    return hasPairedToolStepsInSegment(fresh.slice(nextAssistantIndex), { requireAllSettled: true })
  }

  if (expectedOutputHash === undefined && options?.allowMissingExpectedOutput !== true) {
    return false
  }
  const beforeTaskInput = fresh.slice(0, firstTaskInputIndex)
  if (
    beforeTaskInput.some((message) => message.role === 'tool') &&
    !hasPairedToolStepsInSegment(beforeTaskInput, { requireAllSettled: false })
  ) {
    return false
  }
  return hasPairedToolStepsInSegment(fresh.slice(firstTaskInputIndex), { requireAllSettled: true })
}

export function looksLikeInterruptedTurn(fresh: readonly RequestMessage[], expected: string | undefined): boolean {
  if (expected === undefined) return false
  return fresh.some((message) => message.role === 'assistant')
}

/** 提取 `fresh` 中已交付 assistant 消息发出的全部 `tool-call` ID。 */
export function emittedToolCallIds(fresh: readonly RequestMessage[]): Set<string> {
  const ids = new Set<string>()
  for (const message of fresh) {
    if (message.role !== 'assistant') continue
    for (const block of message.content) {
      if (block.type === 'tool-call') ids.add(String(block.id))
    }
  }
  return ids
}

/**
 * [antigravity-acp team 2026-12-07 -06:00] 判定取消后的会话续接是否需要跳过 `tool` 结果。
 *
 * 现象：编排器在同一 Google 账号上把第 1 步交给规划模型、第 2 步切到执行模型时，第 1 步挂起的 MCP
 * 工具等待因路由指纹中的模型变化被 `PromptTurn.abort` 主动取消并置 `cancelled = true`；紧接着同一回合
 * 的第 2 步进入 `#runNewRound`，旧逻辑对所有 `cancelled === true` 一刀切 `skipToolResults: true`，
 * 把尚未送达 ACP 的工具结果全数滤空，直接报 `AGY_SESSION_UNRECOVERABLE（没有可发送的增量消息）`
 * （若同一步恰好夹带宿主注入消息，则会把工具结果静默吞掉只发注入消息）。
 * 证据：真机编排器回合事件与 `agy acp` 实测（`docs/claims.md` #48：`session/prompt` 在途挂起期间调用
 * `session/set_config_option` 虽返回新模型，但当前 `session/prompt` 仍按启动时模型计费执行；必须先
 * `session/cancel` 结束挂起回合，再原位切换模型并把待回喂的工具结果作为增量 `session/prompt` 发出）。
 * 选择：仅当 `cancelled === true` 且 `fresh` 中存在**无法匹配本记录刚发出的 `tool-call`** 的孤立工具结果时
 * 才跳过 `tool` 消息；若每条 `tool` 结果都精确对应本记录已校验的 `assistant` 工具调用（即该结果正是刚被取消
 * 的挂起调用的真实回包），则保留并随增量消息一并送达同一 ACP 会话。
 * 验证：临时回归用例覆盖「编排器半路切模型保留工具结果（有/无宿主注入）」「孤立取消工具结果仍跳过」及真机双模型续接。
 */
export function shouldSkipToolResultsForRecord(
  messages: readonly RequestMessage[],
  deltaStartIndex: number,
  cancelled: boolean | undefined,
  expectedOutputHash: string | undefined,
): boolean {
  if (cancelled !== true) return false
  const fresh = messages.slice(deltaStartIndex)
  return fresh.some((message) => message.role === 'tool') && !hasMatchingLateToolResults(fresh, expectedOutputHash)
}

export function incrementalMessages(
  messages: readonly RequestMessage[],
  sentCount: number,
  options?: { skipToolResults?: boolean },
): RequestMessage[] {
  const skipTools = options?.skipToolResults === true
  const seen = new Set<string>()
  for (const message of messages.slice(0, sentCount)) {
    const id = messageId(message)
    if (id !== '') seen.add(id)
  }
  const result: RequestMessage[] = []
  for (const [index, message] of messages.entries()) {
    if (index < sentCount) continue
    if (message.role === 'assistant') continue
    if (skipTools && message.role === 'tool') continue
    const id = messageId(message)
    if (id !== '' && seen.has(id)) continue
    if (id !== '') seen.add(id)
    result.push(message)
  }
  const latestUser = result.findLastIndex(isUserTaskInput)
  if (latestUser >= 0 && latestUser < result.length - 1) result.push(...result.splice(latestUser, 1))
  return result
}

/* ── 工具续轮完整性状态 ────────────────────────────────────────────── */

interface HistoryEntry {
  id: string
  role: RequestMessage['role']
  value: string
  message: RequestMessage
}

export class ContinuationState {
  /**
   * 使用去掉思考档位的路由基线指纹（provider / model / system）：
   * 首次冷启动 `catalog.json` 尚未落盘时，Step 1 期间并发的标题生成或 `session/new`
   * 可能学到上游默认 `thought_level`（例如从 `medium` 更新为 `high`），导致 Step 2 传入的
   * `reasoningEffort` 与 Step 1 不同。思考档位属于可热切旋钮，绝不应因此强杀正在等工具
   * 回包的在途 ACP 回合（否则必然报 `AGY_SESSION_UNRECOVERABLE`）；新的档位将在下一轮
   * 复用时经 `session/set_config_option` 原位生效。
   */
  readonly #routeBase: string
  readonly #history: HistoryEntry[]
  readonly #knownIds: Set<string>
  readonly #emitted: ContentBlock[] = []

  constructor(options: GenerateOptions) {
    this.#routeBase = routeBaseFingerprint(options)
    this.#history = options.messages.map((message) => ({
      id: messageId(message),
      role: message.role,
      value: stableJson(messageValue(message)),
      message,
    }))
    this.#knownIds = new Set(this.#history.map((entry) => entry.id).filter((id) => id !== ''))
  }

  emitted(block: ContentBlock): void {
    this.#emitted.push(structuredClone(block))
  }

  isHostContext(message: RequestMessage): boolean {
    if (message.role === 'system' || message.role === 'developer') return !this.#knownIds.has(messageId(message))
    if (message.role !== 'user') return false
    // 真实任务输入不得作为步间宿主通知透传（含团队转交以及 schedule/im/webhook）。
    if (isUserTaskInput(message)) return false
    return !this.#knownIds.has(messageId(message))
  }

  trimTrailingHostContext(messages: readonly RequestMessage[]): readonly RequestMessage[] {
    let end = messages.length
    while (end > 0 && this.isHostContext(messages[end - 1]!)) end -= 1
    return end === messages.length ? messages : messages.slice(0, end)
  }

  /**
   * 从消息尾部提取当前批次全部 `role === 'tool'` 结果，跨越其中穿插及尾随的新到达宿主上下文通知。
   * 遇到任何真实用户输入或非宿主通知消息即停止，保证不跨越回合边界。
   */
  extractTrailingToolBatch(messages: readonly RequestMessage[]): {
    readonly toolResults: RequestMessage[]
    readonly tailStartIndex: number
    readonly tailHostMessages: RequestMessage[]
  } {
    const toolResults: RequestMessage[] = []
    let firstToolIndex = -1
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]
      if (!message) break
      if (message.role === 'tool') {
        toolResults.unshift(message)
        firstToolIndex = index
        continue
      }
      if (this.isHostContext(message)) continue
      break
    }
    if (firstToolIndex < 0) {
      return { toolResults: [], tailStartIndex: messages.length, tailHostMessages: [] }
    }
    const tailHostMessages: RequestMessage[] = []
    for (let index = firstToolIndex; index < messages.length; index += 1) {
      const message = messages[index]
      if (message && message.role !== 'tool') tailHostMessages.push(message)
    }
    return { toolResults, tailStartIndex: firstToolIndex, tailHostMessages }
  }

  /**
   * 校验当前请求是否严格延续本回合，并在匹配时同时提取所有步间新到达、尚未发给 ACP 的宿主消息
   * （同时覆盖 `assistant` 与 `tool` 之间夹带、并行 `tool` 结果间穿插以及 `tool` 结果尾部追加的宿主事件与上下文通知）。
   */
  #matchContinuation(
    options: GenerateOptions,
    resultCount: number,
  ): { readonly hostMessages: RequestMessage[] } | undefined {
    if (routeBaseFingerprint(options) !== this.#routeBase) return undefined
    const batch = this.extractTrailingToolBatch(options.messages)
    if (resultCount <= 0 || batch.toolResults.length !== resultCount) return undefined
    const prefix = options.messages.slice(0, batch.tailStartIndex)

    // 双指针校验前缀：允许宿主在工具等待期间原地刷新 `role === 'system'`、
    // 退休（置空消失）已发送的历史 `role === 'developer'` 注入消息、对历史 `tool/result` 做标准中段裁剪
    // 以及对历史图片做 `image/offload`；任何非确定性篡改、缺失或历史中间新插内容仍严格拒绝。
    let histIdx = 0
    let prefIdx = 0
    while (histIdx < this.#history.length && prefIdx < prefix.length) {
      const entry = this.#history[histIdx]!
      const message = prefix[prefIdx]!
      const matched =
        (entry.role === 'system' && message.role === 'system') ||
        (messageId(message) === entry.id && stableJson(messageValue(message)) === entry.value) ||
        historyMessageMatches(entry.message, message)
      if (matched) {
        histIdx += 1
        prefIdx += 1
        continue
      }
      if (entry.role === 'developer') {
        histIdx += 1
        continue
      }
      return undefined
    }
    while (histIdx < this.#history.length && this.#history[histIdx]!.role === 'developer') {
      histIdx += 1
    }
    if (histIdx < this.#history.length) return undefined

    const betweenHost: RequestMessage[] = []
    const appended: RequestMessage[] = []
    for (const message of prefix.slice(prefIdx)) {
      if (this.isHostContext(message)) betweenHost.push(message)
      else appended.push(message)
    }
    if (appended.some((message) => message.role !== 'assistant')) return undefined
    if (stableJson(appended.flatMap((message) => [...message.content])) !== stableJson(this.#emitted)) {
      return undefined
    }

    const hostMessages: RequestMessage[] = []
    const seen = new Set<string>()
    for (const message of [...betweenHost, ...batch.tailHostMessages]) {
      const id = messageId(message)
      if (id !== '' && seen.has(id)) continue
      if (id !== '') seen.add(id)
      hostMessages.push(message)
    }
    return { hostMessages }
  }

  accepts(options: GenerateOptions, resultCount: number): boolean {
    return this.#matchContinuation(options, resultCount) !== undefined
  }

  /**
   * 校验续轮并返回本步新到达、需随 MCP 工具回包透传的宿主消息（必须在 `rotateContinuation` 之前调用）。
   */
  collectMidTurnHostMessages(options: GenerateOptions, resultCount: number): RequestMessage[] {
    return this.#matchContinuation(options, resultCount)?.hostMessages ?? []
  }
}

/** 持有续轮账本的宿主（adapter 里是 `ActiveConversation`）。 */
export interface ContinuationHost {
  continuation: ContinuationState
}

/**
 * 续轮被接受后立刻换一本新账本，返回新账本。
 *
 * `ContinuationState` 的语义是「**一次** prompt 的历史 + 这次 prompt 产出的块」：
 * `#history` 在构造时冻结，`#emitted` 只增不减。一个 ACP 会话里 agent 可以连着
 * 发起多段工具调用（每段都是同一 prompt 的续轮），若不换账本：
 * - `#history` 停在最早那次请求上；
 * - `#emitted` 把第 2、3… 段的输出全部累加。
 *
 * 于是从第二段工具调用起 `accepts()` 恒为假，adapter 会误判「输入已偏离当前
 * 工具续轮」而 abort 整个回合；abort 又把会话标成 `cancelled`，下一轮
 * `evaluateRecordContinuity` 只在尾部看到未投递的工具结果与旧 assistant 输出，
 * 直接报 `AGY_SESSION_UNRECOVERABLE（没有可发送的增量消息）`，对话报废。
 *
 * 因此「接受续轮」与「换账本」必须是同一个原子动作，见
 * `AntigravityAcpAdapter.#streamSerialized`。
 */
export function rotateContinuation(host: ContinuationHost, options: GenerateOptions): ContinuationState {
  const next = new ContinuationState(options)
  host.continuation = next
  return next
}
