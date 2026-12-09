/**
 * 方案 A 薄外观 LlmAdapter（替代原 2,273 行 `antigravity-adapter.ts` + `conversation-workers.ts`）。
 *
 * 核心特征：
 * - 单一共享 ACP 进程（按账号由 `AcpRuntimeManager` 管理）+ 单一全局多作用域 `McpToolBridge`；
 * - 同一 DSH 对话串行排队，不同对话真正并发执行、各自隔离 `PromptTurn` / `ContinuationState` / `BridgeScope`；
 * - 取消宽限等待（`#pendingCancels`）：用户取消后立即续聊时，等待上轮 agent 确认 `cancelled` 再复用，
 *   彻底避免撞上 `wait for it to finish` 误报报废；
 * - 账号切换隔离：与 `SessionCoordinator` / `AcpRuntimeManager` 协作，在途回合不中断、空闲后自动排空旧链路、
 *   切账号后老对话平滑 `reset-fresh`（历史保留）；
 * - 所有入站 `session/update` 与 `session/request_permission` 按 `sessionId` 精准路由到对应回合；
 * - 空闲超时后回收进程，后续对话通过 `SessionCoordinator` 自动 `session/resume` 接回。
 */
import { randomUUID } from 'node:crypto'
import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import type {
  ContentBlock,
  GenerateOptions,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  PreparedAdapterCall,
  RequestMessage,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { AnyRequest, McpServer as AcpMcpServer, RequestPermissionRequest, SessionConfigOption, SessionNotification } from '@agentclientprotocol/sdk'
import { AGY_LINK_ERROR, AgentLinkError, isResourceNotFoundError } from '../protocol/agent-link.js'
import type { AgentLink, AgentLinkHandlers } from '../protocol/agent-link.js'
import { BRIDGE_MCP_SERVER_NAME, McpToolBridge } from '../bridge/mcp-bridge.js'
import type { BridgeToolResult, OtelBridgeConfig, OtelUsageSample } from '../bridge/mcp-bridge.js'
import { PROVIDER_ID } from '../shared/rpc-contract.js'
import { throwIfAborted, withAbort } from '../runtime/abort.js'
import type { CatalogStore } from './catalog-store.js'
import type { ResolvedAccount } from '../accounts/types.js'
import { AGY_ROUTING_ERROR, applySessionSelection, enforceDefaultAgentMode, findModelSelector, selectionNeedsUpdate } from './model-router.js'
import { assertRequestedAccountReady, readRequestedAccount, readRequestedRoute, resolveRequestedAccount } from './request-account.js'
import { evaluateRecordContinuity, SessionCoordinator } from './session-coordinator.js'
import type { EvaluatedRecord, LiveSession, TurnDeliveryOutcome } from './session-coordinator.js'
import {
  ContinuationState,
  incrementalMessages,
  isUserTaskInput,
  messageSourceKind,
  outputHash,
  prefixMatches,
  resolveDeveloperRetirementOffset,
  reusableSessionKey,
  rotateContinuation,
  routeBaseFingerprint,
  routeFingerprint,
  routeSystemFingerprint,
  shouldSkipToolResultsForRecord,
  systemMessagesDigest,
} from './session-reuse.js'
import type { SessionStore } from './session-store.js'
import type { ReloadState, RetiredHandoffResult } from './reload-handoff.js'
import {
  buildDeltaPrompt,
  buildFullPrompt,
  buildMidTurnHostContent,
  buildToolResultContent,
  buildTransientRetryPrompt,
  currentRequestHasToolActivity,
  hasPriorConversation,
  hasPriorProviderConversation,
  lastAssistantFromOtherProvider,
} from './transcript.js'
import type { ImageContentOptions, ImageReader } from './transcript.js'
import { AGY_TURN_ERROR, AGY_TURN_UNEXPECTED, isModelNotFoundErrorText, PromptTurn } from './turn-runner.js'
import type { PromptContent } from './turn-runner.js'
import { SessionUsageMemory } from './usage-accounting.js'

export const AGY_PROVIDER_ID = PROVIDER_ID

export const AGY_ADAPTER_ERROR = {
  SESSION_UNRECOVERABLE: 'AGY_SESSION_UNRECOVERABLE',
} as const

/** 上游瞬态伪正文错误（如 HTTP 404 Requested entity was not found / 5xx）的默认自动重试退避序列。 */
const DEFAULT_TRANSIENT_RETRY_DELAYS_MS: readonly number[] = [350, 1000]

export interface AdapterLog {
  info(message: string): void
  warn(message: string, error?: unknown): void
}

export interface AdapterAccountRef {
  id: string
  revision?: number
  home?: string
  dir?: string
}

export interface AntigravityAdapterOptions {
  catalog: CatalogStore
  /** 取指定账号（省略=当前活动账号）的共享链路。 */
  getLink: (handlers: AgentLinkHandlers, signal?: AbortSignal, account?: ResolvedAccount) => Promise<AgentLink>
  recycleLink: (link: AgentLink) => Promise<void>
  /** 优雅退位指定污染链路（不中断同进程其它在途并发对话），下一次 `getLink` 冷启新进程。 */
  retireLink?: (link: AgentLink) => Promise<boolean | void>
  /** 同一 `(account, model)` 触发进程退位自愈的最小冷却间隔（毫秒，默认 60s，防真下线模型死循环重启）。 */
  modelRecoveryCooldownMs?: number
  resolveAccount?: () => AdapterAccountRef
  /**
   * [antigravity-acp team 2026-12-07 -06:00] 宿主是否已注册 `agy-*` 账号 provider。
   *
   * 现象：团队账号插件为每个 Google 账号注册一个 `agy-<slug>` provider（选择器分组
   * 「Antigravity · <email>」），而本桥仍以 `antigravity-acp` 列出同一批模型，用户在选择器里
   * 看到两个重复的 Antigravity 分组。证据：账号插件 `antigravity-adapter.js` 的
   * `AGY_SUBSCRIPTION_PREFIX = 'agy-'` 与按账号发布的 route。为什么需要：模型只能由真实
   * 提供者列一次，否则同一个模型有两个入口，选错就会绕过账号调度。选择：宿主真有一项
   * `agy-*` provider 时本桥的选择器清单返回空，但 `resolveModel`/`prepareCall` 照常工作
   * （已有会话选择与账号插件的委派都还要能解析）。验证：`tests/account-routing.test.ts`。
   */
  hasAccountProviders?: () => boolean
  /** 查询指定 DSH 会话是否为分叉/种子会话（`session.header.isSeeded === true`），用于首轮允许平滑 `reset-fresh`。 */
  isSeededSession?: (dshSessionId: string) => boolean
  /** 查询分叉/种子会话的父会话 ID（`session.header.parentSession`），用于首轮尝试标准 ACP `session/fork` 免冷重放。 */
  resolveParentSessionId?: (dshSessionId: string) => string | undefined
  /** 一次性辅助会话（`purpose !== undefined`）关闭后的磁盘清理回调（异步执行 `agy conversations clean --yes <id>`）。 */
  onEphemeralSessionClosed?: (sessionId: string, account?: AdapterAccountRef) => void
  /** 从 `session/new` 响应的 `_meta.antigravity.tier.name` 观察到当前账号订阅套餐名时的回调。 */
  onTierObserved?: (tierName: string, account?: AdapterAccountRef) => void
  onLinkIdle?: (link: AgentLink) => void
  sessionStore?: SessionStore
  reload?: ReloadState
  cwd?: string
  readSettings: () => {
    resumeSessions?: boolean
    cancelGraceMs?: number
    idleRecycleMs?: number
    promptTimeoutMs?: number
    bridgeParkSettleMs?: number
  }
  readImage?: ImageReader
  canReadImages?: () => boolean
  /** 覆盖上游瞬态错误自动重试退避序列（毫秒）；空数组可禁用自动重试（测试用）。 */
  transientRetryDelaysMs?: readonly number[]
  log?: AdapterLog
}

interface ActiveConversation {
  turn: PromptTurn
  link: AgentLink
  continuation: ContinuationState
  routeModel: string
  account: AdapterAccountRef
  unsubBridge: () => void
}

/**
 * 一轮请求的账号解析结果。
 *
 * `account` 用于会话连续性（`currentAccountId`）、持久化与临时会话清理；
 * `explicit` 仅在本次请求真的点名了账号时存在，取链路时传给运行时管理器，
 * 让它按该账号单独跑一条进程（不参与「活动账号切换即回收」）。
 */
interface RoundAccount {
  readonly account: AdapterAccountRef
  readonly explicit?: ResolvedAccount
}

interface PendingCancel {
  readonly chatKey: string | undefined
  readonly turn: PromptTurn
  readonly link: AgentLink
  readonly sessionId: string
  readonly promise: Promise<void>
  readonly timer: ReturnType<typeof setTimeout> | undefined
  readonly closeSession: () => Promise<void>
  resetFresh: boolean
}

interface InflightDiscovery {
  readonly accountKey: string
  readonly abort: AbortController
  readonly promise: Promise<readonly LlmModelInfo[]>
  waiters: number
}

export class AntigravityAcpAdapter extends LlmAdapter {
  readonly #bridge: McpToolBridge
  readonly #catalog: CatalogStore
  readonly #coordinator: SessionCoordinator
  readonly #options: AntigravityAdapterOptions
  readonly #cwd: string
  readonly #handlers: AgentLinkHandlers
  /** 按 ACP sessionId 索引当前活跃回合（支持多对话并发路由）。 */
  readonly #turnsBySession = new Map<string, ActiveConversation>()
  /** 按 DSH 对话 key 索引当前活跃回合（供工具续轮查找）。 */
  readonly #turnsByKey = new Map<string, ActiveConversation>()
  /** 按对话 key 串行化同一对话的请求，不同对话完全并发。 */
  readonly #locks: Map<string, Promise<void>>
  /** 按 ACP sessionId 跟踪等待取消确认的回合，阻止下一轮抢在 agent 确认前发新 prompt。 */
  readonly #pendingCancels = new Map<string, PendingCancel>()
  /** 按链路统计正在运行的流数量，精确告知 AcpRuntimeManager 某条链路是否繁忙。 */
  readonly #streamsByLink = new Map<AgentLink, number>()
  /** 已交由本 adapter 观测的共享链路集合（空闲回收按集合处理，避免多账号链路泄漏）。 */
  readonly #links = new Set<AgentLink>()
  /** 按 ACP sessionId 维护跨 Turn 上下文前缀水位与历史 OTel executionId（防晚到 span 串台）。 */
  readonly #usageMemory = new SessionUsageMemory()
  /** 按 `(account, model)` 记录最近一次触发进程退位自愈的污染链路与时间，防风暴且允许同污染链并发请求共享重试。 */
  readonly #recoveredBadLinkByKey = new Map<string, { readonly link: AgentLink; readonly at: number }>()
  /** 已被触发退位的污染链路集合，确保同链路并发兄弟请求可直接切到新进程重试而不误触冷却。 */
  readonly #retiredModelLinks = new WeakSet<AgentLink>()
  #discoverInflight: InflightDiscovery | undefined
  #idleTimer: ReturnType<typeof setTimeout> | undefined
  #activeStreams = 0
  #disposed = false
  #retirement?: () => void

  constructor(options: AntigravityAdapterOptions) {
    super()
    this.#options = options
    this.#locks = options.reload?.locks ?? new Map()
    this.#catalog = options.catalog
    this.#cwd = options.cwd ?? process.cwd()
    this.#bridge = new McpToolBridge({
      onError: (context, error) => {
        this.#options.log?.warn(`antigravity-acp: MCP 桥 ${context}`, error)
      },
    })
    this.#bridge.onOtelUsage((sample) => this.#handleOtelUsage(sample))
    this.#coordinator = new SessionCoordinator(this.#cwd, options.sessionStore)
    this.#handlers = {
      onSessionUpdate: (notification) => this.#dispatchUpdate(notification),
      onRequestPermission: (request) => this.#dispatchPermission(request),
      onUnexpectedAgentRequest: (_method, request) => this.#dispatchUnexpected(request),
    }
  }

  get busy(): boolean { return this.#activeStreams > 0 || this.#turnsBySession.size > 0 || this.#pendingCancels.size > 0 }

  /** 确保本地 loopback 桥已监听并返回 OTel `/v1/traces` 接收配置（供启动 `agy acp` 注入环境变量）。 */
  async ensureOtelConfig(): Promise<OtelBridgeConfig | undefined> {
    if (this.#disposed) return undefined
    if (!this.#bridge.listening) await this.#bridge.start()
    return this.#bridge.otelConfig
  }

  /** 指定 `AgentLink` 上是否仍有活跃流、挂起工具续轮或未确认取消。 */
  isLinkBusy(link: AgentLink): boolean {
    if ((this.#streamsByLink.get(link) ?? 0) > 0) return true
    for (const active of this.#turnsBySession.values()) {
      if (active.link === link) return true
    }
    for (const pending of this.#pendingCancels.values()) {
      if (pending.link === link) return true
    }
    return false
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: 'Antigravity (ACP)' }
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    // 账号插件已把每个 Google 账号作为独立 provider 列出时，本桥不再重复列同一批模型。
    if (this.#options.hasAccountProviders?.() === true) return []
    const models = await this.#catalog.listVisibleModels(provider)
    // agy 内置 Orchestrator 条目只是 CLI 的编排入口，不是可选模型；仍可被 resolveModel 解析。
    return models.filter((model) => !isOrchestratorModelId(model.id))
  }

  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return this.#catalog.resolveModel(provider, model)
  }

  override async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    if ((this.#options.canReadImages?.() ?? false) && this.#catalog.imageSupported === undefined) {
      const link = await this.#options.getLink(this.#handlers, signal)
      this.#observeLink(link)
      this.#notifyIdleIfUnused(link)
      this.#scheduleIdleTimer()
    }
    const resolved = await this.resolveModel(provider, model)
    return {
      model: resolved,
      stream: (options: GenerateOptions) => this.stream(options),
    }
  }

  /** 热更新 `idleRecycleMs` 时重排空闲回收计时器。 */
  refreshIdleTimer(): void {
    this.#scheduleIdleTimer()
  }

  /** 显式拉取 ACP 模型目录（不发任何聊天 prompt）。 */
  async discoverModels(signal?: AbortSignal): Promise<readonly LlmModelInfo[]> {
    if (this.#disposed) throw new LlmError('Antigravity ACP adapter 已卸载', 'AGY_LINK_CLOSED')
    throwIfAborted(signal)
    const account = this.#options.resolveAccount?.()
    const accountKey = `${account?.id ?? ''}:${account?.revision ?? 0}`
    let inflight = this.#discoverInflight?.accountKey === accountKey ? this.#discoverInflight : undefined
    if (!inflight) {
      const abort = new AbortController()
      let entry!: InflightDiscovery
      const promise = this.#runDiscoverModels(account, abort.signal).finally(() => {
        if (this.#discoverInflight === entry) this.#discoverInflight = undefined
      })
      // 防止所有调用方提前取消后底层 promise 产生 unhandledRejection。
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
    signal: AbortSignal,
  ): Promise<readonly LlmModelInfo[]> {
    if (this.#disposed) throw new LlmError('Antigravity ACP adapter 已卸载', 'AGY_LINK_CLOSED')
    this.#clearIdleTimer()
    const link = await this.#options.getLink(this.#handlers, signal)
    this.#observeLink(link)
    this.#retainLinkStream(link)
    try {
      throwIfAborted(signal)
      if (this.#disposed) throw new LlmError('Antigravity ACP adapter 已卸载', 'AGY_LINK_CLOSED')
      const session = await link.newSession({
        cwd: this.#cwd,
        mcpServers: [],
        _meta: { disableBuiltInTools: true },
      }, { signal })
      this.#observeSessionTier(session._meta, account)
      try {
        // 探针会话只为读模型清单：它的 currentValue 是 agent 自己的默认档位，
        // 不是用户的思考强度选择，绝不能写进 defaultEffort。
        this.#catalog.observeConfigOptions(session.configOptions, { authoritative: false })
        this.#catalog.observeAvailableModels(session)
        return await this.#catalog.listVisibleModels(AGY_PROVIDER_ID)
      } finally {
        void this.#closeSessionQuietly(link, session.sessionId)
      }
    } finally {
      this.#releaseLinkStream(link)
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
    const key = `${dshSessionId}::chat`
    const live = this.#coordinator.drop(key, options?.deletePersisted === true)
    this.#bridge.releaseScope(key)
    if (live) {
      void this.#closeSessionQuietly(live.link, live.sessionId)
    }
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const unsupported: string[] = []
    if (options.temperature !== undefined) unsupported.push('temperature')
    if (options.stop !== undefined) unsupported.push('stop')
    if (unsupported.length > 0) {
      this.#options.log?.warn(`antigravity-acp: 忽略不支持的请求项 ${unsupported.join('、')}（ACP v1 无对应通道）`)
    }
    if (options.signal?.aborted) {
      yield {
        type: 'finish',
        reason: { kind: 'aborted', failure: { code: AGY_TURN_ERROR.ABORTED, message: 'Antigravity ACP 请求在发起前已取消' } },
      }
      return
    }

    // 每请求账号必须在产出任何输出之前确定：未完成官方登录的隔离目录直接以 AUTH 拒绝，
    // 让调用方（账号插件）立刻换下一条账号，而不是发起一次注定失败的握手。
    //
    // [antigravity-acp team 2026-12-07 -06:00] 拒绝必须作为 `finish` 错误块产出，不能 throw。
    // 现象：把 `LlmError(AUTH)` 抛出异步生成器，调用方（账号插件的编排器）看到的是流异常，
    // 而不是一条带错误码的 finish；它的换号逻辑只认 finish 的 `failure.code`，于是这一轮直接
    // 整轮失败，不会换下一条 Google 账号。证据：`orchestrator.js` 的 `LANE_REJECTION_CODES`
    // 含 `AUTH`，`orchestrator-adapter.js` 的 `relay()` 只在 finish 上判定 retry；本文件
    // 其它所有失败路径也都是产出 finish。选择：在这里收敛成 finish，保持「未产出任何可见
    // 输出」这一前提（此时尚未取链路、未开回合）。验证：临时回归用例「未完成官方登录的隔离
    // 目录在产出任何输出前以 AUTH 拒绝」断言 finishKind=error、code=AUTH、零输出、零进程。
    let round: RoundAccount
    try {
      round = this.#resolveRoundAccount(options)
    } catch (error) {
      if (options.signal?.aborted) throw error
      yield {
        type: 'finish',
        reason: { kind: 'error', failure: {
          code: (error as { code?: string } | undefined)?.code ?? AGY_TURN_UNEXPECTED,
          message: error instanceof Error ? error.message : String(error),
        } },
      }
      return
    }

    const lockKey = reusableSessionKey(options) ?? `ephemeral:${randomUUID()}`
    if (this.#retirement || this.#disposed) throw new LlmError('Antigravity ACP adapter 已卸载', 'AGY_LINK_CLOSED')
    this.#activeStreams += 1
    this.#clearIdleTimer()

    let handedOff = false
    let releaseLock: (() => void) | undefined
    try {
      releaseLock = await this.#acquireConversationLock(lockKey, options.signal)
      if (this.#retirement || this.#disposed) throw new LlmError('Antigravity ACP adapter 已卸载', 'AGY_LINK_CLOSED')
      if (options.signal?.aborted) {
        yield {
          type: 'finish',
          reason: { kind: 'aborted', failure: { code: AGY_TURN_ERROR.ABORTED, message: 'Antigravity ACP 请求在发起前已取消' } },
        }
        handedOff = true
        return
      }
      let continuation: AsyncIterable<StreamChunk> | undefined
      if (this.#options.reload && reusableSessionKey(options) !== undefined) {
        const retired = await this.#resolveRetiredHandoff(lockKey, options, round)
        if (this.#retirement || this.#disposed) throw new LlmError('Antigravity ACP adapter 已卸载', 'AGY_LINK_CLOSED')
        if (options.signal?.aborted) {
          yield {
            type: 'finish',
            reason: { kind: 'aborted', failure: { code: AGY_TURN_ERROR.ABORTED, message: 'Antigravity ACP 请求在等待热更新前挂起回合收尾时被取消' } },
          }
          handedOff = true
          return
        }
        if (retired?.kind === 'continue') {
          continuation = retired.stream
        } else if (retired?.kind === 'handoff' && retired.resetFresh) {
          this.#coordinator.drop(lockKey, true, { allowFreshRetry: true })
        }
      }
      for await (const chunk of continuation ?? this.#streamSerialized(lockKey, options, round)) {
        if (chunk.type === 'finish') handedOff = true
        yield chunk
      }
    } finally {
      if (releaseLock && !handedOff) {
        const active = this.#turnsByKey.get(lockKey)
        if (active && !active.turn.terminated && !active.turn.promptSettled) {
          active.turn.abort('消费者提前关闭流，取消未完成回合')
        }
      }
      this.#activeStreams -= 1
      this.#scheduleIdleTimer()
      releaseLock?.()
      this.#checkRetirement()
    }
  }

  retire(done: () => void): void {
    this.#retirement = done
    this.#clearIdleTimer()
    this.#checkRetirement()
  }

  #checkRetirement(): void {
    if (!this.busy) this.#retirement?.()
  }

  finishConversation(sessionId: string): void {
    const active = this.#turnsByKey.get(`${sessionId}::chat`)
    if (active && !active.turn.terminated && !active.turn.promptSettled) {
      active.turn.abort('宿主回合已结束')
    }
  }

  async #resolveRetiredHandoff(
    key: string,
    options: GenerateOptions,
    round: RoundAccount,
  ): Promise<RetiredHandoffResult | undefined> {
    let handoff: { resetFresh: boolean; reason?: string } | undefined
    for (const old of [...this.#options.reload!.retired]) {
      if (typeof old.handoffParked === 'function') {
        const result = await old.handoffParked(
          key,
          options,
          this.#imageOptions(options.signal),
          round.account.id,
          round.account.dir,
          round.account.revision,
        )
        if (!result) continue
        if (result.kind === 'continue') return result
        handoff = {
          resetFresh: (handoff?.resetFresh ?? false) || result.resetFresh,
          reason: handoff?.reason ?? result.reason,
        }
        continue
      }
      const stream = old.continueParked(
        key,
        options,
        this.#imageOptions(options.signal),
        round.account.id,
        round.account.dir,
        round.account.revision,
      )
      if (stream) return { kind: 'continue', stream }
    }
    return handoff ? { kind: 'handoff', ...handoff } : undefined
  }

  continueParked(key: string, options: GenerateOptions, images: ImageContentOptions, accountId: string, accountDir?: string, revision?: number): AsyncIterable<StreamChunk> | undefined {
    if (!this.#retirement || this.#disposed || options.signal?.aborted) return
    const active = this.#turnsByKey.get(key)
    if (!active || active.turn.terminated || active.turn.promptSettled) return
    const tail = trailingToolResults(options.messages, active.continuation)
    if (active.account.id !== accountId || active.account.dir !== accountDir || active.account.revision !== revision
      || !matchesParkedCalls(active.turn, tail, this.#bridge) || !active.continuation.accepts(options, tail.length)) {
      // Synchronous callers cannot await cancel settlement before handing off to a new prompt.
      throw new LlmError('无法验证热更新前挂起回合的账号或工具结果。', AGY_ADAPTER_ERROR.SESSION_UNRECOVERABLE)
    }
    return this.#continueRetired(key, active, options, tail, images)
  }

  /**
   * [dsh-bundle-antigravity-acp 2026-12-08 -06:00] 退休实例在热更新排空期间遇到合法输入偏离时，
   * 安全取消并排空旧挂起回合，再移交新实例按正常 `#runNewRound` 接管；所有缺待结算工具结果或夹带非法
   * 工具结果的异常请求严格保持 fail-closed，绝不误停在途回合或重放结果未知的副作用调用。
   *
   * 现象与证据：在线热更新进入 `reload.retired` 排空期后，工具执行等待窗口内若同时发生：
   * (1) 编排器或宿主动态刷新 `options.system` / 切换模型与思考档位，并在 `tool/result` 后附带 `time-context` 与 `developer` 上下文；
   * (2) 宿主触发 `compaction/prune` 裁剪早期工具结果导致前缀哈希变化；
   * 旧实现曾因 `system` 指纹变化硬抛 `无法验证热更新前挂起回合的账号或工具结果。`（`AGY_SESSION_UNRECOVERABLE`），
   * 而后续放宽 `reset-fresh` 时在「账号/登录态变化、前缀裁剪（`deltaStartIndex === undefined`）、并行挂起工具仅部分返回、
   * 转向输入夹带伪造 `toolCallId`」四条分支跳过了挂起工具结算完备性校验，而新实例收到 `resetFresh: true` 后会通过
   * `allowFreshRetry` 直接重开会话冷重放，存在中断在途回合并重放未结算工具调用的风险。
   * 选择：在 `#planRetiredHandoff` 统一前置 `verifyParkedTurnHandoff`，先锚定挂起步骤的 `outputHash`（覆盖原前缀、
   * 历史 `developer` 退休、`compaction/prune` 前缀改写与 `compact-checkpoint`），再逐条校验范围内容零伪造/零重复
   * `toolCallId`，且必须满足「全部挂起工具调用均已结算」或「最后一段助手输出后包含真实任务输入」二者之一，随后再结合账号身份与
   * `evaluateRecordContinuity` 决定 `session/resume` 原位切配置或 `reset-fresh` 重建。
   * 验证：临时回归覆盖同模型热更续轮、中途 `system` 变化、切模型/档位、`compaction/prune`、跨服务方中间步骤、
   * `/compact` 压缩及上述全部非法账号/缺失或部分工具结果/伪造 `toolCallId` 反例与恢复续航，连同 `typecheck` / `build` / 既有测试通过；
   * 当前在 Windows 实机验证，macOS 在线多代热更新待对应环境实机观测。
   */
  async handoffParked(
    key: string,
    options: GenerateOptions,
    images: ImageContentOptions,
    accountId: string,
    accountDir?: string,
    revision?: number,
  ): Promise<RetiredHandoffResult | undefined> {
    if (!this.#retirement || this.#disposed || options.signal?.aborted) return undefined

    const active = this.#turnsByKey.get(key)
    if (!active || active.turn.terminated || active.turn.promptSettled) {
      const pending = this.#findPendingCancelByKey(key)
      if (!pending) return undefined
      await this.#awaitRetiredCancelAndRelease(key, pending, options.signal)
      return { kind: 'handoff', resetFresh: pending.resetFresh }
    }

    const tail = trailingToolResults(options.messages, active.continuation)
    const sameAccountId = active.account.id === accountId
    const sameAccountRevision = active.account.revision === revision
    const sameAccountDir = active.account.dir === accountDir
    if (
      sameAccountId
      && sameAccountDir
      && sameAccountRevision
      && matchesParkedCalls(active.turn, tail, this.#bridge)
      && active.continuation.accepts(options, tail.length)
    ) {
      return { kind: 'continue', stream: this.#continueRetired(key, active, options, tail, images) }
    }

    const plan = this.#planRetiredHandoff(key, active, options, accountId, accountDir, revision)
    if (!plan.allow) {
      throw new LlmError('无法验证热更新前挂起回合的账号或工具结果。', AGY_ADAPTER_ERROR.SESSION_UNRECOVERABLE)
    }

    this.#options.log?.info(
      `antigravity-acp: 热更新排空期间输入已偏离挂起回合（${plan.reason}），安全终止旧回合并移交新实例接管`,
    )
    await this.#abortRetiredAndRelease(key, active, plan.resetFresh, options.signal)
    return { kind: 'handoff', resetFresh: plan.resetFresh, reason: plan.reason }
  }

  #planRetiredHandoff(
    key: string,
    active: ActiveConversation,
    options: GenerateOptions,
    accountId: string,
    accountDir?: string,
    revision?: number,
  ): { readonly allow: true; readonly resetFresh: boolean; readonly reason: string } | { readonly allow: false } {
    const sameAccountId = active.account.id === accountId
    const sameAccountRevision = active.account.revision === revision
    const sameAccountDir = active.account.dir === accountDir

    // 同一账号同一 revision 下目录突变为非法身份不一致，必须 fail-closed。
    if (sameAccountId && sameAccountRevision && !sameAccountDir) {
      return { allow: false }
    }

    const live = this.#coordinator.getLive(key)
    if (!live) return { allow: false }

    const verified = verifyParkedTurnHandoff(options.messages, live, active, this.#bridge)
    if (!verified.ok) {
      return { allow: false }
    }

    if (!sameAccountId) {
      return { allow: true, resetFresh: true, reason: '账号已切换' }
    }
    if (!sameAccountRevision) {
      return { allow: true, resetFresh: true, reason: '账号已重新登录' }
    }

    const check = evaluateRecordContinuity(
      { ...live, cancelled: true },
      options,
      this.#cwd,
      accountId,
    )
    if (!check.ok) {
      if (check.kind === 'reset-fresh') {
        return { allow: true, resetFresh: true, reason: check.reason }
      }
      return { allow: false }
    }

    const resumeEnabled = this.#options.readSettings().resumeSessions !== false
    const reason = check.needsConfigUpdate
      ? '同账号模型或思考档位已切换'
      : (verified.hasTaskInput ? '收到步间新任务/转向输入' : '工具续轮状态已偏离')
    return { allow: true, resetFresh: !resumeEnabled, reason }
  }

  async #abortRetiredAndRelease(
    key: string,
    active: ActiveConversation,
    resetFresh: boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    this.#activeStreams += 1
    try {
      const sessionId = active.turn.sessionId
      const link = active.link
      if (resetFresh) {
        // 先解除退休协调器内存映射（保留 store 中的 inFlight: true），防止后续 onPromptSettled 写回旧账号/旧 revision 的可恢复条目。
        this.#coordinator.drop(key, false)
      }
      active.turn.abort('热更新后输入已偏离挂起回合，放弃旧回合交由新实例接管')
      this.#cleanupActive(key, active)
      const pending = this.#pendingCancels.get(sessionId) ?? this.#findPendingCancelByKey(key)
      if (pending) {
        if (resetFresh) pending.resetFresh = true
        await withAbort(
          pending.promise,
          signal,
          'Antigravity ACP 请求在等待热更新前挂起回合取消确认时被取消',
        )
        this.#releaseRetiredConversation(key)
        await pending.closeSession()
      } else {
        this.#releaseRetiredConversation(key)
        await this.#closeSessionQuietly(link, sessionId)
      }
    } finally {
      this.#activeStreams -= 1
      this.#checkRetirement()
    }
  }

  async #awaitRetiredCancelAndRelease(
    key: string,
    pending: PendingCancel,
    signal?: AbortSignal,
  ): Promise<void> {
    this.#activeStreams += 1
    try {
      await withAbort(
        pending.promise,
        signal,
        'Antigravity ACP 请求在等待热更新前挂起回合取消确认时被取消',
      )
      this.#releaseRetiredConversation(key)
      await pending.closeSession()
    } finally {
      this.#activeStreams -= 1
      this.#checkRetirement()
    }
  }

  #releaseRetiredConversation(key: string): void {
    this.#coordinator.drop(key, false)
    this.#bridge.releaseScope(key)
  }

  #findPendingCancelByKey(key: string): PendingCancel | undefined {
    for (const pending of this.#pendingCancels.values()) {
      if (pending.chatKey === key) return pending
    }
    return undefined
  }

  async *#continueRetired(key: string, active: ActiveConversation, options: GenerateOptions, tail: readonly RequestMessage[], images: ImageContentOptions): AsyncGenerator<StreamChunk> {
    this.#activeStreams += 1
    let finished = false
    try {
      const extra = active.continuation.collectMidTurnHostMessages(options, tail.length)
      rotateContinuation(active, options)
      for await (const chunk of this.#runContinuation(key, active, options, { account: active.account }, tail, extra, { ...images, supported: this.#catalog.imageSupported === true && !!images.readImage })) {
        if (chunk.type === 'finish') finished = true
        yield chunk
      }
    } finally {
      if (!finished) {
        const current = this.#turnsByKey.get(key)
        if (current && !current.turn.terminated && !current.turn.promptSettled) {
          current.turn.abort('消费者提前关闭流，取消未完成回合')
        } else if (!active.turn.terminated && !active.turn.promptSettled) {
          active.turn.abort('消费者提前关闭流，取消未完成回合')
        }
      }
      if (!this.#turnsByKey.has(key)) {
        const live = this.#coordinator.drop(key, false)
        this.#bridge.releaseScope(key)
        if (live && !this.#pendingCancels.has(live.sessionId)) {
          await this.#closeSessionQuietly(live.link, live.sessionId)
        }
      }
      this.#activeStreams -= 1
      this.#checkRetirement()
    }
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return
    this.#disposed = true
    this.#clearIdleTimer()
    if (this.#discoverInflight) {
      this.#discoverInflight.abort.abort(new Error('adapter 已卸载'))
      this.#discoverInflight = undefined
    }
    for (const pending of this.#pendingCancels.values()) {
      if (pending.timer) clearTimeout(pending.timer)
    }
    this.#pendingCancels.clear()
    for (const active of [...this.#turnsBySession.values()]) {
      active.turn.abort('adapter 已卸载')
      active.unsubBridge()
    }
    this.#turnsBySession.clear()
    this.#turnsByKey.clear()
    this.#streamsByLink.clear()
    this.#links.clear()
    this.#usageMemory.clear()
    this.#coordinator.clearMemory()
    await this.#bridge.close()
  }

  /**
   * [antigravity-acp team 2026-12-07 -06:00] 把请求上的账号字段变成这一轮的账号。
   *
   * 现象：桥只看 `accounts.active()`，于是同时打开的两个会话无法各自用一个 Google 账号。
   * 证据：旧 `#runNewRound` 只读 `this.#options.resolveAccount?.()`。为什么需要：账号插件按
   * 请求选账号，并把「这条通道拒绝服务」表达为 `AUTH`。选择：有合法请求账号就用它（并先做隔离
   * 登录校验），没有就保持完全原有的活动账号行为；两条路都返回同一个 `AdapterAccountRef` 形状，
   * 保证 `currentAccountId` / 持久化 / 临时会话清理一致。验证：`tests/account-routing.test.ts`。
   */
  #resolveRoundAccount(options: GenerateOptions): RoundAccount {
    const requested = readRequestedAccount(options)
    if (!requested) {
      return { account: this.#options.resolveAccount?.() ?? { id: 'primary' } }
    }
    const account = resolveRequestedAccount(requested)
    assertRequestedAccountReady(account)
    return { account, explicit: account }
  }

  /* ── 核心回合编排 ────────────────────────────────────────────────── */

  async *#streamSerialized(lockKey: string, options: GenerateOptions, round: RoundAccount): AsyncGenerator<StreamChunk> {
    if (this.#retirement || this.#disposed) throw new LlmError('Antigravity ACP adapter 已卸载', 'AGY_LINK_CLOSED')

    // 1. 检查是否是正在等待工具回喂的续轮（跨账号切换时即便模型名相同也不得沿用旧账号的挂起回合）
    const existing = this.#turnsByKey.get(lockKey)
    if (existing && !existing.turn.terminated && !existing.turn.promptSettled) {
      const tail = trailingToolResults(options.messages, existing.continuation)
      const sameAccount = existing.account.id === round.account.id
        && existing.account.dir === round.account.dir
        && existing.account.revision === round.account.revision
      if (sameAccount && matchesParkedCalls(existing.turn, tail, this.#bridge) && existing.continuation.accepts(options, tail.length)) {
        // 必须在 rotateContinuation 刷新 #knownIds 前提取步间新增的宿主消息，避免被静默吞掉（Issue #10）。
        const midTurnHostMessages = existing.continuation.collectMidTurnHostMessages(options, tail.length)
        rotateContinuation(existing, options)
        yield* this.#runContinuation(lockKey, existing, options, round, tail, midTurnHostMessages)
        return
      }
      // 不能续接：终止旧回合再开新轮
      existing.turn.abort('输入已偏离当前工具续轮，放弃旧回合')
      this.#cleanupActive(lockKey, existing)
    }

    // 2. 走新回合（可能复用内存会话 / 跨进程 resume / 新开会话）
    yield* this.#runNewRound(lockKey, options, round)
  }

  async *#runNewRound(lockKey: string, options: GenerateOptions, round: RoundAccount): AsyncGenerator<StreamChunk> {
    const settings = this.#options.readSettings()
    const account = round.account
    // 取链路时带上本轮账号：有请求级账号时它单独一条进程，否则就是活动账号那条。
    const getLink = (handlers: AgentLinkHandlers, signal?: AbortSignal): Promise<AgentLink> =>
      this.#options.getLink(handlers, signal, round.explicit)
    const chatKey = reusableSessionKey(options)
    const bridgeOwner = chatKey ?? lockKey
    const tools = options.tools ?? []
    const requestedRoute = readRequestedRoute(options)
    const ownedProviders: string | readonly string[] = requestedRoute && requestedRoute !== options.provider
      ? [options.provider, requestedRoute]
      : options.provider
    const priorHistory = options.purpose === undefined && hasPriorConversation(options.messages)
    const priorProviderHistory = options.purpose === undefined && hasPriorProviderConversation(options.messages, ownedProviders)
    const isSeededSession = options.purpose === undefined && options.sessionId !== undefined
      ? this.#options.isSeededSession?.(String(options.sessionId)) === true
      : false
    const parentSessionId = isSeededSession && options.sessionId !== undefined
      ? this.#options.resolveParentSessionId?.(String(options.sessionId))
      : undefined
    const parentKey = parentSessionId
      ? reusableSessionKey({ sessionId: parentSessionId as GenerateOptions['sessionId'], purpose: undefined })
      : undefined

    // 若该对话上一轮刚取消且 agent 尚未确认停止，先等宽限期收尾，
    // 绝不抢在确认前向同一 sessionId 发新 prompt（实测 agent 会直接拒成 wait for it to finish）。
    if (chatKey !== undefined) {
      const existingLive = this.#coordinator.getLive(chatKey)
      const pendingCancel = existingLive ? this.#pendingCancels.get(existingLive.sessionId) : undefined
      if (pendingCancel) {
        await withAbort(pendingCancel.promise, options.signal, 'Antigravity ACP 请求在等待上轮取消确认时被取消')
      }
    }

    let live: LiveSession | undefined
    let reused = false
    let configChanged = false
    let deltaStartIndex: number | undefined

    if (chatKey !== undefined) {
      const decision = await this.#coordinator.decide({
        key: chatKey,
        options,
        hasPriorHistory: priorProviderHistory,
        isSeededSession,
        ...(parentKey ? { parentKey } : {}),
        lastAssistantForeign: options.purpose === undefined && lastAssistantFromOtherProvider(options.messages, ownedProviders),
        resumeEnabled: settings.resumeSessions !== false,
        hasValidBridgeScope: (k) => this.#bridge.hasScope(k),
        currentAccountId: account?.id,
        currentAccountRevision: account?.revision,
        log: this.#options.log,
      })
      if (decision.kind === 'unrecoverable') {
        throw new LlmError(
          `无法接上原 ACP 会话（${decision.reason}）。请新开一个会话后再试。`,
          AGY_ADAPTER_ERROR.SESSION_UNRECOVERABLE,
        )
      }
      if (decision.kind === 'reuse') {
        live = decision.live
        reused = true
        deltaStartIndex = decision.deltaStartIndex
        const forceConfigSync = live.configDirty === true
        if (forceConfigSync || decision.needsConfigUpdate || selectionNeedsUpdate(live.configOptions, options.model, options.reasoningEffort)) {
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
              // 单次会话的模型/档位切换只同步该模型的选项表，不改写全局默认档位。
              this.#catalog.observeConfigOptions(updated, { authoritative: false, modelId: options.model })
            }
            this.#clearModelRecoveryCooldown(options.model, account)
            this.#coordinator.updateLiveRoute(liveRef, options, updated ?? liveRef.configOptions)
            this.#options.log?.info(
              `antigravity-acp: ${forceConfigSync ? '强制校准' : '原位切换'}会话配置 session=${liveRef.sessionId} model=${options.model}`
              + ` effort=${options.reasoningEffort?.toString() ?? 'default'}（免重放复用）`,
            )
          } catch (error) {
            if (isResourceNotFoundError(error)) {
              this.#options.log?.warn(
                `antigravity-acp: 复用会话 session=${liveRef.sessionId} 在远端已不存在（-32002），已清理失效映射并重建会话`,
              )
              this.#coordinator.drop(chatKey, true, { allowFreshRetry: true })
              this.#bridge.invalidateScope(bridgeOwner, '远端 ACP 会话已不存在（-32002）')
              live = undefined
              reused = false
              deltaStartIndex = undefined
            } else if (isModelNotFoundErrorText(error instanceof Error ? error.message : String(error))) {
              this.#coordinator.markLinkConfigDirty(liveRef.link)
              const entry = this.#coordinator.snapshotEntry(liveRef)
              if (
                entry
                && settings.resumeSessions !== false
                && await this.#tryRetireLinkForMissingModel(liveRef.link, options.model, account)
              ) {
                this.#options.log?.warn(
                  `antigravity-acp: 复用会话切换模型 ${options.model} 命中 Unknown model ID，已优雅退位旧进程并在新进程通过 session/resume 接续`,
                )
                this.#coordinator.persist(liveRef)
                this.#coordinator.drop(chatKey, false)
                this.#bridge.invalidateScope(bridgeOwner, '上游模型缺失，退位旧链路并恢复会话')
                live = await this.#resumeSession(
                  chatKey, bridgeOwner, entry, options, settings, account, true, round.explicit, 1, liveRef.link,
                )
                reused = live !== undefined
                if (!reused) deltaStartIndex = undefined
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
          this.#bridge.activateRound(tools, bridgeOwner)
        }
      } else if (decision.kind === 'resume') {
        live = await this.#resumeSession(
          chatKey, bridgeOwner, decision.entry, options, settings, account, decision.needsConfigUpdate, round.explicit,
        )
        reused = live !== undefined
        configChanged = decision.needsConfigUpdate
        if (reused) deltaStartIndex = decision.deltaStartIndex
        else if (priorHistory) {
          this.#options.log?.info('antigravity-acp: 当前 ACP 服务端不支持 session/fork 迁移旧会话，将新建 bridge agent 会话并重放当前历史')
        }
      } else if (decision.kind === 'fork') {
        live = await this.#forkSession(
          chatKey, bridgeOwner, decision.parentEntry, options, settings, account, decision.needsConfigUpdate, round.explicit,
        )
        reused = live !== undefined
        configChanged = decision.needsConfigUpdate
        if (reused) deltaStartIndex = decision.deltaStartIndex
        else if (priorHistory) {
          this.#options.log?.info('antigravity-acp: session/fork 不可用或未命中，将新建会话并重放当前历史')
        }
      } else if (priorHistory) {
        this.#options.log?.info(`antigravity-acp: ${decision.reason}（将新建会话并重放当前历史）`)
      }
    }

    let link: AgentLink
    let sessionId: string
    let systemViaMeta = false

    if (live) {
      link = live.link
      sessionId = live.sessionId
      systemViaMeta = live.systemViaMeta
    } else {
      const prepared = await this.#openNewSession(bridgeOwner, options, settings, round)
      link = prepared.link
      sessionId = prepared.sessionId
      systemViaMeta = prepared.systemViaMeta
      if (chatKey !== undefined) {
        live = this.#coordinator.registerNew({
          key: chatKey,
          sessionId,
          link,
          options,
          systemViaMeta,
          configOptions: prepared.configOptions,
          accountId: account?.id,
          accountRevision: account?.revision,
          agent: link.bridgeAgent,
        })
      }
    }

    let promptContent: PromptContent
    try {
      const imageOpts = this.#imageOptions(options.signal)
      if (reused && live) {
        const baseOffset = deltaStartIndex ?? live.sentCount
        const skipToolResults = shouldSkipToolResultsForRecord(options.messages, baseOffset, live.cancelled)
        const delta = incrementalMessages(options.messages, baseOffset, { skipToolResults })
        promptContent = await buildDeltaPrompt(delta, imageOpts)
      } else {
        const systemBlock = systemViaMeta ? undefined : options.system
        promptContent = await buildFullPrompt(systemBlock, options.messages, tools, {
          ...imageOpts,
          onBudget: (report) => {
            this.#options.log?.warn(
              `antigravity-acp: 冷重放超出字节预算 ${report.originalBytes}B → ${report.finalBytes}B，`
              + `省略工具结果 ${report.elidedToolResults} 条、较早消息 ${report.droppedMessages} 条`,
            )
          },
        })
      }
    } catch (error) {
      this.#bridge.invalidateScope(bridgeOwner, 'prompt 构造失败')
      void this.#closeSessionQuietly(link, sessionId)
      if (chatKey !== undefined && live) this.#coordinator.drop(chatKey, !reused)
      throw error
    }

    const retryDelays = this.#transientRetryDelays()
    let currentLink = link
    let currentSessionId = sessionId
    let currentLive = live
    let currentPrompt = promptContent

    for (let freshAttempt = 0; ; freshAttempt += 1) {
      this.#retainLinkStream(currentLink)
      const active = this.#createActiveTurn({
        lockKey,
        chatKey,
        bridgeOwner,
        link: currentLink,
        sessionId: currentSessionId,
        live: currentLive,
        options,
        settings,
        account,
        reusePrefixBaseline: freshAttempt === 0 && reused && !configChanged,
      })
      const { turn, continuation } = active
      let retryWithFreshSession = false
      let deferredFinish: Extract<StreamChunk, { type: 'finish' }> | undefined

      try {
        if (currentLive) await withAbort(this.#coordinator.markInFlightBeforePrompt(currentLive), options.signal)
        if (this.#disposed) {
          turn.abort('adapter 已卸载')
          throw new LlmError('Antigravity ACP adapter 已卸载', 'AGY_LINK_CLOSED')
        }

        this.#options.log?.info(
          `antigravity-acp: 回合开始 model=${options.model} purpose=${options.purpose ?? 'chat'} session=${currentSessionId} tools=${tools.length}`
          + `${reused ? ' reused=true' : ''}${freshAttempt > 0 ? ` retry=${freshAttempt}` : ''}`,
        )

        turn.startPrompt(currentPrompt, options.signal)
        const emitted: ContentBlock[] = []
        for await (const chunk of drainTurn(turn)) {
          if (chunk.type === 'block-end') {
            continuation.emitted(chunk.block)
            emitted.push(structuredClone(chunk.block))
          }
          if (chunk.type === 'finish') {
            const canRetry = this.#canAutoRetryTransient(turn, chunk, options.signal)
            if (canRetry && reused && currentLive && !currentLink.closed && retryDelays.length > 0) {
              // 复用会话：本步 delta 已由 agy 接收进轨迹，保留原 sessionId 与提示缓存，原地续发重试提示。
              this.#coordinator.advance(currentLive, options, [], true, 'cancelled')
              yield* this.#runTransientRetryOnSession({
                lockKey,
                chatKey,
                bridgeOwner,
                link: currentLink,
                sessionId: currentSessionId,
                live: currentLive,
                options,
                settings,
                account,
                initialFailureChunk: chunk,
                failureLabel: '回合',
                afterTools: currentRequestHasToolActivity(options.messages),
              })
              return
            }
            if (canRetry && !reused && freshAttempt < retryDelays.length && !currentRequestHasToolActivity(options.messages)) {
              // 全新会话（含 one-shot）：尚无缓存，直接关闭未生效会话并重建干净 session/new 重发原始 prompt。
              retryWithFreshSession = true
              deferredFinish = chunk
              break
            }
            if (currentLive) {
              this.#commitTurnFinish(currentLive, options, emitted, turn, chunk, reused, bridgeOwner, '回合失败，清理失效 ACP 会话')
            }
          }
          yield chunk
        }
      } finally {
        if (turn.promptSettled || turn.terminated) {
          this.#cleanupActive(lockKey, active)
          if (chatKey === undefined) {
            if (!retryWithFreshSession) this.#bridge.releaseScope(bridgeOwner)
            void this.#closeSessionQuietly(currentLink, currentSessionId).finally(() => {
              this.#options.onEphemeralSessionClosed?.(currentSessionId, account)
            })
          } else if (retryWithFreshSession) {
            this.#coordinator.drop(chatKey, true, { allowFreshRetry: true })
            void this.#closeSessionQuietly(currentLink, currentSessionId)
          }
        }
        this.#releaseLinkStream(currentLink)
      }

      if (!retryWithFreshSession) return

      const delayMs = retryDelays[freshAttempt] ?? 0
      this.#options.log?.warn(
        `antigravity-acp: 收到可重试的上游错误通告，将在 ${delayMs}ms 后重建 ACP 会话自动重试`
        + `（第 ${freshAttempt + 1}/${retryDelays.length} 次） oldSession=${currentSessionId}`,
      )
      try {
        await sleepWithAbort(delayMs, options.signal)
      } catch {
        yield {
          type: 'finish',
          reason: { kind: 'aborted', failure: { code: AGY_TURN_ERROR.ABORTED, message: 'Antigravity ACP 自动重试在等待期间被取消' } },
        }
        return
      }
      if (this.#disposed) {
        if (deferredFinish) yield deferredFinish
        return
      }
      const prepared = await this.#openNewSession(bridgeOwner, options, settings, round)
      currentLink = prepared.link
      currentSessionId = prepared.sessionId
      if (prepared.systemViaMeta !== systemViaMeta) {
        const imageOpts = this.#imageOptions(options.signal)
        const systemBlock = prepared.systemViaMeta ? undefined : options.system
        currentPrompt = await buildFullPrompt(systemBlock, options.messages, tools, imageOpts)
      }
      if (chatKey !== undefined) {
        currentLive = this.#coordinator.registerNew({
          key: chatKey,
          sessionId: currentSessionId,
          link: currentLink,
          options,
          systemViaMeta: prepared.systemViaMeta,
          configOptions: prepared.configOptions,
          accountId: account?.id,
          accountRevision: account?.revision,
          agent: currentLink.bridgeAgent,
        })
      } else {
        currentLive = undefined
      }
    }
  }

  /**
   * [antigravity-acp team 2026-12-07 -06:00] 封装活跃 PromptTurn 构造与事件绑定，供首轮与瞬态自动重试共用。
   */
  #createActiveTurn(input: {
    lockKey: string
    chatKey: string | undefined
    bridgeOwner: string
    link: AgentLink
    sessionId: string
    live: LiveSession | undefined
    options: GenerateOptions
    settings: ReturnType<AntigravityAdapterOptions['readSettings']>
    account: AdapterAccountRef
    recoveryReplyOnly?: boolean
    reusePrefixBaseline?: boolean
  }): ActiveConversation {
    const { lockKey, chatKey, bridgeOwner, link, sessionId, live, options, settings, account } = input
    const continuation = new ContinuationState(options)
    const turn = new PromptTurn(sessionId, {
      link,
      bridge: this.#bridge,
      bridgeOwner,
      promptTimeoutMs: purposeTimeoutMs(options.purpose, settings.promptTimeoutMs ?? 1_800_000),
      parkSettleMs: settings.bridgeParkSettleMs ?? 50,
      oneShot: options.purpose !== undefined,
      recoveryReplyOnly: input.recoveryReplyOnly === true,
      usage: {
        // 复用/恢复且未切换模型或思考档位时延续前缀缓存基线；切换模型/档位会令上游前缀缓存失效，当轮按冷启动估算。
        initialContextTokens: input.reusePrefixBaseline === true
          ? (this.#usageMemory.getContextTokens(sessionId) || live?.lastContextTokens || 0)
          : 0,
        isPriorExecution: (executionId) => this.#usageMemory.hasSeenExecution(sessionId, executionId),
        onContextObserved: (tokens) => {
          this.#usageMemory.recordContextTokens(sessionId, tokens)
          if (live) live.lastContextTokens = tokens
        },
        onExecutionBound: (executionId) => this.#usageMemory.markExecutionSeen(sessionId, executionId),
      },
      // 回合中收到的 `config_option_update` 反映的是当前会话所选档位（可能被用户覆写或由后台任务触发），
      // 仅用于同步该会话内存快照与模型选项表，绝不覆盖其它对话共享的全局默认思考档位。
      onConfigOptions: (opts) => {
        if (live) live.configOptions = opts
        this.#catalog.observeConfigOptions(opts, { authoritative: false, modelId: options.model })
      },
      onUsageUpdate: (size) => {
        if (typeof size === 'number' && size > 0) this.#catalog.noteContextWindow(options.model, size)
      },
      onPromptSettled: (settledTurn, response) => {
        this.#resolvePendingCancel(settledTurn)
        if (response) {
          const own = this.#coordinator.findBySessionId(settledTurn.sessionId)
          if (own?.cancelled) this.#coordinator.persist(own)
        } else if (settledTurn.terminated && (link.closed || !this.isLinkBusy(link))) {
          void this.#recycleLinkQuietly(link)
        }
        this.#notifyIdleIfUnused(link)
      },
      onTerminate: (reason, info) => {
        if (isModelNotFoundErrorText(reason)) {
          const marked = this.#coordinator.markLinkConfigDirty(link)
          if (marked > 0) {
            this.#options.log?.warn(`antigravity-acp: 检测到上游模型缺失错误，已标记同链路 ${marked} 个会话下次复用前强制校准模型`)
          }
          void this.#tryRetireLinkForMissingModel(link, options.model, account).catch(() => undefined)
        }
        const active = this.#turnsBySession.get(sessionId)
        const cancelled = info?.aborted === true && turn.promptStarted
        if (cancelled) {
          this.#coordinator.markCancelled(sessionId, turn.promptSettled)
          this.#bridge.resetPending(reason, bridgeOwner)
          if (active) this.#cleanupActive(lockKey, active)
          if (!turn.promptSettled) {
            this.#trackPendingCancel(chatKey, sessionId, link, turn, Math.max(0, settings.cancelGraceMs ?? 30_000))
          }
          return
        }
        if (info?.clean === true) {
          this.#bridge.resetPending(reason, bridgeOwner)
          if (active) this.#cleanupActive(lockKey, active)
          return
        }
        this.#bridge.invalidateScope(bridgeOwner, reason)
        if (chatKey !== undefined) {
          this.#coordinator.drop(chatKey, info?.resourceNotFound === true, { allowFreshRetry: true })
        }
        if (active) this.#cleanupActive(lockKey, active)
        // 方案 A 故障隔离：若共享链路仍存活且有其它并发对话运行中，只关闭故障会话，不误杀其它会话。
        if (!link.closed && this.#hasOtherActiveTurnsOnLink(link, sessionId)) {
          void this.#closeSessionQuietly(link, sessionId)
        } else {
          void this.#recycleLinkQuietly(link)
        }
      },
      onBridgePermission: (tool) => {
        this.#options.log?.info(`antigravity-acp: 私有 MCP 桥放行 tool=${tool}（审批与执行由 DSH 负责）`)
      },
      onPermissionDiagnostic: (diag) => {
        this.#options.log?.warn(`antigravity-acp: 权限请求诊断 ${JSON.stringify(diag)}`)
      },
      onNativeRefusal: (info) => {
        this.#options.log?.warn(`antigravity-acp: 拒绝原生能力请求 ${info.detail}（第 ${info.count} 次）`)
      },
      onNativeAutoApproved: (info) => {
        this.#options.log?.warn(
          `antigravity-acp: 检测到 agy 自动放行了非桥原生工具（autoReview=${JSON.stringify(info.autoReview)}）`
          + ` tool=${info.toolName ?? 'unknown'} id=${info.toolCallId ?? 'unknown'} session=${sessionId}`,
        )
      },
    })

    const unsubBridge = this.#bridge.onParked(bridgeOwner, (call) => turn.handleParkedCall(call))
    const active: ActiveConversation = {
      turn,
      link,
      continuation,
      routeModel: options.model,
      account,
      unsubBridge,
    }
    this.#turnsBySession.set(sessionId, active)
    this.#turnsByKey.set(lockKey, active)
    return active
  }

  #transientRetryDelays(): readonly number[] {
    return this.#options.transientRetryDelaysMs ?? DEFAULT_TRANSIENT_RETRY_DELAYS_MS
  }

  #canAutoRetryTransient(
    turn: PromptTurn,
    finishChunk: Extract<StreamChunk, { type: 'finish' }>,
    signal?: AbortSignal,
  ): boolean {
    return finishChunk.reason.kind === 'error'
      && turn.retryableUpstreamFailure
      && !turn.hasEmittedChunks
      && turn.promptSettled
      && !this.#disposed
      && !signal?.aborted
  }

  #commitTurnFinish(
    live: LiveSession,
    options: GenerateOptions,
    emitted: readonly ContentBlock[],
    turn: PromptTurn,
    chunk: Extract<StreamChunk, { type: 'finish' }>,
    reused: boolean,
    bridgeOwner: string,
    failReason: string,
  ): void {
    const outcome = classifyTurnOutcome(chunk.reason.kind, turn.promptSettled, {
      reused,
      consecutiveErrors: live.consecutiveErrors,
    })
    if (chunk.reason.kind === 'error' && outcome === 'cancelled') {
      live.consecutiveErrors = (live.consecutiveErrors ?? 0) + 1
    }
    this.#coordinator.advance(live, options, emitted, turn.promptSettled, outcome, {
      allowFreshRetry: chunk.reason.kind === 'error' && turn.promptSettled,
    })
    if (outcome === 'failed') {
      this.#bridge.invalidateScope(bridgeOwner, failReason)
      void this.#closeSessionQuietly(live.link, turn.sessionId)
    }
  }

  /**
   * [antigravity-acp team 2026-12-07 -06:00] 在原 ACP 会话上原地自动重试上游瞬态错误。
   *
   * 现象：复用会话的首步增量或工具续轮步遭遇 daily-cloudcode-pa.googleapis.com 瞬态 HTTP 404 / 5xx 时，
   * agy 可以在收到输入后以 end_turn 结束 prompt 并保留会话。观察与验证边界见 docs/claims.md。
   * 选择：仅在尚未向 DSH 产出任何可见块（!turn.hasEmittedChunks）且错误属于瞬态白名单时，按有限退避在原
   * sessionId 发起新 PromptTurn 并发送 buildTransientRetryPrompt()；若本轮已有工具活动，续接仅可答复或本地发现，不再授权宿主工具派发。
   * 验证：离线 ACP/MCP 回归覆盖工具续轮、复用首步与重试耗尽；未强制触发线上 404。
   */
  async *#runTransientRetryOnSession(input: {
    lockKey: string
    chatKey: string | undefined
    bridgeOwner: string
    link: AgentLink
    sessionId: string
    live: LiveSession | undefined
    options: GenerateOptions
    settings: ReturnType<AntigravityAdapterOptions['readSettings']>
    account: AdapterAccountRef
    initialFailureChunk: Extract<StreamChunk, { type: 'finish' }>
    failureLabel: string
    afterTools: boolean
  }): AsyncGenerator<StreamChunk> {
    const delays = this.#transientRetryDelays()
    let lastFinishChunk = input.initialFailureChunk
    const tools = input.options.tools ?? []

    for (let attempt = 0; attempt < delays.length; attempt += 1) {
      if (this.#disposed || input.link.closed) break
      const delayMs = delays[attempt] ?? 0
      this.#options.log?.warn(
        `antigravity-acp: ${input.failureLabel}收到可重试的上游错误通告，将在 ${delayMs}ms 后在原 ACP 会话自动重试`
        + `（第 ${attempt + 1}/${delays.length} 次） session=${input.sessionId}`,
      )
      try {
        await sleepWithAbort(delayMs, input.options.signal)
      } catch {
        yield {
          type: 'finish',
          reason: { kind: 'aborted', failure: { code: AGY_TURN_ERROR.ABORTED, message: 'Antigravity ACP 自动重试在等待期间被取消' } },
        }
        return
      }
      if (this.#disposed || input.link.closed) break

      if (tools.length > 0) this.#bridge.activateRound(tools, input.bridgeOwner)
      else this.#bridge.resetPending('上游瞬态错误自动重试', input.bridgeOwner)

      if (input.live) {
        await withAbort(this.#coordinator.markInFlightBeforePrompt(input.live), input.options.signal)
      }
      if (this.#disposed || input.link.closed) break

      const retryActive = this.#createActiveTurn({
        lockKey: input.lockKey,
        chatKey: input.chatKey,
        bridgeOwner: input.bridgeOwner,
        link: input.link,
        sessionId: input.sessionId,
        live: input.live,
        options: input.options,
        settings: input.settings,
        account: input.account,
        recoveryReplyOnly: input.afterTools,
        reusePrefixBaseline: true,
      })
      const { turn: retryTurn, continuation: retryContinuation } = retryActive
      let retryAgain = false

      try {
        retryTurn.startPrompt(buildTransientRetryPrompt(input.afterTools), input.options.signal)
        const retryEmitted: ContentBlock[] = []
        for await (const chunk of drainTurn(retryTurn)) {
          if (chunk.type === 'block-end') {
            retryContinuation.emitted(chunk.block)
            retryEmitted.push(structuredClone(chunk.block))
          }
          if (chunk.type === 'finish') {
            if (
              this.#canAutoRetryTransient(retryTurn, chunk, input.options.signal)
              && attempt + 1 < delays.length
              && !input.link.closed
            ) {
              lastFinishChunk = chunk
              retryAgain = true
              break
            }
            if (input.live) {
              this.#commitTurnFinish(
                input.live,
                input.options,
                retryEmitted,
                retryTurn,
                chunk,
                true,
                input.bridgeOwner,
                `${input.failureLabel}失败，清理失效 ACP 会话`,
              )
            }
            yield chunk
            return
          }
          yield chunk
        }
      } finally {
        if (retryTurn.promptSettled || retryTurn.terminated) {
          this.#cleanupActive(input.lockKey, retryActive)
        }
      }

      if (!retryAgain) return
    }

    if (input.live) {
      const outcome = classifyTurnOutcome(lastFinishChunk.reason.kind, true, {
        reused: true,
        consecutiveErrors: input.live.consecutiveErrors,
      })
      if (lastFinishChunk.reason.kind === 'error' && outcome === 'cancelled') {
        input.live.consecutiveErrors = (input.live.consecutiveErrors ?? 0) + 1
      }
      this.#coordinator.advance(input.live, input.options, [], true, outcome, {
        allowFreshRetry: lastFinishChunk.reason.kind === 'error',
      })
      if (outcome === 'failed') {
        this.#bridge.invalidateScope(input.bridgeOwner, `${input.failureLabel}失败，清理失效 ACP 会话`)
        void this.#closeSessionQuietly(input.link, input.sessionId)
      }
    }
    yield lastFinishChunk
  }

  async *#runContinuation(
    lockKey: string,
    active: ActiveConversation,
    options: GenerateOptions,
    round: RoundAccount,
    tail: readonly RequestMessage[],
    midTurnHostMessages: readonly RequestMessage[] = [],
    imageOpts: ImageContentOptions = this.#imageOptions(options.signal),
  ): AsyncGenerator<StreamChunk> {
    const { turn, link } = active
    const settings = this.#options.readSettings()
    this.#retainLinkStream(link)
    let failed = false
    try {
      this.#bridge.publishTools(options.tools ?? [], turn.bridgeOwner)
      const results: BridgeToolResult[] = []
      for (const message of tail) {
        if (message.role !== 'tool') continue
        const content = await buildToolResultContent(message.content, imageOpts)
        const text = content.filter((b): b is { type: 'text'; text: string } => b.type === 'text').map((b) => b.text).join('\n')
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
          const kinds = midTurnHostMessages
            .map((m) => `${m.role}:${messageSourceKind(m) ?? 'none'}`)
            .join(',')
          this.#options.log?.info(
            `antigravity-acp: 工具续轮透传步间宿主消息 count=${midTurnHostMessages.length} [${kinds}] → callId=${target.callId}`,
          )
        }
      }

      turn.resume(options.signal)
      await turn.deliverToolResults(results)

      const chatKey = reusableSessionKey(options)
      const live = chatKey ? this.#coordinator.getLive(chatKey) : undefined
      const emitted: ContentBlock[] = []
      for await (const chunk of drainTurn(turn)) {
        if (chunk.type === 'block-end') {
          active.continuation.emitted(chunk.block)
          emitted.push(structuredClone(chunk.block))
        }
        if (chunk.type === 'finish') {
          if (
            this.#canAutoRetryTransient(turn, chunk, options.signal)
            && !link.closed
            && this.#transientRetryDelays().length > 0
          ) {
            // 工具结果已通过 MCP 写入 agy 轨迹，先将本地游标对齐到包含本步工具结果的位置，再原地重试。
            if (live) this.#coordinator.advance(live, options, [], true, 'cancelled')
            yield* this.#runTransientRetryOnSession({
              lockKey,
              chatKey,
              bridgeOwner: turn.bridgeOwner,
              link,
              sessionId: turn.sessionId,
              live,
              options,
              settings,
              account: round.account,
              initialFailureChunk: chunk,
              failureLabel: '工具续轮',
              afterTools: true,
            })
            return
          }
          if (live) {
            this.#commitTurnFinish(live, options, emitted, turn, chunk, true, turn.bridgeOwner, '工具续轮失败，清理失效 ACP 会话')
          }
        }
        yield chunk
      }
    } catch (error) {
      failed = true
      if (!turn.terminated && !turn.promptSettled) {
        turn.abort('工具续轮失败，终止当前回合')
      }
      throw error
    } finally {
      if (failed || turn.promptSettled || turn.terminated) {
        this.#cleanupActive(lockKey, active)
      }
      this.#releaseLinkStream(link)
    }
  }

  /* ── 取消宽限追踪 ────────────────────────────────────────────────── */

  #trackPendingCancel(
    chatKey: string | undefined,
    sessionId: string,
    link: AgentLink,
    turn: PromptTurn,
    graceMs: number,
  ): void {
    const dropLiveOnTimeout = () => {
      if (chatKey !== undefined) {
        const live = this.#coordinator.getLive(chatKey)
        if (live?.sessionId === sessionId) this.#coordinator.drop(chatKey, false)
      }
    }

    let closePromise: Promise<void> | undefined
    const closeSession = (): Promise<void> => {
      closePromise ??= this.#closeSessionQuietly(link, sessionId)
      return closePromise
    }

    const forceReclaim = async (): Promise<void> => {
      dropLiveOnTimeout()
      if (!link.closed && this.#hasOtherActiveTurnsOnLink(link, sessionId)) {
        await closeSession()
      } else {
        await this.#recycleLinkQuietly(link)
      }
    }

    if (graceMs === 0) {
      const promise = forceReclaim().finally(() => {
        if (this.#pendingCancels.get(sessionId)?.turn === turn) this.#pendingCancels.delete(sessionId)
        this.#notifyIdleIfUnused(link)
      })
      this.#pendingCancels.set(sessionId, { chatKey, turn, link, sessionId, promise, timer: undefined, closeSession, resetFresh: false })
      return
    }

    let timer: ReturnType<typeof setTimeout> | undefined
    const promise = new Promise<void>((resolve) => {
      let finished = false
      const done = () => {
        if (finished) return
        finished = true
        if (timer) { clearTimeout(timer); timer = undefined }
        if (this.#pendingCancels.get(sessionId)?.turn === turn) this.#pendingCancels.delete(sessionId)
        if (this.#retirement && !this.#disposed && chatKey !== undefined) {
          const live = this.#coordinator.getLive(chatKey)
          if (live?.sessionId === sessionId) {
            this.#coordinator.drop(chatKey, false)
            this.#bridge.releaseScope(chatKey)
          }
          void closeSession()
        }
        this.#notifyIdleIfUnused(link)
        resolve()
      }
      void turn.settled().then(done)
      timer = setTimeout(() => {
        timer = undefined
        if (turn.promptSettled) {
          done()
          return
        }
        void forceReclaim().finally(done)
      }, graceMs)
      timer.unref?.()
    })
    this.#pendingCancels.set(sessionId, { chatKey, turn, link, sessionId, promise, timer, closeSession, resetFresh: false })
  }

  #resolvePendingCancel(turn: PromptTurn): void {
    const entry = this.#pendingCancels.get(turn.sessionId)
    if (!entry || entry.turn !== turn) return
    if (entry.timer) clearTimeout(entry.timer)
    this.#pendingCancels.delete(turn.sessionId)
  }

  /* ── ACP 会话建立与恢复 ──────────────────────────────────────────── */

  async #prepareBridgeRegistration(
    tools: NonNullable<GenerateOptions['tools']>,
    bridgeOwner: string,
    signal?: AbortSignal,
  ): Promise<AcpMcpServer[]> {
    this.#bridge.beginRound(tools, bridgeOwner)
    if (!this.#bridge.listening) await this.#bridge.start()
    throwIfAborted(signal)
    return this.#bridge.acpRegistration(bridgeOwner)
  }

  async #syncOpenedSession(input: {
    link: AgentLink
    sessionId: string
    response: {
      configOptions?: readonly SessionConfigOption[] | null
      modes?: { currentModeId?: string; availableModes?: readonly { id: string }[] } | null
      models?: { availableModels?: readonly { modelId: string; name?: string; description?: string }[] | null } | null
    }
    options: GenerateOptions
    authoritative: boolean
    account?: AdapterAccountRef
  }): Promise<readonly SessionConfigOption[] | undefined> {
    const { link, sessionId, response, options, authoritative, account } = input
    this.#catalog.observeConfigOptions(response.configOptions, { authoritative })
    this.#catalog.observeAvailableModels(response)
    const drifted = this.#coordinator.markLinkConfigDirtyIfModelMissing(link, response.configOptions)
    if (authoritative && drifted > 0) {
      this.#options.log?.warn(`antigravity-acp: 观测到上游模型列表收缩，已标记同链路 ${drifted} 个会话下次复用前强制校准模型`)
    }
    const updated = await applySessionSelection({
      link,
      sessionId,
      configOptions: response.configOptions,
      model: options.model,
      effort: options.reasoningEffort,
      signal: options.signal,
      log: this.#options.log,
    })
    this.#clearModelRecoveryCooldown(options.model, account ?? this.#options.resolveAccount?.())
    if (updated) this.#catalog.observeConfigOptions(updated, { authoritative: false, modelId: options.model })
    await enforceDefaultAgentMode({
      link,
      sessionId,
      modes: response.modes,
      signal: options.signal,
      log: this.#options.log,
    })
    return updated ?? response.configOptions ?? undefined
  }

  async #openNewSession(
    bridgeOwner: string,
    options: GenerateOptions,
    _settings: ReturnType<AntigravityAdapterOptions['readSettings']>,
    round: RoundAccount,
    attempt = 0,
    avoidLink?: AgentLink,
  ): Promise<{
    link: AgentLink
    sessionId: string
    systemViaMeta: boolean
    configOptions?: readonly SessionConfigOption[]
  }> {
    const link = await this.#options.getLink(this.#handlers, options.signal, round.explicit)
    this.#observeLink(link)
    throwIfAborted(options.signal)

    const tools = options.tools ?? []
    const needsBridge = options.purpose === undefined || tools.length > 0
    let bridgeBegun = false
    let sessionId: string | undefined
    try {
      const mcpServers = needsBridge
        ? await this.#prepareBridgeRegistration(tools, bridgeOwner, options.signal)
        : []
      bridgeBegun = needsBridge

      // 仅显式 one-shot `options.system` 走 `_meta.antigravity.systemPrompt.append`。
      // 严禁将 DSH 主循环的前导 `role === 'system'` 提升进 `systemPrompt.append`（见 claims.md #39）。
      const systemViaMeta = Boolean(options.system) && link.supportsSystemPromptAppend()
      const session = await link.newSession({
        cwd: this.#cwd,
        mcpServers,
        _meta: buildSessionMeta({
          hasBridgeTools: mcpServers.length > 0,
          ...(systemViaMeta && options.system ? { systemAppend: options.system } : {}),
        }),
      }, { signal: options.signal })
      sessionId = session.sessionId
      this.#observeSessionTier(session._meta, round.account)
      throwIfAborted(options.signal)

      // 前置拦截（Issue #15）：若新开会话返回的模型选项表已缺少目标模型，在写入 CatalogStore 之前
      // 优雅退位疑似目录残缺的常驻 ACP 进程并冷启新进程重试 1 次，避免污染 `catalog.json` 与必败的 set_config_option。
      if (
        attempt === 0
        && link !== avoidLink
        && isModelMissingFromConfigOptions(session.configOptions, options.model)
      ) {
        this.#coordinator.markLinkConfigDirtyIfModelMissing(link, session.configOptions)
        if (await this.#tryRetireLinkForMissingModel(link, options.model, round.account)) {
          this.#options.log?.warn(
            `antigravity-acp: session/new 返回的模型列表缺失 ${options.model}（疑似常驻 ACP 进程目录残缺），已优雅退位旧进程并冷启新进程重试`,
          )
          if (bridgeBegun) this.#bridge.invalidateScope(bridgeOwner, '模型目录残缺，退位旧链路重试')
          void this.#closeSessionQuietly(link, sessionId)
          return await this.#openNewSession(bridgeOwner, options, _settings, round, 1, link)
        }
      }

      const configOptions = await this.#syncOpenedSession({
        link,
        sessionId,
        response: session,
        options,
        authoritative: options.purpose === undefined,
        account: round.account,
      })
      return { link, sessionId, systemViaMeta, configOptions }
    } catch (error) {
      const missingModel = isModelNotFoundErrorText(error instanceof Error ? error.message : String(error))
      if (missingModel) {
        this.#coordinator.markLinkConfigDirty(link)
      }
      if (bridgeBegun) this.#bridge.invalidateScope(bridgeOwner, '会话初始化失败')
      void this.#closeSessionQuietly(link, sessionId)
      if (
        missingModel
        && attempt === 0
        && link !== avoidLink
        && !options.signal?.aborted
        && await this.#tryRetireLinkForMissingModel(link, options.model, round.account)
      ) {
        this.#options.log?.warn(
          `antigravity-acp: session/new 选型命中 Unknown model ID（${options.model}），已优雅退位旧进程并冷启新进程重试`,
        )
        return await this.#openNewSession(bridgeOwner, options, _settings, round, 1, link)
      }
      throw error
    }
  }

  async #resumeSession(
    chatKey: string,
    bridgeOwner: string,
    entry: import('./session-store.js').SessionMapEntry,
    options: GenerateOptions,
    settings: ReturnType<AntigravityAdapterOptions['readSettings']>,
    account: AdapterAccountRef | undefined,
    needsConfigUpdate = false,
    explicit?: ResolvedAccount,
    attempt = 0,
    avoidLink?: AgentLink,
  ): Promise<LiveSession | undefined> {
    const link = await this.#options.getLink(this.#handlers, options.signal, explicit)
    this.#observeLink(link)

    // [antigravity-acp team 2026-12-08 -06:00]
    // 现象：升级前的旧 ACP 会话（无 `entry.agent` 标记）直接 `session/resume` 时，`agy 1.5.26`
    // 会忽略进程级 `--agent dsh-antigravity-acp-bridge` 并沿用默认 agent：17 个内置工具继续暴露，
    // 工作区内 `read_file` 更会在不触发 `session/request_permission` 的情况下直接执行（绕过 DSH
    // 权限边界），工作区外或写工具被 `reject_once` 后则直接空 `end_turn`。
    // 证据：Windows x64 `agy 1.5.26` 真机 A/B 实测（见 `docs/claims.md` #52）：`session/resume`
    // 保留全部内置工具且 `read_file` 绕过权限握手；同一旧会话走 `session/fork` 时日志记录
    // `Forking conversation from <id> (agentOverride=true)`，完整保留原上下文且彻底移除 17 个
    // 内置工具，仅保留 `dsh-tools` MCP 桥入口。
    // 选择：链路启用自定义 bridge agent 且持久化条目缺少/不匹配该 `agent` 时，支持 `session/fork`
    // 则原位分叉迁移（免重放）并持久化新 `sessionId` 与 `agent`（后续恢复回到普通 `session/resume`）；
    // 若服务端不支持 `session/fork` 则丢弃旧映射回退新建 bridge 会话，绝不静默恢复到默认 agent。
    const targetBridgeAgent = link.bridgeAgent
    const needsBridgeMigration = Boolean(targetBridgeAgent) && entry.agent !== targetBridgeAgent
    if (needsBridgeMigration && (typeof link.supportsForkSession !== 'function' || !link.supportsForkSession())) {
      this.#options.log?.warn(
        `antigravity-acp: 检测到升级前旧 ACP 会话 session=${entry.sessionId}，但服务端未声明 session/fork；`
        + '为保持 bridge agent 权限边界不沿用默认 agent，改为新建会话并重放历史',
      )
      this.#coordinator.drop(chatKey, true)
      return undefined
    }

    const tools = options.tools ?? []
    let forkedSessionId: string | undefined
    try {
      const mcpServers = await this.#prepareBridgeRegistration(tools, bridgeOwner, options.signal)
      const timeoutMs = Math.min(settings.promptTimeoutMs ?? 1_800_000, 120_000)

      if (needsBridgeMigration && targetBridgeAgent) {
        const response = await link.forkSession({
          sessionId: entry.sessionId,
          cwd: this.#cwd,
          mcpServers,
          _meta: buildSessionMeta({ hasBridgeTools: mcpServers.length > 0 }),
        }, { signal: options.signal, timeoutMs })
        forkedSessionId = response.sessionId
        throwIfAborted(options.signal)

        if (
          attempt === 0
          && link !== avoidLink
          && isModelMissingFromConfigOptions(response.configOptions, options.model)
        ) {
          this.#coordinator.markLinkConfigDirtyIfModelMissing(link, response.configOptions)
          if (await this.#tryRetireLinkForMissingModel(link, options.model, account)) {
            this.#options.log?.warn(
              `antigravity-acp: 旧会话迁移 session/fork 返回的模型列表缺失 ${options.model}（疑似常驻 ACP 进程目录残缺），已优雅退位旧进程并冷启新进程重试`,
            )
            this.#bridge.invalidateScope(bridgeOwner, '模型目录残缺，退位旧链路重试迁移')
            void this.#closeSessionQuietly(link, forkedSessionId)
            return await this.#resumeSession(chatKey, bridgeOwner, entry, options, settings, account, needsConfigUpdate, explicit, 1, link)
          }
        }

        const configOptions = await this.#syncOpenedSession({
          link,
          sessionId: forkedSessionId,
          response,
          options,
          authoritative: false,
          account,
        })
        this.#options.log?.info(
          `antigravity-acp: 已通过 session/fork 将旧 ACP 会话迁移到自定义 bridge agent（${entry.sessionId} -> ${forkedSessionId}，agent=${targetBridgeAgent}，sent=${entry.sentCount}`
          + `${needsConfigUpdate ? `，同步配置 model=${options.model} effort=${options.reasoningEffort?.toString() ?? 'default'}` : ''}，免重放）`,
        )
        return this.#coordinator.registerForked({
          key: chatKey,
          sessionId: forkedSessionId,
          parentEntry: entry,
          link,
          route: routeFingerprint(options),
          routeBase: routeBaseFingerprint(options),
          routeSystem: routeSystemFingerprint(options),
          configOptions,
          systemDigest: systemMessagesDigest(options.messages),
          accountId: account?.id,
          accountRevision: account?.revision,
          agent: targetBridgeAgent,
        })
      }

      const response = await link.resumeSession({
        sessionId: entry.sessionId,
        cwd: this.#cwd,
        mcpServers,
        _meta: buildSessionMeta({ hasBridgeTools: mcpServers.length > 0 }),
      }, { signal: options.signal, timeoutMs })

      // 前置拦截（Issue #15）：`session/resume` 返回的 `configOptions` 已缺少目标模型时，
      // 在污染 CatalogStore 与调用必败的 `set_config_option` 前退位污染进程并在新进程重试 1 次。
      if (
        attempt === 0
        && link !== avoidLink
        && isModelMissingFromConfigOptions(response.configOptions, options.model)
      ) {
        this.#coordinator.markLinkConfigDirtyIfModelMissing(link, response.configOptions)
        if (await this.#tryRetireLinkForMissingModel(link, options.model, account)) {
          this.#options.log?.warn(
            `antigravity-acp: session/resume 返回的模型列表缺失 ${options.model}（疑似常驻 ACP 进程目录残缺），已优雅退位旧进程并冷启新进程重试`,
          )
          this.#bridge.invalidateScope(bridgeOwner, '模型目录残缺，退位旧链路重试恢复')
          return await this.#resumeSession(chatKey, bridgeOwner, entry, options, settings, account, needsConfigUpdate, explicit, 1, link)
        }
      }

      const configOptions = await this.#syncOpenedSession({
        link,
        sessionId: entry.sessionId,
        response,
        options,
        authoritative: false,
        account,
      })
      this.#options.log?.info(
        `antigravity-acp: 已恢复 ACP 会话 session=${entry.sessionId} sent=${entry.sentCount}`
        + `${needsConfigUpdate ? `（原位切换配置 model=${options.model} effort=${options.reasoningEffort?.toString() ?? 'default'}，免重放）` : ''}`,
      )
      return this.#coordinator.registerResumed({
        key: chatKey,
        entry,
        link,
        route: routeFingerprint(options),
        routeBase: routeBaseFingerprint(options),
        routeSystem: routeSystemFingerprint(options),
        configOptions,
        systemDigest: systemMessagesDigest(options.messages),
        accountId: account?.id,
        accountRevision: account?.revision,
      })
    } catch (error) {
      const missingModel = isModelNotFoundErrorText(error instanceof Error ? error.message : String(error))
      if (missingModel) {
        this.#coordinator.markLinkConfigDirty(link)
      }
      this.#bridge.invalidateScope(bridgeOwner, '恢复失败')
      void this.#closeSessionQuietly(link, forkedSessionId)
      if (options.signal?.aborted) {
        this.#coordinator.drop(chatKey, false)
        throwIfAborted(options.signal)
      }
      if (
        missingModel
        && attempt === 0
        && link !== avoidLink
        && await this.#tryRetireLinkForMissingModel(link, options.model, account)
      ) {
        this.#options.log?.warn(
          `antigravity-acp: session/resume 选型命中 Unknown model ID（${options.model}），已优雅退位旧进程并冷启新进程重试`,
        )
        return await this.#resumeSession(chatKey, bridgeOwner, entry, options, settings, account, needsConfigUpdate, explicit, 1, link)
      }
      if (
        error instanceof LlmError
        && (error.code === AGY_ROUTING_ERROR.EFFORT_UNSUPPORTED || error.code === AGY_ROUTING_ERROR.MODEL_SELECTION_MISMATCH)
      ) {
        this.#coordinator.drop(chatKey, false)
        throw error
      }
      // 仅当远端明确返回 `-32002`（会话不存在）时才删除磁盘 `sessions.json` 映射；
      // 其余失败（Unknown model ID、超时、断链等）只丢弃内存句柄并保留磁盘映射，避免瞬时故障永久掐断历史会话（Issue #15）。
      const notFound = isResourceNotFoundError(error)
      this.#coordinator.drop(chatKey, notFound)
      const opLabel = needsBridgeMigration ? '旧会话迁移到 bridge agent（session/fork）失败' : 'session/resume 失败'
      const detail = notFound
        ? `远端 ACP 会话不存在或已失效（-32002）：${error instanceof Error ? error.message : String(error)}`
        : `${opLabel}：${error instanceof Error ? error.message : String(error)}`
      throw new LlmError(
        `无法接上原 ACP 会话（${detail}）。请新开会话后再试。`,
        AGY_ADAPTER_ERROR.SESSION_UNRECOVERABLE,
      )
    }
  }

  async #forkSession(
    chatKey: string,
    bridgeOwner: string,
    parentEntry: EvaluatedRecord,
    options: GenerateOptions,
    settings: ReturnType<AntigravityAdapterOptions['readSettings']>,
    account: AdapterAccountRef | undefined,
    needsConfigUpdate = false,
    explicit?: ResolvedAccount,
    attempt = 0,
    avoidLink?: AgentLink,
  ): Promise<LiveSession | undefined> {
    const link = await this.#options.getLink(this.#handlers, options.signal, explicit)
    this.#observeLink(link)

    const tools = options.tools ?? []
    let bridgeBegun = false
    let forkedSessionId: string | undefined
    try {
      const mcpServers = await this.#prepareBridgeRegistration(tools, bridgeOwner, options.signal)
      bridgeBegun = true

      const timeoutMs = Math.min(settings.promptTimeoutMs ?? 1_800_000, 120_000)
      const response = await link.forkSession({
        sessionId: parentEntry.sessionId,
        cwd: this.#cwd,
        mcpServers,
        _meta: buildSessionMeta({ hasBridgeTools: mcpServers.length > 0 }),
      }, { signal: options.signal, timeoutMs })
      forkedSessionId = response.sessionId
      throwIfAborted(options.signal)

      if (
        attempt === 0
        && link !== avoidLink
        && isModelMissingFromConfigOptions(response.configOptions, options.model)
      ) {
        this.#coordinator.markLinkConfigDirtyIfModelMissing(link, response.configOptions)
        if (await this.#tryRetireLinkForMissingModel(link, options.model, account)) {
          this.#options.log?.warn(
            `antigravity-acp: session/fork 返回的模型列表缺失 ${options.model}（疑似常驻 ACP 进程目录残缺），已优雅退位旧进程并冷启新进程重试`,
          )
          if (bridgeBegun) this.#bridge.invalidateScope(bridgeOwner, '模型目录残缺，退位旧链路重试分叉')
          void this.#closeSessionQuietly(link, forkedSessionId)
          return await this.#forkSession(chatKey, bridgeOwner, parentEntry, options, settings, account, needsConfigUpdate, explicit, 1, link)
        }
      }

      const configOptions = await this.#syncOpenedSession({
        link,
        sessionId: forkedSessionId,
        response,
        options,
        authoritative: false,
        account,
      })
      this.#options.log?.info(
        `antigravity-acp: 已免重放分叉 ACP 会话 parent=${parentEntry.sessionId} -> session=${forkedSessionId} sent=${parentEntry.sentCount}`
        + `${needsConfigUpdate ? `（同步配置 model=${options.model} effort=${options.reasoningEffort?.toString() ?? 'default'}）` : ''}`,
      )
      return this.#coordinator.registerForked({
        key: chatKey,
        sessionId: forkedSessionId,
        parentEntry,
        link,
        route: routeFingerprint(options),
        routeBase: routeBaseFingerprint(options),
        routeSystem: routeSystemFingerprint(options),
        configOptions,
        systemDigest: systemMessagesDigest(options.messages),
        accountId: account?.id,
        accountRevision: account?.revision,
        agent: link.bridgeAgent,
      })
    } catch (error) {
      const missingModel = isModelNotFoundErrorText(error instanceof Error ? error.message : String(error))
      if (missingModel) {
        this.#coordinator.markLinkConfigDirty(link)
      }
      if (bridgeBegun) this.#bridge.invalidateScope(bridgeOwner, '分叉失败')
      void this.#closeSessionQuietly(link, forkedSessionId)
      if (options.signal?.aborted) throwIfAborted(options.signal)
      if (
        missingModel
        && attempt === 0
        && link !== avoidLink
        && await this.#tryRetireLinkForMissingModel(link, options.model, account)
      ) {
        this.#options.log?.warn(
          `antigravity-acp: session/fork 选型命中 Unknown model ID（${options.model}），已优雅退位旧进程并冷启新进程重试`,
        )
        return await this.#forkSession(chatKey, bridgeOwner, parentEntry, options, settings, account, needsConfigUpdate, explicit, 1, link)
      }
      if (isResourceNotFoundError(error)) {
        this.#options.log?.warn('antigravity-acp: session/fork 父 ACP 会话已不存在（-32002），将回退到新会话冷重放')
        return undefined
      }
      if (error instanceof AgentLinkError && error.code === AGY_LINK_ERROR.UNSUPPORTED_CAPABILITY) {
        throw new LlmError(error.message, AGY_LINK_ERROR.UNSUPPORTED_CAPABILITY)
      }
      throw error
    }
  }

  /* ── 入站事件按 sessionId 路由 ───────────────────────────────────── */

  #dispatchUpdate(notification: SessionNotification): void {
    const active = this.#turnsBySession.get(notification.sessionId)
    if (active) {
      active.turn.handleSessionUpdate(notification)
      return
    }
    if (notification.update.sessionUpdate === 'config_option_update') {
      // 无法确认这是哪一类回合：只学习档位选项表，不改写用户聊天路由的默认档位。
      this.#catalog.observeConfigOptions(notification.update.configOptions, { authoritative: false })
    }
  }

  #handleOtelUsage(sample: OtelUsageSample): void {
    const active = this.#turnsBySession.get(sample.sessionId)
    if (active && active.turn.noteOtelUsage(sample)) return
    this.#usageMemory.noteLateOtelSample(sample)
    const live = this.#coordinator.findBySessionId(sample.sessionId)
    const prompt = sample.inputTokens + sample.cacheReadTokens + sample.cacheWriteTokens
    if (live && prompt > 0) live.lastContextTokens = prompt
  }

  #dispatchPermission(request: RequestPermissionRequest) {
    const active = this.#turnsBySession.get(request.sessionId)
    if (active) return active.turn.handleRequestPermission(request)
    return { outcome: { outcome: 'cancelled' as const } }
  }

  #dispatchUnexpected(request: AnyRequest): void {
    const params = request.params as { sessionId?: unknown } | undefined
    const sid = typeof params?.sessionId === 'string' ? params.sessionId : undefined
    if (sid) {
      this.#turnsBySession.get(sid)?.turn.handleUnexpectedNativeRequest(request.method)
      return
    }
    for (const active of this.#turnsBySession.values()) {
      active.turn.handleUnexpectedNativeRequest(request.method)
    }
  }

  /* ── 并发锁、空闲回收与清理 ──────────────────────────────────────── */

  /**
   * 针对上游模型目录残缺触发的进程级优雅退位守卫（Issue #15）：
   * - 若同一污染 `link` 已被并发兄弟请求退位，直接返回 `true` 允许本次请求切到新冷启进程重试；
   * - 若短冷却窗内已退位过旧进程且新进程仍缺同一模型，则拒绝循环重启防止进程风暴；
   * - 未注入 `retireLink` 时返回 `false` 保持原行为。
   */
  async #tryRetireLinkForMissingModel(
    link: AgentLink,
    model: string,
    account: AdapterAccountRef | undefined,
  ): Promise<boolean> {
    const retire = this.#options.retireLink
    if (!retire) return false
    if (this.#retiredModelLinks.has(link)) {
      return true
    }
    const cooldownMs = Math.max(0, this.#options.modelRecoveryCooldownMs ?? DEFAULT_MODEL_RECOVERY_COOLDOWN_MS)
    const key = `${account?.id ?? ''}:${account?.revision ?? 0}:${model}`
    const now = Date.now()
    const prev = this.#recoveredBadLinkByKey.get(key)
    if (prev?.link === link) {
      return true
    }
    if (prev && cooldownMs > 0 && now - prev.at < cooldownMs) {
      this.#options.log?.warn(
        `antigravity-acp: 模型 ${model} 在 ${Math.round((now - prev.at) / 1000)}s 前已触发过进程退位重建仍缺失，跳过重复重启以防进程风暴`,
      )
      return false
    }
    this.#retiredModelLinks.add(link)
    this.#recoveredBadLinkByKey.set(key, { link, at: now })
    // 限制冷却表体积，防止长期运行累积无界键。
    if (this.#recoveredBadLinkByKey.size > 64) {
      const oldest = this.#recoveredBadLinkByKey.keys().next().value
      if (oldest !== undefined) this.#recoveredBadLinkByKey.delete(oldest)
    }
    await retire(link).catch(() => undefined)
    return true
  }

  #clearModelRecoveryCooldown(model: string, account: AdapterAccountRef | undefined): void {
    const key = `${account?.id ?? ''}:${account?.revision ?? 0}:${model}`
    this.#recoveredBadLinkByKey.delete(key)
  }

  #observeLink(link: AgentLink): void {
    this.#links.add(link)
    const imageSupported = link.initializeResponse?.agentCapabilities?.promptCapabilities?.image === true
    this.#catalog.setImageSupported(imageSupported)
  }

  #retainLinkStream(link: AgentLink): void {
    this.#streamsByLink.set(link, (this.#streamsByLink.get(link) ?? 0) + 1)
  }

  #releaseLinkStream(link: AgentLink): void {
    const next = (this.#streamsByLink.get(link) ?? 0) - 1
    if (next <= 0) this.#streamsByLink.delete(link)
    else this.#streamsByLink.set(link, next)
    this.#notifyIdleIfUnused(link)
  }

  #hasOtherActiveTurnsOnLink(link: AgentLink, excludeSessionId: string): boolean {
    for (const [sid, active] of this.#turnsBySession) {
      if (sid !== excludeSessionId && active.link === link) return true
    }
    return false
  }

  #notifyIdleIfUnused(link: AgentLink): void {
    if (!this.isLinkBusy(link)) this.#options.onLinkIdle?.(link)
    // Cancellation installs its pending-ack record synchronously after removing the turn.
    if (this.#retirement) queueMicrotask(() => this.#checkRetirement())
  }

  #imageOptions(signal?: AbortSignal) {
    return {
      readImage: this.#options.readImage,
      supported: this.#catalog.imageSupported === true && (this.#options.canReadImages?.() ?? false),
      signal,
    }
  }

  #cleanupActive(lockKey: string, active: ActiveConversation): void {
    active.unsubBridge()
    if (this.#turnsBySession.get(active.turn.sessionId) === active) {
      this.#turnsBySession.delete(active.turn.sessionId)
    }
    if (this.#turnsByKey.get(lockKey) === active) {
      this.#turnsByKey.delete(lockKey)
    }
    this.#notifyIdleIfUnused(active.link)
  }

  async #acquireConversationLock(key: string, signal?: AbortSignal): Promise<() => void> {
    const previous = this.#locks.get(key) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => { release = resolve })
    const tail = previous.then(() => current)
    this.#locks.set(key, tail)
    try {
      await withAbort(previous, signal, 'Antigravity ACP 请求在等待同对话锁时被取消')
    } catch (error) {
      release()
      // An aborted waiter cannot remove the still-running owner's serialization fence.
      void tail.then(() => { if (this.#locks.get(key) === tail) this.#locks.delete(key) })
      throw error
    }
    return () => {
      release()
      if (this.#locks.get(key) === tail) this.#locks.delete(key)
    }
  }

  #observeSessionTier(meta: unknown, account: AdapterAccountRef | undefined): void {
    const tierName = extractAntigravityTierName(meta)
    if (tierName) this.#options.onTierObserved?.(tierName, account)
  }

  #closeSessionQuietly(link: AgentLink, sessionId: string | undefined): Promise<void> {
    if (!sessionId || link.closed) return Promise.resolve()
    return link.closeSession(sessionId).catch(() => undefined)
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
   * 现象：多个 Google 账号各自一条常驻进程后，旧实现只记得最后一次 `#observeLink` 的链路，
   * 其余账号的进程永远不会被空闲回收——账号一多就会一直占着多条 `agy acp` 进程与临时目录。
   * 证据：旧 `#scheduleIdleTimer()` 只比对 `this.#currentLink`。为什么需要：不泄漏进程是本次
   * 多链路改造的硬要求。选择：用已观测链路集合代替单槽；全部对话空闲时一次回收仅剩的空闲链路，
   * 回收后从集合移除。验证：`tests/account-routing.test.ts` 的「空闲回收覆盖每个账号链路」用例。
   */
  #scheduleIdleTimer(): void {
    this.#clearIdleTimer()
    if (this.#disposed || this.#retirement || this.busy) return
    const idleLinks = [...this.#links].filter((link) => !link.closed)
    for (const link of this.#links) {
      if (link.closed) this.#links.delete(link)
    }
    if (idleLinks.length === 0) return
    const idleMs = this.#options.readSettings().idleRecycleMs ?? 0
    if (idleMs <= 0) return
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = undefined
      if (this.#disposed || this.#retirement || this.busy) return
      for (const link of idleLinks) {
        if (this.#links.has(link) === false || this.isLinkBusy(link)) continue
        this.#links.delete(link)
        this.#coordinator.evictForLink(link)
        void this.#recycleLinkQuietly(link)
      }
    }, idleMs)
    this.#idleTimer.unref?.()
  }
}

const DEFAULT_MODEL_RECOVERY_COOLDOWN_MS = 60_000

function isModelMissingFromConfigOptions(
  configOptions: readonly SessionConfigOption[] | null | undefined,
  model: string,
): boolean {
  const selector = findModelSelector(configOptions)
  if (!selector || selector.options.length === 0) return false
  return !selector.options.some((opt) => opt.value === model)
}

/**
 * 构造 ACP `session/new` / `session/resume` / `session/fork` 的 `_meta`：
 * - 始终携带 `disableBuiltInTools: true`；
 * - 当挂载私有 DSH MCP 桥工具时，同时声明 `_meta.antigravity.eagerMcpServers: ['dsh-tools']`
 *   （适配 `agy 1.5.26+` 默认通过内置 `call_mcp_tool` 懒加载 MCP 工具的变化，
 *   与 `tools/list` 上的 `antigravity/alwaysLoad` 构成双保险；`agy 1.5.25` 实测兼容忽略该字段）；
 * - 仅显式 one-shot `options.system` 追加 `systemPrompt.append`。
 */
export function buildSessionMeta(options: {
  hasBridgeTools?: boolean
  systemAppend?: string
} = {}): Record<string, unknown> {
  const antigravity: Record<string, unknown> = {}
  if (options.hasBridgeTools) {
    antigravity.eagerMcpServers = [BRIDGE_MCP_SERVER_NAME]
  }
  if (options.systemAppend) {
    antigravity.systemPrompt = { append: options.systemAppend }
  }
  return {
    disableBuiltInTools: true,
    ...(Object.keys(antigravity).length > 0 ? { antigravity } : {}),
  }
}

/** 提取 `agy 1.5.25+` `session/new` 响应中 `_meta.antigravity.tier.name` 套餐名。 */
export function extractAntigravityTierName(meta: unknown): string | undefined {
  if (!meta || typeof meta !== 'object') return undefined
  const antigravity = (meta as { antigravity?: unknown }).antigravity
  if (!antigravity || typeof antigravity !== 'object') return undefined
  const tier = (antigravity as { tier?: unknown }).tier
  if (!tier || typeof tier !== 'object') return undefined
  const name = (tier as { name?: unknown }).name
  return typeof name === 'string' && name.trim().length > 0 ? name.trim() : undefined
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    throwIfAborted(signal)
    return Promise.resolve()
  }
  throwIfAborted(signal)
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal?.reason instanceof Error ? signal.reason : new Error('Antigravity ACP 自动重试已取消'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function* drainTurn(turn: PromptTurn): AsyncGenerator<StreamChunk> {
  for (;;) {
    const chunk = await turn.nextChunk()
    if (chunk === undefined) return
    yield chunk
  }
}

/**
 * [antigravity-acp team 2026-12-07 -06:00] agy 内置 Orchestrator 条目不是可选模型。
 *
 * 现象：模型选择器里`gemini-pro-orchestrator`（及带后缀的同类 id）与真实模型平起平坐，
 * 用户选中后得到的是一个内部编排入口。证据：上游 `docs/claims.md` #10 与
 * `catalog-store.ts` 的 `#buildReasoningInfo` 已把该家族当作「无档位」特例子。为什么需要：
 * 团队要求选择器不列 Orchestrator，但仍要能解析——已有会话的旧选择与账号插件的委派会按
 * id 直接 `resolveModel`。选择：只在 `listModels()` 过滤，解析路径完全不动。
 * 验证：`tests/account-routing.test.ts` 的「Orchestrator id 不出现在选择器」用例。
 */
export function isOrchestratorModelId(modelId: string): boolean {
  return /^gemini-pro-orchestrator(?:-[a-z0-9_-]+)*$/i.test(modelId)
}

export function classifyTurnOutcome(
  kind: Extract<StreamChunk, { type: 'finish' }>['reason']['kind'],
  promptSettled: boolean,
  context?: { reused?: boolean; consecutiveErrors?: number },
): TurnDeliveryOutcome {
  if (kind === 'aborted') return 'cancelled'
  if (kind === 'error') {
    if (!promptSettled) return 'failed'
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

function trailingToolResults(messages: readonly RequestMessage[], state: ContinuationState): RequestMessage[] {
  const trimmed = state.trimTrailingHostContext(messages)
  const tail: RequestMessage[] = []
  for (let index = trimmed.length - 1; index >= 0; index -= 1) {
    const message = trimmed[index]
    if (!message || message.role !== 'tool') break
    tail.unshift(message)
  }
  return tail
}

function matchesParkedCalls(turn: PromptTurn, tail: readonly RequestMessage[], bridge: McpToolBridge): boolean {
  if (tail.length === 0) return false
  const parked = turn.parkedCalls.filter((call) => bridge.hasPending(call.callId))
  if (parked.length !== tail.length) return false
  const remaining = new Set(parked.map((call) => call.callId))
  return tail.every((message) => message.role === 'tool' && remaining.delete(message.toolCallId))
}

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
  return outputHash(blocks) === expectedOutputHash
    ? { matched: true, assistantStart: cursor }
    : { matched: false }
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
  if (messages.length > live.sentCount && prefixMatches(messages, live.sentCount, live.sentHash)) {
    const lead = leadingAssistantOutputMatches(messages, live.sentCount, continuation, live.outputHash)
    return lead.matched ? { scopeStart: lead.assistantStart, fromCompactionCheckpoint: false } : undefined
  }

  const retiredOffset = resolveDeveloperRetirementOffset(messages, live)
  if (retiredOffset !== undefined && retiredOffset < messages.length) {
    const lead = leadingAssistantOutputMatches(messages, retiredOffset, continuation, live.outputHash)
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
  bridge: McpToolBridge,
): { readonly ok: true; readonly allParkedSettled: boolean; readonly hasTaskInput: boolean } | { readonly ok: false } {
  const resolved = resolveParkedHandoffScope(messages, live, active.continuation)
  if (!resolved) return { ok: false }

  const rawParked = active.turn.parkedCalls
  const pendingParked = rawParked.filter((call) => bridge.hasPending(call.callId))
  const requiredParkedIds = new Set(
    (pendingParked.length > 0 ? pendingParked : rawParked).map((call) => String(call.callId)),
  )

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
  const hasTaskInput = afterLastAssistant.some((message) => isUserTaskInput(message))
  const allParkedSettled = !resolved.fromCompactionCheckpoint
    && requiredParkedIds.size > 0
    && settledParkedIds.size === requiredParkedIds.size
    && pendingInScope.size === 0

  if (!allParkedSettled && !hasTaskInput) {
    return { ok: false }
  }
  return { ok: true, allParkedSettled, hasTaskInput }
}
