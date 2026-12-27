/**
 * 单一权威的 ACP 会话协调器：统一内存句柄与持久化映射的复用/恢复决策。
 *
 * 彻底消除旧版 `#findReusableSession` 与 `#resumeSession` 两份平行且微妙分叉的校验逻辑，
 * 所有决策走同一个纯函数 `evaluateRecordContinuity`，结果显式分为四种：
 * - `reuse`：当前内存连接、账号与桥作用域均有效，直接增量发送（模型或思考档位变化时先原位 `session/set_config_option`，免重放）；
 * - `resume`：历史合法，走 `session/resume` 接回原 ACP 会话并同步当前模型/档位（免重放）；
 * - `reset-fresh`：账号切换 / 系统提示变化 / 前缀压缩 / 跨 provider 切回 / 异常中断 / 指纹升级 / 上轮失效会话清理后重试 / 映射缺失但有历史，
 *   保留旧映射并明确重开新会话（保留历史）；
 * - `unrecoverable`：历史确实对不上（旧版无路由基线映射失配、外来输出、无可发送增量），直接报 `AGY_SESSION_UNRECOVERABLE`。
 */
import { createHash } from 'node:crypto'
import type { SessionConfigOption } from '@agentclientprotocol/sdk'
import type { ContentBlock, GenerateOptions as LlmGenerateOptions, RequestMessage } from '@deepseek-ai/dsh-llm'

type GenerateOptions = LlmGenerateOptions<string>

import type { AgentLink } from '../protocol/agent-link.js'
import { findModelSelector } from './model-router.js'
import {
  coreMessages,
  corePrefixHash,
  coreSkeletonPrefixHash,
  developerMessageDigests,
  hasCompactionCheckpoint,
  hasForeignSwitchbackAfterOutput,
  hasMatchingLateToolResults,
  hasMatchingTailOutputWithNewInput,
  hasPairedCrossTurnToolSteps,
  hasPrunedOrOffloadedMutation,
  incrementalMessages,
  isActionableTurnWakeup,
  isUserTaskInput,
  isVerifiedSentPrefix,
  looksLikeInterruptedTurn,
  outputHash,
  outputMatches,
  ownedProvidersForOptions,
  prefixHash,
  prefixMatches,
  ROUTE_FINGERPRINT_VERSION,
  resolveAlignedPrefixOffset,
  routeBaseFingerprint,
  routeFingerprint,
  routeSystemFingerprint,
  shouldSkipToolResultsForRecord,
  systemMessagesDigest,
} from './session-reuse.js'
import type { SessionMapEntry, SessionStatus, SessionStore } from './session-store.js'
import { sessionStatusOf } from './session-store.js'
import { lastAssistantFromOtherProvider } from './transcript.js'

export interface LiveSession {
  /** Actual bridge registration for this ACP handle, not the current catalog. */
  usesTools: boolean
  key: string
  sessionId: string
  link: AgentLink
  cwd: string
  sentCount: number
  sentHash: string
  coreSentCount?: number
  coreSentHash?: string
  coreSkeletonHash?: string
  sentDeveloperDigests?: readonly string[]
  /** 仅内存态：上一步发送给 ACP 的消息引用快照（用于精确识别工具结果裁剪、图片 offload 与真前缀压缩截断）。 */
  sentMessages?: readonly RequestMessage[]
  outputHash?: string
  route: string
  routeBase?: string
  routeSystem?: string
  routeVersion: number
  accountId?: string
  accountRevision?: number
  agent?: string
  systemDigest?: string
  systemViaMeta: boolean
  cancelled?: boolean
  /** 上游提前结束已交付工具步骤；保留游标用于校验迟到结果，不再复用该 ACP 会话。 */
  inFlight?: boolean
  /** 仅内存态：当前 ACP 会话最近一次观测到的 `configOptions`（供复用轮原位切换模型/思考档位）。 */
  configOptions?: readonly SessionConfigOption[]
  /** 仅内存态：上游模型目录短暂收缩或报错后置位，下次复用前强制重发 `session/set_config_option` 防止静默漂移。 */
  configDirty?: boolean
  /** 仅内存态：该 ACP 会话连续以 error 结束的次数，达到阈值后放弃复用。 */
  consecutiveErrors?: number
  /** 最近一次观测到的上下文前缀 token 水位（落盘至 sessions.json 供跨进程 resume/fork 延续缓存基线）。 */
  lastContextTokens?: number
  /** 历史各轮的 `compactionTurnKey -> ACP messageId`（`agy 1.5.28+` 精确逐轮分叉）。 */
  turnMessageIds?: Record<string, string>
}

/** 磁盘落盘的 `lastContextTokens` 仅在该热缓存时间窗内视为有效（超出则按冷启动保守估计）。 */
export const PERSISTED_CACHE_WARM_TTL_MS = 10 * 60 * 1000

function warmContextTokensFromRecord(
  record: { lastContextTokens?: number; updatedAt?: number },
  now = Date.now(),
): number | undefined {
  const tokens = record.lastContextTokens
  if (typeof tokens !== 'number' || !Number.isSafeInteger(tokens) || tokens <= 0) return undefined
  if (record.updatedAt === undefined) return tokens
  if (record.updatedAt <= 0 || now - record.updatedAt > PERSISTED_CACHE_WARM_TTL_MS) return undefined
  return tokens
}

export type SessionDecision =
  | { kind: 'reuse'; live: LiveSession; needsConfigUpdate: boolean; deltaStartIndex?: number }
  | { kind: 'resume'; entry: SessionMapEntry; needsConfigUpdate: boolean; deltaStartIndex?: number }
  | {
      kind: 'fork'
      parentKey: string
      parentEntry: EvaluatedRecord
      needsConfigUpdate: boolean
      deltaStartIndex?: number
    }
  | { kind: 'reset-fresh'; reason: string; retired?: Pick<LiveSession, 'link' | 'sessionId'> }
  | { kind: 'unrecoverable'; reason: string; deterministicSameInput?: boolean }

export type TurnDeliveryOutcome = 'delivered' | 'cancelled' | 'failed'

export interface EvaluatedRecord {
  sessionId: string
  cwd: string
  sentCount: number
  sentHash: string
  coreSentCount?: number
  coreSentHash?: string
  coreSkeletonHash?: string
  sentDeveloperDigests?: readonly string[]
  sentMessages?: readonly RequestMessage[]
  outputHash?: string
  route: string
  routeBase?: string
  routeSystem?: string
  routeVersion: number
  accountId?: string
  agent?: string
  updatedAt?: number
  lastContextTokens?: number
  turnMessageIds?: Record<string, string>
  cancelled?: boolean
  inFlight?: boolean
  resetPending?: boolean
}

const MAX_TURN_MESSAGE_IDS = 64

// [antigravity-acp 2026-12-10 -06:00] With v1.3.16, identical replies overwrite one another's ACP ids
// (duplicate-cutoff probe: expected step-1, got step-3). Bind the reply to its core history so
// a later identical reply cannot include the retained tail in the summary. Missing keys use the
// existing scoped fork fallback; old reply-only keys do not match.
function compactionTurnKey(coreHistoryHash: string, responseHash: string): string {
  return createHash('sha256').update(coreHistoryHash).update(responseHash).digest('hex')
}

function recordTurnMessageId(
  existing: Record<string, string> | undefined,
  hash: string,
  acpMessageId: string,
): Record<string, string> {
  const next: Record<string, string> = { ...(existing ?? {}) }
  delete next[hash]
  next[hash] = acpMessageId
  const keys = Object.keys(next)
  while (keys.length > MAX_TURN_MESSAGE_IDS) {
    const oldest = keys.shift()
    if (oldest !== undefined) delete next[oldest]
  }
  return next
}

/**
 * 内存与磁盘共用的纯校验函数。
 */
export function evaluateRecordContinuity(
  record: EvaluatedRecord,
  options: GenerateOptions,
  cwd: string,
  currentAccountId?: string,
):
  | { ok: true; needsConfigUpdate: boolean; deltaStartIndex?: number }
  | {
      ok: false
      kind: 'reset-fresh' | 'unrecoverable'
      reason: string
      deltaStartIndex?: number
      deterministicSameInput?: boolean
    } {
  const status: SessionStatus = sessionStatusOf(record)
  if (status === 'in-flight') {
    // 提前收尾的挂起回合也保留 inFlight。若能对齐其已交付游标，本回合迟到回包或后续跨线路已配对工具步骤均须先通过结构校验。
    const offset = resolveAlignedPrefixOffset(options.messages, record)?.offset
    const fresh = offset === undefined ? [] : options.messages.slice(offset)
    if (
      fresh.some((message) => message.role === 'tool') &&
      !hasMatchingLateToolResults(fresh, record.outputHash) &&
      !hasPairedCrossTurnToolSteps(fresh, record.outputHash, { allowMissingExpectedOutput: true })
    ) {
      return { ok: false, kind: 'unrecoverable', reason: '新增工具结果未与上一轮已交付输出中的调用一一匹配' }
    }
    return { ok: false, kind: 'reset-fresh', reason: '上一轮在途时进程中断或未正常收尾，按新会话继续（历史保留）' }
  }
  if (status === 'reset-pending') {
    return {
      ok: false,
      kind: 'reset-fresh',
      reason: '会话已标记待重建（上一轮重建未完成或远端会话已失效），按新会话继续（历史保留）',
    }
  }
  if (record.cwd !== cwd) {
    return { ok: false, kind: 'reset-fresh', reason: '会话工作目录已变化，按新会话继续（历史保留）' }
  }
  if (record.routeVersion !== ROUTE_FINGERPRINT_VERSION) {
    return { ok: false, kind: 'reset-fresh', reason: '会话映射来自旧的路由指纹版本，按新会话重新开始' }
  }
  if (currentAccountId !== undefined && record.accountId !== undefined && record.accountId !== currentAccountId) {
    return { ok: false, kind: 'reset-fresh', reason: '当前账号已切换，按新会话继续（历史保留）' }
  }
  let needsConfigUpdate = false
  let systemChanged = false
  if (record.route !== routeFingerprint(options)) {
    // 模型与思考档位均是 ACP 运行时可调的 `config_option`（真机实测：live 复用与跨进程 resume
    // 均支持原位 `session/set_config_option` 热切模型与思考档位并保留上下文）。
    // 只要 provider 与 system 保持一致（routeBase 或 routeSystem 匹配），就原位切换而非冷重放，
    // 彻底避免长会话重放撞上 agy 单次 USER_INPUT ~180KB 截断上限。
    const sameBase = record.routeBase !== undefined && record.routeBase === routeBaseFingerprint(options)
    const sameSystem = record.routeSystem !== undefined && record.routeSystem === routeSystemFingerprint(options)
    if (!sameBase && !sameSystem) {
      // [dsh-bundle-antigravity-acp 2026-12-08 -06:00] 旧映射同时缺少 routeBase / routeSystem 时保持保守
      // unrecoverable；现代映射若因 options.system 变化（如宿主/插件升级、预设或模式切换）而失配，先继续完成
      // 下文历史前缀、上一轮输出、工具调用 ID 与非空增量校验——非法/伪造历史仍判 unrecoverable，合法对话则走
      // reset-fresh 重开新 ACP 会话（保留对话历史并替换旧映射），彻底杜绝把已有会话永久锁死在 AGY_SESSION_UNRECOVERABLE。
      if (record.routeBase === undefined && record.routeSystem === undefined) {
        return {
          ok: false,
          kind: 'unrecoverable',
          reason: '模型、思考档位或系统提示已变化',
          deterministicSameInput: true,
        }
      }
      systemChanged = true
    } else {
      needsConfigUpdate = true
    }
  }

  let deltaStartIndex: number | undefined
  let adjustedByPrefixAlignment = false
  const aligned = resolveAlignedPrefixOffset(options.messages, record)
  if (aligned !== undefined && aligned.offset < options.messages.length) {
    deltaStartIndex = aligned.offset
    adjustedByPrefixAlignment = aligned.adjusted
  }

  if (deltaStartIndex === undefined) {
    // 上下文压缩（/compact）会把消息条数大幅缩减并插入 compact-checkpoint；
    // 必须在长度检查阶段识别，否则会被误判为「没有严格追加的新输入」而判死对话。
    if (hasCompactionCheckpoint(options.messages)) {
      return { ok: false, kind: 'reset-fresh', reason: '会话已触发上下文压缩，按新会话开始' }
    }
    if (options.messages.length <= record.sentCount) {
      const exactSamePrefix =
        options.messages.length === record.sentCount &&
        prefixMatches(options.messages, record.sentCount, record.sentHash)
      if (!exactSamePrefix && hasMatchingTailOutputWithNewInput(options.messages, record.outputHash)) {
        return { ok: false, kind: 'reset-fresh', reason: '历史注入消息已缩减或改写，按新会话继续（历史保留）' }
      }
      if (!exactSamePrefix && hasForeignSwitchbackAfterOutput(options.messages, record.outputHash, options.provider)) {
        return { ok: false, kind: 'reset-fresh', reason: '最近一条回复来自其它 provider，按新会话继续（历史保留）' }
      }
      return { ok: false, kind: 'unrecoverable', reason: '没有严格追加的新输入', deterministicSameInput: true }
    }
    return { ok: false, kind: 'reset-fresh', reason: '历史前缀已变化（如触发上下文压缩），按新会话开始' }
  }

  const fresh = options.messages.slice(deltaStartIndex)
  if (lastAssistantFromOtherProvider(fresh, options.provider)) {
    // 跨 provider 切回（如 Gemini → DeepSeek 执行若干轮/工具调用 → 切回 Gemini）：
    // 旧 ACP 会话从未见过外部 provider 的回复与工具交互，且即使上次被取消也不能复用旧句柄，
    // 必须丢弃旧映射并保留完整历史冷重放，而不是拿外部工具结果去核对旧 outputHash 误判死。
    return { ok: false, kind: 'reset-fresh', reason: '最近一条回复来自其它 provider，按新会话继续（历史保留）' }
  }
  if (record.cancelled !== true && fresh.some((message) => message.role === 'tool')) {
    // [dsh-bundle-antigravity-acp 2026-12-14 -06:00] 现象：上一轮在 Antigravity 正常收尾落盘后，
    // 下一轮编排器先切到其它模型执行 `assistant(tool-call) + tool(result)` 步骤再切回 Antigravity 时，
    // 旧门禁对含 `tool` 的 `fresh` 一律要求 `hasMatchingLateToolResults`，直接误抛
    // `AGY_SESSION_UNRECOVERABLE（新增工具结果未与上一轮已交付输出中的调用一一匹配）`。
    // 证据：多线路编排回合事件链与 `evaluateRecordContinuity` 分支可达性核对（含 `tool` 的跨线路增量在到达下方
    // `hasTaskInput + looksLikeInterruptedTurn -> reset-fresh` 前即被提前拦截）。
    // 选择：已结束的 ACP prompt 无法通过 MCP 接收跨线路工具历史，须走 `reset-fresh` 冷重放保留历史；
    // 在保留本回合 `hasMatchingLateToolResults` 校验的同时，对合法闭合的后续工具步骤（`hasPairedCrossTurnToolSteps`）
    // 返回 `reset-fresh`，而对 `record` 自身回合内或无对应紧邻 `assistant` 调用的孤立/失配/重复/悬空 `tool` 结果保持 `unrecoverable`。
    // 验证：临时 `.local` 回归探针（含 `AntigravityAcpAdapter.stream` 端到端跨线路切回重放与 16 类失配拒绝用例）及 `npm run check` 通过。
    if (hasMatchingLateToolResults(fresh, record.outputHash)) {
      return { ok: false, kind: 'reset-fresh', reason: '已交付工具调用的迟到结果完整匹配，按新会话继续（历史保留）' }
    }
    if (hasPairedCrossTurnToolSteps(fresh, record.outputHash)) {
      return { ok: false, kind: 'reset-fresh', reason: '历史包含已配对的后续工具步骤，按新会话继续（历史保留）' }
    }
    return {
      ok: false,
      kind: 'unrecoverable',
      reason: '新增工具结果未与上一轮已交付输出中的调用一一匹配',
      deterministicSameInput: true,
    }
  }
  if (record.cancelled !== true && !outputMatches(fresh, record.outputHash)) {
    // [antigravity-acp 2026-12-14 -06:00] Symptom: when Antigravity returns a terminal quota
    // notice (`⚠ 5-hour third-party usage limit reached...`), ACP finishes its prompt and persists
    // `sentCount` + `outputHash` before the outer account router (`codex-accounts`) holds back that
    // banner and terminates the step as `QUOTA` (writing zero assistant blocks to DSH history).
    // On the next user turn, `fresh` contains the new task input with no assistant/tool block;
    // failing `outputMatches` and `looksLikeInterruptedTurn` stranded the session permanently on
    // `AGY_SESSION_UNRECOVERABLE（上一轮输出已变化或来自其他会话）`. Evidence: `sessions.json`
    // (`sentCount: 371` at 10:26:17.960Z) + `turn/end` 1107 (`QUOTA` at 10:26:33.145Z) -> 1117
    // (`AGY_SESSION_UNRECOVERABLE`). Choice: require a real `isUserTaskInput` in `fresh` before any
    // non-matching output recovery; allow `reset-fresh` both when `fresh` has no assistant/tool
    // output (held-back/pre-output refusal) and when `looksLikeInterruptedTurn` holds (interrupted
    // output or cross-provider turn followed by a new user request), while keeping foreign/altered
    // trailing assistant blocks or host-context-only deltas without a user request `unrecoverable`.
    const hasTaskInput = fresh.some((message) => isUserTaskInput(message) || isActionableTurnWakeup(message))
    if (!hasTaskInput) {
      return {
        ok: false,
        kind: 'unrecoverable',
        reason: '上一轮输出已变化或来自其他会话',
        deterministicSameInput: true,
      }
    }
    const hasAssistantOrTool = fresh.some((message) => message.role === 'assistant' || message.role === 'tool')
    if (!hasAssistantOrTool) {
      return { ok: false, kind: 'reset-fresh', reason: '上一轮输出未写入会话历史，按新会话继续（历史保留）' }
    }
    if (looksLikeInterruptedTurn(fresh, record.outputHash)) {
      return {
        ok: false,
        kind: 'reset-fresh',
        reason: `上一轮疑似异常中断（映射停在 sent=${record.sentCount}），按新会话开始`,
      }
    }
    return { ok: false, kind: 'unrecoverable', reason: '上一轮输出已变化或来自其他会话', deterministicSameInput: true }
  }
  // 同账号改模型时，已取消的挂起回合仍可原位送达完整、与已交付输出相符的工具回包；
  // 不同 provider 生成的新助手轮次则不能沉默跳过，必须重建以保留历史。
  const skipToolResults = shouldSkipToolResultsForRecord(
    options.messages,
    deltaStartIndex,
    record.cancelled,
    record.outputHash,
  )
  if (
    record.cancelled === true &&
    fresh.some((message) => message.role === 'assistant') &&
    !outputMatches(fresh, record.outputHash) &&
    !hasMatchingLateToolResults(fresh, record.outputHash)
  ) {
    return { ok: false, kind: 'reset-fresh', reason: '取消后历史包含未同步的助手回复，按新会话继续（历史保留）' }
  }
  if (incrementalMessages(options.messages, deltaStartIndex, { skipToolResults }).length === 0) {
    return { ok: false, kind: 'unrecoverable', reason: '没有可发送的增量消息', deterministicSameInput: true }
  }
  if (systemChanged) {
    return {
      ok: false,
      kind: 'reset-fresh',
      reason: '系统提示已变化，按新会话继续（历史保留）',
      deltaStartIndex,
    }
  }
  return adjustedByPrefixAlignment ? { ok: true, needsConfigUpdate, deltaStartIndex } : { ok: true, needsConfigUpdate }
}

export interface CompactionForkSource {
  readonly sessionId: string
  readonly sentCount: number
  readonly needsConfigUpdate: boolean
  readonly warmContextTokens?: number
  /** 当压缩范围保留近期尾巴且命中历史回合 `ACP messageId` 时，透传给 `_meta.jetbrains.air.fork` 精确截断分叉。 */
  readonly forkMessageId?: string
  /** 被压缩区间是否严格短于源会话已发送历史（宿主保留了近期尾巴），用于精确决定是否附带 `<dsh-compaction-scope>`。 */
  readonly truncatedPrefix?: boolean
  /** 步间 `context-overflow`（`retainTokens=0`）包含已执行但尚未交付给 ACP 的工具结果时，随分叉增量一并补发。 */
  readonly extraUndeliveredMessages?: readonly RequestMessage[]
}

function lookupTrailingTurnMessageId(
  shadowedPrefix: readonly RequestMessage[],
  knownIds: Record<string, string> | undefined,
): { readonly hasTrailingAssistant: boolean; readonly forkMessageId?: string } {
  let trailingBlocks: ContentBlock[] = []
  let forkMessageId: string | undefined
  for (let i = shadowedPrefix.length - 1; i >= 0; i -= 1) {
    const candidate = shadowedPrefix[i]!
    if (candidate.role === 'system') continue
    if (candidate.role !== 'assistant') break
    trailingBlocks = [...candidate.content, ...trailingBlocks]
    const prefix = shadowedPrefix.slice(0, i)
    const responseHash = outputHash(trailingBlocks)
    const exactKey = compactionTurnKey(corePrefixHash(prefix), responseHash)
    forkMessageId = knownIds?.[exactKey]
    if (forkMessageId === undefined && hasPrunedOrOffloadedMutation(prefix)) {
      const skeletonKey = compactionTurnKey(coreSkeletonPrefixHash(prefix), responseHash)
      forkMessageId = knownIds?.[skeletonKey]
    }
    if (forkMessageId === undefined) forkMessageId = knownIds?.[responseHash]
    if (forkMessageId !== undefined) break
  }
  return {
    hasTrailingAssistant: trailingBlocks.length > 0,
    ...(forkMessageId === undefined ? {} : { forkMessageId }),
  }
}

/**
 * 纯校验函数：判断指定源会话记录是否可安全用于 `purpose === 'compaction'` 的临时 `session/fork`。
 * 只做只读安全性校验，绝不改动或删除源会话映射；任一条件不满足均由调用方平滑回退冷重放。
 */
export function evaluateCompactionForkSource(
  record: EvaluatedRecord,
  options: GenerateOptions,
  cwd: string,
  currentAccountId?: string,
): { ok: true; source: CompactionForkSource } | { ok: false; reason: string } {
  if (record.resetPending === true) {
    return { ok: false, reason: '源会话已标记待重建，跳过压缩分叉' }
  }
  if (record.inFlight === true) {
    return { ok: false, reason: '源会话仍在途，跳过压缩分叉' }
  }
  if (record.cancelled === true) {
    return { ok: false, reason: '源会话上一轮已取消，跳过压缩分叉' }
  }
  if (record.cwd !== cwd) {
    return { ok: false, reason: '源会话工作目录已变化' }
  }
  if (record.routeVersion !== ROUTE_FINGERPRINT_VERSION) {
    return { ok: false, reason: '源会话路由指纹版本不匹配' }
  }
  if (currentAccountId !== undefined && record.accountId !== undefined && record.accountId !== currentAccountId) {
    return { ok: false, reason: '当前账号已切换' }
  }
  let needsConfigUpdate = false
  if (record.route !== routeFingerprint(options)) {
    const sameBase = record.routeBase !== undefined && record.routeBase === routeBaseFingerprint(options)
    const sameSystem = record.routeSystem !== undefined && record.routeSystem === routeSystemFingerprint(options)
    if (!sameBase && !sameSystem) {
      return { ok: false, reason: '源会话 provider 或系统提示已变化' }
    }
    needsConfigUpdate = true
  }
  if (record.sentCount <= 0 || options.messages.length < 2) {
    return { ok: false, reason: '压缩消息不足，直接走冷重放' }
  }
  const trailing = options.messages[options.messages.length - 1]
  if (trailing?.role !== 'user') {
    return { ok: false, reason: '压缩请求末尾缺少用户指令消息' }
  }
  const shadowedPrefix = options.messages.slice(0, -1)
  if (lastAssistantFromOtherProvider(shadowedPrefix, ownedProvidersForOptions(options))) {
    return { ok: false, reason: '压缩前缀包含其它 provider 的最新回复' }
  }
  let forkMessageId: string | undefined
  let truncatedPrefix = false
  let extraUndeliveredMessages: readonly RequestMessage[] | undefined

  const aligned = resolveAlignedPrefixOffset(shadowedPrefix, record)
  if (aligned !== undefined) {
    const extra = shadowedPrefix.slice(aligned.offset)
    if (extra.length > 0) {
      const onlyMatchingReply =
        extra.every((m) => m.role === 'assistant') &&
        (record.outputHash === undefined || outputMatches(extra, record.outputHash))
      if (!onlyMatchingReply) {
        if (hasMatchingLateToolResults(extra, record.outputHash)) {
          extraUndeliveredMessages = extra.filter((m) => m.role !== 'assistant')
        } else {
          return { ok: false, reason: '压缩前缀包含源会话未见过的增量消息' }
        }
      }
    } else if (record.outputHash !== undefined && record.outputHash !== outputHash([])) {
      // 源会话已经产出过最新一轮/步的 assistant 输出，但本次压缩范围排除了它（将其保留在尾部）。
      truncatedPrefix = true
      forkMessageId = lookupTrailingTurnMessageId(shadowedPrefix, record.turnMessageIds).forkMessageId
    }
  } else if (record.sentMessages !== undefined) {
    // 内存会话持有完整已发送前缀：精确校验保留近期尾巴时的真前缀（含截断点落在多步工具回合中间 tool/result 的常见场景）
    if (!isVerifiedSentPrefix(shadowedPrefix, record.sentMessages)) {
      return { ok: false, reason: '压缩前缀与源会话历史不连续' }
    }
    truncatedPrefix = true
    forkMessageId = lookupTrailingTurnMessageId(shadowedPrefix, record.turnMessageIds).forkMessageId
  } else {
    if (shadowedPrefix.length >= record.sentCount) {
      return { ok: false, reason: '压缩前缀与源会话历史不连续' }
    }
    // 跨进程持久化记录无 sentMessages：沿用尾部连续 assistant 块校验 turnMessageIds 锚点。
    const lookup = lookupTrailingTurnMessageId(shadowedPrefix, record.turnMessageIds)
    if (!lookup.hasTrailingAssistant) {
      return { ok: false, reason: '压缩截断前缀缺少可锚定的助手回复，回退冷重放' }
    }
    forkMessageId = lookup.forkMessageId
    if (forkMessageId === undefined) {
      // 含 compact-checkpoint 且未命中源会话锚点（如压缩后进程重启丢失内存 #compactionPendingReset）：
      // 绝不能分叉压缩前的过期源会话。
      if (hasCompactionCheckpoint(shadowedPrefix)) {
        return { ok: false, reason: '压缩前缀包含既有压缩检查点且未命中源会话锚点，跳过分叉' }
      }
      // 源会话已记录 turnMessageIds 且未满 LRU 窗口（64）却未命中，说明前缀不属于该源会话。
      const knownCount = record.turnMessageIds ? Object.keys(record.turnMessageIds).length : 0
      if (knownCount > 0 && knownCount < MAX_TURN_MESSAGE_IDS) {
        return { ok: false, reason: '压缩截断前缀未命中源会话历史回合锚点，跳过分叉' }
      }
    }
    truncatedPrefix = true
  }
  const warmContextTokens = warmContextTokensFromRecord(record)
  return {
    ok: true,
    source: {
      sessionId: record.sessionId,
      sentCount: record.sentCount,
      needsConfigUpdate,
      ...(warmContextTokens === undefined ? {} : { warmContextTokens }),
      ...(forkMessageId === undefined ? {} : { forkMessageId }),
      ...(truncatedPrefix ? { truncatedPrefix: true } : {}),
      ...(extraUndeliveredMessages && extraUndeliveredMessages.length > 0 ? { extraUndeliveredMessages } : {}),
    },
  }
}

export class SessionCoordinator {
  readonly #live = new Map<string, LiveSession>()
  /** 记录刚因首轮上游错误或连续失败主动清理掉失效 ACP 会话的键，允许下一次明确以全新会话重试。 */
  readonly #recoverableFreshResets = new Set<string>()
  /** 记录已完成一次压缩、等待下一轮聊天 `reset-fresh` 重建 ACP 会话的键，防止背靠背二次压缩误分叉过期源会话。 */
  readonly #compactionPendingReset = new Set<string>()
  readonly #cwd: string
  #store: SessionStore | undefined

  constructor(cwd: string, store?: SessionStore) {
    this.#cwd = cwd
    this.#store = store
  }

  getLive(key: string): LiveSession | undefined {
    return this.#live.get(key)
  }

  findBySessionId(sessionId: string): LiveSession | undefined {
    for (const item of this.#live.values()) {
      if (item.sessionId === sessionId) return item
    }
    return undefined
  }

  /** 判断指定共享链路上是否存在其它未失效的内存活会话（含处于两轮间隙的空闲对话）。 */
  hasOtherLiveSessionsOnLink(link: AgentLink, excludeSessionId: string): boolean {
    for (const item of this.#live.values()) {
      if (item.link === link && item.sessionId !== excludeSessionId) return true
    }
    return false
  }

  /**
   * 为 `purpose === 'compaction'` 只读解析可安全分叉的源 ACP 会话。
   * 无论命中与否，绝不修改或删除源会话的内存句柄与磁盘映射。
   */
  async resolveCompactionForkSource(input: {
    sourceKey: string
    options: GenerateOptions
    cwd?: string
    resumeEnabled: boolean
    currentAccountId?: string
    currentAccountRevision?: number
  }): Promise<{ ok: true; source: CompactionForkSource } | { ok: false; reason: string }> {
    const { sourceKey, options, cwd, resumeEnabled, currentAccountId, currentAccountRevision } = input
    const effectiveCwd = cwd ?? this.#cwd
    if (this.#compactionPendingReset.has(sourceKey)) {
      return { ok: false, reason: '源会话已压缩待下一轮重建，跳过再次分叉' }
    }
    const live = this.#live.get(sourceKey)
    if (live) {
      if (
        currentAccountId !== undefined &&
        live.accountId === currentAccountId &&
        currentAccountRevision !== undefined &&
        live.accountRevision !== undefined &&
        live.accountRevision !== currentAccountRevision
      ) {
        return { ok: false, reason: '当前账号已重新登录' }
      }
      return evaluateCompactionForkSource(live, options, effectiveCwd, currentAccountId)
    }
    if (!resumeEnabled) {
      return { ok: false, reason: 'resumeSessions 未开启且无内存源会话' }
    }
    const entry = await this.#store?.get(sourceKey)
    if (!entry) {
      return { ok: false, reason: '没有可分叉的源会话映射' }
    }
    return evaluateCompactionForkSource(entry, options, effectiveCwd, currentAccountId)
  }

  /** 标记源会话已完成一次压缩摘要，在下一轮主会话新建/恢复前不再复用旧源会话分叉。 */
  markCompactionPendingReset(sourceKey: string): void {
    this.#compactionPendingReset.add(sourceKey)
  }

  /** 允许下一次对该键的请求走干净 `reset-fresh`（例如 `openNew()` 或 `buildFullPrompt()` 瞬态失败后保留重试令牌）。 */
  markAllowFreshRetry(key: string): void {
    this.#recoverableFreshResets.add(key)
  }

  /**
   * 丢弃内存句柄并将磁盘映射标记为 `resetPending: true`（不删除条目），
   * 避免 `openNew()` 瞬态失败或 `-32002` 后发生进程重启 / 插件重载导致永久锁死（Issue #23）。
   */
  markResetPending(
    key: string,
    options?: {
      live?: LiveSession
      entry?: SessionMapEntry
      allowFreshRetry?: boolean
    },
  ): void {
    const live = options?.live ?? this.#live.get(key)
    this.#live.delete(key)
    this.#compactionPendingReset.delete(key)
    if (options?.allowFreshRetry === true) this.#recoverableFreshResets.add(key)
    else this.#recoverableFreshResets.delete(key)
    if (!this.#store) return
    // [dsh-bundle-antigravity-acp 2026-12-15 -06:00] 现象：从 1.3.20-team.17 在线热升级至 1.3.23-team.2
    // 后，系统提示变更触发 live 会话 markResetPending(key, { live }) 抛出 `this[#store].peek is not a function`。
    // 证据与触发条件：跨热更新共享的 `reload-state.v1.store` 仍是无 `peek` 的旧代 `SessionStore` 实例。
    // 为什么需要与选择：除在 `reload-handoff.ts` 原地补齐旧代 `store.peek` 外，此处对绕过 `reloadState`
    // 传入的精简/旧代 store 防御性检查 `typeof this.#store.peek === 'function'`，缺失时回退 `snapshotEntry(live)`。
    // 验证：`.local/agy-store-peek-probe-261215.mjs` 与 `npm run check`。
    const existing =
      options?.entry ??
      (typeof (this.#store as { peek?: unknown }).peek === 'function' ? this.#store.peek(key) : undefined)
    const base = existing ?? (live ? this.snapshotEntry(live) : undefined)
    if (!base) return
    this.#store.set(key, {
      ...base,
      resetPending: true,
      updatedAt: Math.max(Date.now(), base.updatedAt),
    })
  }

  /** 等待队列中的持久化写入落盘（供关键状态转换确保跨崩溃/重启不丢失）。 */
  async flushStore(): Promise<void> {
    await this.#store?.flush()
  }

  /**
   * 决定本轮聊天对指定 `key` 应走哪条路径。
   */
  async decide(input: {
    key: string
    options: GenerateOptions
    cwd?: string
    hasPriorHistory: boolean
    isSeededSession?: boolean
    /** 分叉/种子会话的父会话键（`<parentSessionId>::chat`），用于尝试免冷重放 `session/fork`。 */
    parentKey?: string
    /** 最近一条 assistant 回复明确来自其它 provider（见 `lastAssistantFromOtherProvider`）。 */
    lastAssistantForeign?: boolean
    resumeEnabled: boolean
    hasValidBridgeScope: (key: string) => boolean
    /** 检查父会话是否处于在途回合或取消宽限期，防止 seeded `session/fork` 与活跃父会话竞态。 */
    isParentBusy?: (parentKey: string) => boolean
    currentAccountId?: string
    currentAccountRevision?: number
    log?: { info(msg: string): void }
  }): Promise<SessionDecision> {
    const {
      key,
      options,
      cwd,
      hasPriorHistory,
      isSeededSession = false,
      parentKey,
      lastAssistantForeign = false,
      resumeEnabled,
      hasValidBridgeScope,
      isParentBusy,
      currentAccountId,
      currentAccountRevision,
      log,
    } = input
    const effectiveCwd = cwd ?? this.#cwd
    const live = this.#live.get(key)

    // 1. 优先检查内存句柄
    if (live) {
      // 当前账号重新登录（同 accountId 但 revision 递增）：清掉旧句柄并新建会话以启用新凭据。
      if (
        currentAccountId !== undefined &&
        live.accountId === currentAccountId &&
        currentAccountRevision !== undefined &&
        live.accountRevision !== undefined &&
        live.accountRevision !== currentAccountRevision
      ) {
        this.markResetPending(key, { live })
        await this.#store?.flush()
        return { kind: 'reset-fresh', reason: '当前账号已重新登录，按新会话继续（历史保留）' }
      }
      const check = evaluateRecordContinuity(live, options, effectiveCwd, currentAccountId)
      if (!check.ok) {
        // [antigravity-acp team 2026-12-09 -06:00] 仅 reset-fresh 放弃旧句柄并写盘标记待重建（保留占位而非删空，
        // 防止重建失败叠加重启后锁死）；unrecoverable 仅拒绝本次异常请求，绝不顺手清空原本有效的会话映射。
        if (check.kind === 'reset-fresh') {
          this.markResetPending(key, { live })
          await this.#store?.flush()
          return { kind: 'reset-fresh', reason: check.reason, retired: live }
        }
        return {
          kind: 'unrecoverable',
          reason: check.reason,
          ...(check.deterministicSameInput ? { deterministicSameInput: true } : {}),
        }
      }
      // [antigravity-acp 2026-12-16 -06:00] Upstream #28: the ACP client can cache the tool
      // registration when there is no independent GET SSE. After continuity checks, compare
      // the registration of this handle, not transient scope state; change mode via a fresh
      // session. The isolated coordinator probe checks the decision; transport remains separate.
      const needsTools = (options.tools?.length ?? 0) > 0
      if (live.usesTools !== needsTools) {
        this.markResetPending(key, { live })
        await this.#store?.flush()
        return { kind: 'reset-fresh', reason: '工具启用状态已改变，需重新建立 ACP 会话的 MCP 注册', retired: live }
      }
      const linkAlive = !live.link.closed
      const bridgeValid = hasValidBridgeScope(key)
      if (linkAlive && bridgeValid) {
        const currentSystem = systemMessagesDigest(options.messages)
        if (live.systemDigest !== undefined && live.systemDigest !== currentSystem) {
          live.systemDigest = currentSystem
          log?.info('antigravity-acp: 系统提示消息已刷新，本轮仍复用原 ACP 会话；' + '新系统提示从下一个新会话开始生效')
        }
        if (check.deltaStartIndex !== undefined) {
          log?.info(
            `antigravity-acp: 检测到历史注入消息已退休（offset ${live.sentCount} → ${check.deltaStartIndex}），` +
              '已按主干原位对齐复用原 ACP 会话（免冷重放）',
          )
        }
        return {
          kind: 'reuse',
          live,
          needsConfigUpdate: check.needsConfigUpdate,
          ...(check.deltaStartIndex === undefined ? {} : { deltaStartIndex: check.deltaStartIndex }),
        }
      }
      // 链路已断或桥作用域失效：清内存句柄但保留磁盘映射，转入 resume 路径。
      this.#live.delete(key)
    }

    // 2. 没有历史的新对话直接开新会话
    if (!hasPriorHistory) {
      this.#recoverableFreshResets.delete(key)
      return { kind: 'reset-fresh', reason: '新对话首次请求' }
    }

    // 2.5 上一轮因新建会话首轮失败或连续上游失败主动丢弃了废 ACP 会话：允许干净重开，避免复用毒丸会话或误判不可恢复。
    if (this.#recoverableFreshResets.delete(key)) {
      return { kind: 'reset-fresh', reason: '上一轮失效的 ACP 会话已清理，按全新会话重试' }
    }

    // 3. 有历史：尝试从磁盘映射恢复（分叉会话无自身映射时优先尝试 `session/fork` 父会话）
    const tryForkFromParent = async (): Promise<SessionDecision | undefined> => {
      if (!isSeededSession || !parentKey || parentKey === key) return undefined
      if (isParentBusy?.(parentKey)) return undefined
      const parentLive = this.#live.get(parentKey)
      if (
        parentLive &&
        currentAccountId !== undefined &&
        parentLive.accountId === currentAccountId &&
        currentAccountRevision !== undefined &&
        parentLive.accountRevision !== undefined &&
        parentLive.accountRevision !== currentAccountRevision
      ) {
        return undefined
      }
      const parentRecord: EvaluatedRecord | undefined = parentLive ?? (await this.#store?.get(parentKey))
      if (!parentRecord) return undefined
      const parentCheck = evaluateRecordContinuity(parentRecord, options, effectiveCwd, currentAccountId)
      if (!parentCheck.ok) return undefined
      return {
        kind: 'fork',
        parentKey,
        parentEntry: parentRecord,
        needsConfigUpdate: parentCheck.needsConfigUpdate,
        ...(parentCheck.deltaStartIndex === undefined ? {} : { deltaStartIndex: parentCheck.deltaStartIndex }),
      }
    }

    if (!resumeEnabled) {
      const existing = await this.#store?.get(key)
      if (isSeededSession && !existing) {
        const forkDecision = await tryForkFromParent()
        if (forkDecision) return forkDecision
        return { kind: 'reset-fresh', reason: '分叉会话首次接入 ACP，按新会话开始（历史保留）' }
      }
      if (lastAssistantForeign) {
        return { kind: 'reset-fresh', reason: '从其它 provider 切回且未启用恢复，按新会话继续（历史保留）' }
      }
      this.#store?.delete(key)
      return { kind: 'unrecoverable', reason: 'resumeSessions 未开启' }
    }
    const entry = await this.#store?.get(key)
    if (!entry) {
      if (isSeededSession) {
        const forkDecision = await tryForkFromParent()
        if (forkDecision) return forkDecision
        return { kind: 'reset-fresh', reason: '分叉会话首次接入 ACP，按新会话开始（历史保留）' }
      }
      if (lastAssistantForeign) {
        // 切回场景：上一条回复明确来自其它 provider，ACP 侧不存在需要对齐的输出，冷重放安全。
        return { kind: 'reset-fresh', reason: '从其它 provider 切回且缺少会话映射，按新会话继续（历史保留）' }
      }
      // [antigravity-acp team 2026-12-09 -06:00] 现象：DSH 进程被强制结束后重启，续跑那一轮报
      // `ACP 请求超时（30000ms）: session/new`；用户随后每次重试都只得到 `AGY_SESSION_UNRECOVERABLE
      // （没有可用的会话映射）。请新开一个会话后再试。`，该对话再也接不回来。
      // 证据：`~/.dsh/cache/antigravity-acp/sessions.json` 里该对话的 key 已不存在，同文件另有 5 条
      // 映射仍带 `inFlight: true`（同一批被强杀的在途回合）。失败那一轮报的错是 `session/new` 超时，
      // 说明它走的是 reset-fresh（openNew）分支——而"reset-fresh 先删映射、再建会话"就是映射消失的
      // 唯一来源，因此这不是推测而是该路径的必然结果。
      // 为什么需要：映射缺失本身不代表历史不合法——它正是「上一次 reset-fresh 已经删了映射、随后
      // 建新会话失败」的产物。把这种情况判成不可恢复，等于让一次瞬时失败永久废掉对话。
      // 选择：有历史却没有映射时按 `reset-fresh` 重建（新 ACP 会话 + 重放历史，与上面两个分支同一语义），
      // 真正的不可恢复只留给历史确实对不上（前缀篡改、外来输出、无可发送增量）的情况。
      // 验证：临时回归已验证（旧代码复现失败、修复后通过），发布前已删除。
      return { kind: 'reset-fresh', reason: '缺少会话映射，按新会话重建（历史保留）' }
    }
    const check = evaluateRecordContinuity(entry, options, effectiveCwd, currentAccountId)
    if (!check.ok) {
      // [antigravity-acp team 2026-12-09 -06:00] 保留磁盘映射并按上游 #23 标记 resetPending: true，
      // 既不提前删盘导致重启后无映射锁死，也让下次重建直接走 reset-fresh 自愈。
      if (check.kind === 'reset-fresh' && entry.resetPending !== true) {
        this.markResetPending(key, { entry })
        await this.#store?.flush()
      }
      return check.kind === 'unrecoverable'
        ? {
            kind: 'unrecoverable',
            reason: check.reason,
            ...(check.deterministicSameInput ? { deterministicSameInput: true } : {}),
          }
        : { kind: 'reset-fresh', reason: check.reason }
    }
    if (check.deltaStartIndex !== undefined) {
      log?.info(
        `antigravity-acp: 检测到历史注入消息已退休（offset ${entry.sentCount} → ${check.deltaStartIndex}），` +
          '将按主干原位对齐 session/resume（免冷重放）',
      )
    }
    return {
      kind: 'resume',
      entry,
      needsConfigUpdate: check.needsConfigUpdate,
      ...(check.deltaStartIndex === undefined ? {} : { deltaStartIndex: check.deltaStartIndex }),
    }
  }

  registerNew(input: {
    key: string
    sessionId: string
    link: AgentLink
    options: GenerateOptions
    cwd?: string
    systemViaMeta: boolean
    configOptions?: readonly SessionConfigOption[]
    accountId?: string
    accountRevision?: number
    agent?: string
  }): LiveSession {
    this.#recoverableFreshResets.delete(input.key)
    this.#compactionPendingReset.delete(input.key)
    const core = coreMessages(input.options.messages)
    const live: LiveSession = {
      key: input.key,
      sessionId: input.sessionId,
      link: input.link,
      cwd: input.cwd ?? this.#cwd,
      usesTools: (input.options.tools?.length ?? 0) > 0,
      sentCount: input.options.messages.length,
      sentHash: prefixHash(input.options.messages),
      coreSentCount: core.length,
      coreSentHash: corePrefixHash(input.options.messages),
      coreSkeletonHash: coreSkeletonPrefixHash(input.options.messages),
      sentDeveloperDigests: developerMessageDigests(input.options.messages),
      sentMessages: [...input.options.messages],
      route: routeFingerprint(input.options),
      routeBase: routeBaseFingerprint(input.options),
      routeSystem: routeSystemFingerprint(input.options),
      routeVersion: ROUTE_FINGERPRINT_VERSION,
      ...(input.accountId === undefined ? {} : { accountId: input.accountId }),
      ...(input.accountRevision === undefined ? {} : { accountRevision: input.accountRevision }),
      ...(input.agent === undefined ? {} : { agent: input.agent }),
      systemDigest: systemMessagesDigest(input.options.messages),
      systemViaMeta: input.systemViaMeta,
      ...(input.configOptions ? { configOptions: input.configOptions } : {}),
    }
    this.#live.set(input.key, live)
    return live
  }

  registerResumed(input: {
    key: string
    entry: SessionMapEntry
    link: AgentLink
    usesTools: boolean
    /** 恢复时已完成原位模型/档位同步的新路由指纹（优先覆盖旧映射）。 */
    route?: string
    /** 恢复时已完成原位模型同步的新 routeBase（优先覆盖旧映射，旧映射缺省时顺便补齐）。 */
    routeBase?: string
    /** 旧映射没有 `routeSystem` 时用它补上（调用方按当前请求算）。 */
    routeSystem?: string
    configOptions?: readonly SessionConfigOption[]
    systemDigest?: string
    accountId?: string
    accountRevision?: number
    agent?: string
  }): LiveSession {
    this.#recoverableFreshResets.delete(input.key)
    this.#compactionPendingReset.delete(input.key)
    const resolvedAccountId = input.entry.accountId ?? input.accountId
    const resolvedRoute = input.route ?? input.entry.route
    const resolvedRouteBase = input.routeBase ?? input.entry.routeBase
    const resolvedRouteSystem = input.routeSystem ?? input.entry.routeSystem
    const live: LiveSession = {
      key: input.key,
      sessionId: input.entry.sessionId,
      link: input.link,
      cwd: input.entry.cwd,
      usesTools: input.usesTools,
      sentCount: input.entry.sentCount,
      sentHash: input.entry.sentHash,
      ...(input.entry.coreSentCount === undefined ? {} : { coreSentCount: input.entry.coreSentCount }),
      ...(input.entry.coreSentHash === undefined ? {} : { coreSentHash: input.entry.coreSentHash }),
      ...(input.entry.coreSkeletonHash === undefined ? {} : { coreSkeletonHash: input.entry.coreSkeletonHash }),
      ...(input.entry.sentDeveloperDigests === undefined
        ? {}
        : { sentDeveloperDigests: [...input.entry.sentDeveloperDigests] }),
      outputHash: input.entry.outputHash,
      route: resolvedRoute,
      // 旧映射没有 routeBase/routeSystem 时由调用方按当前请求补齐；两处都没有则留空，
      // 判定退回「不可恢复」的保守语义。
      ...(resolvedRouteBase === undefined ? {} : { routeBase: resolvedRouteBase }),
      ...(resolvedRouteSystem === undefined ? {} : { routeSystem: resolvedRouteSystem }),
      routeVersion: input.entry.routeVersion,
      ...(resolvedAccountId === undefined ? {} : { accountId: resolvedAccountId }),
      ...(input.accountRevision === undefined ? {} : { accountRevision: input.accountRevision }),
      ...((input.agent ?? input.entry.agent) === undefined ? {} : { agent: input.agent ?? input.entry.agent }),
      ...(input.systemDigest === undefined ? {} : { systemDigest: input.systemDigest }),
      systemViaMeta: true,
      ...(input.configOptions ? { configOptions: input.configOptions } : {}),
      ...(input.entry.cancelled === true ? { cancelled: true } : {}),
      ...(warmContextTokensFromRecord(input.entry) !== undefined
        ? { lastContextTokens: warmContextTokensFromRecord(input.entry)! }
        : {}),
      ...(input.entry.turnMessageIds ? { turnMessageIds: { ...input.entry.turnMessageIds } } : {}),
    }
    this.#live.set(input.key, live)
    return live
  }

  registerForked(input: {
    key: string
    sessionId: string
    parentEntry: EvaluatedRecord
    link: AgentLink
    usesTools: boolean
    route: string
    routeBase: string
    routeSystem: string
    configOptions?: readonly SessionConfigOption[]
    systemDigest?: string
    accountId?: string
    accountRevision?: number
    agent?: string
  }): LiveSession {
    this.#recoverableFreshResets.delete(input.key)
    this.#compactionPendingReset.delete(input.key)
    const resolvedAccountId = input.parentEntry.accountId ?? input.accountId
    const live: LiveSession = {
      key: input.key,
      sessionId: input.sessionId,
      link: input.link,
      cwd: input.parentEntry.cwd,
      usesTools: input.usesTools,
      sentCount: input.parentEntry.sentCount,
      sentHash: input.parentEntry.sentHash,
      ...(input.parentEntry.coreSentCount === undefined ? {} : { coreSentCount: input.parentEntry.coreSentCount }),
      ...(input.parentEntry.coreSentHash === undefined ? {} : { coreSentHash: input.parentEntry.coreSentHash }),
      ...(input.parentEntry.coreSkeletonHash === undefined
        ? {}
        : { coreSkeletonHash: input.parentEntry.coreSkeletonHash }),
      ...(input.parentEntry.sentDeveloperDigests === undefined
        ? {}
        : { sentDeveloperDigests: [...input.parentEntry.sentDeveloperDigests] }),
      ...(input.parentEntry.sentMessages === undefined ? {} : { sentMessages: [...input.parentEntry.sentMessages] }),
      ...(input.parentEntry.outputHash === undefined ? {} : { outputHash: input.parentEntry.outputHash }),
      route: input.route,
      routeBase: input.routeBase,
      routeSystem: input.routeSystem,
      routeVersion: ROUTE_FINGERPRINT_VERSION,
      ...(resolvedAccountId === undefined ? {} : { accountId: resolvedAccountId }),
      ...(input.accountRevision === undefined ? {} : { accountRevision: input.accountRevision }),
      ...(input.agent === undefined ? {} : { agent: input.agent }),
      ...(input.systemDigest === undefined ? {} : { systemDigest: input.systemDigest }),
      systemViaMeta: true,
      ...(input.configOptions ? { configOptions: input.configOptions } : {}),
      ...(input.parentEntry.cancelled === true ? { cancelled: true } : {}),
      ...(warmContextTokensFromRecord(input.parentEntry) !== undefined
        ? { lastContextTokens: warmContextTokensFromRecord(input.parentEntry)! }
        : {}),
      ...(input.parentEntry.turnMessageIds ? { turnMessageIds: { ...input.parentEntry.turnMessageIds } } : {}),
    }
    this.#live.set(input.key, live)
    return live
  }

  /** 原位 `session/set_config_option` 切换模型或思考档位成功后，同步内存句柄的路由指纹与配置快照。 */
  updateLiveRoute(live: LiveSession, options: GenerateOptions, configOptions?: readonly SessionConfigOption[]): void {
    live.route = routeFingerprint(options)
    live.routeBase = routeBaseFingerprint(options)
    live.routeSystem = routeSystemFingerprint(options)
    if (configOptions !== undefined) live.configOptions = configOptions
    delete live.configDirty
  }

  /** 标记指定共享链路上的内存会话需在下次复用前强制重发 `session/set_config_option`。 */
  markLinkConfigDirty(link: AgentLink): number {
    let count = 0
    for (const item of this.#live.values()) {
      if (item.link === link) {
        item.configDirty = true
        count += 1
      }
    }
    return count
  }

  /** 当某次 `session/new` / `session/resume` 返回的模型列表不再包含某活跃会话所选模型时，标记其需强制校准配置。 */
  markLinkConfigDirtyIfModelMissing(
    link: AgentLink,
    advertised: readonly SessionConfigOption[] | null | undefined,
  ): number {
    const selector = findModelSelector(advertised)
    if (!selector || selector.options.length === 0) return 0
    const available = new Set(selector.options.map((opt) => opt.value))
    let count = 0
    for (const item of this.#live.values()) {
      if (item.link !== link) continue
      const activeModel = findModelSelector(item.configOptions)?.currentValue
      if (activeModel && !available.has(activeModel)) {
        item.configDirty = true
        count += 1
      }
    }
    return count
  }

  /**
   * 在 prompt 发出前将磁盘映射标记为 `inFlight: true` 并刷盘。
   *
   * 相比直接删条目：既保证进程崩溃/重启或取消宽限超时后绝不复用在途脏会话，
   * 又保留「该会话确实存在过且是在途中断」的证据，下一轮可安全 `reset-fresh` 而不是误报无映射。
   */
  async markInFlightBeforePrompt(live: LiveSession): Promise<void> {
    // 新 prompt 此刻才开始；不得提前清理本步稍后可能发生的取消。
    delete live.cancelled
    await this.markInFlight(live)
  }

  async markInFlight(live: LiveSession): Promise<void> {
    if (this.#live.get(live.key) !== live || !this.#store) return
    this.#store.set(live.key, {
      sessionId: live.sessionId,
      cwd: live.cwd,
      sentCount: live.sentCount,
      sentHash: live.sentHash,
      ...(live.coreSentCount !== undefined && live.coreSentHash !== undefined
        ? { coreSentCount: live.coreSentCount, coreSentHash: live.coreSentHash }
        : {}),
      ...(live.coreSentCount !== undefined && live.coreSkeletonHash !== undefined
        ? { coreSkeletonHash: live.coreSkeletonHash }
        : {}),
      ...(live.sentDeveloperDigests === undefined ? {} : { sentDeveloperDigests: [...live.sentDeveloperDigests] }),
      outputHash: live.outputHash ?? outputHash([]),
      route: live.route,
      ...(live.routeBase === undefined ? {} : { routeBase: live.routeBase }),
      ...(live.routeSystem === undefined ? {} : { routeSystem: live.routeSystem }),
      routeVersion: live.routeVersion,
      ...(live.accountId === undefined ? {} : { accountId: live.accountId }),
      ...(live.agent === undefined ? {} : { agent: live.agent }),
      updatedAt: Date.now(),
      ...(live.lastContextTokens !== undefined && live.lastContextTokens > 0
        ? { lastContextTokens: live.lastContextTokens }
        : {}),
      ...(live.turnMessageIds ? { turnMessageIds: { ...live.turnMessageIds } } : {}),
      ...(live.cancelled === true ? { cancelled: true } : {}),
      inFlight: true,
    })
    await this.#store.flush()
  }

  /** 回合完成、取消或干净失败后推进已发送游标并落盘；异常/不可复用失败时丢弃映射。 */
  advance(
    live: LiveSession,
    options: GenerateOptions,
    emitted: readonly ContentBlock[],
    promptSettled: boolean,
    outcome: TurnDeliveryOutcome,
    advanceOptions?: { allowFreshRetry?: boolean; acpMessageId?: string },
  ): void {
    if (this.#live.get(live.key) !== live) return
    if (outcome === 'failed') {
      // 保留磁盘中已由 markInFlightBeforePrompt 写入的 inFlight: true（不 deletePersisted），
      // 既防止毒丸会话被复用，又确保跨进程重启后仍可通过 inFlight: true 触发 reset-fresh 自愈。
      this.drop(live.key, false, { allowFreshRetry: advanceOptions?.allowFreshRetry })
      return
    }
    live.sentCount = options.messages.length
    live.sentHash = prefixHash(options.messages)
    live.coreSentCount = coreMessages(options.messages).length
    live.coreSentHash = corePrefixHash(options.messages)
    live.coreSkeletonHash = coreSkeletonPrefixHash(options.messages)
    live.sentDeveloperDigests = developerMessageDigests(options.messages)
    live.sentMessages = [...options.messages]
    const emittedHash = outputHash(emitted)
    live.outputHash = emittedHash
    if (promptSettled && outcome === 'delivered' && advanceOptions?.acpMessageId) {
      const exactKey = compactionTurnKey(live.coreSentHash, emittedHash)
      live.turnMessageIds = recordTurnMessageId(live.turnMessageIds, exactKey, advanceOptions.acpMessageId)
      if (live.coreSkeletonHash !== live.coreSentHash) {
        const skeletonKey = compactionTurnKey(live.coreSkeletonHash, emittedHash)
        live.turnMessageIds = recordTurnMessageId(live.turnMessageIds, skeletonKey, advanceOptions.acpMessageId)
      }
    }
    live.systemDigest = systemMessagesDigest(options.messages)
    if (outcome === 'cancelled') live.cancelled = true
    if (promptSettled && outcome === 'delivered') {
      delete live.consecutiveErrors
      this.#recoverableFreshResets.delete(live.key)
    }
    // 工具步骤交付后保存最新游标，但原 prompt 仍在途；重启后可验证迟到的回包，不能续用旧 MCP 连接。
    if (promptSettled) this.persist(live)
    else void this.markInFlight(live)
  }

  markCancelled(sessionId: string, promptSettled: boolean): void {
    const live = this.findBySessionId(sessionId)
    if (!live) return
    live.cancelled = true
    if (promptSettled) this.persist(live)
  }

  persist(live: LiveSession): void {
    if (this.#live.get(live.key) !== live || live.inFlight === true || !this.#store) return
    const entry = this.snapshotEntry(live)
    if (!entry) return
    this.#store.set(live.key, entry)
  }

  /** 将内存活会话快照为可持久化 / 可跨进程 `session/resume` 接续的映射条目。 */
  snapshotEntry(live: LiveSession): SessionMapEntry | undefined {
    const hash = live.outputHash ?? (live.cancelled === true ? outputHash([]) : undefined)
    if (hash === undefined) return undefined
    return {
      sessionId: live.sessionId,
      cwd: live.cwd,
      sentCount: live.sentCount,
      sentHash: live.sentHash,
      ...(live.coreSentCount !== undefined && live.coreSentHash !== undefined
        ? { coreSentCount: live.coreSentCount, coreSentHash: live.coreSentHash }
        : {}),
      ...(live.coreSentCount !== undefined && live.coreSkeletonHash !== undefined
        ? { coreSkeletonHash: live.coreSkeletonHash }
        : {}),
      ...(live.sentDeveloperDigests === undefined ? {} : { sentDeveloperDigests: [...live.sentDeveloperDigests] }),
      outputHash: hash,
      route: live.route,
      ...(live.routeBase === undefined ? {} : { routeBase: live.routeBase }),
      ...(live.routeSystem === undefined ? {} : { routeSystem: live.routeSystem }),
      routeVersion: live.routeVersion,
      ...(live.accountId === undefined ? {} : { accountId: live.accountId }),
      ...(live.agent === undefined ? {} : { agent: live.agent }),
      updatedAt: Date.now(),
      ...(live.lastContextTokens !== undefined && live.lastContextTokens > 0
        ? { lastContextTokens: live.lastContextTokens }
        : {}),
      ...(live.turnMessageIds ? { turnMessageIds: { ...live.turnMessageIds } } : {}),
      ...(live.cancelled === true ? { cancelled: true } : {}),
    }
  }

  /** 丢弃内存句柄；`deletePersisted=true` 时同步删磁盘映射。 */
  drop(key: string, deletePersisted: boolean, options?: { allowFreshRetry?: boolean }): LiveSession | undefined {
    const live = this.#live.get(key)
    this.#live.delete(key)
    this.#compactionPendingReset.delete(key)
    if (deletePersisted) this.#store?.delete(key)
    if (options?.allowFreshRetry === true) this.#recoverableFreshResets.add(key)
    else this.#recoverableFreshResets.delete(key)
    return live
  }

  /** 链路异常断连：清掉该链接上的所有内存句柄，但保留磁盘映射以便后续 resume。 */
  evictForLink(link: AgentLink): LiveSession[] {
    const evicted: LiveSession[] = []
    for (const [key, live] of this.#live) {
      if (live.link === link) {
        this.#live.delete(key)
        evicted.push(live)
      }
    }
    return evicted
  }

  clearMemory(): LiveSession[] {
    const all = [...this.#live.values()]
    this.#live.clear()
    this.#recoverableFreshResets.clear()
    this.#compactionPendingReset.clear()
    return all
  }
}
