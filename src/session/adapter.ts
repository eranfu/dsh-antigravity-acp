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
import { LlmAdapter, LlmError, ToolCallId } from '@deepseek-ai/dsh-llm'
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
import type { AnyRequest, RequestPermissionRequest, SessionNotification } from '@agentclientprotocol/sdk'
import { appDataDirOf, geminiDirOf } from '../accounts/isolation.js'
import { isResourceNotFoundError } from '../protocol/agent-link.js'
import type { AgentLink, AgentLinkHandlers } from '../protocol/agent-link.js'
import { McpToolBridge } from '../bridge/mcp-bridge.js'
import type { BridgeToolResult, OtelBridgeConfig, OtelUsageSample } from '../bridge/mcp-bridge.js'
import { PROVIDER_ID } from '../shared/rpc-contract.js'
import { throwIfAborted, withAbort } from '../runtime/abort.js'
import type { CatalogStore } from './catalog-store.js'
import type { ResolvedAccount } from '../accounts/types.js'
import { AGY_ROUTING_ERROR, applySessionSelection, selectionNeedsUpdate } from './model-router.js'
import { assertRequestedAccountReady, readRequestedAccount, readRequestedRoute, resolveRequestedAccount } from './request-account.js'
import { SessionCoordinator } from './session-coordinator.js'
import type { LiveSession, TurnDeliveryOutcome } from './session-coordinator.js'
import {
  AGY_ADAPTER_ERROR,
  SessionLifecycleService,
  buildSessionMeta,
  extractAntigravityTierName,
} from './session-lifecycle.js'
import type { LifecycleAccountRef, LifecycleLog } from './session-lifecycle.js'
import {
  ContinuationState,
  incrementalMessages,
  isUserTaskInput,
  messageSourceKind,
  shouldSkipToolResultsForRecord,
  reusableSessionKey,
  rotateContinuation,
} from './session-reuse.js'
import type { SessionStore } from './session-store.js'
import type { ReloadState, RetiredHandoffResult } from './reload-handoff.js'
import {
  buildDeltaPrompt,
  buildFullPrompt,
  buildTransientRetryPrompt,
  buildMidTurnHostContent,
  buildToolResultContent,
  currentRequestHasToolActivity,
  hasPriorConversation,

  currentRequestBlock,
  hasPriorProviderConversation,
  lastAssistantFromOtherProvider,
} from './transcript.js'
import type { ImageReader, ImageContentOptions } from './transcript.js'
import { TurnRegistry } from './turn-registry.js'
import type { ActiveConversation } from './turn-registry.js'
import { AGY_TURN_ERROR, isModelNotFoundErrorText, PromptTurn } from './turn-runner.js'
import type { PromptContent } from './turn-runner.js'
import { SessionUsageMemory } from './usage-accounting.js'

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
  retireLink?: (link: AgentLink) => Promise<boolean | void>
  /** 同一 `(account, model)` 触发进程退位自愈的最小冷却间隔（毫秒，默认 60s，防真下线模型死循环重启）。 */
  modelRecoveryCooldownMs?: number
  resolveAccount?: () => AdapterAccountRef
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
  hasAccountProviders?: () => boolean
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
  log?: AdapterLog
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
  readonly #registry: TurnRegistry
  readonly #lifecycle: SessionLifecycleService
  readonly #options: AntigravityAdapterOptions
  readonly #cwd: string
  readonly #handlers: AgentLinkHandlers
  /** 按 ACP sessionId 维护跨 Turn 上下文前缀水位与历史 OTel executionId（防晚到 span 串台）。 */
  readonly #usageMemory = new SessionUsageMemory()
  #discoverInflight: InflightDiscovery | undefined
  #currentLink: AgentLink | undefined
  #idleTimer: ReturnType<typeof setTimeout> | undefined
  #activeStreams = 0
  #disposed = false

  constructor(options: AntigravityAdapterOptions) {
    super()
    this.#options = options
    this.#catalog = options.catalog
    this.#cwd = options.cwd ?? process.cwd()
    this.#bridge = new McpToolBridge({
      onToolsListed: (diag) => {
        if (diag.compacted || diag.routedTools > 0) {
          this.#options.log?.info(
            `antigravity-acp: MCP tools/list total=${diag.totalTools} exposed=${diag.exposedTools}`
            + ` routed=${diag.routedTools} bytes=${diag.rawBytes}→${diag.exposedBytes}B`
            + ` estAgy=${diag.estimatedAgyBytes}B (~${diag.estimatedAgyTokens} tok)`,
          )
        }
      },
      onError: (context, error) => {
        this.#options.log?.warn(`antigravity-acp: MCP 桥 ${context}`, error)
      },
    })
    this.#bridge.onOtelUsage((sample) => this.#handleOtelUsage(sample))
    this.#coordinator = new SessionCoordinator(this.#cwd, options.sessionStore)
    this.#registry = new TurnRegistry({ onLinkIdle: options.onLinkIdle, reload: options.reload,
      acquireReloadLock: (key, signal) => this.acquireReloadLock(key, signal) })
    this.#handlers = {
      onSessionUpdate: (notification) => this.#dispatchUpdate(notification),
      onRequestPermission: (request) => this.#dispatchPermission(request),
      onUnexpectedAgentRequest: (_method, request) => this.#dispatchUnexpected(request),
    }
    this.#lifecycle = new SessionLifecycleService({
      cwd: this.#cwd,
      bridge: this.#bridge,
      catalog: this.#catalog,
      coordinator: this.#coordinator,
      handlers: this.#handlers,
      getLink: options.getLink,
      observeLink: (link) => this.#observeLink(link),
      retireLink: options.retireLink,
      modelRecoveryCooldownMs: options.modelRecoveryCooldownMs,
      resolveAccount: options.resolveAccount,
      onTierObserved: options.onTierObserved,
      log: options.log,
    })
  }

  get busy(): boolean {
    return this.#activeStreams > 0 || this.#registry.hasActiveOrCancelling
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

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return this.#catalog.listVisibleModels(provider)
  }

  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return this.#catalog.resolveModel(provider, model)
  }

  override async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    if ((this.#options.canReadImages?.() ?? false) && this.#catalog.imageSupported === undefined) {
      const link = await this.#options.getLink(this.#handlers, signal)
      this.#observeLink(link)
      this.#registry.notifyIdleIfUnused(link)
      this.#scheduleIdleTimer()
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
    const images = this.#imageOptions(options.signal)
    for (const old of this.#options.reload.retired) {
      if (!old.handoffParked) continue
      const decision = await old.handoffParked(key, options, images, account.account.id, account.account.dir, account.account.revision)
      if (!decision) continue
      if (decision.kind === 'handoff') {
        yield* this.#streamWithConversationLock(decision.resetFresh ? this.#applyRetiredReset(options, decision.reason) : options, round)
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
    const current = new Promise<void>((resolve) => { done = resolve })
    state.locks.set(key, current)
    try { await withAbort(prior, signal) } catch (error) {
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
    this.#options.log?.info(`antigravity-acp: 挂起工具身份不匹配，保留 DSH 会话并新建 ACP 会话继续${reason ? `（${reason}）` : ''}`)
    return { ...options, antigravityForceFresh: true } as GenerateOptions & { antigravityForceFresh: true }
  }

  continueParked(key: string, options: GenerateOptions, images: ImageContentOptions, accountId: string, accountDir?: string, revision?: number): AsyncIterable<StreamChunk> | undefined {
    const active = this.#registry.getByKey(key)
    if (!active || active.account?.id !== accountId || active.account?.dir !== accountDir || active.account?.revision !== revision) return undefined
    return this.#continueWithResults(active, options, images)
  }

  async handoffParked(key: string, options: GenerateOptions, images: ImageContentOptions, accountId: string, accountDir?: string, revision?: number): Promise<RetiredHandoffResult | undefined> {
    const active = this.#registry.getByKey(key)
    if (!active || active.turn.terminated || active.turn.promptSettled || !active.turn.awaitingToolResults) return undefined
    if (active.account?.id !== accountId || active.account?.dir !== accountDir || active.account?.revision !== revision) return undefined
    const tail = trailingToolResults(options.messages, active.continuation)
    if (matchesParkedCalls(active.turn, tail, this.#bridge)) {
      const stream = this.continueParked(key, options, images, accountId, accountDir, revision)
      return stream ? { kind: 'continue', stream } : undefined
    }
    if (tail.length === 0) return { kind: 'handoff', resetFresh: false }
    return { kind: 'handoff', resetFresh: true, reason: '旧实例的工具调用无法匹配当前结果' }
  }

  async *#trackStream(stream: () => AsyncIterable<StreamChunk>): AsyncGenerator<StreamChunk> {
    this.#activeStreams += 1
    try { yield* stream() } finally { this.#activeStreams -= 1 }
  }

  async finishConversation(sessionId: string): Promise<void> {
    await this.#registry.finishConversation(sessionId)
    if (this.#options.reload?.swapping) await this.#options.reload.swapping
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
    this.#registry.retainLinkStream(link)
    try {
      throwIfAborted(signal)
      if (this.#disposed) throw new LlmError('Antigravity ACP adapter 已卸载', 'AGY_LINK_CLOSED')
      const session = await link.newSession({
        cwd: this.#cwd,
        mcpServers: [],
        _meta: { disableBuiltInTools: true },
      }, { signal })
      this.#lifecycle.observeSessionTier(session._meta, account)
      try {
        // 探针会话只为读模型清单：它的 currentValue 是 agent 自己的默认档位，
        // 不是用户的思考强度选择，绝不能写进 defaultEffort。
        const beforeShrink = this.#catalog.shrinkDetected
        this.#catalog.observeConfigOptions(session.configOptions, { authoritative: false })
        this.#catalog.observeAvailableModels(session)
        if (!beforeShrink && this.#catalog.shrinkDetected && this.#options.retireLink) {
          this.#options.log?.warn(
            'antigravity-acp: discoverModels 观测到常驻 ACP 进程模型目录收缩，已主动优雅退位旧进程以便下次冷启恢复完整目录',
          )
          void this.#options.retireLink(link).catch(() => undefined)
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
    const key = `${dshSessionId}::chat`
    const live = this.#coordinator.drop(key, options?.deletePersisted === true)
    this.#bridge.releaseScope(key)
    if (live) {
      void this.#lifecycle.closeSessionQuietly(live.link, live.sessionId)
    }
  }

  async *#continueWithResults(active: ActiveConversation, options: GenerateOptions, images: ImageContentOptions): AsyncGenerator<StreamChunk> {
    const tail = trailingToolResults(options.messages, active.continuation)
    const midTurnHostMessages = active.continuation.collectMidTurnHostMessages(options, tail.length)
    rotateContinuation(active, options)
    const key = options.sessionId ? `${options.sessionId}::chat` : undefined
    if (!key) throw new LlmError('热更新挂起会话缺少 DSH 会话键', 'AGY_UNEXPECTED')
    yield* this.#runContinuation(key, active, options, tail, midTurnHostMessages)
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

    let round: RoundAccount
    try {
      round = this.#resolveRoundAccount(options)
    } catch (error) {
      yield { type: 'finish', reason: { kind: 'error', failure: {
        code: (error as { code?: string } | undefined)?.code ?? 'AGY_UNEXPECTED',
        message: error instanceof Error ? error.message : String(error),
      } } }
      return
    }
    if (this.#options.reload?.swapping) await this.#options.reload.swapping
    yield* this.#trackStream(() => this.#streamWithRetiredHandoff(options, round))
  }

  async *#streamWithConversationLock(options: GenerateOptions, round: RoundAccount, retiredStream?: AsyncIterable<StreamChunk>): AsyncGenerator<StreamChunk> {
    if (options.signal?.aborted) {
      yield { type: 'finish', reason: { kind: 'aborted', failure: { code: AGY_TURN_ERROR.ABORTED, message: 'Antigravity ACP 请求已取消' } } }
      return
    }
    if (this.#options.hasAccountProviders?.() && options.purpose !== undefined
      && (options.provider === AGY_PROVIDER_ID || options.provider.startsWith('agy-'))) {
      yield { type: 'finish', reason: { kind: 'error', failure: {
        code: 'AGY_AMBIGUOUS_ACCOUNT_ROUTE',
        message: 'Antigravity 内部辅助请求必须显式指定一个已登录账号，不能依赖可能并发切换的当前账号。',
      } } }
      return
    }
    const lockKey = reusableSessionKey(options) ?? `ephemeral:${randomUUID()}`
    const releaseLock = await this.#registry.acquireConversationLock(lockKey, options.signal)
    this.#clearIdleTimer()

    let handedOff = false
    try {
      for await (const chunk of retiredStream ?? this.#streamSerialized(lockKey, options, round)) {
        if (chunk.type === 'finish') handedOff = true
        yield chunk
      }
    } finally {
      if (!handedOff) {
        const active = this.#registry.getByKey(lockKey)
        if (active && !active.turn.terminated && !active.turn.promptSettled) {
          active.turn.abort('消费者提前关闭流，取消未完成回合')
        }
      }
      this.#scheduleIdleTimer()
      releaseLock()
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
    this.#registry.dispose()
    this.#usageMemory.clear()
    this.#coordinator.clearMemory()
    await this.#bridge.close()
  }

  #resolveRoundAccount(options: GenerateOptions): RoundAccount {
    const requested = readRequestedAccount(options)
    if (!requested) return { account: this.#options.resolveAccount?.() ?? { id: 'primary' } }
    const account = resolveRequestedAccount(requested)
    assertRequestedAccountReady(account)
    return { account, explicit: account }
  }

  /* ── 核心回合编排 ────────────────────────────────────────────────── */

  async *#streamSerialized(lockKey: string, options: GenerateOptions, round: RoundAccount): AsyncGenerator<StreamChunk> {
    if (this.#disposed) throw new LlmError('Antigravity ACP adapter 已卸载', 'AGY_LINK_CLOSED')

    const existing = this.#registry.getByKey(lockKey)
    if (existing && !existing.turn.terminated && !existing.turn.promptSettled) {
      const tail = trailingToolResults(options.messages, existing.continuation)
      const sameAccount = existing.account?.id === round.account.id
        && existing.account?.dir === round.account.dir
        && existing.account?.revision === round.account.revision
      if (sameAccount && matchesParkedCalls(existing.turn, tail, this.#bridge) && existing.continuation.accepts(options, tail.length)) {
        // 必须在 rotateContinuation 刷新 #knownIds 前提取步间新增的宿主消息，避免被静默吞掉（Issue #10）。
        const midTurnHostMessages = existing.continuation.collectMidTurnHostMessages(options, tail.length)
        rotateContinuation(existing, options)
        yield* this.#runContinuation(lockKey, existing, options, tail, midTurnHostMessages)
        return
      }
      existing.turn.abort('输入已偏离当前工具续轮，放弃旧回合')
      this.#registry.cleanupActive(lockKey, existing)
    }

    yield* this.#runNewRound(lockKey, options, round)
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
    const ownedProviders: string | readonly string[] = requestedRoute && requestedRoute !== options.provider
      ? [options.provider, requestedRoute]
      : options.provider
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
      const pendingCancel = existingLive ? this.#registry.getPendingCancel(existingLive.sessionId) : undefined
      if (pendingCancel) {
        await withAbort(pendingCancel.promise, options.signal, 'Antigravity ACP 请求在等待上轮取消确认时被取消')
      }
    }

    let live: LiveSession | undefined
    let reused = false
    let configChanged = false
    let deltaStartIndex: number | undefined

    if (forceFresh && chatKey !== undefined) {
      this.#coordinator.drop(chatKey, true)
    } else if (chatKey !== undefined) {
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
              this.#catalog.observeConfigOptions(updated, { authoritative: false, modelId: options.model })
            }
            this.#lifecycle.clearModelRecoveryCooldown(options.model, account)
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
                && await this.#lifecycle.tryRetireLinkForMissingModel(liveRef.link, options.model, account)
              ) {
                this.#options.log?.warn(
                  `antigravity-acp: 复用会话切换模型 ${options.model} 命中 Unknown model ID，已优雅退位旧进程并在新进程通过 session/resume 接续`,
                )
                this.#coordinator.persist(liveRef)
                this.#coordinator.drop(chatKey, false)
                this.#bridge.invalidateScope(bridgeOwner, '上游模型缺失，退位旧链路并恢复会话')
                live = await this.#lifecycle.resume(chatKey, bridgeOwner, entry, options, settings.promptTimeoutMs, account, true, round.explicit, 1, liveRef.link)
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
          if (tools.length > 0) this.#bridge.activateRound(tools, bridgeOwner)
          else this.#bridge.resetPending('已切换 ACP 回合', bridgeOwner)
        }
      } else if (decision.kind === 'resume') {
        live = await this.#lifecycle.resume(chatKey, bridgeOwner, decision.entry, options, settings.promptTimeoutMs, account, decision.needsConfigUpdate, round.explicit)
        reused = true
        configChanged = decision.needsConfigUpdate
        deltaStartIndex = decision.deltaStartIndex
      } else if (decision.kind === 'fork') {
        live = await this.#lifecycle.fork(chatKey, bridgeOwner, decision.parentEntry, options, settings.promptTimeoutMs, account, decision.needsConfigUpdate, round.explicit)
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
      const prepared = await this.#lifecycle.openNew(bridgeOwner, options, account, round.explicit)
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
        })
      }
    }

    const active = this.#createActiveTurn({ lockKey, chatKey, bridgeOwner, link, sessionId, live, options, settings, account, reused, configChanged })
    const { turn, continuation } = active
    yield* this.#runActiveTurn({ lockKey, active, live, options, settings, account, reused, configChanged, deltaStartIndex, systemViaMeta })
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
    continuation?: ContinuationState
  }): ActiveConversation {
    const { lockKey, chatKey, bridgeOwner, link, sessionId, live, options, settings, account, reused, configChanged, recoveryReplyOnly, reusePrefixBaseline } = input
    this.#registry.retainLinkStream(link)
    const continuation = input.continuation ?? new ContinuationState(options)
    const turn = new PromptTurn(sessionId, {
      link,
      bridge: this.#bridge,
      bridgeOwner,
      promptTimeoutMs: purposeTimeoutMs(options.purpose, settings.promptTimeoutMs ?? 1_800_000),
      parkSettleMs: settings.bridgeParkSettleMs ?? 50,
      oneShot: chatKey === undefined,
      recoveryReplyOnly: recoveryReplyOnly === true,
      allowedBrainRoots: allowedBrainRootsForAccount(account),
      usage: {
        // 复用/恢复且未切换模型或思考档位时延续前缀缓存基线；切换模型/档位会令上游前缀缓存失效，当轮按冷启动估算。
        initialContextTokens: ((reused || reusePrefixBaseline) && !configChanged)
          ? (this.#usageMemory.getContextTokens(sessionId) || live?.lastContextTokens || 0)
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
          if (own?.cancelled) this.#coordinator.persist(own)
        } else if (settledTurn.terminated && (link.closed || !this.isLinkBusy(link))) {
          void this.#recycleLinkQuietly(link)
        }
        this.#registry.notifyIdleIfUnused(link)
      },
      onTerminate: (reason, info) => {
        if (isModelNotFoundErrorText(reason)) {
          const marked = this.#coordinator.markLinkConfigDirty(link)
          if (marked > 0) {
            this.#options.log?.warn(`antigravity-acp: 检测到上游模型缺失错误，已标记同链路 ${marked} 个会话下次复用前强制校准模型`)
          }
          void this.#lifecycle.tryRetireLinkForMissingModel(link, options.model, account).catch(() => undefined)
        }
        const active = this.#registry.getBySession(sessionId)
        const cancelled = info?.aborted === true && turn.promptStarted
        if (cancelled) {
          this.#coordinator.markCancelled(sessionId, turn.promptSettled)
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
                if (!link.closed && this.#registry.hasOtherActiveTurnsOnLink(link, sessionId)) {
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
          this.#coordinator.drop(chatKey, info?.resourceNotFound === true, { allowFreshRetry: true })
        }
        if (active) this.#registry.cleanupActive(lockKey, active)
        // 方案 A 故障隔离：若共享链路仍存活且有其它并发对话运行中，只关闭故障会话，不误杀其它会话。
        if (!link.closed && this.#registry.hasOtherActiveTurnsOnLink(link, sessionId)) {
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
        this.#options.log?.warn(`antigravity-acp: 工具参数预检 tool=${info.tool} missing=[${info.missing.join(',')}] unknown=${info.unknownCount}`)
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
    const active: ActiveConversation = { turn, link, continuation, routeModel: options.model,
      account: { id: account?.id ?? 'primary', ...(account?.dir ? { dir: account.dir } : {}), revision: account?.revision ?? 0 },
      unsubBridge }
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
    configChanged: boolean
    deltaStartIndex?: number
    systemViaMeta: boolean
  }): AsyncGenerator<StreamChunk> {
    const { lockKey, active, live, options, account, reused, configChanged, deltaStartIndex, systemViaMeta } = input
    const { turn, continuation, link } = active
    const sessionId = turn.sessionId
    const chatKey = reusableSessionKey(options)
    const bridgeOwner = turn.bridgeOwner
    const tools = options.tools ?? []
    let promptContent: PromptContent
    try {
      const imageOpts = this.#imageOptions(options.signal)
      if (reused && live) {
        const delta = incrementalMessages(options.messages, deltaStartIndex ?? live.sentCount, { skipToolResults: live.cancelled === true })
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
      this.#registry.cleanupActive(lockKey, active)
      this.#registry.releaseLinkStream(link)
      void this.#lifecycle.closeSessionQuietly(link, sessionId)
      if (chatKey !== undefined && live) this.#coordinator.drop(chatKey, !reused)
      throw error
    }

    try {
      if (live) await withAbort(this.#coordinator.markInFlightBeforePrompt(live), options.signal)
      if (this.#disposed) {
        turn.abort('adapter 已卸载')
        throw new LlmError('Antigravity ACP adapter 已卸载', 'AGY_LINK_CLOSED')
      }

      this.#options.log?.info(
        `antigravity-acp: 回合开始 model=${options.model} purpose=${options.purpose ?? 'chat'} session=${sessionId} tools=${tools.length}`
        + `${reused ? ' reused=true' : ''}`,
      )

      turn.startPrompt(promptContent, options.signal)
      yield* this.#streamTurnOutcome({
        turn,
        continuation,
        live,
        options,
        reused,
        onFailed: () => {
          this.#bridge.invalidateScope(bridgeOwner, '回合失败，清理失效 ACP 会话')
          void this.#lifecycle.closeSessionQuietly(link, sessionId)
        },
      })
    } finally {
      if (turn.promptSettled || turn.terminated) {
        this.#registry.cleanupActive(lockKey, active)
        if (chatKey === undefined) {
          this.#bridge.releaseScope(bridgeOwner)
          void this.#lifecycle.closeSessionQuietly(link, sessionId).finally(() => {
            this.#options.onEphemeralSessionClosed?.(sessionId, account)
          })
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
  ): AsyncGenerator<StreamChunk> {
    const { turn, link } = active
    this.#registry.retainLinkStream(link)
    let failed = false
    try {
      this.#bridge.publishTools(options.tools ?? [], turn.bridgeOwner)
      const imageOpts = this.#imageOptions(options.signal)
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
      yield* this.#streamTurnOutcome({
        turn,
        continuation: active.continuation,
        live,
        options,
        reused: true,
        onFailed: () => {
          this.#bridge.invalidateScope(turn.bridgeOwner, '工具续轮失败，清理失效 ACP 会话')
          void this.#lifecycle.closeSessionQuietly(link, turn.sessionId)
        },
      })
    } catch (error) {
      failed = true
      if (!turn.terminated && !turn.promptSettled) {
        turn.abort('工具续轮失败，终止当前回合')
      }
      throw error
    } finally {
      if (failed || turn.promptSettled || turn.terminated) {
        this.#registry.cleanupActive(lockKey, active)
      }
      this.#registry.releaseLinkStream(link)
    }
  }

  async *#streamTurnOutcome(input: {
    turn: PromptTurn
    continuation: ContinuationState
    live: LiveSession | undefined
    options: GenerateOptions
    reused: boolean
    onFailed: () => void
    afterTools?: boolean
  }): AsyncGenerator<StreamChunk> {
    const { turn, continuation, live, options, reused } = input
    const afterTools = currentRequestHasToolActivity(options.messages)
    const emitted: ContentBlock[] = []
    const active = this.#registry.getByKey(reusableSessionKey(options) ?? '')
    const account = active?.account
    const onFailed = (): void => {
      this.#bridge.invalidateScope(turn.bridgeOwner, '回合失败，清理失效 ACP 会话')
      void this.#lifecycle.closeSessionQuietly(turn.link, turn.sessionId)
      if (live) this.#coordinator.advance(live, options, [], turn.promptSettled, 'failed', { allowFreshRetry: true })
    }
    for await (const chunk of drainTurn(turn)) {
      if (chunk.type === 'finish' && chunk.reason.kind === 'error' && turn.retryableUpstreamFailure
        && !turn.hasEmittedChunks && turn.promptSettled && !this.#disposed && !options.signal?.aborted) {
        if (live) this.#coordinator.advance(live, options, [], true, 'cancelled', { allowFreshRetry: true })
        yield* this.#runTransientRetryOnSession({ turn, live, options, reused, afterTools, account })
        return
      }
      if (chunk.type === 'block-end') {
        continuation.emitted(chunk.block)
        emitted.push(structuredClone(chunk.block))
      }
      if (chunk.type === 'finish' && live) {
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
        if (outcome === 'failed') onFailed()
      }
      yield chunk
    }
  }

  async *#runTransientRetryOnSession(input: {
    turn: PromptTurn
    live: LiveSession | undefined
    options: GenerateOptions
    reused: boolean
    afterTools: boolean
    account?: AdapterAccountRef
  }): AsyncGenerator<StreamChunk> {
    const { turn, live, options, afterTools, account } = input
    const link = turn.link
    const lockKey = reusableSessionKey(options) ?? `retry:${turn.sessionId}`
    let terminal: Extract<StreamChunk, { type: 'finish' }> | undefined
    for (const delay of [0, 2_000, 8_000]) {
      try { await withAbort(new Promise<void>(resolve => { const timer = setTimeout(resolve, delay); timer.unref?.() }), options.signal) }
      catch {
        yield { type: 'finish', reason: { kind: 'aborted', failure: { code: AGY_TURN_ERROR.ABORTED, message: 'Antigravity ACP 自动重试已取消' } } }
        return
      }
      if (this.#disposed || link.closed) break
      const settings = this.#options.readSettings()
      const active = this.#createActiveTurn({ lockKey, chatKey: reusableSessionKey(options), bridgeOwner: turn.bridgeOwner,
        link, sessionId: turn.sessionId, live, options, settings, account,
        reused: true, configChanged: false, reusePrefixBaseline: true })
      const content = buildTransientRetryPrompt(afterTools)
      const retryEmitted: ContentBlock[] = []
      let retryAgain = false
      try {
        active.turn.startPrompt(content, options.signal)
        for await (const chunk of drainTurn(active.turn)) {
          if (chunk.type === 'block-end') {
            active.continuation.emitted(chunk.block)
            retryEmitted.push(structuredClone(chunk.block))
          }
          if (chunk.type === 'finish') {
            const retryable = chunk.reason.kind === 'error' && active.turn.retryableUpstreamFailure
              && !active.turn.hasEmittedChunks && active.turn.promptSettled && delay !== 8_000
            if (retryable) {
              retryAgain = true
              if (live) this.#coordinator.advance(live, options, retryEmitted, true, 'cancelled')
              break
            }
            terminal = chunk
            if (live) {
              const outcome = classifyTurnOutcome(chunk.reason.kind, active.turn.promptSettled, { reused: true, consecutiveErrors: live.consecutiveErrors })
              if (chunk.reason.kind === 'error' && outcome === 'cancelled') live.consecutiveErrors = (live.consecutiveErrors ?? 0) + 1
              this.#coordinator.advance(live, options, retryEmitted, active.turn.promptSettled, outcome, { allowFreshRetry: true })
            }
          }
          yield chunk
        }
      } finally {
        if (active.turn.promptSettled || active.turn.terminated || retryAgain) {
          this.#registry.cleanupActive(lockKey, active)
          this.#registry.releaseLinkStream(link)
        }
      }
      if (!retryAgain) return
    }
    if (terminal) return
    this.#bridge.invalidateScope(turn.bridgeOwner, '重试前链路已关闭')
    void this.#lifecycle.closeSessionQuietly(link, turn.sessionId)
    if (live) this.#coordinator.advance(live, options, [], true, 'failed', { allowFreshRetry: true })
    yield { type: 'finish', reason: { kind: 'error', failure: { code: AGY_TURN_ERROR.UPSTREAM_ERROR_NOTICE, message: 'Antigravity ACP 重试前链路已关闭，请重试' } } }
  }

  /* ── 入站事件按 sessionId 路由 ───────────────────────────────────── */

  #dispatchUpdate(notification: SessionNotification): void {
    const active = this.#registry.getBySession(notification.sessionId)
    if (active) {
      active.turn.handleSessionUpdate(notification)
      return
    }
    if (notification.update.sessionUpdate === 'config_option_update') {
      this.#catalog.observeConfigOptions(notification.update.configOptions, { authoritative: false })
    }
  }

  #handleOtelUsage(sample: OtelUsageSample): void {
    const active = this.#registry.getBySession(sample.sessionId)
    if (active && active.turn.noteOtelUsage(sample)) return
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
    this.#currentLink = link
    const imageSupported = link.initializeResponse?.agentCapabilities?.promptCapabilities?.image === true
    this.#catalog.setImageSupported(imageSupported)
  }

  #imageOptions(signal?: AbortSignal) {
    return {
      readImage: this.#options.readImage,
      supported: this.#catalog.imageSupported === true && (this.#options.canReadImages?.() ?? false),
      signal,
    }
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

  #scheduleIdleTimer(): void {
    this.#clearIdleTimer()
    if (this.#disposed || this.busy || !this.#currentLink || this.#currentLink.closed) return
    const idleMs = this.#options.readSettings().idleRecycleMs ?? 0
    if (idleMs <= 0) return
    const link = this.#currentLink
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = undefined
      if (this.#disposed || this.busy || this.#currentLink !== link) return
      this.#coordinator.evictForLink(link)
      void this.#recycleLinkQuietly(link)
    }, idleMs)
    this.#idleTimer.unref?.()
  }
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
