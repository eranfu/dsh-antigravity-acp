/**
 * 方案 A 薄外观 LlmAdapter：
 *
 * 职责严格收敛为对外 `LlmAdapter` 契约与回合编排：
 * - 并发回合索引、对话锁、取消宽限与链路计数委派给 `TurnRegistry`；
 * - 会话打开 / 恢复 / 分叉与模型目录缺失退位冷却委派给 `SessionLifecycleService`；
 * - 会话复用与持久化判断委派给 `SessionCoordinator`；
 * - 单回合流式状态机与 MCP 桥分别委派给 `PromptTurn` 与 `McpToolBridge`。
 */
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { AnyRequest, RequestPermissionRequest, SessionNotification } from '@agentclientprotocol/sdk'
import type {
  ContentBlock,
  GenerateOptions,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  PreparedAdapterCall,
  RequestMessage,
  StreamChunk,
  ToolSchema,
} from '@deepseek-ai/dsh-llm'
import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import { appDataDirOf, geminiDirOf } from '../accounts/isolation.js'
import type { ResolvedAccount } from '../accounts/types.js'
import type { BridgeToolResult, OtelBridgeConfig, OtelUsageSample } from '../bridge/mcp-bridge.js'
import { McpToolBridge } from '../bridge/mcp-bridge.js'
import { createAgyLlmError, registerHostLlmError, throwIfAborted, withAbort } from '../core/abort.js'
import { clearDeterministicTerminalFailure, markDeterministicTerminalFailure } from '../core/errors.js'
import type { AgentLink, AgentLinkHandlers } from '../protocol/agent-link.js'
import { isResourceNotFoundError } from '../protocol/agent-link.js'
import type { QuotaAllowance, QuotaProbeOptions } from '../shared/model-groups.js'
import { PROVIDER_ID } from '../shared/rpc-contract.js'
import type { CatalogStore } from './catalog-store.js'
import { applySessionSelection, selectionNeedsUpdate } from './model-router.js'
import type { ReloadState, RetiredHandoffResult } from './reload-handoff.js'
import { imageCallIds, imageOrigin } from './replay-access.js'
import {
  assertRequestedAccountReady,
  readRequestedAccount,
  readRequestedRoute,
  resolveRequestedAccount,
} from './request-account.js'
import type { LiveSession, TurnDeliveryOutcome } from './session-coordinator.js'
import { evaluateRecordContinuity, SessionCoordinator } from './session-coordinator.js'
import type { LifecycleAccountRef, LifecycleLog } from './session-lifecycle.js'
import {
  AGY_ADAPTER_ERROR,
  buildSessionMeta,
  extractAntigravityTierName,
  SessionLifecycleService,
} from './session-lifecycle.js'
import {
  ContinuationState,
  hasPairedCrossTurnToolSteps,
  incrementalMessages,
  isActionableTurnWakeup,
  isUserTaskInput,
  messageSourceKind,
  outputHash,
  prefixMatches,
  resolveAlignedPrefixOffset,
  reusableSessionKey,
  rotateContinuation,
  routeFingerprint,
  shouldSkipToolResultsForRecord,
} from './session-reuse.js'
import type { SessionStore } from './session-store.js'
import type {
  ColdReplaySpillCache,
  ColdReplaySpillWriter,
  ImageContentOptions,
  ImageReader,
  SpillImageLocatorResolver,
} from './transcript.js'
import {
  buildCompactionDeltaPrompt,
  buildDeltaPrompt,
  buildFullPrompt,
  buildMidTurnHostContent,
  buildToolResultContent,
  buildTransientRetryPrompt,
  createColdReplaySpillCache,
  currentRequestHasToolActivity,
  currentRequestHasUnsettledToolActivity,
  hasPriorConversation,
  hasPriorProviderConversation,
  lastAssistantFromOtherProvider,
} from './transcript.js'
import type { ActiveConversation } from './turn-registry.js'
import { TurnRegistry } from './turn-registry.js'
import type { PromptContent } from './turn-runner.js'
import { AGY_TURN_ERROR, isModelNotFoundErrorText, PromptTurn } from './turn-runner.js'
import { SessionUsageMemory } from './usage-accounting.js'

registerHostLlmError(LlmError)

export const AGY_PROVIDER_ID = PROVIDER_ID
export { AGY_ADAPTER_ERROR, buildSessionMeta, extractAntigravityTierName }
export type AdapterLog = LifecycleLog
export type AdapterAccountRef = LifecycleAccountRef

interface RoundAccount {
  readonly account: AdapterAccountRef
  readonly explicit?: ResolvedAccount
}

export interface AntigravityAdapterOptions {
  catalog: CatalogStore
  getLink: (handlers: AgentLinkHandlers, signal?: AbortSignal, account?: ResolvedAccount) => Promise<AgentLink>
  recycleLink: (link: AgentLink) => Promise<void>
  /** 优雅退位指定污染链路（不中断同进程其它在途并发对话），下一次 `getLink` 冷启新进程。 */
  retireLink?: (link: AgentLink) => Promise<boolean | undefined>
  /** 同一 `(account, model)` 触发进程退位自愈的最小冷却间隔（毫秒，默认 60s，防真下线模型死循环重启）。 */
  modelRecoveryCooldownMs?: number
  /** 上游 `loadCodeAssist` 不可达触发进程退位自愈的最小冷却间隔（毫秒，默认 30s，防断网期间进程重启风暴）。 */
  upstreamUnavailableCooldownMs?: number
  /** 是否在 `session/new` / `resume` / `fork` 后校验 MCP 桥已收到 `tools/list`；默认对真实 `AgentLink` 开启。 */
  verifyMcpPreload?: boolean
  resolveAccount?: () => AdapterAccountRef | undefined
  /** 在新回合、目录发现及冷探测读取账号前同步；不打断同一 prompt 的工具续轮。 */
  beforeResolveAccount?: () => Promise<void>
  /** 兼容仅在 `listModels` 前同步的旧调用方。 */
  beforeListModels?: () => Promise<void>
  /**
   * 额度交叉校验：回合以 429 或额度耗尽通告收尾时强制探测一次所选模型是否还有额度。
   * 返回 `remaining` 时改按 DSH 标准 `RATE_LIMIT` 结束本轮（默认重试集合内）。
   */
  probeQuotaAllowance?: (
    model: string | undefined,
    account?: AdapterAccountRef,
    signal?: AbortSignal,
    options?: QuotaProbeOptions,
  ) => Promise<QuotaAllowance>
  /** 查询指定 DSH 会话是否为分叉/种子会话（`session.header.isSeeded === true`），用于首轮允许平滑 `reset-fresh`。 */
  isSeededSession?: (dshSessionId: string) => boolean
  /** 查询分叉/种子会话的父会话 ID（`session.header.parentSession`），用于首轮尝试标准 ACP `session/fork` 免冷重放。 */
  resolveParentSessionId?: (dshSessionId: string) => string | undefined
  /** 动态解析指定 DSH 会话当前权威工作区目录（`workingDirectory.get(session) ?? session.header.cwd`），避免误用宿主 `process.cwd()`（Issue #29）。 */
  resolveSessionCwd?: (dshSessionId: string | undefined) => string | undefined
  /** 一次性辅助会话（`purpose !== undefined`）关闭后的磁盘清理回调（异步执行 `agy conversations clean --yes <id>`）。 */
  onEphemeralSessionClosed?: (sessionId: string, account?: AdapterAccountRef) => void
  /** 从 `session/new` 响应的 `_meta.antigravity.tier.name` 观察到当前账号订阅套餐名时的回调。 */
  onTierObserved?: (tierName: string, account?: AdapterAccountRef) => void
  onLinkIdle?: (link: AgentLink) => void
  sessionStore?: SessionStore
  reload?: ReloadState
  /**
   * [antigravity-acp team 2026-12-07 -06:00] 宿主是否已注册 `agy-*` 账号 provider。
   *
   * 现象：团队账号插件为每个 Google 账号注册一个 `agy-<slug>` provider（选择器分组
   * 「Antigravity · <email>」），而本桥仍以 `antigravity-acp` 列出同一批模型，用户在选择器里
   * 看到两个重复的 Antigravity 分组。证据：账号插件 `antigravity-adapter.js` 的
   * `AGY_SUBSCRIPTION_PREFIX = 'agy-'` 与按账号发布的 route。为什么需要：模型只能由真实
   * 提供者列一次，否则同一个模型有两个入口，选错就会绕过账号调度。选择：宿主真有一项
   * `agy-*` provider 时本桥的选择器清单返回空，但 `resolveModel`/`prepareCall` 照常工作
   * （已有会话选择与账号插件的委派都还要能解析）。
   * [antigravity-acp team 2026-12-09 -06:00] 1.3.14-team.1 的快照式整合丢了这条过滤（成员在选择器
   * 重新看到 `Antigravity (ACP)` 分组），1.3.15-team.1 的真实合并按 80c79f9 恢复；临时行为探针在
   * 80c79f9 通过、fcb2ef9 与上游 1.3.15 失败、合并后通过。
   */
  hasAccountProviders?: () => boolean
  cwd?: string
  readSettings: () => {
    resumeSessions?: boolean
    cancelGraceMs?: number
    idleRecycleMs?: number
    promptTimeoutMs?: number
    bridgeParkSettleMs?: number
    enableNativeImageGeneration?: boolean
  }
  readImage?: ImageReader
  canReadImages?: () => boolean
  /** 将冷重放被裁消息与中等工具输出写入会话私有 `0700` `cold-replay-history.txt`（缺席或抛错平滑降级）。 */
  spillText?: ColdReplaySpillWriter
  /** 在冷重放落盘前按同会话 5 元组准入与归档祖先链门禁解析图像定位引导。 */
  resolveImageLocators?: SpillImageLocatorResolver
  isIssuedSessionImage?: (id: string, ref: Parameters<ImageReader>[0]) => boolean
  scrubImageError?: (message: string) => string
  canInvokeSessionImageTool?: (input: {
    readonly signal?: AbortSignal
    readonly tools: readonly ToolSchema[]
    readonly sessionId?: string
  }) => boolean
  /** 会话卸载（`releaseConversation`）或适配器销毁时联动清理外层 spill 幂等缓存。 */
  onReleaseSpillCache?: (dshSessionId?: string) => void
  log?: AdapterLog
}

interface InflightDiscovery {
  readonly accountKey: string
  readonly abort: AbortController
  readonly promise: Promise<readonly LlmModelInfo[]>
  waiters: number
}

export class AntigravityAcpAdapter extends LlmAdapter implements AsyncDisposable {
  readonly #bridge: McpToolBridge
  readonly #catalog: CatalogStore
  readonly #coordinator: SessionCoordinator
  readonly #registry: TurnRegistry
  readonly #lifecycle: SessionLifecycleService
  readonly #options: AntigravityAdapterOptions
  readonly #cwd: string
  readonly #handlers: AgentLinkHandlers
  /** 按 `(dshSessionId, sha256)` 缓存冷重放落盘引用，`releaseConversation` / `dispose` 释放。 */
  readonly #spillCache: ColdReplaySpillCache
  /** 按 ACP sessionId 维护跨 Turn 上下文前缀水位与历史 OTel executionId（防晚到 span 串台）。 */
  readonly #usageMemory = new SessionUsageMemory()
  #discoverInflight: InflightDiscovery | undefined
  /** 已观测的全部链路（每个账号一条），空闲回收逐条处理。 */
  readonly #links = new Set<AgentLink>()
  #idleTimer: ReturnType<typeof setTimeout> | undefined
  #activeStreams = 0
  #disposed = false
  get disposed(): boolean {
    return this.#disposed
  }
  #retiredHooks: { onActivity?: () => void; onIdle?: () => void } | undefined

  // [dsh-bundle-antigravity-acp 2026-12-22 -06:00] Loopback MCP + a terminal 400 after
  // tool delivery reproduced SESSION_UNRECOVERABLE: advance(cancelled) already counted
  // the results. Bind one retry to this live request instead of weakening continuity
  // or persisting a reset. Synthetic ACP only; no live provider verification.
  readonly #noticeRetry = new WeakMap<LiveSession, AbortSignal>()

  #rememberNotice(live: LiveSession, turn: PromptTurn, options: GenerateOptions): void {
    if (
      !turn.settledNotice ||
      !turn.promptSettled ||
      turn.hasEmittedChunks ||
      turn.stepHadToolActivity ||
      !options.signal ||
      options.signal.aborted ||
      this.#disposed
    )
      return
    const start = options.messages.findLastIndex(isUserTaskInput) + 1
    if (hasPairedCrossTurnToolSteps(options.messages.slice(start), undefined, { allowMissingExpectedOutput: true })) {
      this.#noticeRetry.set(live, options.signal)
    }
  }

  constructor(options: AntigravityAdapterOptions) {
    super()
    this.#options = options
    this.#catalog = options.catalog
    this.#cwd = options.cwd ?? process.cwd()
    this.#spillCache = createColdReplaySpillCache(options.spillText)
    this.#bridge = new McpToolBridge({
      onToolsListed: (diag) => {
        if (diag.compacted || diag.routedTools > 0) {
          this.#options.log?.info(
            `antigravity-acp: MCP tools/list total=${diag.totalTools} exposed=${diag.exposedTools}` +
              ` routed=${diag.routedTools} bytes=${diag.rawBytes}→${diag.exposedBytes}B` +
              ` estAgy=${diag.estimatedAgyBytes}B (~${diag.estimatedAgyTokens} tok)`,
          )
        }
      },
      onError: (context, error) => {
        this.#options.log?.warn(`antigravity-acp: MCP 桥 ${context}`, error)
      },
    })
    this.#bridge.onOtelUsage((sample) => this.#handleOtelUsage(sample))
    this.#coordinator = new SessionCoordinator(this.#cwd, options.sessionStore)
    this.#registry = new TurnRegistry({
      onLinkIdle: options.onLinkIdle,
      reload: options.reload,
      acquireReloadLock: (key, signal) => this.acquireReloadLock(key, signal),
    })
    this.#handlers = {
      onSessionUpdate: (notification) => this.#dispatchUpdate(notification),
      onRequestPermission: (request) => this.#dispatchPermission(request),
      onUnexpectedAgentRequest: (_method, request) => this.#dispatchUnexpected(request),
    }
    this.#lifecycle = new SessionLifecycleService({
      cwd: this.#cwd,
      resolveCwd: (dshSessionId) => this.#resolveCwd(dshSessionId),
      bridge: this.#bridge,
      catalog: this.#catalog,
      coordinator: this.#coordinator,
      handlers: this.#handlers,
      getLink: options.getLink,
      observeLink: (link) => this.#observeLink(link),
      retainLink: (link) => this.#registry.retainLinkStream(link),
      releaseLink: (link) => this.#registry.releaseLinkStream(link),
      retireLink: options.retireLink
        ? async (link) => {
            const res = await options.retireLink!(link)
            return typeof res === 'boolean' ? res : undefined
          }
        : undefined,
      modelRecoveryCooldownMs: options.modelRecoveryCooldownMs,
      upstreamUnavailableCooldownMs: options.upstreamUnavailableCooldownMs,
      verifyMcpPreload: options.verifyMcpPreload,
      resolveAccount: options.resolveAccount,
      onTierObserved: options.onTierObserved,
      onEphemeralSessionClosed: options.onEphemeralSessionClosed,
      log: options.log,
    })
  }

  get busy(): boolean {
    return this.#activeStreams > 0 || this.#registry.hasActiveOrCancelling
  }

  get hasActiveStreams(): boolean {
    return this.#activeStreams > 0
  }

  setRetiredHooks(hooks: { onActivity?: () => void; onIdle?: () => void } | undefined): void {
    this.#retiredHooks = hooks
  }

  /** 确保本地 loopback 桥已监听并返回 OTel `/v1/traces` 接收配置（供启动 `agy acp` 注入环境变量）。 */
  async ensureOtelConfig(): Promise<OtelBridgeConfig | undefined> {
    if (this.#disposed) return undefined
    if (!this.#bridge.listening) await this.#bridge.start()
    return this.#bridge.otelConfig
  }

  /** 指定 `AgentLink` 上是否仍有活跃流、挂起工具续轮或未确认取消。 */
  isLinkBusy(link: AgentLink): boolean {
    return this.#registry.isLinkBusy(link)
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: 'Antigravity (ACP)' }
  }

  async #syncAccount(signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal)
    if (!this.#disposed && this.#options.beforeResolveAccount) {
      // 单个等待方取消不应中止其他回合共用的同步任务；同步失败则继续使用已验证的隔离配置。
      await withAbort(
        this.#options.beforeResolveAccount().catch(() => undefined),
        signal,
      )
      throwIfAborted(signal)
    }
    if (this.#disposed) {
      throw LlmError.fromFailure({ message: 'Antigravity ACP adapter 已卸载', code: 'AGY_LINK_CLOSED' })
    }
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    // 账号插件已把每个 Google 账号作为独立 provider 列出时，本桥不再重复列同一批模型。
    if (this.#options.hasAccountProviders?.() === true) return []
    if (this.#options.beforeResolveAccount) {
      await this.#syncAccount()
    } else if (this.#options.beforeListModels) {
      await this.#options.beforeListModels().catch(() => undefined)
    }
    if (this.#options.resolveAccount && !this.#options.resolveAccount()) {
      throw LlmError.fromFailure({
        message: '尚未配置 Antigravity 账号，请前往「设置 → 模型账号」添加并登录账号',
        code: AGY_ADAPTER_ERROR.NO_ACCOUNT,
      })
    }
    const models = await this.#catalog.listVisibleModels(provider)
    // agy 内置 Orchestrator 条目只是 CLI 的编排入口，不是可选模型；仍可被 resolveModel 解析。
    return models.filter((model) => !isOrchestratorModelId(model.id))
  }

  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return this.#catalog.resolveModel(provider, model)
  }

  override async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    // [dsh-bundle-antigravity-acp 2026-12-28 +08:00] When @local/dsh-codex-accounts owns Google
    // account routes (`agy-*`) or no standalone account is active yet, per-request `antigravityAccount`
    // arrives in `stream(options)`, not `prepareCall(provider, model)`. Probing `getLink()` without
    // an explicit account here threw `AGY_LAUNCH_FAILED` before `stream()` could supply the account.
    if (
      (this.#options.canReadImages?.() ?? false) &&
      this.#catalog.imageSupported === undefined &&
      !this.#options.hasAccountProviders?.()
    ) {
      if (this.#options.beforeResolveAccount) await this.#syncAccount(signal)
      if (!this.#options.resolveAccount || this.#options.resolveAccount() !== undefined) {
        const link = await this.#options.getLink(this.#handlers, signal)
        this.#observeLink(link)
        this.#registry.notifyIdleIfUnused(link)
        this.#scheduleIdleTimer()
      }
    }
    const resolved = await this.resolveModel(provider, model)
    return {
      model: resolved,
      stream: (options: GenerateOptions) => this.stream(options),
    }
  }

  async *#streamWithRetiredHandoff(options: GenerateOptions, round: RoundAccount): AsyncGenerator<StreamChunk> {
    if (!this.#options.reload || this.#options.reload.retired.size === 0) {
      yield* this.#streamWithConversationLock(options, round)
      return
    }
    const key = reusableSessionKey(options)
    if (!key) {
      yield* this.#streamWithConversationLock(options, round)
      return
    }
    const account = round
    const images = { ...this.#imageOptions(options.signal), ...this.#imageOrigin(options) }
    for (const old of this.#options.reload.retired) {
      if (!old.handoffParked) continue
      const decision = await old.handoffParked(
        key,
        options,
        images,
        account.account.id,
        account.account.dir,
        account.account.revision,
      )
      if (!decision) continue
      if (decision.kind === 'handoff') {
        yield* this.#streamWithConversationLock(
          decision.resetFresh ? this.#applyRetiredReset(options, decision.reason) : options,
          round,
        )
        return
      }
      yield* this.#streamWithConversationLock(options, account, decision.stream)
      return
    }
    yield* this.#streamWithConversationLock(options, round)
  }

  async acquireReloadLock(key: string, signal?: AbortSignal): Promise<() => void> {
    const state = this.#options.reload
    if (!state) return () => {}
    const prior = state.locks.get(key) ?? Promise.resolve()
    let done!: () => void
    const current = new Promise<void>((resolve) => {
      done = resolve
    })
    state.locks.set(key, current)
    try {
      await withAbort(prior, signal)
    } catch (error) {
      done()
      if (state.locks.get(key) === current) state.locks.delete(key)
      throw error
    }
    let released = false
    return () => {
      if (released) return
      released = true
      done()
      if (state.locks.get(key) === current) state.locks.delete(key)
    }
  }

  #applyRetiredReset(options: GenerateOptions, reason?: string): GenerateOptions {
    this.#options.log?.info(
      `antigravity-acp: 挂起工具身份不匹配，保留 DSH 会话并新建 ACP 会话继续${reason ? `（${reason}）` : ''}`,
    )
    return { ...options, antigravityForceFresh: true } as GenerateOptions & { antigravityForceFresh: true }
  }

  continueParked(
    key: string,
    options: GenerateOptions,
    images: ImageContentOptions,
    accountId: string,
    accountDir?: string,
    revision?: number,
  ): AsyncIterable<StreamChunk> | undefined {
    const active = this.#registry.getByKey(key)
    if (
      !active ||
      active.account?.id !== accountId ||
      active.account?.dir !== accountDir ||
      active.account?.revision !== revision
    )
      return undefined
    return this.#continueWithResults(active, options, images)
  }

  async handoffParked(
    key: string,
    options: GenerateOptions,
    images: ImageContentOptions,
    accountId: string,
    accountDir?: string,
    revision?: number,
  ): Promise<RetiredHandoffResult | undefined> {
    if (options.signal?.aborted) return undefined
    const active = this.#registry.getByKey(key)
    if (!active || active.turn.terminated || active.turn.promptSettled || !active.turn.awaitingToolResults) {
      // [antigravity-acp team 2026-12-09 -06:00] 旧回合已被取消但 agent 尚未确认时，先等待收敛再交还新实例，
      // 避免新旧进程并发写同一会话（恢复 7e408d5 的 pendingCancel 串行等待；无挂起也无待确认取消时不接管）。
      const live = this.#coordinator.getLive(key)
      const pending = live ? this.#registry.getPendingCancel(live.sessionId) : undefined
      if (!pending) return undefined
      await this.#awaitRetiredCancelAndRelease(key, live!.link, live!.sessionId, pending.promise, options.signal)
      return { kind: 'handoff', resetFresh: false }
    }
    const tail = active.continuation.extractTrailingToolBatch(options.messages).toolResults
    const sameAccount =
      active.account?.id === accountId && active.account?.dir === accountDir && active.account?.revision === revision
    if (
      sameAccount &&
      matchesParkedCalls(active.turn, tail, this.#bridge) &&
      active.continuation.accepts(options, tail.length)
    ) {
      const stream = this.continueParked(key, options, images, accountId, accountDir, revision)
      return stream ? { kind: 'continue', stream } : undefined
    }
    // [antigravity-acp team 2026-12-09 -06:00] 现象：热更新排空期间，1.3.14-team.1（fcb2ef9 快照整合）把任何工具结果
    // 不匹配都当作 `resetFresh: true` 交还，伪造 toolCallId 与「仅宿主上下文、无工具结果也无任务输入」的请求会被新实例
    // 冷重放进新 ACP 会话（旧回合仍挂起）；而半路切模型/系统提示又因只比对工具结果而继续在旧模型/旧系统提示上续轮。
    // 证据：临时探针 p-reload（forged / passive / 7e408d5 切模型 / 2bfcef9 切系统提示）在 80c79f9 全部通过，在 fcb2ef9
    // 与整合候选上失败；上游 1.3.15 没有热更新移交机制。为什么需要：旧回合在输入已可验证地偏离后永远收不到属于
    // 它的结果，不可验证的输入则绝不能重放未结算的副作用工具调用。选择：按 7e408d5 / 2bfcef9 / 80c79f9 恢复
    // 「精确匹配原地续轮、合法偏离先取消旧回合再移交、不可验证一律抛 AGY_SESSION_UNRECOVERABLE」；`retire()` 仍保持
    // fcb2ef9 语义（退休本身不中止挂起工具），只在输入已合法偏离时取消；取消/释放改由 TurnRegistry 与
    // SessionLifecycleService 承担以适配上游拆分后的结构。验证：p-reload / p-parked-same-adapter 在整合候选通过，
    // 既有离线套件保持通过；macOS 在线多代热更新未实机观测。
    const plan = this.#planRetiredHandoff(key, active, options, accountId, accountDir, revision)
    if (!plan.allow) {
      const message = '无法验证热更新前挂起回合的账号或工具结果。'
      throw createAgyLlmError(message, AGY_ADAPTER_ERROR.SESSION_UNRECOVERABLE)
    }
    this.#options.log?.info(
      `antigravity-acp: 热更新排空期间输入已偏离挂起回合（${plan.reason}），安全终止旧回合并移交新实例接管`,
    )
    await this.#abortRetiredAndRelease(key, active, plan.resetFresh, options.signal)
    return { kind: 'handoff', resetFresh: plan.resetFresh, reason: plan.reason }
  }

  /**
   * [dsh-bundle-antigravity-acp 2026-12-08 -06:00] 退休实例在热更新排空期间遇到合法输入偏离时，
   * 安全取消并排空旧挂起回合，再移交新实例按正常 `#runNewRound` 接管；所有缺待结算工具结果或夹带非法
   * 工具结果的异常请求严格保持 fail-closed，绝不误停在途回合或重放结果未知的副作用调用。
   * 选择：在 `#planRetiredHandoff` 统一前置 `verifyParkedTurnHandoff`，先锚定挂起步骤的 `outputHash`（覆盖原前缀、
   * 历史 `developer` 退休、`compaction/prune` 前缀改写与 `compact-checkpoint`），再逐条校验范围内容零伪造/零重复
   * `toolCallId`，且必须满足「全部挂起工具调用均已结算」或「最后一段助手输出后包含真实任务输入」二者之一，随后再结合账号与
   * `evaluateRecordContinuity` 决定 `session/resume` 原位切配置或 `reset-fresh` 重建。
   * [antigravity-acp team 2026-12-09 -06:00] 由 80c79f9 的 `#planRetiredHandoff` 原样恢复（含 2bfcef9 对 reset-fresh
   * 增量须携带已验证工具结果或真实任务输入的要求）；账号身份改读 `ActiveConversation.account`（fcb2ef9 字段）。
   */
  #planRetiredHandoff(
    key: string,
    active: ActiveConversation,
    options: GenerateOptions,
    accountId: string,
    accountDir?: string,
    revision?: number,
  ): { readonly allow: true; readonly resetFresh: boolean; readonly reason: string } | { readonly allow: false } {
    const sameAccountId = active.account?.id === accountId
    const sameAccountRevision = active.account?.revision === revision
    const sameAccountDir = active.account?.dir === accountDir

    // 同一账号同一 revision 下目录突变为非法身份不一致，必须 fail-closed。
    if (sameAccountId && sameAccountRevision && !sameAccountDir) return { allow: false }

    const live = this.#coordinator.getLive(key)
    if (!live) return { allow: false }

    const verified = verifyParkedTurnHandoff(options.messages, live, active, this.#bridge)
    if (!verified.ok) return { allow: false }

    if (!sameAccountId) return { allow: true, resetFresh: true, reason: '账号已切换' }
    if (!sameAccountRevision) return { allow: true, resetFresh: true, reason: '账号已重新登录' }

    const check = evaluateRecordContinuity(
      { ...live, cancelled: true },
      options,
      this.#resolveCwd(options.sessionId === undefined ? undefined : String(options.sessionId)),
      accountId,
    )
    if (!check.ok) {
      if (check.kind === 'reset-fresh') {
        if (check.deltaStartIndex !== undefined) {
          const skipTools = shouldSkipToolResultsForRecord(
            options.messages,
            check.deltaStartIndex,
            true,
            live.outputHash,
          )
          const deltaItems = incrementalMessages(options.messages, check.deltaStartIndex, {
            skipToolResults: skipTools,
          })
          const verifiedTool = !skipTools && deltaItems.some((message) => message.role === 'tool')
          const taskInput = deltaItems.some((message) => isUserTaskInput(message) || isActionableTurnWakeup(message))
          if (!verifiedTool && !taskInput) return { allow: false }
        }
        return { allow: true, resetFresh: true, reason: check.reason }
      }
      return { allow: false }
    }

    const resumeEnabled = this.#options.readSettings().resumeSessions !== false
    const reason = check.needsConfigUpdate
      ? '同账号模型或思考档位已切换'
      : verified.hasTaskInput
        ? '收到步间新任务/转向输入'
        : '工具续轮状态已偏离'
    return { allow: true, resetFresh: !resumeEnabled, reason }
  }

  /**
   * [antigravity-acp team 2026-12-09 -06:00] 恢复 7e408d5 的「取消旧回合 → 等待取消收敛 → 释放退休句柄/桥作用域 →
   * 关闭旧进程 ACP 会话」移交顺序。上游拆分后取消宽限由 TurnRegistry 跟踪、会话关闭由 SessionLifecycleService
   * 承担，故改用它们的公开接口；reset-fresh 时先解除退休协调器内存映射（保留磁盘 inFlight），防止后续
   * onPromptSettled 写回旧账号/旧 revision 的可恢复条目。`#activeStreams` 计数保证退休实例在移交完成前保持忙碌。
   */
  async #abortRetiredAndRelease(
    key: string,
    active: ActiveConversation,
    resetFresh: boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    const sessionId = active.turn.sessionId
    const link = active.link
    if (resetFresh) this.#coordinator.drop(key, false)
    active.turn.abort('热更新后输入已偏离挂起回合，放弃旧回合交由新实例接管')
    this.#registry.cleanupActive(key, active)
    const pending = this.#registry.getPendingCancel(sessionId)
    await this.#awaitRetiredCancelAndRelease(key, link, sessionId, pending?.promise, signal)
  }

  async #awaitRetiredCancelAndRelease(
    key: string,
    link: AgentLink,
    sessionId: string,
    pending: Promise<void> | undefined,
    signal?: AbortSignal,
  ): Promise<void> {
    this.#activeStreams += 1
    try {
      if (pending) await withAbort(pending, signal, 'Antigravity ACP 请求在等待热更新前挂起回合取消确认时被取消')
      this.#coordinator.drop(key, false)
      this.#bridge.releaseScope(key)
      await this.#lifecycle.closeSessionQuietly(link, sessionId)
    } finally {
      this.#activeStreams -= 1
      if (!this.busy) this.#retiredHooks?.onIdle?.()
    }
  }

  async *#trackStream(stream: () => AsyncIterable<StreamChunk>): AsyncGenerator<StreamChunk> {
    this.#activeStreams += 1
    this.#retiredHooks?.onActivity?.()
    try {
      yield* stream()
    } finally {
      this.#activeStreams -= 1
      this.#retiredHooks?.onActivity?.()
      if (!this.busy) this.#retiredHooks?.onIdle?.()
    }
  }

  async finishConversation(sessionId: string): Promise<void> {
    await this.#registry.finishConversation(sessionId)
    if (this.#options.reload?.swapping) await this.#options.reload.swapping
  }

  /**
   * [dsh-bundle-antigravity-acp 2026-12-15 -06:00] 现象：退休实例监听到 `turn/end` / `session/disposed`
   * 时仅调用 `finishConversation()` 干等 120s，从不释放已结束回合遗留的挂起工具（`awaitingToolResults`），
   * 也从不在排空后调用 `old.close()`，导致旧 fiber 与 `agy acp` 进程泄漏整整 30 分钟直至撞上固定死线。
   * 选择：对已结束回合/已销毁会话的退休实例，若无活跃流且仅剩挂起工具则立即安全取消并释放（`resetFresh: false`
   * 保留磁盘映射供新实例 `session/resume`），否则等当前流收敛，最后触发空闲检查即时回收。
   * 验证：`.local/agy-hotreload-regression-261215.mjs`。
   */
  async drainRetiredConversation(sessionId: string): Promise<void> {
    const key = `${sessionId}::chat`
    const active = this.#registry.getByKey(key)
    if (!active) {
      if (!this.busy) this.#retiredHooks?.onIdle?.()
      return
    }
    if (
      active.turn.awaitingToolResults &&
      !active.turn.promptSettled &&
      !active.turn.terminated &&
      this.#activeStreams === 0
    ) {
      await this.#abortRetiredAndRelease(key, active, false, undefined).catch(() => undefined)
    } else {
      await this.finishConversation(sessionId)
    }
    if (!this.busy) this.#retiredHooks?.onIdle?.()
  }

  retire(_reason?: string): boolean {
    return this.#registry.hasActiveOrCancelling
  }

  /** 热更新 `idleRecycleMs` 时重排空闲回收计时器。 */
  refreshIdleTimer(): void {
    this.#scheduleIdleTimer()
  }

  /** 显式拉取 ACP 模型目录（不发任何聊天 prompt）。 */
  async discoverModels(signal?: AbortSignal): Promise<readonly LlmModelInfo[]> {
    if (this.#disposed) throw createAgyLlmError('Antigravity ACP adapter 已卸载', 'AGY_LINK_CLOSED')
    await this.#syncAccount(signal)
    const account = this.#options.resolveAccount?.()
    const accountKey = `${account?.id ?? ''}:${account?.revision ?? 0}`
    let inflight = this.#discoverInflight?.accountKey === accountKey ? this.#discoverInflight : undefined
    if (!inflight) {
      if (this.#discoverInflight) {
        this.#discoverInflight.abort.abort(new Error('账号已切换，中止旧账号模型目录探针'))
      }
      const abort = new AbortController()
      let entry!: InflightDiscovery
      const promise = this.#runDiscoverModels(account, accountKey, abort.signal).finally(() => {
        if (this.#discoverInflight === entry) this.#discoverInflight = undefined
      })
      void promise.catch(() => undefined)
      entry = { accountKey, abort, promise, waiters: 0 }
      this.#discoverInflight = entry
      inflight = entry
    }
    inflight.waiters += 1
    try {
      return await withAbort(inflight.promise, signal, '拉取 ACP 模型目录已取消')
    } finally {
      inflight.waiters -= 1
      if (inflight.waiters === 0 && signal?.aborted) {
        inflight.abort.abort(signal.reason ?? new Error('所有等待方已取消'))
      }
    }
  }

  async #runDiscoverModels(
    account: AdapterAccountRef | undefined,
    accountKey: string,
    signal: AbortSignal,
  ): Promise<readonly LlmModelInfo[]> {
    if (this.#disposed) throw createAgyLlmError('Antigravity ACP adapter 已卸载', 'AGY_LINK_CLOSED')
    this.#clearIdleTimer()
    const link = await this.#options.getLink(this.#handlers, signal)
    this.#observeLink(link)
    this.#registry.retainLinkStream(link)
    try {
      throwIfAborted(signal)
      if (this.#disposed) throw createAgyLlmError('Antigravity ACP adapter 已卸载', 'AGY_LINK_CLOSED')
      const session = await link.newSession(
        {
          cwd: this.#resolveCwd(),
          mcpServers: [],
          _meta: { disableBuiltInTools: true },
        },
        { signal },
      )
      const latestAccount = this.#options.resolveAccount?.()
      const latestAccountKey = `${latestAccount?.id ?? ''}:${latestAccount?.revision ?? 0}`
      const sameAccount = latestAccountKey === accountKey && this.#catalog.acceptsAccount(account)
      if (sameAccount) this.#lifecycle.observeSessionTier(session._meta, account)
      try {
        if (!sameAccount || signal.aborted || this.#disposed) {
          return await this.#catalog.listVisibleModels(AGY_PROVIDER_ID)
        }
        // 探针会话只为读模型清单：它的 currentValue 是 agent 自己的默认档位，
        // 不是用户的思考强度选择，绝不能写进 defaultEffort。
        const beforeShrink = this.#catalog.shrinkDetected
        this.#catalog.observeConfigOptions(session.configOptions, { authoritative: false })
        this.#catalog.observeAvailableModels(session)
        if (!beforeShrink && this.#catalog.shrinkDetected) {
          this.#coordinator.markLinkConfigDirtyIfModelMissing(link, session.configOptions)
          if (this.#options.retireLink) {
            this.#options.log?.warn(
              'antigravity-acp: discoverModels 观测到常驻 ACP 进程模型目录收缩，已主动优雅退位旧进程以便下次冷启恢复完整目录',
            )
            void this.#options.retireLink(link).catch(() => undefined)
          }
        }
        return await this.#catalog.listVisibleModels(AGY_PROVIDER_ID)
      } finally {
        void this.#lifecycle.closeSessionQuietly(link, session.sessionId)
      }
    } finally {
      this.#registry.releaseLinkStream(link)
      this.#scheduleIdleTimer()
    }
  }

  /**
   * 宿主卸载内存活会话（如 `session/disposed`：进程关闭/重启或 live → cold 切换）时调用。
   *
   * 默认仅清理内存句柄、MCP 作用域并关闭 ACP 进程侧活跃会话，保留磁盘持久化映射以便
   * 重新打开或重启后通过 `session/resume` 接回；仅当显式传入 `deletePersisted: true` 时才删磁盘映射。
   */
  releaseConversation(dshSessionId: string, options?: { deletePersisted?: boolean }): void {
    this.#spillCache.deleteSession(dshSessionId)
    this.#options.onReleaseSpillCache?.(dshSessionId)
    const key = `${dshSessionId}::chat`
    const active = this.#registry.getByKey(key)
    if (active) {
      if (!active.turn.terminated && !active.turn.promptSettled) {
        active.turn.failUnload('Antigravity ACP adapter 已卸载')
      }
      this.#registry.cleanupActive(key, active)
    }
    const live = this.#coordinator.drop(key, options?.deletePersisted === true)
    this.#bridge.releaseScope(key)
    if (live) {
      void this.#lifecycle.closeSessionQuietly(live.link, live.sessionId)
    }
    if (!this.busy) this.#retiredHooks?.onIdle?.()
  }

  async *#continueWithResults(
    active: ActiveConversation,
    options: GenerateOptions,
    images: ImageContentOptions,
  ): AsyncGenerator<StreamChunk> {
    const key = reusableSessionKey(options)
    if (!key) throw createAgyLlmError('热更新挂起会话缺少 DSH 会话键', 'AGY_UNEXPECTED')
    const tail = active.continuation.extractTrailingToolBatch(options.messages).toolResults
    // 退休实例返回的是惰性流；取得会话锁后才消费。等待期间已结算的批次不得再次派发。
    if (
      this.#registry.getByKey(key) !== active ||
      active.turn.terminated ||
      active.turn.promptSettled ||
      !matchesParkedCalls(active.turn, tail, this.#bridge) ||
      !active.continuation.accepts(options, tail.length)
    ) {
      const message = '热更新前挂起回合已变化，未重复派发工具结果。'
      throw createAgyLlmError(message, AGY_ADAPTER_ERROR.SESSION_UNRECOVERABLE)
    }
    const midTurnHostMessages = active.continuation.collectMidTurnHostMessages(options, tail.length)
    rotateContinuation(active, options)
    yield* this.#trackStream(() => this.#runContinuation(key, active, options, tail, midTurnHostMessages, images))
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    clearDeterministicTerminalFailure(options.signal)
    const unsupported: string[] = []
    if (options.temperature !== undefined) unsupported.push('temperature')
    if (options.stop !== undefined) unsupported.push('stop')
    if (unsupported.length > 0) {
      this.#options.log?.warn(`antigravity-acp: 忽略不支持的请求项 ${unsupported.join('、')}（ACP v1 无对应通道）`)
    }
    if (options.signal?.aborted) {
      yield {
        type: 'finish',
        reason: {
          kind: 'aborted',
          failure: { code: AGY_TURN_ERROR.ABORTED, message: 'Antigravity ACP 请求在发起前已取消' },
        },
      }
      return
    }

    let round: RoundAccount
    try {
      round = this.#resolveRoundAccount(options)
    } catch (error) {
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: {
            code: (error as { code?: string } | undefined)?.code ?? 'AGY_UNEXPECTED',
            message: error instanceof Error ? error.message : String(error),
          },
        },
      }
      return
    }
    if (this.#options.reload?.swapping) await this.#options.reload.swapping
    yield* this.#trackStream(() => this.#streamWithRetiredHandoff(options, round))
  }

  async *#streamWithConversationLock(
    options: GenerateOptions,
    round: RoundAccount,
    retiredStream?: AsyncIterable<StreamChunk>,
  ): AsyncGenerator<StreamChunk> {
    if (options.signal?.aborted) {
      yield {
        type: 'finish',
        reason: { kind: 'aborted', failure: { code: AGY_TURN_ERROR.ABORTED, message: 'Antigravity ACP 请求已取消' } },
      }
      return
    }
    // [antigravity-acp team 2026-12-09 -06:00] 只拦「没有点名账号」的内部辅助请求。
    // 现象：会话最近一步跑在 agy-<slug>/gemini-4-carbon 上，用户改选任何模型（Codex、Orchestrator、
    // 内网 Claude）都立即失败：MODEL_SWITCH_COMPACTION_FAILED「context compaction failed: Antigravity
    // 内部辅助请求必须显式指定一个已登录账号」，compaction/start→end 仅 7 ms，没有发出任何模型请求。
    // 证据：宿主切换模型前用上一步的路由做压缩（purpose 已设置）；团队账号插件
    // dsh-codex-accounts 的 openAccountStream 在每个 agy-<slug> 请求上都带 antigravityAccount
    // （id+dir），#resolveRoundAccount 据此得到 round.explicit；但本拦截只看 purpose 和 provider，
    // 从不看 round.explicit，于是已经点名账号的压缩/标题请求也被一律拒绝。
    // 为什么：拦截的本意是「不能依赖可能并发切换的当前账号」，点名账号的请求不依赖当前账号，
    // 本就该放行；错误拦截让整段长会话无法换模型，也无法被压缩。
    // 选择：在原条件上加 round.explicit === undefined，未点名账号的辅助请求仍然拒绝，行为不放宽。
    // 验证：临时回归在构建后的 dist 上驱动 stream()：带 antigravityAccount 的 purpose 请求不再
    // 产出 AGY_AMBIGUOUS_ACCOUNT_ROUTE；不带账号的 purpose 请求仍然拒绝。
    if (
      this.#options.hasAccountProviders?.() &&
      options.purpose !== undefined &&
      round.explicit === undefined &&
      (options.provider === AGY_PROVIDER_ID || options.provider.startsWith('agy-'))
    ) {
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: {
            code: 'AGY_AMBIGUOUS_ACCOUNT_ROUTE',
            message: 'Antigravity 内部辅助请求必须显式指定一个已登录账号，不能依赖可能并发切换的当前账号。',
          },
        },
      }
      return
    }
    const lockKey = reusableSessionKey(options) ?? `ephemeral:${randomUUID()}`
    const releaseLock = await this.#registry.acquireConversationLock(lockKey, options.signal)
    this.#clearIdleTimer()

    const initialActive = this.#registry.getByKey(lockKey)
    let handedOff = false
    try {
      for await (const chunk of retiredStream ?? this.#streamSerialized(lockKey, options, round)) {
        if (chunk.type === 'finish') handedOff = true
        yield chunk
      }
    } finally {
      if (!handedOff) {
        const active = this.#registry.getByKey(lockKey)
        // [antigravity-acp 2026-12-21 -06:00] Upstream 2.4.6 can leave quota settlement pending after prompt settle.
        // Cancel that work before it clears the next round's scope; preserve the preexisting parked
        // turn on rejected input. Live quota settlement is unverified.
        if (
          active &&
          active !== initialActive &&
          !active.turn.terminated &&
          (!active.turn.promptSettled || active.turn.quotaProbePending)
        ) {
          active.turn.abort('消费者提前关闭流，取消未完成回合')
        }
      }
      this.#scheduleIdleTimer()
      releaseLock()
    }
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.dispose()
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return
    this.#disposed = true
    this.#clearIdleTimer()
    if (this.#discoverInflight) {
      this.#discoverInflight.abort.abort(new Error('adapter 已卸载'))
      this.#discoverInflight = undefined
    }
    this.#registry.dispose()
    this.#links.clear()
    this.#spillCache.clear()
    this.#options.onReleaseSpillCache?.()
    this.#usageMemory.clear()
    this.#coordinator.clearMemory()
    await this.#bridge.close()
  }

  #resolveRoundAccount(options: GenerateOptions): RoundAccount {
    const requested = readRequestedAccount(options)
    if (!requested) {
      const account = this.#options.resolveAccount?.() ?? { id: 'primary' }
      // [dsh-bundle-antigravity-acp 2026-12-10 -06:00] 挂起工具的端到端回归发现：未指定 revision
      // 的同账号被当成已切换（挂起侧保存 0，请求侧曾为 undefined），于是错误重开并再次派发工具。
      // 在账号解析入口与点名账号统一缺省值；非零修订号保持原样，热更新及普通续轮共用同一身份。
      return { account: account.revision === undefined ? { ...account, revision: 0 } : account }
    }
    const account = resolveRequestedAccount(requested)
    assertRequestedAccountReady(account)
    return { account, explicit: account }
  }

  /* ── 核心回合编排 ────────────────────────────────────────────────── */

  async *#streamSerialized(
    lockKey: string,
    options: GenerateOptions,
    round: RoundAccount,
  ): AsyncGenerator<StreamChunk> {
    if (this.#disposed) throw createAgyLlmError('Antigravity ACP adapter 已卸载', 'AGY_LINK_CLOSED')

    const existing = this.#registry.getByKey(lockKey)
    if (existing) {
      if (!existing.turn.terminated && !existing.turn.promptSettled) {
        const tail = existing.continuation.extractTrailingToolBatch(options.messages).toolResults
        const sameAccount =
          existing.account?.id === round.account.id &&
          existing.account?.dir === round.account.dir &&
          existing.account?.revision === round.account.revision
        const lostBridgeCall = existing.turn.parkedCalls.some(({ callId }) => !this.#bridge.hasPending(callId))
        if (
          !lostBridgeCall &&
          sameAccount &&
          matchesParkedCalls(existing.turn, tail, this.#bridge) &&
          existing.continuation.accepts(options, tail.length)
        ) {
          // 必须在 rotateContinuation 刷新 #knownIds 前提取步间新增的宿主消息，避免被静默吞掉（Issue #10）。
          const midTurnHostMessages = existing.continuation.collectMidTurnHostMessages(options, tail.length)
          rotateContinuation(existing, options)
          yield* this.#runContinuation(lockKey, existing, options, tail, midTurnHostMessages)
          return
        }
        // [antigravity-acp 2026-12-16 -06:00] Upstream #28 and the isolated branch probe:
        // an HTTP timeout removes a pending bridge call before its delivered result returns.
        // Keep the team continuation and transcript fences, then discard only this old
        // conversation before abort so its callback cannot mark the recovery as cancelled.
        // The branch probe covers dispatch selection; actual ACP recovery is still unverified.
        if (lostBridgeCall) {
          if (
            sameAccount &&
            matchesCurrentStepParkedCalls(existing.turn, tail) &&
            existing.continuation.accepts(options, tail.length) &&
            this.#verifyLateToolHandoff(lockKey, existing, options.messages)
          ) {
            this.#coordinator.drop(lockKey, false, { allowFreshRetry: true })
            existing.turn.abort('MCP 工具等待已超时断连，放弃分叉旧回合')
            this.#registry.cleanupActive(lockKey, existing)
            yield* this.#runNewRound(lockKey, options, round)
            return
          }
          const plan = this.#planRetiredHandoff(
            lockKey,
            existing,
            options,
            round.account.id,
            round.account.dir,
            round.account.revision,
          )
          if (!plan.allow) {
            const message = '无法验证迟到的工具结果。'
            throw createAgyLlmError(message, AGY_ADAPTER_ERROR.SESSION_UNRECOVERABLE)
          }
          this.#coordinator.drop(lockKey, false, { allowFreshRetry: true })
          if (plan.resetFresh) options = this.#applyRetiredReset(options, plan.reason)
          existing.turn.abort('输入已偏离超时挂起回合，放弃分叉旧回合')
          this.#registry.cleanupActive(lockKey, existing)
          yield* this.#runNewRound(lockKey, options, round)
          return
        }
        if (existing.turn.awaitingToolResults) {
          const plan = this.#planRetiredHandoff(
            lockKey,
            existing,
            options,
            round.account.id,
            round.account.dir,
            round.account.revision,
          )
          if (!plan.allow) {
            const message = '无法验证挂起回合的账号或工具结果。'
            throw createAgyLlmError(message, AGY_ADAPTER_ERROR.SESSION_UNRECOVERABLE)
          }
          if (plan.resetFresh) options = this.#applyRetiredReset(options, plan.reason)
        }
        existing.turn.abort('输入已偏离当前工具续轮，放弃旧回合')
      }
      // 工具交付后 prompt 可能在宿主执行工具期间结束，旧 stream 的 finally 已先退出。
      // 新轮开始前移除该残留 turn 的 session 路由与桥监听，避免跨轮接收调用及 busy 泄漏。
      this.#registry.cleanupActive(lockKey, existing)
    }

    yield* this.#runNewRound(lockKey, options, round)
  }

  #verifyLateToolHandoff(key: string, active: ActiveConversation, messages: readonly RequestMessage[]): boolean {
    const live = this.#coordinator.getLive(key)
    if (!live || live.sessionId !== active.turn.sessionId || live.link !== active.link) return false
    const verified = verifyParkedTurnHandoff(messages, live, active, this.#bridge)
    return verified.ok && verified.allParkedSettled
  }

  async *#runNewRound(lockKey: string, options: GenerateOptions, round: RoundAccount): AsyncGenerator<StreamChunk> {
    const settings = this.#options.readSettings()
    const account = round.account
    const chatKey = reusableSessionKey(options)
    const bridgeOwner = chatKey ?? lockKey
    const tools = options.tools ?? []
    const priorHistory = options.purpose === undefined && hasPriorConversation(options.messages)
    const forceFresh = (options as GenerateOptions & { antigravityForceFresh?: boolean }).antigravityForceFresh === true
    const requestedRoute = readRequestedRoute(options)
    const ownedProviders: string | readonly string[] =
      requestedRoute && requestedRoute !== options.provider ? [options.provider, requestedRoute] : options.provider
    const priorProviderHistory =
      options.purpose === undefined && hasPriorProviderConversation(options.messages, ownedProviders)
    const isSeededSession =
      options.purpose === undefined && options.sessionId !== undefined
        ? this.#options.isSeededSession?.(String(options.sessionId)) === true
        : false
    const parentSessionId =
      isSeededSession && options.sessionId !== undefined
        ? this.#options.resolveParentSessionId?.(String(options.sessionId))
        : undefined
    const parentKey = parentSessionId
      ? reusableSessionKey({ sessionId: parentSessionId as GenerateOptions['sessionId'], purpose: undefined })
      : undefined

    // 若该对话上一轮刚取消且 agent 尚未确认停止，先等宽限期收尾，
    // 绝不抢在确认前向同一 sessionId 发新 prompt（实测 agent 会直接拒成 wait for it to finish）。
    if (chatKey !== undefined) {
      const existingLive = this.#coordinator.getLive(chatKey)
      const pendingCancel = existingLive ? this.#registry.getPendingCancel(existingLive.sessionId) : undefined
      if (pendingCancel) {
        await withAbort(pendingCancel.promise, options.signal, 'Antigravity ACP 请求在等待上轮取消确认时被取消')
      }
    }

    let live: LiveSession | undefined
    let reused = false
    let configChanged = false
    let deltaStartIndex: number | undefined
    let compactionForkSourceKey: string | undefined
    let compactionForkSentCount: number | undefined
    let compactionForkedAtCutoff = false
    let compactionForkTruncatedPrefix = false
    let compactionExtraUndeliveredMessages: readonly RequestMessage[] | undefined
    let compactionWarmContextTokens: number | undefined
    let ephemeralForked = false
    let retainedSetupLink: AgentLink | undefined
    const retainTurnLink = (next: AgentLink): void => {
      if (retainedSetupLink === next) return
      if (retainedSetupLink) this.#registry.releaseLinkStream(retainedSetupLink)
      this.#registry.retainLinkStream(next)
      retainedSetupLink = next
    }
    const releaseTurnLink = (): void => {
      if (!retainedSetupLink) return
      const prev = retainedSetupLink
      retainedSetupLink = undefined
      this.#registry.releaseLinkStream(prev)
    }

    let active: ActiveConversation
    let link!: AgentLink
    let sessionId!: string
    let systemViaMeta = false
    const previousLive = chatKey === undefined ? undefined : this.#coordinator.getLive(chatKey)
    const retrySignal = previousLive && this.#noticeRetry.get(previousLive)
    if (previousLive && retrySignal) this.#noticeRetry.delete(previousLive)
    const retryNotice =
      previousLive &&
      retrySignal &&
      !retrySignal.aborted &&
      retrySignal === options.signal &&
      previousLive.cancelled &&
      !previousLive.inFlight &&
      previousLive.accountId === account?.id &&
      previousLive.accountRevision === account?.revision &&
      previousLive.route === routeFingerprint(options) &&
      previousLive.cwd === this.#resolveCwd(options.sessionId === undefined ? undefined : String(options.sessionId)) &&
      previousLive.sentCount === options.messages.length &&
      prefixMatches(options.messages, previousLive.sentCount, previousLive.sentHash) &&
      !this.#bridge.hasPendingForOwner(bridgeOwner) &&
      !this.#registry.getPendingCancel(previousLive.sessionId)
    let resetFreshForPriorHistory = false
    try {
      if ((forceFresh || retryNotice) && chatKey !== undefined) {
        resetFreshForPriorHistory = priorProviderHistory
        const previous = this.#coordinator.drop(chatKey, false)
        this.#bridge.invalidateScope(bridgeOwner, '重建 ACP 会话，作废旧工具作用域')
        if (previous) await this.#lifecycle.closeSessionQuietly(previous.link, previous.sessionId)
      } else if (chatKey !== undefined) {
        let decision = await this.#coordinator.decide({
          key: chatKey,
          options,
          cwd: this.#resolveCwd(options.sessionId === undefined ? undefined : String(options.sessionId)),
          hasPriorHistory: priorProviderHistory,
          isSeededSession,
          ...(parentKey ? { parentKey } : {}),
          lastAssistantForeign:
            options.purpose === undefined && lastAssistantFromOtherProvider(options.messages, ownedProviders),
          resumeEnabled: settings.resumeSessions !== false,
          hasValidBridgeScope: (k) => tools.length === 0 || this.#bridge.hasScope(k),
          isParentBusy: (k) => {
            if (this.#registry.getByKey(k)) return true
            const parentLive = this.#coordinator.getLive(k)
            return Boolean(parentLive && this.#registry.getPendingCancel(parentLive.sessionId))
          },
          currentAccountId: account?.id,
          currentAccountRevision: account?.revision,
          log: this.#options.log,
        })
        if (decision.kind === 'unrecoverable') {
          const message = `无法接上原 ACP 会话（${decision.reason}）。请新开一个会话后再试。`
          if (decision.deterministicSameInput === true && (this.#options.reload?.retired.size ?? 0) === 0) {
            markDeterministicTerminalFailure(options.signal, {
              code: AGY_ADAPTER_ERROR.SESSION_UNRECOVERABLE,
              message,
              ...(options.sessionId === undefined ? {} : { sessionId: String(options.sessionId) }),
              messageCount: options.messages.length,
            })
          }
          throw createAgyLlmError(message, AGY_ADAPTER_ERROR.SESSION_UNRECOVERABLE)
        }
        // [dsh-bundle-antigravity-acp 2026-12-10 -06:00] #31 和缓存客户端回归：两次完整 prompt 之间工具变化时，
        // 无独立 GET SSE 的客户端收不到带外目录更新。只在通过历史/账号校验的空闲会话发生目录漂移时重新登记；
        // 由原生 resume 携带本轮 MCP 配置（不支持则按既有新建路径处理）。挂起回包不走此路径，不新增工具路由。
        if (decision.kind === 'reuse' && tools.length > 0 && !this.#bridge.matchesToolCatalog(bridgeOwner, tools)) {
          const previous = decision.live
          const entry = this.#coordinator.snapshotEntry(previous)
          this.#bridge.invalidateScope(bridgeOwner, '本轮可用工具已变化，重新登记 MCP 目录')
          this.#coordinator.drop(chatKey, false)
          await this.#lifecycle.closeSessionQuietly(previous.link, previous.sessionId)
          decision =
            entry && previous.link.supportsResumeSession()
              ? {
                  kind: 'resume',
                  entry,
                  needsConfigUpdate: decision.needsConfigUpdate,
                  deltaStartIndex: decision.deltaStartIndex,
                }
              : { kind: 'reset-fresh', reason: '工具目录已变化且旧会话不能重新登记' }
        }
        if (decision.kind === 'reuse') {
          live = decision.live
          reused = true
          deltaStartIndex = decision.deltaStartIndex
          retainTurnLink(live.link)
          const forceConfigSync = live.configDirty === true
          if (
            forceConfigSync ||
            decision.needsConfigUpdate ||
            selectionNeedsUpdate(live.configOptions, options.model, options.reasoningEffort)
          ) {
            const liveRef = live
            try {
              const updated = await applySessionSelection({
                link: liveRef.link,
                sessionId: liveRef.sessionId,
                configOptions: liveRef.configOptions,
                model: options.model,
                effort: options.reasoningEffort,
                force: forceConfigSync,
                signal: options.signal,
                log: this.#options.log,
                onConfigOptions: (opts) => {
                  liveRef.configOptions = opts
                },
              })
              if (updated) {
                configChanged = true
                liveRef.configOptions = updated
                this.#catalog.observeConfigOptions(updated, { authoritative: false, modelId: options.model })
              }
              this.#lifecycle.clearModelRecoveryCooldown(options.model, account)
              this.#coordinator.updateLiveRoute(liveRef, options, updated ?? liveRef.configOptions)
              this.#options.log?.info(
                `antigravity-acp: ${forceConfigSync ? '强制校准' : '原位切换'}会话配置 session=${liveRef.sessionId} model=${options.model}` +
                  ` effort=${options.reasoningEffort?.toString() ?? 'default'}（免重放复用）`,
              )
            } catch (error) {
              if (isResourceNotFoundError(error)) {
                this.#options.log?.warn(
                  `antigravity-acp: 复用会话 session=${liveRef.sessionId} 在远端已不存在（-32002），已清理失效映射并重建会话`,
                )
                this.#coordinator.markResetPending(chatKey, { live: liveRef, allowFreshRetry: true })
                await this.#coordinator.flushStore()
                this.#bridge.invalidateScope(bridgeOwner, '远端 ACP 会话已不存在（-32002）')
                resetFreshForPriorHistory = priorProviderHistory
                live = undefined
                reused = false
                deltaStartIndex = undefined
                releaseTurnLink()
              } else if (isModelNotFoundErrorText(error instanceof Error ? error.message : String(error))) {
                this.#coordinator.markLinkConfigDirty(liveRef.link)
                const entry = this.#coordinator.snapshotEntry(liveRef)
                if (
                  entry &&
                  settings.resumeSessions !== false &&
                  (await this.#lifecycle.tryRetireLinkForMissingModel(liveRef.link, options.model, account))
                ) {
                  this.#options.log?.warn(
                    `antigravity-acp: 复用会话切换模型 ${options.model} 命中 Unknown model ID，已优雅退位旧进程并在新进程通过 session/resume 接续`,
                  )
                  this.#coordinator.persist(liveRef)
                  this.#coordinator.drop(chatKey, false)
                  this.#bridge.invalidateScope(bridgeOwner, '上游模型缺失，退位旧链路并恢复会话')
                  releaseTurnLink()
                  live = await this.#lifecycle.resume(
                    chatKey,
                    bridgeOwner,
                    entry,
                    options,
                    settings.promptTimeoutMs,
                    account,
                    true,
                    round.explicit,
                    1,
                    liveRef.link,
                    retainTurnLink,
                  )
                  if (!live) {
                    reused = false
                    deltaStartIndex = undefined
                    resetFreshForPriorHistory = priorProviderHistory
                  }
                  configChanged = true
                } else {
                  throw error
                }
              } else {
                throw error
              }
            }
          }
          if (live) {
            // 包括空工具集；保留会话注册的通道，只更新本回合能调用的目录。
            this.#bridge.activateRound(tools, bridgeOwner)
          }
        } else if (decision.kind === 'resume') {
          live = await this.#lifecycle.resume(
            chatKey,
            bridgeOwner,
            decision.entry,
            options,
            settings.promptTimeoutMs,
            account,
            decision.needsConfigUpdate,
            round.explicit,
            0,
            undefined,
            retainTurnLink,
          )
          // [antigravity-acp team 2026-12-09 -06:00] 旧默认 agent 会话在不支持 `session/fork` 的服务端上无法迁移时，
          // `resume()` 已丢弃旧映射并返回 `undefined`，这里与 fork 分支一样回落新建 bridge 会话并重放历史。
          reused = live !== undefined
          configChanged = decision.needsConfigUpdate
          if (reused) deltaStartIndex = decision.deltaStartIndex
          else resetFreshForPriorHistory = priorProviderHistory
        } else if (decision.kind === 'fork') {
          live = await this.#lifecycle.fork(
            chatKey,
            bridgeOwner,
            decision.parentEntry,
            options,
            settings.promptTimeoutMs,
            account,
            decision.needsConfigUpdate,
            round.explicit,
            0,
            undefined,
            retainTurnLink,
          )
          reused = live !== undefined
          configChanged = decision.needsConfigUpdate
          if (reused) deltaStartIndex = decision.deltaStartIndex
          else if (priorHistory) {
            this.#options.log?.info('antigravity-acp: session/fork 不可用或未命中，将新建会话并重放当前历史')
          }
        } else if (decision.kind === 'reset-fresh') {
          resetFreshForPriorHistory = priorProviderHistory
          // 必须在 decide 之后作废：提前作废会改变内存/磁盘恢复分支。
          // 空工具集不会 beginRound，也必须撤销旧凭证、目录与挂起调用。
          this.#bridge.invalidateScope(bridgeOwner, '重建 ACP 会话，作废旧工具作用域')
          // [antigravity-acp 2026-12-16 -06:00] The offline stream probe observed both
          // replaced tool-mode handles stay open: markResetPending had removed the old
          // mapping. Consume the coordinator's exact retired handle; do not close its
          // shared link. The probe checks outgoing close requests, not remote ACKs.
          if (decision.retired) {
            await this.#lifecycle.closeSessionQuietly(decision.retired.link, decision.retired.sessionId)
          }
          if (priorHistory) this.#options.log?.info(`antigravity-acp: ${decision.reason}（将新建会话并重放当前历史）`)
        }
      }

      if (live) {
        link = live.link
        sessionId = live.sessionId
        systemViaMeta = live.systemViaMeta
      } else if (chatKey === undefined && options.purpose === 'compaction' && options.sessionId !== undefined) {
        const sourceKey = reusableSessionKey({ sessionId: options.sessionId, purpose: undefined })!
        const sourceLive = this.#coordinator.getLive(sourceKey)
        const pendingSourceCancel = sourceLive ? this.#registry.getPendingCancel(sourceLive.sessionId) : undefined
        if (pendingSourceCancel) {
          await withAbort(
            pendingSourceCancel.promise,
            options.signal,
            'Antigravity ACP 压缩请求在等待源会话取消确认时被取消',
          )
        }
        const sourceActiveTurn = this.#registry.getByKey(sourceKey)
        // 仅当源回合仍在流式输出（checkpointDirty=true，尚未经 advance 锚定本步输出）时跳过分叉；
        // 回合挂起等待 MCP 工具回包（checkpointDirty=false）时，支持只读 session/fork 完整继承已完成步骤，
        // 避免步间阶段 2 压缩无谓回退 150 KB 冷重放裁剪。
        const hasUnsettledStreamingSourceTurn = Boolean(
          sourceActiveTurn &&
            !sourceActiveTurn.turn.terminated &&
            !sourceActiveTurn.turn.promptSettled &&
            sourceActiveTurn.checkpointDirty,
        )
        let forked: Awaited<ReturnType<SessionLifecycleService['forkEphemeral']>>
        if (!hasUnsettledStreamingSourceTurn) {
          const resolved = await this.#coordinator.resolveCompactionForkSource({
            sourceKey,
            options,
            cwd: this.#resolveCwd(options.sessionId === undefined ? undefined : String(options.sessionId)),
            resumeEnabled: settings.resumeSessions !== false,
            currentAccountId: account?.id,
            currentAccountRevision: account?.revision,
          })
          if (resolved.ok) {
            forked = await this.#lifecycle.forkEphemeral(
              resolved.source.sessionId,
              options,
              settings.promptTimeoutMs,
              account,
              resolved.source.needsConfigUpdate,
              resolved.source.forkMessageId,
              round.explicit,
              0,
              undefined,
              retainTurnLink,
            )
            if (forked) {
              ephemeralForked = true
              configChanged = resolved.source.needsConfigUpdate
              compactionForkSourceKey = sourceKey
              compactionForkSentCount = resolved.source.sentCount
              compactionForkedAtCutoff = resolved.source.forkMessageId !== undefined
              compactionForkTruncatedPrefix = resolved.source.truncatedPrefix === true
              compactionExtraUndeliveredMessages = resolved.source.extraUndeliveredMessages
              compactionWarmContextTokens = resolved.source.warmContextTokens
            }
          } else {
            this.#options.log?.info(
              `antigravity-acp: 压缩请求不满足免重放分叉条件（${resolved.reason}），回退冷重放摘要`,
            )
          }
        } else {
          this.#options.log?.info('antigravity-acp: 源会话仍在流式输出中，压缩请求安全回退冷重放摘要')
        }

        if (forked) {
          link = forked.link
          sessionId = forked.sessionId
          systemViaMeta = forked.systemViaMeta
        } else {
          const prepared = await this.#lifecycle.openNew(
            bridgeOwner,
            options,
            settings.promptTimeoutMs,
            account,
            round.explicit,
            0,
            undefined,
            retainTurnLink,
          )
          link = prepared.link
          sessionId = prepared.sessionId
          systemViaMeta = prepared.systemViaMeta
        }
      } else {
        let prepared: Awaited<ReturnType<SessionLifecycleService['openNew']>>
        try {
          prepared = await this.#lifecycle.openNew(
            bridgeOwner,
            options,
            settings.promptTimeoutMs,
            account,
            round.explicit,
            0,
            undefined,
            retainTurnLink,
          )
        } catch (error) {
          if (chatKey !== undefined && resetFreshForPriorHistory) {
            this.#coordinator.markAllowFreshRetry(chatKey)
          }
          throw error
        }
        link = prepared.link
        sessionId = prepared.sessionId
        systemViaMeta = prepared.systemViaMeta
        if (chatKey !== undefined) {
          live = this.#coordinator.registerNew({
            key: chatKey,
            sessionId,
            link,
            options,
            cwd: this.#resolveCwd(options.sessionId === undefined ? undefined : String(options.sessionId)),
            systemViaMeta,
            configOptions: prepared.configOptions,
            // [antigravity-acp 2026-12-10 -06:00] The legacy-agent probe found a fresh managed session was
            // reopened after reload when fork was unavailable. Persist the actual link's agent, as on fork/resume,
            // so the next resume recognizes the migration; an unmarked link is still treated as legacy.
            ...(link.bridgeAgent === undefined ? {} : { agent: link.bridgeAgent }),
            accountId: account?.id,
            accountRevision: account?.revision,
          })
        }
      }

      active = this.#createActiveTurn({
        lockKey,
        chatKey,
        bridgeOwner,
        link,
        sessionId,
        live,
        options,
        settings,
        account,
        reused,
        configChanged,
        ephemeralForked,
        ...(compactionWarmContextTokens === undefined ? {} : { compactionWarmContextTokens }),
      })
    } finally {
      releaseTurnLink()
    }
    yield* this.#runActiveTurn({
      lockKey,
      active,
      live,
      options,
      settings,
      account,
      reused,
      priorProviderHistory,
      configChanged,
      deltaStartIndex,
      systemViaMeta,
      ephemeralForked,
      ...(compactionForkSourceKey === undefined ? {} : { compactionForkSourceKey }),
      ...(compactionForkSentCount === undefined ? {} : { compactionForkSentCount }),
      compactionForkedAtCutoff,
      compactionForkTruncatedPrefix,
      ...(compactionExtraUndeliveredMessages === undefined ? {} : { compactionExtraUndeliveredMessages }),
    })
  }

  #createActiveTurn(input: {
    lockKey: string
    chatKey: string | undefined
    bridgeOwner: string
    link: AgentLink
    sessionId: string
    live: LiveSession | undefined
    options: GenerateOptions
    settings: ReturnType<AntigravityAdapterOptions['readSettings']>
    account: AdapterAccountRef | undefined
    reused: boolean
    configChanged: boolean
    recoveryReplyOnly?: boolean
    reusePrefixBaseline?: boolean
    ephemeralForked?: boolean
    compactionWarmContextTokens?: number
    continuation?: ContinuationState
  }): ActiveConversation {
    const {
      lockKey,
      chatKey,
      bridgeOwner,
      link,
      sessionId,
      live,
      options,
      settings,
      account,
      reused,
      configChanged,
      recoveryReplyOnly,
      reusePrefixBaseline,
      ephemeralForked,
      compactionWarmContextTokens,
    } = input
    this.#registry.retainLinkStream(link)
    const continuation = input.continuation ?? new ContinuationState(options)
    let active: ActiveConversation | undefined
    // [antigravity-acp 2026-12-16 -06:00] Upstream #29's resolver ran, but the team-owned
    // active turn omitted it. Pass a closure so a tool-step directory change cannot leave
    // permission checks anchored to the previous directory. Resolver/wiring probe only;
    // full ACP and native workspace-service verification is pending.
    const dshSessionId = options.sessionId === undefined ? undefined : String(options.sessionId)
    const turn = new PromptTurn(sessionId, {
      link,
      bridge: this.#bridge,
      bridgeOwner,
      promptTimeoutMs: purposeTimeoutMs(options.purpose, settings.promptTimeoutMs ?? 1_800_000),
      parkSettleMs: settings.bridgeParkSettleMs ?? 50,
      oneShot: chatKey === undefined,
      workspaceCwd: this.#resolveCwd(dshSessionId),
      resolveWorkspaceCwd: () => this.#resolveCwd(dshSessionId),
      probeQuotaAllowance: this.#options.probeQuotaAllowance
        ? (signal, probeOptions) => this.#options.probeQuotaAllowance!(options.model, account, signal, probeOptions)
        : undefined,
      recoveryReplyOnly: recoveryReplyOnly === true,
      allowedBrainRoots: allowedBrainRootsForAccount(account),
      usage: {
        // 复用/恢复/瞬态重试/压缩分叉且未切换模型或思考档位时延续前缀缓存基线；切换模型/档位会令上游前缀缓存失效，当轮按冷启动估算。
        initialContextTokens:
          (reused || reusePrefixBaseline || ephemeralForked) && !configChanged
            ? this.#usageMemory.getContextTokens(sessionId) ||
              live?.lastContextTokens ||
              compactionWarmContextTokens ||
              0
            : 0,
        isPriorExecution: (executionId) => this.#usageMemory.hasSeenExecution(sessionId, executionId),
        onContextObserved: (tokens) => {
          this.#usageMemory.recordContextTokens(sessionId, tokens)
          if (live) live.lastContextTokens = tokens
        },
        onExecutionBound: (executionId) => this.#usageMemory.markExecutionSeen(sessionId, executionId),
      },
      onConfigOptions: (opts) => {
        if (live) live.configOptions = opts
        this.#catalog.observeConfigOptions(opts, { authoritative: false, modelId: options.model })
      },
      onUsageUpdate: (size) => {
        if (typeof size === 'number' && size > 0) this.#catalog.noteContextWindow(options.model, size)
      },
      onPromptSettled: (settledTurn, response) => {
        this.#registry.resolvePendingCancel(settledTurn)
        if (response) {
          const own = this.#coordinator.findBySessionId(settledTurn.sessionId)
          if (own?.cancelled) {
            // settle 可能早于当前消费步的 advance。只有当前步已落盘才可清除 inFlight；
            // 持有本 turn 的 active 对象而非回查 registry：取消时 onTerminate 可能已注销，
            // 延迟到达的 settle 仍需读取本步 advance 后的状态并落盘。
            if (own === live && active?.checkpointDirty === false) this.#coordinator.persist(own)
          } else if (own === undefined && settledTurn.terminated && chatKey !== undefined) {
            // 消费者提前关流已放弃内存句柄（保留磁盘 inFlight），延迟取消落定后静默关闭旧会话避免远端残留。
            void this.#lifecycle.closeSessionQuietly(link, settledTurn.sessionId)
          } else if (settledTurn.roundEnded && !settledTurn.terminated) {
            // 工具挂起等待 DSH 回喂期间上游 ACP prompt 已提前结束（例如 agy 180s MCP CallTool 超时，Issue #19 / PR #20）：
            // 旧 ACP 会话已与 DSH 历史分叉，绝不 persist(own) 清除 inFlight（否则无 tool 结果时会被误复用），
            // 立即回收注册表与桥挂起项、静默关闭旧会话，仅移除内存句柄（保留磁盘 inFlight 标记并允许同进程 reset-fresh 重建），
            // 避免泄漏 #turnsBySession / isLinkBusy 或误复用分叉会话。
            const parkedActive = this.#registry.getBySession(settledTurn.sessionId)
            if (parkedActive?.turn === settledTurn) {
              this.#registry.cleanupActive(lockKey, parkedActive)
              this.#bridge.resetPending('工具等待期间上游 ACP 回合已提前结束，将新建会话续跑', bridgeOwner)
            }
            if (own && own === live && active?.checkpointDirty === false) {
              own.inFlight = true
              void this.#coordinator.markInFlight(own)
            }
            // 若工具 finish 仍在队列，先由消费步骤交付游标，再标记这条旧 ACP 会话不可复用。
            void this.#lifecycle.closeSessionQuietly(link, settledTurn.sessionId)
          }
        } else if (settledTurn.terminated && (link.closed || !this.isLinkBusy(link))) {
          if (!link.closed && this.#hasSiblingSession(link, settledTurn.sessionId)) {
            void this.#lifecycle.closeSessionQuietly(link, settledTurn.sessionId)
          } else {
            void this.#recycleLinkQuietly(link)
          }
        }
        this.#registry.notifyIdleIfUnused(link)
      },
      onTerminate: (reason, info) => {
        if (isModelNotFoundErrorText(reason)) {
          const marked = this.#coordinator.markLinkConfigDirty(link)
          if (marked > 0) {
            this.#options.log?.warn(
              `antigravity-acp: 检测到上游模型缺失错误，已标记同链路 ${marked} 个会话下次复用前强制校准模型`,
            )
          }
          void this.#lifecycle.tryRetireLinkForMissingModel(link, options.model, account).catch(() => undefined)
        }
        const active = this.#registry.getBySession(sessionId)
        if (info?.aborted === true && !turn.promptStarted) {
          // 在 prompt 发出前（例如 markInFlightBeforePrompt 等待落盘期间）中止：
          // 未触达 ACP 回合，绝不发送无效 session/cancel 或误杀共享链路，仅做轻量清理。
          this.#bridge.resetPending(reason, bridgeOwner)
          if (active) this.#registry.cleanupActive(lockKey, active)
          if (chatKey !== undefined) {
            this.#coordinator.drop(chatKey, false)
            if (!reused) void this.#lifecycle.closeSessionQuietly(link, sessionId)
          }
          return
        }
        const cancelled = info?.aborted === true && turn.promptStarted
        if (cancelled) {
          // 仅当当前消费步已完成 advance（checkpointDirty === false）时允许 markCancelled 直接落盘，
          // 防止 prompt 已 settle 但流尚未消费 finish 时用上一步旧快照清除 inFlight。
          this.#coordinator.markCancelled(sessionId, turn.promptSettled && active?.checkpointDirty === false)
          this.#bridge.resetPending(reason, bridgeOwner)
          if (active) this.#registry.cleanupActive(lockKey, active)
          if (!turn.promptSettled) {
            this.#registry.trackPendingCancel({
              sessionId,
              link,
              turn,
              graceMs: Math.max(0, settings.cancelGraceMs ?? 30_000),
              forceReclaim: async () => {
                if (chatKey !== undefined) {
                  const cur = this.#coordinator.getLive(chatKey)
                  if (cur?.sessionId === sessionId) this.#coordinator.drop(chatKey, false)
                }
                if (!link.closed && this.#hasSiblingSession(link, sessionId)) {
                  await this.#lifecycle.closeSessionQuietly(link, sessionId)
                } else {
                  await this.#recycleLinkQuietly(link)
                }
              },
            })
          }
          return
        }
        if (info?.clean === true) {
          this.#bridge.resetPending(reason, bridgeOwner)
          if (active) this.#registry.cleanupActive(lockKey, active)
          return
        }
        this.#bridge.invalidateScope(bridgeOwner, reason)
        if (chatKey !== undefined) {
          if (info?.resourceNotFound === true) {
            this.#coordinator.markResetPending(chatKey, { allowFreshRetry: true })
          } else {
            this.#coordinator.drop(chatKey, false, { allowFreshRetry: true })
          }
        }
        if (active) this.#registry.cleanupActive(lockKey, active)
        // 方案 A 故障隔离：若共享链路仍存活且有其它并发对话运行中，只关闭故障会话，不误杀其它会话。
        if (!link.closed && this.#hasSiblingSession(link, sessionId)) {
          void this.#lifecycle.closeSessionQuietly(link, sessionId)
        } else {
          void this.#recycleLinkQuietly(link)
        }
      },
      onBridgePermission: (tool) => {
        this.#options.log?.info(`antigravity-acp: 私有 MCP 桥放行 tool=${tool}（审批与执行由 DSH 负责）`)
      },
      onOffloadedMediaPermission: () => {
        this.#options.log?.info(`antigravity-acp: 放行原生只读 read_file 查看本会话 offload 图片 session=${sessionId}`)
      },
      onArgumentIssues: (info) => {
        this.#options.log?.warn(
          `antigravity-acp: 工具参数预检 tool=${info.tool} missing=[${info.missing.join(',')}] unknown=${info.unknownCount}`,
        )
      },
      onPermissionDiagnostic: (diag) => {
        this.#options.log?.warn(`antigravity-acp: 权限请求诊断 ${JSON.stringify(diag)}`)
      },
      onNativeRefusal: (info) => {
        this.#options.log?.warn(
          `antigravity-acp: 拒绝原生能力请求 ${info.detail}${info.toolName ? `（${info.toolName}）` : ''}（第 ${info.count} 次）`,
        )
      },
      onNativeAutoApproved: (info) => {
        this.#options.log?.warn(
          `antigravity-acp: 检测到 agy 自动放行了非桥原生工具（autoReview=${JSON.stringify(info.autoReview)}）` +
            ` tool=${info.toolName ?? 'unknown'} id=${info.toolCallId ?? 'unknown'} session=${sessionId}`,
        )
      },
    })

    const unsubBridge = this.#bridge.onParked(bridgeOwner, (call) => turn.handleParkedCall(call))
    active = {
      turn,
      link,
      continuation,
      routeModel: options.model,
      checkpointDirty: true,
      account: {
        id: account?.id ?? 'primary',
        ...(account?.dir ? { dir: account.dir } : {}),
        revision: account?.revision ?? 0,
      },
      unsubBridge,
    }
    this.#registry.registerActive(lockKey, active)
    return active
  }

  async *#runActiveTurn(input: {
    lockKey: string
    active: ActiveConversation
    live: LiveSession | undefined
    options: GenerateOptions
    settings: ReturnType<AntigravityAdapterOptions['readSettings']>
    account: AdapterAccountRef | undefined
    reused: boolean
    priorProviderHistory: boolean
    configChanged: boolean
    deltaStartIndex?: number
    systemViaMeta: boolean
    ephemeralForked?: boolean
    compactionForkSourceKey?: string
    compactionForkSentCount?: number
    // [antigravity-acp 2026-12-10 -06:00] v1.3.16's exact fork reached the split runner with an unbound flag (TS2552).
    // Carry the successful fork result explicitly; the session-core cutoff test checks that only a precise fork skips the scope marker.
    compactionForkedAtCutoff?: boolean
    compactionForkTruncatedPrefix?: boolean
    compactionExtraUndeliveredMessages?: readonly RequestMessage[]
  }): AsyncGenerator<StreamChunk> {
    const {
      lockKey,
      active,
      live,
      options,
      account,
      reused,
      priorProviderHistory,
      deltaStartIndex,
      systemViaMeta,
      ephemeralForked = false,
      compactionForkSourceKey,
      compactionForkSentCount,
      compactionForkedAtCutoff = false,
      compactionForkTruncatedPrefix = false,
      compactionExtraUndeliveredMessages,
    } = input
    const { turn, link } = active
    const sessionId = turn.sessionId
    const chatKey = reusableSessionKey(options)
    const bridgeOwner = turn.bridgeOwner
    const tools = options.tools ?? []
    let promptContent: PromptContent
    const checks = new Set<() => void>()
    try {
      const imageOpts = {
        ...this.#resolveTurnImageOptions(options.signal, link),
        ...this.#imageOrigin(options),
        checks,
      }
      const scrub = this.#options.scrubImageError
      const projected = scrub
        ? options.messages.map((message) => {
            if (message.role !== 'tool' || !message.isError || !imageOrigin(message, imageOpts)) return message
            return {
              ...message,
              content: message.content.map((block) =>
                block.type === 'text' ? { ...block, text: scrub(block.text) } : block,
              ),
            }
          })
        : options.messages
      const spillOpts =
        options.purpose !== 'compaction' && options.sessionId && this.#options.spillText
          ? {
              sessionId: options.sessionId,
              spillText: this.#options.onReleaseSpillCache ? this.#options.spillText : this.#spillCache.spillText,
              canReadSessionImage:
                this.#options.canInvokeSessionImageTool?.({
                  tools,
                  sessionId: options.sessionId,
                  signal: options.signal,
                }) === true,
              ...(this.#options.resolveImageLocators
                ? { resolveImageLocators: this.#options.resolveImageLocators }
                : {}),
              onSpillError: (err: unknown) => {
                this.#options.log?.warn('antigravity-acp: 冷重放历史私有落盘失败，平滑降级为内联防重放台账', err)
              },
            }
          : {}
      if (reused && live) {
        // [antigravity-acp team 2026-12-09 -06:00] 现象：编排器同账号半路切模型时挂起工具被取消、记录置
        // cancelled，复用增量一刀切 `skipToolResults: true`，向原 ACP 会话发出空 prompt（`[]`），真实工具结果被静默丢弃。
        // 证据：临时探针 p-parked-same-adapter「mid-turn model switch」在 80c79f9 通过、在 1.3.14-team.1（fcb2ef9 快照整合
        // 丢失了 7bfa29a 的这处调用）与整合候选上捕获到空 prompt。为什么需要：agy 在 session/prompt 启动时锁定模型，必须
        // cancel 后原位 set_config_option 再把待回喂的工具结果作为增量送达（docs/claims 团队实测）。选择：恢复 7bfa29a 的
        // `shouldSkipToolResultsForRecord`——仅当工具结果无法匹配本记录已校验的 tool-call 时才跳过，复用协调器同一判定，
        // 不另起规则。验证：探针在整合候选通过，既有离线套件保持通过。
        const baseOffset = deltaStartIndex ?? live.sentCount
        const skipToolResults = shouldSkipToolResultsForRecord(
          options.messages,
          baseOffset,
          live.cancelled,
          live.outputHash,
        )
        const delta = incrementalMessages(projected, baseOffset, { skipToolResults })
        promptContent = await buildDeltaPrompt(delta, {
          ...imageOpts,
          ...spillOpts,
          onBudget: (report) => {
            this.#options.log?.warn(
              `antigravity-acp: 增量续轮超出字节预算 ${report.originalBytes}B → ${report.finalBytes}B，` +
                `省略工具结果 ${report.elidedToolResults} 条、冗余消息 ${report.droppedMessages} 条`,
            )
          },
        })
      } else if (ephemeralForked) {
        promptContent = await buildCompactionDeltaPrompt(projected, {
          ...imageOpts,
          ...spillOpts,
          ...(!compactionForkedAtCutoff
            ? {
                ...(compactionForkSentCount !== undefined ? { sourceSentCount: compactionForkSentCount } : {}),
                truncatedPrefix: compactionForkTruncatedPrefix,
              }
            : {}),
          ...(compactionExtraUndeliveredMessages && compactionExtraUndeliveredMessages.length > 0
            ? { extraUndeliveredMessages: compactionExtraUndeliveredMessages }
            : {}),
        })
      } else {
        const systemBlock = systemViaMeta ? undefined : options.system
        promptContent = await buildFullPrompt(systemBlock, projected, tools, {
          ...imageOpts,
          ...spillOpts,
          onBudget: (report) => {
            this.#options.log?.warn(
              `antigravity-acp: 冷重放超出字节预算 ${report.originalBytes}B → ${report.finalBytes}B，` +
                `省略工具结果 ${report.elidedToolResults} 条、较早消息 ${report.droppedMessages} 条`,
            )
          },
        })
      }
    } catch (error) {
      this.#registry.cleanupActive(lockKey, active)
      this.#registry.releaseLinkStream(link)
      if (chatKey === undefined) {
        this.#cleanupEphemeralSession(link, sessionId, bridgeOwner, account)
      } else {
        this.#bridge.invalidateScope(bridgeOwner, 'prompt 构造失败')
        void this.#lifecycle.closeSessionQuietly(link, sessionId)
        if (live) {
          if (!reused && priorProviderHistory) {
            this.#coordinator.markResetPending(chatKey, { allowFreshRetry: true })
            await this.#coordinator.flushStore()
          } else {
            this.#coordinator.drop(chatKey, false, !reused ? { allowFreshRetry: true } : undefined)
          }
        }
      }
      throw error
    }

    let sawFinish = false
    try {
      if (live) await withAbort(this.#coordinator.markInFlightBeforePrompt(live), options.signal)
      if (this.#disposed) {
        turn.failUnload('Antigravity ACP adapter 已卸载')
        throw createAgyLlmError('Antigravity ACP adapter 已卸载', 'AGY_LINK_CLOSED')
      }

      this.#options.log?.info(
        `antigravity-acp: 回合开始 model=${options.model} purpose=${options.purpose ?? 'chat'} session=${sessionId} tools=${tools.length}` +
          `${reused ? ' reused=true' : ''}${ephemeralForked ? ' forkedCompaction=true' : ''}`,
      )

      for (const check of checks) check()
      turn.startPrompt(promptContent, options.signal)
      let compactionDelivered = false
      for await (const chunk of this.#streamTurnOutcome({
        active,
        live,
        options,
        reused,
        onFailed: () => {
          this.#bridge.invalidateScope(bridgeOwner, '回合失败，清理失效 ACP 会话')
          void this.#lifecycle.closeSessionQuietly(link, sessionId)
        },
      })) {
        if (chunk.type === 'finish') {
          sawFinish = true
          if (ephemeralForked && (chunk.reason.kind === 'stop' || chunk.reason.kind === 'max-tokens')) {
            compactionDelivered = true
          }
        }
        yield chunk
      }
      if (compactionDelivered && compactionForkSourceKey !== undefined) {
        this.#coordinator.markCompactionPendingReset(compactionForkSourceKey)
      }
    } finally {
      if (!sawFinish) {
        if (!turn.terminated && (!turn.promptSettled || turn.quotaProbePending)) {
          turn.abort('消费者提前关闭流，取消未完成回合')
        }
        if (chatKey !== undefined && active.checkpointDirty) {
          // 消费者在 advance 消费 finish 前提前关闭流：内存 live 游标未推进且不会再被 advance，
          // 立即丢弃内存句柄（保留磁盘 inFlight: true），防止下轮复用旧游标重复发送本轮消息。
          this.#coordinator.drop(chatKey, false)
          if (turn.promptSettled || !turn.promptStarted) {
            void this.#lifecycle.closeSessionQuietly(link, sessionId)
          }
        }
      }
      if (turn.promptSettled || turn.terminated) {
        this.#registry.cleanupActive(lockKey, active)
        if (chatKey === undefined) {
          this.#cleanupEphemeralSession(link, sessionId, bridgeOwner, account)
        }
      }
      this.#registry.releaseLinkStream(link)
    }
  }

  async *#runContinuation(
    lockKey: string,
    active: ActiveConversation,
    options: GenerateOptions,
    tail: readonly RequestMessage[],
    midTurnHostMessages: readonly RequestMessage[] = [],
    handoffImages?: ImageContentOptions,
  ): AsyncGenerator<StreamChunk> {
    const { turn, link } = active
    const chatKey = reusableSessionKey(options)
    const current = chatKey ? this.#coordinator.getLive(chatKey) : undefined
    const live = current?.sessionId === turn.sessionId && current.link === link ? current : undefined
    this.#registry.retainLinkStream(link)
    let failed = false
    let sawFinish = false
    // 续轮任意 await（读图/宿主消息构造）前立刻置脏，防止异常 abort + promptSettled 用上一步旧快照清除磁盘 inFlight。
    active.checkpointDirty = true
    try {
      this.#bridge.publishTools(options.tools ?? [], turn.bridgeOwner)
      const checks = new Set<() => void>()
      const imageOpts = {
        ...this.#resolveTurnImageOptions(options.signal, link, handoffImages),
        ...this.#imageOrigin(options),
        ...(handoffImages?.isIssuedSessionImage ? { isIssuedSessionImage: handoffImages.isIssuedSessionImage } : {}),
        checks,
      }
      const results: BridgeToolResult[] = []
      for (const message of tail) {
        if (message.role !== 'tool') continue
        const fromSessionImageTool = imageOrigin(message, imageOpts)
        const scrub = this.#options.scrubImageError
        const blocks =
          message.isError && fromSessionImageTool && scrub
            ? message.content.map((b) => (b.type === 'text' ? { ...b, text: scrub(b.text) } : b))
            : message.content
        const content = await buildToolResultContent(blocks, { ...imageOpts, fromSessionImageTool })
        const text = content
          .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
          .map((b) => b.text)
          .join('\n')
        results.push({ callId: message.toolCallId, text, content, isError: message.isError === true })
      }
      if (midTurnHostMessages.length > 0 && results.length > 0) {
        const extraContent = await buildMidTurnHostContent(midTurnHostMessages, imageOpts)
        if (extraContent.length > 0) {
          const extraText = extraContent
            .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
            .map((b) => b.text)
            .join('\n')
          // 优先挂载到最后一个非报错工具回包（如 wait_agent 成功返回），全报错时退回最后一个。
          const targetIdx = results.findLastIndex((item) => !item.isError)
          const target = results[targetIdx >= 0 ? targetIdx : results.length - 1]!
          const mergedContent = [...(target.content ?? [{ type: 'text' as const, text: target.text }]), ...extraContent]
          const mergedText = target.text ? `${target.text}\n\n${extraText}` : extraText
          results[targetIdx >= 0 ? targetIdx : results.length - 1] = {
            ...target,
            text: mergedText,
            content: mergedContent,
          }
          const kinds = midTurnHostMessages.map((m) => `${m.role}:${messageSourceKind(m) ?? 'none'}`).join(',')
          this.#options.log?.info(
            `antigravity-acp: 工具续轮透传步间宿主消息 count=${midTurnHostMessages.length} [${kinds}] → callId=${target.callId}`,
          )
        }
      }

      if (live) await withAbort(this.#coordinator.markInFlight(live), options.signal)
      throwIfAborted(options.signal)
      if (turn.promptSettled || turn.terminated) {
        // 读图/落盘期间旧 prompt 可能已结束；没有发送结果，不尝试向失效桥派发或静默重放。
        if (live && turn.promptSettled && !turn.terminated) {
          live.inFlight = true
          void this.#coordinator.markInFlight(live)
        }
        throw createAgyLlmError(
          '旧 ACP 工具回合已结束，未派发本次回包，请重试以验证并接续。',
          AGY_ADAPTER_ERROR.SESSION_UNRECOVERABLE,
        )
      }
      for (const check of checks) check()
      turn.resume(options.signal)
      await turn.deliverToolResults(results)
      for await (const chunk of this.#streamTurnOutcome({
        active,
        live,
        options,
        reused: true,
        onFailed: () => {
          this.#bridge.invalidateScope(turn.bridgeOwner, '工具续轮失败，清理失效 ACP 会话')
          void this.#lifecycle.closeSessionQuietly(link, turn.sessionId)
        },
      })) {
        if (chunk.type === 'finish') sawFinish = true
        yield chunk
      }
    } catch (error) {
      failed = true
      if (!turn.terminated && !turn.promptSettled) {
        turn.abort('工具续轮失败，终止当前回合')
      }
      throw error
    } finally {
      if (!sawFinish && !failed) {
        if (!turn.terminated && (!turn.promptSettled || turn.quotaProbePending)) {
          turn.abort('消费者提前关闭流，取消未完成回合')
        }
        const chatKey = reusableSessionKey(options)
        if (chatKey !== undefined && active.checkpointDirty) {
          this.#coordinator.drop(chatKey, false)
          if (turn.promptSettled) {
            void this.#lifecycle.closeSessionQuietly(link, turn.sessionId)
          }
        }
      }
      if (failed || turn.promptSettled || turn.terminated) {
        this.#registry.cleanupActive(lockKey, active)
      }
      this.#registry.releaseLinkStream(link)
    }
  }

  async *#streamTurnOutcome(input: {
    active: ActiveConversation
    live: LiveSession | undefined
    options: GenerateOptions
    reused: boolean
    onFailed: () => void
  }): AsyncGenerator<StreamChunk> {
    const { active, live, options, reused, onFailed } = input
    const { turn, continuation, account } = active
    const afterTools = currentRequestHasToolActivity(options.messages)
    const emitted: ContentBlock[] = []
    for await (const chunk of drainTurn(turn)) {
      if (
        chunk.type === 'finish' &&
        chunk.reason.kind === 'error' &&
        turn.retryableUpstreamFailure &&
        !turn.hasEmittedChunks &&
        turn.promptSettled &&
        !this.#disposed &&
        !options.signal?.aborted
      ) {
        const unsettledTools =
          currentRequestHasUnsettledToolActivity(options.messages) ||
          turn.stepHadToolActivity ||
          this.#bridge.hasPendingForOwner(turn.bridgeOwner)
        if (live) this.#coordinator.advance(live, options, [], true, 'cancelled', { allowFreshRetry: true })
        yield* this.#runTransientRetryOnSession({
          turn,
          live,
          options,
          reused,
          afterTools,
          unsettledTools,
          account,
          initialFailure: chunk,
        })
        return
      }
      if (chunk.type === 'block-end') {
        active.checkpointDirty = true
        continuation.emitted(chunk.block)
        emitted.push(structuredClone(chunk.block))
      }
      if (chunk.type === 'finish' && live) {
        const outcome = classifyTurnOutcome(chunk.reason.kind, turn.promptSettled, {
          reused,
          consecutiveErrors: live.consecutiveErrors,
          retryableBeforeDispatch:
            !afterTools &&
            !turn.stepHadToolActivity &&
            !turn.hasEmittedChunks &&
            chunk.reason.kind === 'error' &&
            chunk.reason.failure.code === 'RATE_LIMIT',
        })
        if (chunk.reason.kind === 'error' && outcome === 'cancelled') {
          live.consecutiveErrors = (live.consecutiveErrors ?? 0) + 1
          if (reused) this.#rememberNotice(live, turn, options)
        }
        this.#coordinator.advance(live, options, emitted, turn.promptSettled, outcome, {
          allowFreshRetry: chunk.reason.kind === 'error' && turn.promptSettled,
          ...(turn.lastMessageId ? { acpMessageId: turn.lastMessageId } : {}),
        })
        active.checkpointDirty = false
        if (chunk.reason.kind === 'tool-calls' && turn.promptSettled) {
          live.inFlight = true
          void this.#coordinator.markInFlight(live)
        }
        if (outcome === 'failed') onFailed()
      }
      yield chunk
    }
  }

  async *#runTransientRetryOnSession(input: {
    turn: PromptTurn
    live: LiveSession | undefined
    options: GenerateOptions
    initialFailure: Extract<StreamChunk, { type: 'finish' }>
    reused: boolean
    afterTools: boolean
    unsettledTools?: boolean
    account?: AdapterAccountRef
  }): AsyncGenerator<StreamChunk> {
    const { turn, live, options, afterTools, account } = input
    let replyOnly = input.unsettledTools === true || this.#bridge.hasPendingForOwner(turn.bridgeOwner)
    const link = turn.link
    const lockKey = reusableSessionKey(options) ?? `retry:${turn.sessionId}`
    let lastFailedFinish = input.initialFailure
    for (const delay of [0, 2_000, 8_000]) {
      try {
        await withAbort(
          new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, delay)
            timer.unref?.()
          }),
          options.signal,
        )
      } catch {
        yield {
          type: 'finish',
          reason: {
            kind: 'aborted',
            failure: { code: AGY_TURN_ERROR.ABORTED, message: 'Antigravity ACP 自动重试已取消' },
          },
        }
        return
      }
      if (this.#disposed || link.closed) break
      replyOnly ||= this.#bridge.hasPendingForOwner(turn.bridgeOwner)
      const settings = this.#options.readSettings()
      const active = this.#createActiveTurn({
        lockKey,
        chatKey: reusableSessionKey(options),
        bridgeOwner: turn.bridgeOwner,
        link,
        sessionId: turn.sessionId,
        live,
        options,
        settings,
        account,
        // [antigravity-acp team 2026-12-14 -06:00] 仅在存在尚未结算的工具调用、挂起桥请求或本步已有工具/权限活动时
        // 开启 `recoveryReplyOnly`（`AGY_RECOVERY_DISPATCH_REFUSED`）。前序步骤所有工具调用都已由 DSH 执行并回填
        // `role: 'tool'` 结果、且失败步自身零输出零工具活动时，下一步发起的新工具调用属于正常后继操作而非未知重放，
        // 放行进入常规 DSH 审批与执行链，避免无故中断多步任务。验证：临时 `.local` 四场景回归探针。
        recoveryReplyOnly: replyOnly,
        reused: true,
        configChanged: false,
        reusePrefixBaseline: true,
      })
      const content = buildTransientRetryPrompt(afterTools, replyOnly)
      const retryEmitted: ContentBlock[] = []
      let retryAgain = false
      let sawFinish = false
      try {
        if (live) await withAbort(this.#coordinator.markInFlightBeforePrompt(live), options.signal)
        active.turn.startPrompt(content, options.signal)
        for await (const chunk of drainTurn(active.turn)) {
          if (chunk.type === 'block-end') {
            active.continuation.emitted(chunk.block)
            retryEmitted.push(structuredClone(chunk.block))
          }
          if (chunk.type === 'finish') {
            const retryable =
              chunk.reason.kind === 'error' &&
              active.turn.retryableUpstreamFailure &&
              !active.turn.hasEmittedChunks &&
              active.turn.promptSettled &&
              delay !== 8_000
            if (retryable) {
              retryAgain = true
              lastFailedFinish = chunk
              replyOnly ||= active.turn.stepHadToolActivity || this.#bridge.hasPendingForOwner(turn.bridgeOwner)
              if (live) this.#coordinator.advance(live, options, retryEmitted, true, 'cancelled')
              active.checkpointDirty = false
              break
            }
            sawFinish = true
            if (live) {
              const outcome = classifyTurnOutcome(chunk.reason.kind, active.turn.promptSettled, {
                reused: true,
                consecutiveErrors: live.consecutiveErrors,
                retryableBeforeDispatch:
                  !afterTools &&
                  !replyOnly &&
                  !active.turn.stepHadToolActivity &&
                  !active.turn.hasEmittedChunks &&
                  chunk.reason.kind === 'error' &&
                  chunk.reason.failure.code === 'RATE_LIMIT',
              })
              if (chunk.reason.kind === 'error' && outcome === 'cancelled') {
                live.consecutiveErrors = (live.consecutiveErrors ?? 0) + 1
                if (input.reused && !replyOnly) this.#rememberNotice(live, active.turn, options)
              }
              this.#coordinator.advance(live, options, retryEmitted, active.turn.promptSettled, outcome, {
                allowFreshRetry: true,
              })
              active.checkpointDirty = false
            }
          }
          yield chunk
        }
      } finally {
        if (
          !sawFinish &&
          !retryAgain &&
          !active.turn.terminated &&
          (!active.turn.promptSettled || active.turn.quotaProbePending)
        ) {
          active.turn.abort('消费者提前关闭流，取消未完成的重试回合')
        }
        if (
          !sawFinish &&
          !retryAgain &&
          live &&
          active.checkpointDirty &&
          this.#coordinator.getLive(live.key) === live
        ) {
          this.#coordinator.drop(live.key, false)
          if (active.turn.promptSettled) void this.#lifecycle.closeSessionQuietly(link, turn.sessionId)
        }
        if (active.turn.promptSettled || active.turn.terminated || retryAgain)
          this.#registry.cleanupActive(lockKey, active)
        this.#registry.releaseLinkStream(link)
      }
      if (!retryAgain) return
    }
    this.#bridge.invalidateScope(turn.bridgeOwner, '重试前链路已关闭')
    void this.#lifecycle.closeSessionQuietly(link, turn.sessionId)
    if (live)
      this.#coordinator.advance(live, options, [], true, 'failed', { allowFreshRetry: !afterTools && !replyOnly })
    yield lastFailedFinish
  }

  /* ── 入站事件按 sessionId 路由 ───────────────────────────────────── */

  #dispatchUpdate(notification: SessionNotification): void {
    const active = this.#registry.getBySession(notification.sessionId)
    if (active) {
      active.turn.handleSessionUpdate(notification)
      return
    }
    if (notification.update.sessionUpdate === 'config_option_update') {
      const live = this.#coordinator.findBySessionId(notification.sessionId)
      const account = live?.accountId ? { id: live.accountId, revision: live.accountRevision } : undefined
      if (this.#catalog.acceptsAccount(account)) {
        this.#catalog.observeConfigOptions(notification.update.configOptions, { authoritative: false })
      }
    }
  }

  #handleOtelUsage(sample: OtelUsageSample): void {
    const active = this.#registry.getBySession(sample.sessionId)
    if (active) {
      if (active.turn.noteOtelUsage(sample)) return
      // 活跃回合拒绝的晚到/重复 span：仅登记 executionId 防后续串台，绝不倒灌覆盖当前活跃回合的 lastContextTokens。
      if (sample.executionId) this.#usageMemory.markExecutionSeen(sample.sessionId, sample.executionId)
      return
    }
    this.#usageMemory.noteLateOtelSample(sample)
    const live = this.#coordinator.findBySessionId(sample.sessionId)
    const prompt = sample.inputTokens + sample.cacheReadTokens + sample.cacheWriteTokens
    if (live && prompt > 0) live.lastContextTokens = prompt
  }

  #dispatchPermission(request: RequestPermissionRequest) {
    const active = this.#registry.getBySession(request.sessionId)
    if (active) return active.turn.handleRequestPermission(request)
    return { outcome: { outcome: 'cancelled' as const } }
  }

  #dispatchUnexpected(request: AnyRequest): void {
    const params = request.params as { sessionId?: unknown } | undefined
    const sid = typeof params?.sessionId === 'string' ? params.sessionId : undefined
    if (sid) {
      this.#registry.getBySession(sid)?.turn.handleUnexpectedNativeRequest(request.method)
      return
    }
    for (const active of this.#registry.activeValues()) {
      active.turn.handleUnexpectedNativeRequest(request.method)
    }
  }

  /* ── 内部工具方法与空闲回收 ──────────────────────────────────────── */

  #observeLink(link: AgentLink): void {
    this.#links.add(link)
    const imageSupported = link.initializeResponse?.agentCapabilities?.promptCapabilities?.image === true
    this.#catalog.setImageSupported(imageSupported)
  }

  // [antigravity-acp 2026-12-16 -06:00] Upstream #28 found that an idle retained session can
  // share a link with a failed turn. Count both registry activity and coordinator mappings
  // before reclaiming the link, rather than invalidating an unrelated idle conversation.
  // Coordinator lookup is independently exercised; full link cleanup is not yet tested.
  #hasSiblingSession(link: AgentLink, sessionId: string): boolean {
    return (
      this.#registry.hasOtherActiveTurnsOnLink(link, sessionId) ||
      this.#coordinator.hasOtherLiveSessionsOnLink(link, sessionId)
    )
  }

  #resolveCwd(dshSessionId?: string): string {
    return this.#options.resolveSessionCwd?.(dshSessionId)?.trim() || this.#cwd
  }

  #imageOrigin(options: GenerateOptions) {
    const id = options.sessionId
    return {
      sessionId: id,
      sessionImageCalls: imageCallIds(options.messages),
      isIssuedSessionImage: (ref: Parameters<ImageReader>[0]) =>
        !!id && this.#options.isIssuedSessionImage?.(id, ref) === true,
    }
  }

  #imageOptions(signal?: AbortSignal, link?: AgentLink): ImageContentOptions {
    const hostCanRead = Boolean(this.#options.readImage) && (this.#options.canReadImages?.() ?? false)
    const linkSupported = link
      ? link.initializeResponse?.agentCapabilities?.promptCapabilities?.image === true
      : this.#catalog.imageSupported === true
    return {
      readImage: this.#options.readImage,
      hostCanRead,
      supported: linkSupported && hostCanRead,
      signal,
    }
  }

  // [dsh-bundle-antigravity-acp 2026-12-15 -06:00] 现象：热更新退休实例续轮（`#continueWithResults`）忽略了
  // 新实例传入的 `images`，继续在旧实例上调 `#imageOptions` 读取已清空的 `attachmentStore`；且 `#imageOptions`
  // 依赖全局 `CatalogStore.imageSupported`，若新实例尚未观测过自身链路或跳过 `prepareCall` 会将已支持图像的
  // `active.link` 误判为 `supported: false`。证据与触发条件：跨在线热更新长回合首遇读图块触发 `AGY_IMAGE_UNAVAILABLE`，
  // 且 `active.link.initializeResponse.agentCapabilities.promptCapabilities.image` 已在初始化握手时固定。
  // 为什么需要与方案选择：将 `images` 从 `#continueWithResults` 透传到 `#runContinuation`，并在 `#resolveTurnImageOptions`
  // 中优先使用活跃新实例提供的 `handoffImages.readImage`（辅以本实例 `resolveAttachmentStore` 回退），同时直接以
  // 当前回合实际 `link` 的 `promptCapabilities.image === true` 判定 ACP 能力；ACP 未声明支持或宿主无附件服务时仍
  // 严格返回 `supported: false` 保持 fail-closed。验证：`.local` 跨热更新与冷目录区分性回归探针与 `npm run check`。
  #resolveTurnImageOptions(
    signal?: AbortSignal,
    link?: AgentLink,
    handoffImages?: ImageContentOptions,
  ): ImageContentOptions {
    const localCanRead = Boolean(this.#options.readImage) && (this.#options.canReadImages?.() ?? false)
    const handoffCanRead =
      Boolean(handoffImages?.readImage) && (handoffImages?.hostCanRead ?? handoffImages?.supported ?? false)
    const readImage = handoffCanRead
      ? handoffImages!.readImage
      : localCanRead
        ? this.#options.readImage
        : (handoffImages?.readImage ?? this.#options.readImage)
    const hostCanRead = handoffCanRead || localCanRead
    const linkSupported = link
      ? link.initializeResponse?.agentCapabilities?.promptCapabilities?.image === true
      : this.#catalog.imageSupported === true
    return {
      readImage,
      hostCanRead,
      supported: linkSupported && hostCanRead,
      signal,
    }
  }

  #cleanupEphemeralSession(
    link: AgentLink,
    sessionId: string,
    bridgeOwner: string,
    account: AdapterAccountRef | undefined,
  ): void {
    this.#bridge.releaseScope(bridgeOwner)
    void this.#lifecycle.closeSessionQuietly(link, sessionId).finally(() => {
      this.#options.onEphemeralSessionClosed?.(sessionId, account)
    })
  }

  #recycleLinkQuietly(link: AgentLink): Promise<void> {
    return this.#options.recycleLink(link).catch(() => undefined)
  }

  #clearIdleTimer(): void {
    if (this.#idleTimer) {
      clearTimeout(this.#idleTimer)
      this.#idleTimer = undefined
    }
  }

  /**
   * [antigravity-acp team 2026-12-07 -06:00] 空闲回收从「只回收最后一条」改成逐条回收。
   *
   * 现象：多个 Google 账号各自一条常驻进程后，只记得最后一次 `#observeLink` 的链路，
   * 其余账号的进程永远不会被空闲回收——账号一多就会一直占着多条 `agy acp` 进程与临时目录。
   * 证据：单槽 `#currentLink` 的实现只比对最后一条。选择：用已观测链路集合代替单槽；全部对话
   * 空闲时一次回收仅剩的空闲链路，回收后从集合移除。
   * [antigravity-acp team 2026-12-09 -06:00] 1.3.14-team.1 快照式整合退回单槽，1.3.15-team.1 按 80c79f9
   * 恢复；临时探针（两个账号链路空闲后都被回收）在 80c79f9 与合并树通过、在 fcb2ef9 失败。
   */
  #scheduleIdleTimer(): void {
    this.#clearIdleTimer()
    if (this.#disposed || this.busy) return
    for (const link of this.#links) {
      if (link.closed) this.#links.delete(link)
    }
    const idleLinks = [...this.#links]
    if (idleLinks.length === 0) return
    const idleMs = this.#options.readSettings().idleRecycleMs ?? 0
    if (idleMs <= 0) return
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = undefined
      if (this.#disposed || this.busy) return
      for (const link of idleLinks) {
        if (!this.#links.has(link) || this.isLinkBusy(link)) continue
        this.#links.delete(link)
        this.#coordinator.evictForLink(link)
        void this.#recycleLinkQuietly(link)
      }
    }, idleMs)
    this.#idleTimer.unref?.()
  }
}

/**
 * [antigravity-acp team 2026-12-07 -06:00] agy 内置 Orchestrator 条目不是可选模型。
 *
 * 现象：模型选择器里 `gemini-pro-orchestrator`（及带后缀的同类 id）与真实模型平起平坐，
 * 用户选中后得到的是一个内部编排入口。证据：上游 `docs/claims.md` #10 与 `catalog-store.ts` 已把
 * 该家族当作「无档位」特例。为什么需要：团队要求选择器不列 Orchestrator，但仍要能解析——
 * 已有会话的旧选择与账号插件的委派会按 id 直接 `resolveModel`。选择：只在 `listModels()` 过滤。
 * [antigravity-acp team 2026-12-09 -06:00] 1.3.14-team.1 快照式整合丢失、成员选择器重新出现
 * `Orchestrator (Carbon)`；1.3.15-team.1 恢复，临时探针确认选择器不列但 `resolveModel` 仍可解析。
 */
export function isOrchestratorModelId(modelId: string): boolean {
  return /^gemini-pro-orchestrator(?:-[a-z0-9_-]+)*$/i.test(modelId)
}

function allowedBrainRootsForAccount(account: AdapterAccountRef | undefined): readonly string[] {
  if (account?.dir) return [join(appDataDirOf(account.dir), 'brain')]
  if (account?.home) {
    const gdir = geminiDirOf(account.home)
    return [join(gdir, 'antigravity-cli', 'brain'), join(gdir, 'antigravity', 'brain')]
  }
  return []
}

async function* drainTurn(turn: PromptTurn): AsyncGenerator<StreamChunk> {
  for (;;) {
    const chunk = await turn.nextChunk()
    if (chunk === undefined) return
    yield chunk
  }
}

export function classifyTurnOutcome(
  kind: Extract<StreamChunk, { type: 'finish' }>['reason']['kind'],
  promptSettled: boolean,
  context?: { reused?: boolean; consecutiveErrors?: number; retryableBeforeDispatch?: boolean },
): TurnDeliveryOutcome {
  if (kind === 'aborted') return 'cancelled'
  if (kind === 'error') {
    if (!promptSettled) return 'failed'
    // [antigravity-acp 2026-12-21 -06:00] Advancing a settled 429 cursor as cancelled makes the next
    // same-input retry fail continuity. Use upstream 2.4.6's failed-cursor recovery only before any
    // tool or permission activity; don't rewrite the failure. Live quota behavior is unverified.
    if (context?.retryableBeforeDispatch === true) return 'failed'
    // 新建会话首轮即以 error 结束（例如冷重放超大历史触发 429 UPSTREAM_ERROR_NOTICE）：
    // 该 ACP 会话从未成功建立有效状态，绝不保留复用，避免下一轮「继续」重复踩坑。
    if (context?.reused === false) return 'failed'
    // 复用的老会话连续两次以 error 结束：说明该 ACP 会话自身已无法推进，放弃复用。
    if ((context?.consecutiveErrors ?? 0) >= 1) return 'failed'
    return 'cancelled'
  }
  return 'delivered'
}

function purposeTimeoutMs(purpose: string | undefined, fallback: number): number {
  if (purpose === 'session-title') return Math.min(fallback, 90_000)
  if (purpose === 'compaction') return Math.min(fallback, 600_000)
  return fallback
}

function matchesCurrentStepParkedCalls(turn: PromptTurn, tail: readonly RequestMessage[]): boolean {
  if (tail.length === 0 || tail.length !== turn.parkedCalls.length) return false
  const remaining = new Set(turn.parkedCalls.map(({ callId }) => callId))
  return tail.every((message) => message.role === 'tool' && remaining.delete(message.toolCallId))
}

function matchesParkedCalls(turn: PromptTurn, tail: readonly RequestMessage[], bridge: McpToolBridge): boolean {
  if (tail.length === 0) return false
  const parked = turn.parkedCalls.filter((call) => bridge.hasPending(call.callId))
  if (parked.length !== tail.length) return false
  const remaining = new Set(parked.map((call) => call.callId))
  return tail.every((message) => message.role === 'tool' && remaining.delete(message.toolCallId))
}

// [antigravity-acp team 2026-12-09 -06:00] 以下挂起回合移交校验辅助函数由 80c79f9（Enforce fail-closed parked-turn settlement）
// 原样恢复：1.3.14-team.1（fcb2ef9 快照整合）连同 #planRetiredHandoff 一并丢失，导致热更新排空期伪造/孤立 toolCallId
// 与仅宿主上下文的请求不再 fail-closed（临时探针 p-reload forged/passive 在 80c79f9 通过、在 fcb2ef9 与整合候选失败）。
// 它们只依赖 session-reuse 的公开纯函数与 PromptTurn/McpToolBridge 公开读接口，不受上游 1.3.14 拆分影响。
function leadingAssistantOutputMatches(
  messages: readonly RequestMessage[],
  startIndex: number,
  continuation: ContinuationState,
  expectedOutputHash: string | undefined,
): { readonly matched: true; readonly assistantStart: number } | { readonly matched: false } {
  if (expectedOutputHash === undefined) return { matched: false }
  let cursor = startIndex
  while (cursor < messages.length && continuation.isHostContext(messages[cursor]!)) {
    cursor += 1
  }
  if (cursor >= messages.length || messages[cursor]!.role !== 'assistant') {
    return { matched: false }
  }
  const blocks: ContentBlock[] = []
  let end = cursor
  while (end < messages.length && messages[end]!.role === 'assistant') {
    blocks.push(...messages[end]!.content)
    end += 1
  }
  return outputHash(blocks) === expectedOutputHash ? { matched: true, assistantStart: cursor } : { matched: false }
}

function findMatchingAssistantSegmentFromEnd(
  messages: readonly RequestMessage[],
  expectedOutputHash: string | undefined,
): number | undefined {
  if (expectedOutputHash === undefined) return undefined
  let cursor = messages.length - 1
  while (cursor >= 0) {
    if (messages[cursor]!.role !== 'assistant') {
      cursor -= 1
      continue
    }
    const segEnd = cursor + 1
    let segStart = cursor
    while (segStart > 0 && messages[segStart - 1]!.role === 'assistant') {
      segStart -= 1
    }
    const blocks: ContentBlock[] = []
    for (let i = segStart; i < segEnd; i += 1) {
      blocks.push(...messages[i]!.content)
    }
    if (outputHash(blocks) === expectedOutputHash) {
      return segStart
    }
    cursor = segStart - 1
  }
  return undefined
}

function resolveParkedHandoffScope(
  messages: readonly RequestMessage[],
  live: LiveSession,
  continuation: ContinuationState,
): { readonly scopeStart: number; readonly fromCompactionCheckpoint: boolean } | undefined {
  const aligned = resolveAlignedPrefixOffset(messages, live)
  if (aligned !== undefined && aligned.offset < messages.length) {
    const lead = leadingAssistantOutputMatches(messages, aligned.offset, continuation, live.outputHash)
    return lead.matched ? { scopeStart: lead.assistantStart, fromCompactionCheckpoint: false } : undefined
  }

  const matchedSeg = findMatchingAssistantSegmentFromEnd(messages, live.outputHash)
  if (matchedSeg !== undefined) {
    return { scopeStart: matchedSeg, fromCompactionCheckpoint: false }
  }

  let lastCheckpoint = -1
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messageSourceKind(messages[i]!) === 'compact-checkpoint') {
      lastCheckpoint = i
      break
    }
  }
  if (lastCheckpoint >= 0 && lastCheckpoint + 1 < messages.length) {
    return { scopeStart: lastCheckpoint + 1, fromCompactionCheckpoint: true }
  }

  return undefined
}

function verifyParkedTurnHandoff(
  messages: readonly RequestMessage[],
  live: LiveSession,
  active: ActiveConversation,
  _bridge: McpToolBridge,
): { readonly ok: true; readonly allParkedSettled: boolean; readonly hasTaskInput: boolean } | { readonly ok: false } {
  const resolved = resolveParkedHandoffScope(messages, live, active.continuation)
  if (!resolved) return { ok: false }

  const rawParked = active.turn.parkedCalls
  const requiredParkedIds = new Set(rawParked.map((call) => String(call.callId)))

  const scope = messages.slice(resolved.scopeStart)
  const pendingInScope = new Set<string>()
  const consumedCallIds = new Set<string>()
  const settledParkedIds = new Set<string>()
  let lastAssistantIndex = -1

  for (let i = 0; i < scope.length; i += 1) {
    const message = scope[i]!
    if (message.role === 'assistant') {
      if (i > 0 && scope[i - 1]!.role !== 'assistant' && pendingInScope.size > 0) {
        return { ok: false }
      }
      lastAssistantIndex = i
      for (const block of message.content) {
        if (block.type === 'tool-call') {
          pendingInScope.add(String(block.id))
        }
      }
      continue
    }
    if (message.role === 'tool') {
      const callId = String(message.toolCallId ?? '')
      if (callId === '' || consumedCallIds.has(callId) || !pendingInScope.has(callId)) {
        return { ok: false }
      }
      pendingInScope.delete(callId)
      consumedCallIds.add(callId)
      if (requiredParkedIds.has(callId)) {
        settledParkedIds.add(callId)
      }
    }
  }

  const afterLastAssistant = scope.slice(lastAssistantIndex + 1)
  const hasTaskInput = afterLastAssistant.some((message) => isUserTaskInput(message) || isActionableTurnWakeup(message))
  const allParkedSettled =
    !resolved.fromCompactionCheckpoint &&
    requiredParkedIds.size > 0 &&
    settledParkedIds.size === requiredParkedIds.size &&
    pendingInScope.size === 0

  if (!allParkedSettled && !hasTaskInput) {
    return { ok: false }
  }
  return { ok: true, allParkedSettled, hasTaskInput }
}
