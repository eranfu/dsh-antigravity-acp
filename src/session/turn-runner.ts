/**
 * 单个 ACP prompt 回合状态机：session/update → DSH StreamChunk、
 * MCP 工具 park 聚合、权限路由、用量对账与上游错误通告拦截。
 */

import type {
  ConfigOptionUpdate,
  ContentBlock,
  PromptResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionConfigOption,
  SessionNotification,
  SessionUpdate,
  StopReason,
} from '@agentclientprotocol/sdk'
import type { LlmFailure, StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { BridgeParkedCall, BridgeToolResult, McpToolBridge, OtelUsageSample } from '../bridge/mcp-bridge.js'
import { BRIDGE_MCP_SERVER_NAME } from '../bridge/mcp-bridge.js'
import { inspectToolArguments, safeKeyNames } from '../bridge/tool-args.js'
import { isRecord } from '../core/guards.js'
import type { AgentLink, RequestTimerControl } from '../protocol/agent-link.js'
import { isResourceNotFoundError } from '../protocol/agent-link.js'
import type { QuotaAllowance, QuotaProbeOptions } from '../shared/model-groups.js'
import type { AutoReviewDiagnostic, NativeImageGenerationMatch, PermissionDiagnostic } from './permission.js'
import {
  describePermissionRequest,
  extractAutoReviewMeta,
  isBridgeMcpToolCallUpdate,
  matchNativeImageGeneration,
  matchOffloadedMediaRead,
  parsePermissionHandoff,
} from './permission.js'
import {
  AGY_TURN_ERROR,
  AGY_TURN_UNEXPECTED,
  classifyUpstreamErrorNotice,
  couldBeSingleLineWarningNotice,
  describeUpstreamErrorNotice,
  isModelNotFoundErrorText,
  isQuotaCrossCheckCandidate,
  mayStillBecomeUpstreamErrorNotice,
} from './upstream-errors.js'
import type { TurnUsageAccountingOptions } from './usage-accounting.js'
import { TurnUsageAccounting } from './usage-accounting.js'

export {
  AGY_TURN_ERROR,
  AGY_TURN_UNEXPECTED,
  classifyUpstreamErrorNotice,
  describeUpstreamErrorNotice,
  isModelNotFoundErrorText,
  mayStillBecomeUpstreamErrorNotice,
}

export type TurnPhase = 'idle' | 'streaming' | 'awaiting-tools' | 'settled' | 'terminated'

/**
 * [antigravity-acp team 2026-12-09 -06:00] 工具回包后自动续接被禁止派发宿主工具时的统一失败。
 *
 * 现象：上游瞬态错误后适配器会在原 ACP 会话自动续接；若该续接步骤又发起一次宿主工具调用，DSH 会拿到一个新的
 * MCP callId 并再执行一次副作用，且没有任何业务身份能证明它是「同一个操作」。
 * 证据：临时探针 `turn-recovery-fence` 在 80c79f9 通过，在 BASE 与 1.3.14-team.1 快照（fcb2ef9）失败——
 * 续接步骤的工具调用被当成正常 `tool-call` 块交给 DSH。
 * 为什么需要：宁可让本步明确失败并提示核对先前结果，也不能在不确认业务身份的情况下让宿主再执行一次。
 * 选择：按 80c79f9 恢复专用错误码与文案（`recoveryDispatchFailure`），与「原生能力被拒」区分开：前者是工具身份
 * 不可确认，后者是 agent 请求了不该用的原生能力。
 * 验证：`turn-recovery-fence` 探针在整合候选通过（无 tool-call 块、finish 为 error、agent 的 MCP 请求被结算为错误）。
 */
const recoveryDispatchFailure = {
  code: AGY_TURN_ERROR.RECOVERY_DISPATCH_REFUSED,
  message:
    '工具回包后的自动续接无法确认这是新的业务操作，本次调用未派发。请先核对先前结果；若确需新操作，请发起新的明确请求。',
}

type FinishChunk = Extract<StreamChunk, { type: 'finish' }>

interface OpenBlock {
  index: number
  blockType: 'text' | 'reasoning'
  messageId: string | undefined
  parts: string[]
}

export type PromptContent = ContentBlock[]

/** 一次被拒的非预期原生活动。`toolName` 只在能安全识别出程序化工具名时给出。 */
export interface NativeRefusalInfo {
  kind: 'permission' | 'request'
  detail: string
  count: number
  toolName?: string
}

export interface PromptTurnOptions {
  link: AgentLink
  bridge: McpToolBridge
  /** MCP 桥作用域键（并发多对话隔离）。 */
  bridgeOwner: string
  promptTimeoutMs: number
  parkSettleMs: number
  oneShot?: boolean
  recoveryReplyOnly?: boolean
  /** 当前账号允许的 `brain` 根目录（Issue #13 落盘图片只读白名单锁死用）。 */
  allowedBrainRoots?: readonly string[]
  enableNativeImageGeneration?: boolean
  workspaceCwd?: string
  /** 动态解析当前会话工作区目录（覆盖单回合工具续轮中途通过 `enter_worktree` 等切换目录的场景，Issue #29）。 */
  resolveWorkspaceCwd?: () => string | undefined
  usage?: TurnUsageAccountingOptions
  onConfigOptions?(options: readonly SessionConfigOption[]): void
  onUsageUpdate?(size: number | undefined, used: number | undefined): void
  onTerminate(reason: string, info?: { clean?: boolean; aborted?: boolean; resourceNotFound?: boolean }): void
  onPromptSettled?(turn: PromptTurn, response?: PromptResponse): void
  /**
   * 额度交叉校验：回合以 429 或额度耗尽通告收尾时，强制探测一次所选模型是否还有额度。
   * 返回 `remaining` 则改按 `RATE_LIMIT`（DSH 默认重试集合内的标准码）结束本轮，由重试策略退避重发。
   */
  probeQuotaAllowance?: (signal?: AbortSignal, options?: QuotaProbeOptions) => Promise<QuotaAllowance>
  onNativeRefusal?(info: NativeRefusalInfo): void
  onNativeAutoApproved?(info: { toolCallId?: string; toolName?: string; autoReview: AutoReviewDiagnostic }): void
  onPermissionDiagnostic?(diagnostic: PermissionDiagnostic): void
  onBridgePermission?(tool: string): void
  onOffloadedMediaPermission?(mediaPath: string): void
  onNativeImageGenerationPermission?(match: NativeImageGenerationMatch): void
  onArgumentIssues?(info: { tool: string; missing: string[]; unknown: string[]; unknownCount: number }): void
}

export class PromptTurn {
  readonly sessionId: string
  readonly link: AgentLink
  readonly bridgeOwner: string
  readonly #link: AgentLink
  readonly #bridge: McpToolBridge
  readonly #promptTimeoutMs: number
  readonly #parkSettleMs: number
  readonly #oneShot: boolean
  readonly #allowedBrainRoots: readonly string[]
  readonly #enableNativeImageGeneration: boolean
  readonly #workspaceCwd: string | undefined
  readonly #resolveWorkspaceCwd: (() => string | undefined) | undefined
  readonly #queue: StreamChunk[] = []
  #waiters: Array<() => void> = []
  readonly #parked: BridgeParkedCall[] = []
  #settledWaiters: Array<() => void> = []
  readonly #usage: TurnUsageAccounting
  #nextIndex = 0
  #open: OpenBlock | undefined
  #producerDone = false
  #roundEnded = false
  #promptSettled = false
  #promptStarted = false
  #failure: LlmFailure | undefined
  #aborted = false
  #truncated = false
  #parkTimer: ReturnType<typeof setTimeout> | undefined
  #promptTimer: RequestTimerControl | undefined
  #abortCleanup: (() => void) | undefined
  #terminated = false
  #hasEmittedChunks = false
  #settledNotice = false
  #retryableUpstreamFailure = false
  #stepHasOutput = false
  #stepTextParts: string[] = []
  // [antigravity-acp team 2026-12-09 -06:00] 伪正文上游错误通告的短缓冲（见 `#appendText`）。
  // 现象：agy 在上游 404/5xx 失败时先发多条 `agent_message_chunk`（`⚠ NOT_FOUND (code 404): ...` 常被切成
  // 两段以上），随后以 `end_turn` 结束 prompt。若第一段就直通流出，既污染会话记录，又因 `hasEmittedChunks`
  // 为真而阻断适配器内的透明重试。
  // 证据：临时探针 `turn-transient-retry`（两段 503）与 `turn-executor-trailer`（执行器横幅被切片）在 80c79f9
  // 通过、在 BASE 与 1.3.14-team.1 快照（fcb2ef9）失败；探针的 guard 用例还证明只缓冲首段的写法会把正常回复的
  // 首段丢掉（`"The " + "answer is 42."` 只剩 `answer is 42.`）——1.3.14-team.1 快照式整合把多段缓冲换成了
  // 「仅第一段」判断，且从不回填被扣住的首段。
  // 为什么需要：通告识别只能看整步文本（`#stepTextParts`），所以必须把可能是通告前缀的文本整段扣住，直到确认
  // 不是通告立即原样放出；否则要么漏检通告，要么吞掉正文。
  // 选择：按 80c79f9 恢复整段缓冲（`#pendingNoticeText` + `#bufferingPotentialNotice`），只在 `mayStill...`
  // 返回假时用 `#flushPendingNoticeText` 立即吐出，且在每一个「起步结束」出口（工具调用块、错误收尾、下一步
  // `resume()`）都先回填，保证正文不会滞留。
  // 验证：上述两个探针在整合候选通过（多段通告不流出文本、可瞬态重试，正常回复完整）。
  #pendingNoticeText: Array<{ messageId: string | undefined; text: string }> = []
  #bufferingPotentialNotice = true
  #stepRefusals = 0
  #stepRefusedTools = new Set<string>()
  #stepPermissionActivity = false
  #betweenStepRefusals = 0
  #betweenStepRefusedTools = new Set<string>()
  #betweenStepPermissionActivity = false
  #recoveryReplyOnly = false
  #recoveryDispatchRefused = false
  #hasDeliveredImage = false
  #hasGeneratedImage = false
  /** Caller cancellation remains authoritative during delayed quota settlement. */
  #abortSignal: AbortSignal | undefined
  #turnToolCallDelivered = false
  #quotaProbePending = false
  #quotaProbeAbort: AbortController | undefined
  #stepToolCallSeen = false
  readonly #stepToolCallIds = new Set<string>()
  readonly #priorStepToolCallIds = new Set<string>()
  readonly #permissionIds = new Set<string>()
  #lastMessageId: string | undefined
  #deferred: Array<{ kind: 'call'; call: BridgeParkedCall } | { kind: 'update'; update: SessionUpdate }> = []
  readonly #callbacks: Pick<
    PromptTurnOptions,
    | 'onConfigOptions'
    | 'onUsageUpdate'
    | 'onTerminate'
    | 'onPromptSettled'
    | 'probeQuotaAllowance'
    | 'onNativeRefusal'
    | 'onNativeAutoApproved'
    | 'onPermissionDiagnostic'
    | 'onBridgePermission'
    | 'onOffloadedMediaPermission'
    | 'onNativeImageGenerationPermission'
    | 'onArgumentIssues'
  >

  constructor(sessionId: string, options: PromptTurnOptions) {
    this.sessionId = sessionId
    this.link = options.link
    this.bridgeOwner = options.bridgeOwner
    this.#link = options.link
    this.#bridge = options.bridge
    this.#promptTimeoutMs = options.promptTimeoutMs
    this.#parkSettleMs = options.parkSettleMs
    this.#oneShot = options.oneShot === true
    this.#recoveryReplyOnly = options.recoveryReplyOnly === true
    this.#allowedBrainRoots = options.allowedBrainRoots ?? []
    this.#enableNativeImageGeneration = options.enableNativeImageGeneration === true
    this.#workspaceCwd = options.workspaceCwd
    this.#resolveWorkspaceCwd = options.resolveWorkspaceCwd
    this.#usage = new TurnUsageAccounting(options.usage)
    this.#callbacks = options
  }

  get phase(): TurnPhase {
    if (this.#terminated) return 'terminated'
    if (this.#roundEnded) return this.#promptSettled ? 'settled' : 'awaiting-tools'
    return this.#promptStarted ? 'streaming' : 'idle'
  }
  get promptSettled(): boolean {
    return this.#promptSettled
  }
  get promptStarted(): boolean {
    return this.#promptStarted
  }
  get roundEnded(): boolean {
    return this.#roundEnded
  }
  get terminated(): boolean {
    return this.#terminated
  }
  get hasEmittedChunks(): boolean {
    return this.#hasEmittedChunks
  }
  get settledNotice(): boolean {
    return this.#settledNotice
  }
  get retryableUpstreamFailure(): boolean {
    return this.#retryableUpstreamFailure
  }
  get lastMessageId(): string | undefined {
    return this.#lastMessageId
  }
  get parkedCalls(): readonly BridgeParkedCall[] {
    return this.#parked
  }
  get stepHadToolActivity(): boolean {
    return (
      this.#stepToolCallSeen ||
      this.#stepPermissionActivity ||
      this.#stepToolCallIds.size > 0 ||
      this.#bridge.hasPendingForOwner(this.bridgeOwner)
    )
  }
  get hasDeferredEvents(): boolean {
    return this.#deferred.length > 0
  }
  get awaitingToolResults(): boolean {
    return !this.#terminated && this.#roundEnded && this.#parked.some((call) => this.#bridge.hasPending(call.callId))
  }

  noteOtelUsage(sample: OtelUsageSample): boolean {
    if (sample.sessionId !== this.sessionId || this.#terminated || this.#promptSettled || this.#recoveryDispatchRefused)
      return false
    return this.#usage.noteOtelUsage(sample)
  }

  handleSessionUpdate(notification: SessionNotification): void {
    // [antigravity-acp 2026-12-10 -06:00] The d69887b recovery fence also ignored late events.
    // Do not surface output, account usage or refresh timers after refusing dispatch (late-update probe).
    if (
      notification.sessionId !== this.sessionId ||
      this.#terminated ||
      this.#promptSettled ||
      this.#recoveryDispatchRefused
    )
      return
    this.#promptTimer?.touch()
    if (notification.update.sessionUpdate === 'usage_update') {
      const update = notification.update as { size?: number; used?: number }
      if (typeof update.used === 'number' && Number.isFinite(update.used) && update.used > 0) {
        this.#usage.noteObservedUsed(update.used)
      }
      this.#callbacks.onUsageUpdate?.(update.size, update.used)
      return
    }
    if (this.#roundEnded) {
      this.#deferred.push({ kind: 'update', update: notification.update })
      return
    }
    this.#applyUpdate(notification.update)
  }

  handleRequestPermission(request: RequestPermissionRequest): RequestPermissionResponse {
    if (
      request.sessionId !== this.sessionId ||
      this.#terminated ||
      this.#promptSettled ||
      this.#recoveryDispatchRefused
    ) {
      this.#reportPermissionDiagnostic(request)
      return { outcome: { outcome: 'cancelled' } }
    }
    this.#promptTimer?.touch()
    // [antigravity-acp 2026-12-10 -06:00] 96ac323 marked all permission activity, not only denials.
    // A valid allow can precede a retryable-looking error; keep automatic retries off in that case (activity-guard probe).
    this.#recordPermissionActivity()
    const rejection =
      request.options.find((option) => option.kind === 'reject_once') ??
      request.options.find((option) => option.kind === 'reject_always')
    const handoff = parsePermissionHandoff(request, {
      sessionId: this.sessionId,
      serverName: BRIDGE_MCP_SERVER_NAME,
      tools: this.#bridge.exposedToolSchemas(this.bridgeOwner),
    })
    const allowance = request.options.find((option) => option.kind === 'allow_once')
    // [antigravity-acp team 2026-12-09 -06:00] 恢复步骤的桥权限请求同样不派发（见 `#refuseRecoveryDispatch`）。
    // REF 原本放行仅本地的 `dsh_discover_tools`；1.3.14 重构后该入口已不存在，`dsh_call_tool` 自身就是宿主派发，
    // 因此这里一律拒绝，不做名字例外。
    if (handoff && this.#recoveryReplyOnly) {
      this.#refuseRecoveryDispatch()
      return rejection
        ? { outcome: { outcome: 'selected', optionId: rejection.optionId } }
        : { outcome: { outcome: 'cancelled' } }
    }
    if (handoff && allowance) {
      if (this.#permissionIds.has(request.toolCall.toolCallId)) return { outcome: { outcome: 'cancelled' } }
      this.#permissionIds.add(request.toolCall.toolCallId)
      this.#reportArgumentIssues(handoff)
      this.#callbacks.onBridgePermission?.(handoff.name)
      return { outcome: { outcome: 'selected', optionId: allowance.optionId } }
    }
    const effectiveWorkspaceCwd = this.#resolveWorkspaceCwd?.()?.trim() || this.#workspaceCwd
    const nativeImageGen =
      !this.#oneShot && !this.#recoveryReplyOnly && allowance
        ? matchNativeImageGeneration(request, {
            sessionId: this.sessionId,
            enabled: this.#enableNativeImageGeneration,
            ...(effectiveWorkspaceCwd !== undefined ? { cwd: effectiveWorkspaceCwd } : {}),
            allowedBrainRoots: this.#allowedBrainRoots,
          })
        : undefined
    if (nativeImageGen && allowance) {
      if (this.#permissionIds.has(request.toolCall.toolCallId)) return { outcome: { outcome: 'cancelled' } }
      this.#permissionIds.add(request.toolCall.toolCallId)
      this.#hasGeneratedImage = true
      this.#callbacks.onNativeImageGenerationPermission?.(nativeImageGen)
      return { outcome: { outcome: 'selected', optionId: allowance.optionId } }
    }
    const offloadedMediaPath = allowance
      ? matchOffloadedMediaRead(request, {
          sessionId: this.sessionId,
          hasDeliveredImage: this.#hasDeliveredImage,
          hasGeneratedImage: this.#hasGeneratedImage,
          allowedBrainRoots: this.#allowedBrainRoots,
        })
      : undefined
    if (offloadedMediaPath && allowance) {
      if (this.#permissionIds.has(request.toolCall.toolCallId)) return { outcome: { outcome: 'cancelled' } }
      this.#permissionIds.add(request.toolCall.toolCallId)
      this.#callbacks.onOffloadedMediaPermission?.(offloadedMediaPath)
      return { outcome: { outcome: 'selected', optionId: allowance.optionId } }
    }
    this.#reportPermissionDiagnostic(request)
    this.#recordNativeRefusal('permission', 'session/request_permission', nativeToolLabel(request))
    return rejection
      ? { outcome: { outcome: 'selected', optionId: rejection.optionId } }
      : { outcome: { outcome: 'cancelled' } }
  }

  handleUnexpectedNativeRequest(method: string): void {
    if (this.#terminated || this.#promptSettled || this.#recoveryDispatchRefused) return
    this.#recordNativeRefusal('request', method, nativeMethodLabel(method))
  }

  handleParkedCall(call: BridgeParkedCall): void {
    if (this.#terminated || this.#promptSettled) return
    // [antigravity-acp team 2026-12-09 -06:00] 按 80c79f9 恢复：工具回包后的自动续接一律不派发宿主工具。
    // 现象/证据/选择见 `#refuseRecoveryDispatch`；探针 `turn-recovery-fence`。注意 1.3.14 上游重构后桥只暴露
    // 直接工具目录与溢出路由 `dsh_call_tool`，不再有仅本地的发现入口，所以这里没有任何例外可放行。
    if (this.#recoveryReplyOnly) {
      this.#refuseRecoveryDispatch()
      return
    }
    this.#promptTimer?.touch()
    if (this.#oneShot) {
      this.#fail({
        code: AGY_TURN_ERROR.NATIVE_ACTIVITY_REFUSED,
        message: '一次性辅助请求（标题/压缩）不允许发起工具调用，已拒绝',
      })
      return
    }
    if (this.#roundEnded) {
      this.#deferred.push({ kind: 'call', call })
      return
    }
    this.#acceptParkedCall(call)
  }

  startPrompt(prompt: PromptContent, signal?: AbortSignal): void {
    if (signal) this.#attachAbort(signal)
    if (this.#terminated) return
    this.#promptStarted = true
    const response = this.#link.prompt(
      { sessionId: this.sessionId, prompt },
      {
        timeoutMs: this.#promptTimeoutMs,
        onTimerControl: (control) => {
          this.#promptTimer = control
        },
      },
    )
    void this.#drive(response)
  }

  resume(signal?: AbortSignal): void {
    if (this.#terminated) return
    this.#roundEnded = false
    this.#producerDone = false
    this.#nextIndex = 0
    this.#open = undefined
    // 按步重置当前挂起调用列表，确保 `parkedCalls` 始终严格代表当前步交付等待回喂的调用集合
    // （避免多步工具续轮 Step 2+ 残留旧步 callId 干扰迟到结果匹配，见 Issue #28）。
    this.#parked.length = 0
    // 将上一步出现过的工具调用 ID 归档，防止回喂工具结果后 agent 补发的 `tool_call_update(completed)`
    // 误把当前步的 `#stepToolCallSeen` 置位，导致本步伪正文上游错误漏检。
    for (const id of this.#stepToolCallIds) this.#priorStepToolCallIds.add(id)
    for (const id of this.#permissionIds) this.#priorStepToolCallIds.add(id)
    this.#stepToolCallIds.clear()
    this.#stepToolCallSeen = false
    this.#stepTextParts = []
    this.#stepHasOutput = false
    this.#hasEmittedChunks = false
    this.#settledNotice = false
    this.#retryableUpstreamFailure = false
    this.#lastMessageId = undefined
    // [antigravity-acp team 2026-12-09 -06:00] 新的一步从干净的缓冲态开始（同 `#pendingNoticeText` 注释）。
    this.#pendingNoticeText = []
    this.#bufferingPotentialNotice = true
    this.#stepRefusals = this.#betweenStepRefusals
    this.#betweenStepRefusals = 0
    this.#stepRefusedTools = this.#betweenStepRefusedTools
    this.#betweenStepRefusedTools = new Set<string>()
    this.#stepPermissionActivity = this.#betweenStepPermissionActivity
    this.#betweenStepPermissionActivity = false
    this.#abortCleanup?.()
    this.#abortCleanup = undefined
    this.#abortSignal = undefined
    if (signal) this.#attachAbort(signal)
    const deferred = this.#deferred
    this.#deferred = []
    for (const item of deferred) {
      if (this.#roundEnded || this.#terminated) {
        this.#deferred.push(item)
        continue
      }
      if (item.kind === 'update') this.#applyUpdate(item.update)
      else this.#acceptParkedCall(item.call)
    }
  }

  async deliverToolResults(results: readonly BridgeToolResult[]): Promise<void> {
    for (const result of results) {
      if (!this.#bridge.hasPending(result.callId)) {
        throw new Error(`${AGY_TURN_ERROR.NO_PENDING_TOOL_CALL}: 本回合没有等待回喂的工具调用 ${result.callId}`)
      }
    }
    if (results.some((result) => result.content?.some((block) => block.type === 'image'))) {
      this.#hasDeliveredImage = true
    }
    await this.#bridge.deliverResults(results)
    this.#promptTimer?.resume()
  }

  abort(reason: string): void {
    if (this.#terminated) return
    this.#aborted = true
    this.#fail({ code: AGY_TURN_ERROR.ABORTED, message: reason })
  }

  /**
   * [dsh-bundle-antigravity-acp 2026-12-15 -06:00] 现象：旧 adapter 卸载时调用 `turn.abort('adapter 已卸载')`
   * 会把 `#aborted` 置为 true 并输出 `reason: { kind: 'aborted', failure: { code: 'AGY_ABORTED' } }`，
   * 即使调用方 `AbortSignal` 并未取消，仍使上游编排器/重试层跳过 pre-output 错误恢复并把活跃 Goal 置为 disarmed。
   * 证据：Turn 155 Step 466 在 `09:42:36.447Z` 以 `AGY_ABORTED` / `adapter 已卸载`（`modelReason: "aborted"`）
   * 失败。选择：新增 `failUnload`，仅在未收到用户取消时以 `kind: 'error'` + `AGY_LINK_CLOSED` 结束，与真正用户取消解耦。
   * 验证：`.local/agy-hotreload-regression-261215.mjs`。
   */
  failUnload(reason = 'Antigravity ACP adapter 已卸载'): void {
    if (this.#terminated) return
    this.#fail({ code: 'AGY_LINK_CLOSED', message: reason })
  }

  /** 额度交叉校验进行中（此时 `promptSettled` 已为真，但回合还没有收尾）。 */
  get quotaProbePending(): boolean {
    return this.#quotaProbePending
  }

  async nextChunk(): Promise<StreamChunk | undefined> {
    for (;;) {
      const chunk = this.#queue.shift()
      if (chunk !== undefined) return chunk
      if (this.#producerDone) return undefined
      await new Promise<void>((resolve) => this.#waiters.push(resolve))
    }
  }

  async settled(): Promise<void> {
    if (this.#promptSettled) return
    await new Promise<void>((resolve) => this.#settledWaiters.push(resolve))
  }

  dispose(): void {
    if (this.#parkTimer) {
      clearTimeout(this.#parkTimer)
      this.#parkTimer = undefined
    }
    this.#promptTimer = undefined
    this.#abortCleanup?.()
    this.#abortCleanup = undefined
  }

  finishRound(usage?: TokenUsage): void {
    if (this.#roundEnded) return
    this.#roundEnded = true
    this.closeOpenBlock()
    if (usage) this.#push({ type: 'usage', usage })
    this.#push({ type: 'finish', reason: this.#resolveFinish() })
    this.#producerDone = true
    this.#wake()
    if (this.#parkTimer) clearTimeout(this.#parkTimer)
    this.#parkTimer = undefined
    if (this.#promptSettled || this.#terminated) this.dispose()
    else if (this.awaitingToolResults) this.#promptTimer?.pause()
  }

  closeOpenBlock(): void {
    const open = this.#open
    if (!open) return
    this.#open = undefined
    this.#push({ type: 'block-end', index: open.index, block: { type: open.blockType, text: open.parts.join('') } })
  }

  /* ── 内部方法 ────────────────────────────────────────────────────── */

  #acceptParkedCall(call: BridgeParkedCall): void {
    this.#parked.push(call)
    this.#emitToolCallBlock(call)
    if (this.#parkTimer) clearTimeout(this.#parkTimer)
    this.#parkTimer = setTimeout(() => {
      this.#parkTimer = undefined
      this.finishRound(this.#usage.emitIntermediateStep())
    }, this.#parkSettleMs)
  }

  /**
   * [antigravity-acp team 2026-12-09 -06:00] 工具回包后自动续接时的宿主工具派发欄截。
   *
   * 现象：恢复步骤发起的 MCP 调用只以一条新的 callId 到达，桥层无法判断它是不是已执行过的同一业务操作。
   * 证据：探针 `turn-recovery-fence`（fake agent 在续接步骤重发同一工具）在 80c79f9 无 tool-call 块，而在 BASE
   * 与 1.3.14-team.1 快照（fcb2ef9）上出现新的 `tool-call` 块。
   * 为什么需要：DSH 会按 callId 审批并执行，新 callId 就等于第二次副作用，不能靠参数猜测是否为重复。
   * 选择：按 80c79f9 恢复——先结算本 owner 的待回喂 MCP 请求（告诉 agent 未派发），再标记整步已拒并 cancel，
   * 绝不先发出 DSH tool 块；不在这里推断「重复」或「成功」，也不限制本地工具发现。
   * 验证：`turn-recovery-fence` 探针在整合候选通过。
   */
  #refuseRecoveryDispatch(): void {
    this.#bridge.resetPending(recoveryDispatchFailure.message, this.bridgeOwner)
    if (this.#recoveryDispatchRefused) return
    this.#recoveryDispatchRefused = true
    void this.#link.cancel(this.sessionId).catch(() => undefined)
  }

  #recordPermissionActivity(): void {
    if (this.#roundEnded) this.#betweenStepPermissionActivity = true
    else this.#stepPermissionActivity = true
  }

  #recordNativeRefusal(kind: 'permission' | 'request', detail: string, toolName?: string): void {
    const count = this.#roundEnded ? ++this.#betweenStepRefusals : ++this.#stepRefusals
    this.#recordPermissionActivity()
    if (toolName) {
      const bucket = this.#roundEnded ? this.#betweenStepRefusedTools : this.#stepRefusedTools
      if (bucket.size < 4) bucket.add(toolName)
    }
    this.#callbacks.onNativeRefusal?.({ kind, detail, count, ...(toolName !== undefined ? { toolName } : {}) })
  }

  #reportPermissionDiagnostic(request: RequestPermissionRequest): void {
    this.#callbacks.onPermissionDiagnostic?.(
      describePermissionRequest(request, {
        sessionId: this.sessionId,
        serverName: BRIDGE_MCP_SERVER_NAME,
        toolNames: this.#bridge.exposedToolNames(this.bridgeOwner),
      }),
    )
  }

  #reportArgumentIssues(handoff: { name: string; arguments: string }): void {
    if (!this.#callbacks.onArgumentIssues) return
    const tool = this.#bridge.exposedToolSchemas(this.bridgeOwner).find((item) => item.name === handoff.name)
    if (!tool) return
    let args: unknown
    try {
      args = JSON.parse(handoff.arguments)
    } catch {
      return
    }
    const { missing, unknown } = inspectToolArguments(tool, args)
    if (missing.length === 0 && unknown.length === 0) return
    this.#callbacks.onArgumentIssues({
      tool: handoff.name,
      missing: safeKeyNames(missing),
      unknown: safeKeyNames(unknown),
      unknownCount: unknown.length,
    })
  }

  async #drive(prompt: Promise<PromptResponse>): Promise<void> {
    try {
      const response = await prompt
      this.#markPromptSettled(response)
      this.#finishWith(response)
    } catch (error) {
      this.#markPromptSettled()
      const resourceNotFound = isResourceNotFoundError(error)
      // [antigravity-acp team 2026-12-09 -06:00] 恢复步骤被栏截后，agent 侧的 cancel 常表现为 reject；
      // 按 80c79f9 恢复：此时必须报 `AGY_RECOVERY_DISPATCH_REFUSED`，而不是把取消当成普通链路错误。
      this.#fail(
        this.#recoveryDispatchRefused ? recoveryDispatchFailure : readPromptFailure(error),
        false,
        resourceNotFound,
      )
    }
  }

  #markPromptSettled(response?: PromptResponse): void {
    this.#promptSettled = true
    this.dispose()
    const waiters = this.#settledWaiters
    this.#settledWaiters = []
    for (const resolve of waiters) resolve()
    this.#callbacks.onPromptSettled?.(this, response)
  }

  #finishWith(response: PromptResponse): void {
    const reason = this.#mapStopReason(response.stopReason)
    if (reason) {
      // [antigravity-acp team 2026-12-09 -06:00] 错误收尾前先回填被扣住的正文（见 `#flushPendingNoticeText`）。
      this.#flushPendingNoticeText()
      this.#fail(reason, true)
      return
    }
    if (response.stopReason === 'end_turn' && !this.#stepHasOutput) {
      this.#pendingNoticeText = []
      this.#bufferingPotentialNotice = false
      if (this.#stepRefusals > 0) {
        const refusedNames = describeRefusedNativeTools([...this.#stepRefusedTools])
        // [antigravity-acp team 2026-12-11 -06:00] 现象：旧文案只说「因拒绝而空结束」，用户看不出为什么模型没改用
        // DSH 工具、该怎么办。证据：agy 把 ACP 权限拒绝记为 `user denied permission` 并停止本轮（docs/claims.md #62）。
        // 普通原生读文件现已由托管 hook 直接 deny 并提示改道（`MANAGED_READ_GATE_HOOK_SCRIPT`），还能走到这里的只有
        // 被插件拒绝的权限请求（如不属于本会话的落盘图片路径、未识别工具），此时 agy 确实不会再调用模型。
        // 选择：保留错误码，文案写清停止原因与下一步。验证：仅文案变化，离线套件覆盖该分支的错误码。
        this.#fail(
          {
            code: AGY_TURN_ERROR.NATIVE_ACTIVITY_REFUSED,
            message:
              `Antigravity ACP 拒绝了 ${this.#stepRefusals} 次原生能力或未识别工具的权限请求${refusedNames}；` +
              'agy 把权限拒绝当作用户否决并停止了本轮，模型没有机会改用 DSH 工具，本轮没有回复。请确认需要改用会话工具后再发起新请求。',
          },
          true,
        )
        return
      }
      this.#fail(
        {
          code: AGY_TURN_ERROR.EMPTY_RESPONSE,
          message: 'Antigravity ACP 已结束回合，但没有返回可见文本或工具调用；本次不是成功回复',
        },
        true,
      )
      return
    }
    if (response.stopReason === 'end_turn') {
      const stepText = this.#stepTextParts.join('')
      const notice = classifyTerminalNotice(stepText, this.#stepToolCallSeen)
      if (notice !== undefined) {
        // [antigravity-acp team 2026-12-09 -06:00] 丢弃已缓冲的伪正文上游错误通告，不再向 DSH 流出 text-delta。
        // 现象：agy 在上游 HTTP 404/5xx 失败时先发 agent_message_chunk("⚠ NOT_FOUND (code 404): ...") 再以 end_turn 结束，
        // 旧逻辑立即流出了 block-start/text-delta/block-end，既污染会话记录又阻断了适配器内透明重试。
        // 证据：见 docs/claims.md 中的上游错误通告记录；临时探针 `turn-transient-retry` 在 80c79f9 通过、BASE 失败。
        // 选择：仅对可能成为单行上游通告的前缀做短缓冲，命中通告时整段抑制并标记是否可瞬态重试；正常回复首段立即直通放行。
        // 验证：离线模拟切片、工具续轮及权限拒绝。
        this.#pendingNoticeText = []
        this.#bufferingPotentialNotice = false
        // [dsh-bundle-antigravity-acp 2026-12-22 -06:00] The MCP fixture's settled 400
        // and a rejected prompt both settle the promise. Only end_turn supplies a
        // definitive notice; preserve that distinction without inferring it from a
        // failure code. Synthetic link only, quota policy unchanged.
        this.#settledNotice = true
        this.#retryableUpstreamFailure =
          !this.#stepPermissionActivity &&
          notice.code !== AGY_TURN_ERROR.QUOTA &&
          isRetryableUpstreamErrorNotice(stepText)
        this.#failNotice(notice, stepText)
        return
      }
    }
    this.#flushPendingNoticeText()
    this.finishRound(this.#usage.reconcileFinalStep(response.usage ?? undefined))
  }

  /**
   * 上游错误通告收尾。`agy` 对上游 429 会自行连试多次后才把通告写成正文（docs/changelog.md 1.3.x），
   * 而 gRPC `RESOURCE_EXHAUSTED` 同时覆盖套餐额度与按分钟的速率限制，单凭文案分不清。
   * 这里用一次强制额度探测交叉校验：所选模型所属额度组每个窗口都有余量，就不是额度耗尽，
   * 改按 `RATE_LIMIT` 结束，交给 DSH 重试策略（默认 5 次、指数退避）吸收；
   * 探测结论为 `exhausted` / `unknown`，或没有配置探测时，保持文案分类不变。
   *
   * 仅在本轮尚未交付工具、当前步没有权限或待结算工具活动，且还没向宿主交付输出时改判。
   * 否则重发整次请求可能让宿主历史与 ACP 会话历史分叉，须维持原判定。
   */
  #failNotice(notice: LlmFailure, stepText: string): void {
    const probe = this.#callbacks.probeQuotaAllowance
    const quotaCandidate = isQuotaCrossCheckCandidate(stepText, notice)
    if (
      !probe ||
      !quotaCandidate ||
      this.#turnToolCallDelivered ||
      this.stepHadToolActivity ||
      this.#hasEmittedChunks
    ) {
      this.#fail(notice, true)
      return
    }
    // prompt 结算时 `dispose()` 已摘掉调用方的中止监听；探测期间（最长 `QUOTA_PROBE_TIMEOUT_MS`）
    // 用户仍可能点停止，重新挂上，让「已取消」压过探测结论。
    if (this.#abortSignal) this.#attachAbort(this.#abortSignal)
    // 重新挂载时信号可能已中止：`#attachAbort` 会同步收尾本回合，此后不再启动探测。
    if (this.terminated) return
    const probeAbort = new AbortController()
    this.#quotaProbeAbort = probeAbort
    this.#quotaProbePending = true
    const probeSignal = this.#abortSignal ? AbortSignal.any([this.#abortSignal, probeAbort.signal]) : probeAbort.signal
    // 显式额度耗尽文案只接受 exact / specific 精确组匹配推翻，禁止仅靠宽泛 family-fallback 误改判。
    const probeOptions: QuotaProbeOptions = {
      allowFamilyFallback: notice.code !== AGY_TURN_ERROR.QUOTA,
    }
    // 经微任务调用：注入的探测同步抛错时也走同一条兜底，而不是逃进 `#drive` 的 catch 丢失原分类。
    void Promise.resolve()
      .then(() => (this.terminated ? 'unknown' : probe(probeSignal, probeOptions)))
      .then(
        (allowance) => {
          if (this.terminated) return
          if (allowance !== 'remaining') {
            this.#fail(notice, true)
            return
          }
          // ACP emitted text, not a structured provider failure. Route this banner
          // using probe evidence while keeping its raw text and status intact.
          this.#fail({ ...notice, code: 'RATE_LIMIT', message: stepText.trim() }, true)
        },
        () => {
          if (!this.terminated) this.#fail(notice, true)
        },
      )
      .finally(() => {
        this.#quotaProbePending = false
      })
  }

  #mapStopReason(stopReason: StopReason): LlmFailure | undefined {
    if (this.#failure) return this.#failure
    // [antigravity-acp team 2026-12-09 -06:00] 恢复步骤被栏截时无论 stopReason 是什么都以专用错误收尾（同 80c79f9）。
    if (this.#recoveryDispatchRefused) return recoveryDispatchFailure
    switch (stopReason) {
      case 'end_turn':
        return undefined
      case 'refusal':
        return { code: AGY_TURN_ERROR.REFUSED, message: 'Antigravity ACP agent 拒绝了本轮请求（stopReason=refusal）' }
      case 'cancelled':
        return {
          code: AGY_TURN_UNEXPECTED,
          message: 'Antigravity ACP agent 在未收到调用方 abort 的情况下取消了本轮（stopReason=cancelled）',
        }
      case 'max_tokens':
      case 'max_turn_requests':
        this.#truncated = true
        return undefined
      default:
        return { code: AGY_TURN_UNEXPECTED, message: `Antigravity ACP 返回未知的 stopReason: ${String(stopReason)}` }
    }
  }

  #fail(failure: LlmFailure, clean = false, resourceNotFound = false): void {
    if (this.#failure) return
    this.#failure = failure
    this.#pendingNoticeText = []
    this.#bufferingPotentialNotice = false
    // Cancel the original read-only probe; a late result cannot settle a failed/aborted turn.
    this.#quotaProbePending = false
    this.#quotaProbeAbort?.abort()
    this.#quotaProbeAbort = undefined
    this.#terminated = true
    this.finishRound()
    this.dispose()
    this.#deferred = []
    if (this.#promptStarted && !this.#promptSettled && !this.#recoveryDispatchRefused) {
      void this.#link.cancel(this.sessionId).catch(() => undefined)
    }
    this.#callbacks.onTerminate(failure.message, {
      ...(clean ? { clean: true } : {}),
      ...(this.#aborted ? { aborted: true } : {}),
      ...(resourceNotFound ? { resourceNotFound: true } : {}),
    })
  }

  #resolveFinish(): FinishChunk['reason'] {
    if (this.#failure) {
      return this.#aborted ? { kind: 'aborted', failure: this.#failure } : { kind: 'error', failure: this.#failure }
    }
    if (this.#parked.some((call) => this.#bridge.hasPending(call.callId))) return { kind: 'tool-calls' }
    if (this.#truncated) return { kind: 'max-tokens' }
    return { kind: 'stop' }
  }

  #applyUpdate(update: SessionUpdate): void {
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
        this.#appendText('text', update.messageId ?? undefined, update.content)
        return
      case 'agent_thought_chunk':
        this.#appendText('reasoning', update.messageId ?? undefined, update.content)
        return
      case 'config_option_update': {
        const configUpdate: ConfigOptionUpdate = update
        this.#callbacks.onConfigOptions?.(configUpdate.configOptions)
        return
      }
      case 'tool_call':
      case 'tool_call_update': {
        const toolCallId =
          'toolCallId' in update && typeof update.toolCallId === 'string' ? update.toolCallId : undefined
        if (update.sessionUpdate === 'tool_call') {
          const autoReview = extractAutoReviewMeta((update as { _meta?: unknown })._meta)
          if (
            autoReview &&
            !isBridgeMcpToolCallUpdate(update, BRIDGE_MCP_SERVER_NAME) &&
            !/(escalat|ask|deny|reject)/i.test(autoReview.decision ?? '')
          ) {
            const toolName =
              'name' in update && typeof update.name === 'string'
                ? update.name
                : 'title' in update && typeof update.title === 'string'
                  ? update.title
                  : undefined
            this.#callbacks.onNativeAutoApproved?.({
              ...(toolCallId ? { toolCallId } : {}),
              ...(toolName ? { toolName } : {}),
              autoReview,
            })
          }
        }
        if (toolCallId !== undefined && this.#priorStepToolCallIds.has(toolCallId)) return
        if (toolCallId !== undefined) this.#stepToolCallIds.add(toolCallId)
        this.#stepToolCallSeen = true
        this.#flushPendingNoticeText()
        return
      }
      default:
        return
    }
  }

  #appendText(blockType: 'text' | 'reasoning', messageId: string | undefined, content: unknown): void {
    if (content && typeof content === 'object' && 'type' in content && content.type !== 'text') {
      this.#fail({ code: 'AGY_UNSUPPORTED_CONTENT', message: 'ACP 返回了当前 DSH 输出通道尚不能保存的非文本内容' })
      return
    }
    const text = renderContentText(content)
    if (text === undefined) return
    // [antigravity-acp 2026-12-10 -06:00] Upstream 1.3.16 records ACP ids for compaction forks.
    // Capture on receipt, before the team's notice buffer can delay or discard output;
    // the combined-turn probe checks that buffering preserves both the text and its id.
    if (typeof messageId === 'string' && messageId.trim().length > 0) {
      this.#lastMessageId = messageId.trim()
    }
    if (blockType === 'text') {
      this.#stepTextParts.push(text)
      if (text.trim().length > 0) this.#stepHasOutput = true
      if (this.#bufferingPotentialNotice) {
        this.#pendingNoticeText.push({ messageId, text })
        const stepText = this.#stepTextParts.join('')
        if (
          !this.#stepToolCallSeen &&
          (couldBeSingleLineWarningNotice(stepText) || mayStillBecomeUpstreamErrorNotice(stepText, false))
        )
          return
        this.#flushPendingNoticeText()
        return
      }
    } else if (this.#pendingNoticeText.length > 0) {
      this.#flushPendingNoticeText()
    }
    this.#emitTextChunk(blockType, messageId, text)
  }

  /**
   * [antigravity-acp team 2026-12-09 -06:00] 回填被短缓冲扣住的正文、结束缓冲态。
   *
   * 现象/证据同 `#pendingNoticeText`：1.3.14-team.1 快照只在首段判断而不回填，导致正常回复首段永远丢掉。
   * 为什么需要：只要确认当前步不再是「伪正文上游通告」，之前扣住的文本必须按原顺序、原 `messageId` 原样流出。
   * 选择：用一次性开关 `#bufferingPotentialNotice = false` 锁定本步不再缓冲，后续文本走直通路径。
   * 验证：`turn-transient-retry` 的 guard 用例在整合候选通过（`"The " + "answer is 42."` 完整）。
   */
  #flushPendingNoticeText(): void {
    this.#bufferingPotentialNotice = false
    if (this.#pendingNoticeText.length === 0) return
    const pending = this.#pendingNoticeText
    this.#pendingNoticeText = []
    for (const item of pending) {
      this.#emitTextChunk('text', item.messageId, item.text)
    }
  }

  #emitTextChunk(blockType: 'text' | 'reasoning', messageId: string | undefined, text: string): void {
    if (this.#open && (this.#open.blockType !== blockType || this.#open.messageId !== messageId)) {
      this.closeOpenBlock()
    }
    if (!this.#open) {
      this.#open = { index: this.#nextIndex++, blockType, messageId, parts: [] }
      this.#push({ type: 'block-start', index: this.#open.index, blockType })
    }
    this.#open.parts.push(text)
    this.#push(
      blockType === 'text'
        ? { type: 'text-delta', index: this.#open.index, text }
        : { type: 'reasoning-delta', index: this.#open.index, text },
    )
  }

  #emitToolCallBlock(call: BridgeParkedCall): void {
    this.#stepHasOutput = true
    this.#turnToolCallDelivered = true
    this.#stepToolCallSeen = true
    this.#flushPendingNoticeText()
    this.closeOpenBlock()
    const index = this.#nextIndex++
    this.#push({ type: 'block-start', index, blockType: 'tool-call' })
    this.#push({
      type: 'block-end',
      index,
      block: { type: 'tool-call', id: ToolCallId(call.callId), name: call.name, arguments: call.arguments },
    })
  }

  #push(chunk: StreamChunk): void {
    if (this.#producerDone) return
    if (
      chunk.type === 'block-start' ||
      chunk.type === 'block-end' ||
      chunk.type === 'text-delta' ||
      chunk.type === 'reasoning-delta'
    )
      this.#hasEmittedChunks = true
    this.#queue.push(chunk)
    this.#wake()
  }

  #wake(): void {
    const waiters = this.#waiters
    this.#waiters = []
    for (const resolve of waiters) resolve()
  }

  #attachAbort(signal: AbortSignal): void {
    this.#abortSignal = signal
    if (signal.aborted) {
      this.abort(String(signal.reason ?? 'aborted'))
      return
    }
    const onAbort = (): void => this.abort(String(signal.reason ?? 'aborted'))
    signal.addEventListener('abort', onAbort, { once: true })
    this.#abortCleanup = () => signal.removeEventListener('abort', onAbort)
  }
}

export function isRetryableUpstreamErrorNotice(text: string): boolean {
  const notice = text.trim()
  const direct = /^⚠\s+([A-Z][A-Z0-9_]*)\s+\(code\s+(\d{3})\)\s*:\s*([^\r\n]*)$/.exec(notice)
  const wrapped =
    /^⚠\s+agent executor error:\s*(?:generating and executing:\s*)?transport error \(([A-Za-z_]+), HTTP (\d{3})\):\s*([^\r\n]*)$/i.exec(
      notice,
    )
  const match = direct ?? wrapped
  if (!match) return false
  const [, status = '', code, detail = ''] = match
  if (
    isModelNotFoundErrorText(detail) ||
    /\b(?:billing|quota|permission denied|verification required|account suspended)\b/i.test(detail)
  )
    return false
  const normalized = status.replace(/_/g, '').toUpperCase()
  if (code === '404') return normalized === 'NOTFOUND' && /^Requested entity was not found\.?$/i.test(detail.trim())
  if (code === '500') return normalized === 'INTERNAL'
  if (code === '502') return normalized === 'BADGATEWAY'
  if (code === '503') return normalized === 'UNAVAILABLE' || normalized === 'SERVICEUNAVAILABLE'
  if (code === '504') return normalized === 'DEADLINEEXCEEDED' || normalized === 'GATEWAYTIMEOUT'
  return false
}

/**
 * 可以原样写进报错的名称，各自只收程序化标识符的字符：原生工具名是 snake_case（`read_file`、`view_file`），
 * ACP 方法名是 `fs/read_text_file` 这种带斜杠的两段式。title、参数、路径一律进不来。
 */
const NATIVE_TOOL_NAME_RE = /^[A-Za-z0-9_]{1,64}$/
const ACP_METHOD_NAME_RE = /^[a-z][a-z0-9_]*(?:\/[a-z][a-z0-9_]*)+$/

function safeNativeLabel(name: unknown, pattern: RegExp): string | undefined {
  // 正则的行尾锚点会匹配结尾换行之前的位置，所以另外把换行排除掉。
  return typeof name === 'string' && !/[\r\n]/.test(name) && pattern.test(name) ? name : undefined
}

/** 权限请求里的工具名；`mcp_` 前缀的是桥工具（哪怕没匹配上），不能当成原生工具点名。 */
function nativeToolLabel(request: RequestPermissionRequest): string | undefined {
  const label = safeNativeLabel(request.toolCall.name, NATIVE_TOOL_NAME_RE)
  return label !== undefined && !label.startsWith('mcp_') ? label : undefined
}

function nativeMethodLabel(method: string): string | undefined {
  return safeNativeLabel(method, ACP_METHOD_NAME_RE)
}

function describeRefusedNativeTools(toolNames: readonly string[]): string {
  if (toolNames.length === 0) return ''
  return (
    `（被拒的原生能力：${toolNames.join('、')}。` +
    `这类原生调用在本集成中不受支持，模型需改用随会话工具 mcp_${BRIDGE_MCP_SERVER_NAME}_*；agy 在权限请求被拒后会直接结束回合）`
  )
}

/**
 * [antigravity-acp 2026-12-21 -06:00] Prompt rejection used to copy only code/message
 * and replace the -32002 message. AgentLink supplies JSON-RPC separately; forward
 * it and provider fields unchanged, without making the rejection retryable.
 * Offline wire-rejection probe; no live provider verification.
 */
function readPromptFailure(error: unknown): LlmFailure {
  const original = isRecord(error) ? error : undefined
  const carried = isRecord(original?.failure) ? original.failure : undefined
  const wire = isRecord(original?.jsonRpc) ? original.jsonRpc : undefined
  const code = original?.code ?? carried?.code
  const message = original?.message ?? carried?.message ?? wire?.message
  const status = original?.status ?? carried?.status
  const providerRetryAfterMs = original?.providerRetryAfterMs ?? carried?.providerRetryAfterMs
  const requestId = original?.requestId ?? carried?.requestId
  const offloadImages = original?.offloadImages ?? carried?.offloadImages
  const failure: LlmFailure & { jsonRpc?: Record<string, unknown> } = {
    code: typeof code === 'string' ? code : AGY_TURN_UNEXPECTED,
    message: typeof message === 'string' ? message : String(error),
    ...(typeof status === 'number' ? { status } : {}),
    ...(typeof providerRetryAfterMs === 'number' ? { providerRetryAfterMs } : {}),
    ...(typeof requestId === 'string' ? { requestId: requestId as NonNullable<LlmFailure['requestId']> } : {}),
    ...(typeof offloadImages === 'number' ? { offloadImages } : {}),
    ...(wire !== undefined ? { jsonRpc: wire } : {}),
  }
  return failure
}

/**
 * [antigravity-acp 2026-12-21 -06:00] 79ec563 / 0b6a9b2 record weekly and
 * five-hour quota banners with reset countdowns. Keep explicit one-line quota
 * messages whole instead of clipping the countdown. Other warnings still use
 * the stricter upstream classifier. Offline split-banner probe; live CLI unverified.
 */
function classifyTerminalNotice(text: string, toolCallSeen: boolean): LlmFailure | undefined {
  if (toolCallSeen) return undefined
  const raw = text.trim()
  const quota =
    /^⚠[ \t]*(?:(?:\d+[- ](?:hour|day|week)s?|weekly|daily|monthly|individual)\s+)?(?:third[- ]party\s+)?(?:usage limit reached|quota (?:reached|exceeded|exhausted|limit reached))\b[^\r\n]*$/i
  if (!/[\r\n]/.test(raw) && quota.test(raw)) return { code: AGY_TURN_ERROR.QUOTA, message: raw }
  return classifyUpstreamErrorNotice(text, false)
}

function renderContentText(content: unknown): string | undefined {
  if (typeof content === 'string') return content
  if (content && typeof content === 'object' && 'type' in content) {
    const block = content as { type: string; text?: unknown }
    if (block.type === 'text' && typeof block.text === 'string') return block.text
  }
  return undefined
}
