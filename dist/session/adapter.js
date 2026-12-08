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
import { randomUUID } from 'node:crypto';
import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm';
import { AGY_LINK_ERROR, AgentLinkError, isResourceNotFoundError } from '../protocol/agent-link.js';
import { McpToolBridge } from '../bridge/mcp-bridge.js';
import { PROVIDER_ID } from '../shared/rpc-contract.js';
import { throwIfAborted, withAbort } from '../runtime/abort.js';
import { AGY_ROUTING_ERROR, applySessionSelection, enforceDefaultAgentMode, selectionNeedsUpdate } from './model-router.js';
import { assertRequestedAccountReady, readRequestedAccount, readRequestedRoute, resolveRequestedAccount } from './request-account.js';
import { SessionCoordinator } from './session-coordinator.js';
import { ContinuationState, incrementalMessages, messageSourceKind, reusableSessionKey, rotateContinuation, routeBaseFingerprint, routeFingerprint, routeSystemFingerprint, shouldSkipToolResultsForRecord, systemMessagesDigest, } from './session-reuse.js';
import { buildDeltaPrompt, buildFullPrompt, buildMidTurnHostContent, buildToolResultContent, buildTransientRetryPrompt, hasPriorConversation, hasPriorProviderConversation, lastAssistantFromOtherProvider, } from './transcript.js';
import { AGY_TURN_ERROR, AGY_TURN_UNEXPECTED, isModelNotFoundErrorText, PromptTurn } from './turn-runner.js';
export const AGY_PROVIDER_ID = PROVIDER_ID;
export const AGY_ADAPTER_ERROR = {
    SESSION_UNRECOVERABLE: 'AGY_SESSION_UNRECOVERABLE',
};
/** 上游瞬态伪正文错误（如 HTTP 404 Requested entity was not found / 5xx）的默认自动重试退避序列。 */
const DEFAULT_TRANSIENT_RETRY_DELAYS_MS = [350, 1000];
export class AntigravityAcpAdapter extends LlmAdapter {
    #bridge;
    #catalog;
    #coordinator;
    #options;
    #cwd;
    #handlers;
    /** 按 ACP sessionId 索引当前活跃回合（支持多对话并发路由）。 */
    #turnsBySession = new Map();
    /** 按 DSH 对话 key 索引当前活跃回合（供工具续轮查找）。 */
    #turnsByKey = new Map();
    /** 按对话 key 串行化同一对话的请求，不同对话完全并发。 */
    #locks = new Map();
    /** 按 ACP sessionId 跟踪等待取消确认的回合，阻止下一轮抢在 agent 确认前发新 prompt。 */
    #pendingCancels = new Map();
    /** 按链路统计正在运行的流数量，精确告知 AcpRuntimeManager 某条链路是否繁忙。 */
    #streamsByLink = new Map();
    /** 已交由本 adapter 观测的共享链路集合（空闲回收按集合处理，避免多账号链路泄漏）。 */
    #links = new Set();
    #discoverInflight;
    #idleTimer;
    #activeStreams = 0;
    #disposed = false;
    constructor(options) {
        super();
        this.#options = options;
        this.#catalog = options.catalog;
        this.#cwd = options.cwd ?? process.cwd();
        this.#bridge = new McpToolBridge({
            onToolsListed: (diag) => {
                if (diag.compacted || diag.routedTools > 0) {
                    this.#options.log?.info(`antigravity-acp: MCP tools/list total=${diag.totalTools} exposed=${diag.exposedTools}`
                        + ` routed=${diag.routedTools} bytes=${diag.rawBytes}→${diag.exposedBytes}B`
                        + ` estAgy=${diag.estimatedAgyBytes}B (~${diag.estimatedAgyTokens} tok)`);
                }
            },
            onError: (context, error) => {
                this.#options.log?.warn(`antigravity-acp: MCP 桥 ${context}`, error);
            },
        });
        this.#coordinator = new SessionCoordinator(this.#cwd, options.sessionStore);
        this.#handlers = {
            onSessionUpdate: (notification) => this.#dispatchUpdate(notification),
            onRequestPermission: (request) => this.#dispatchPermission(request),
            onUnexpectedAgentRequest: (_method, request) => this.#dispatchUnexpected(request),
        };
    }
    get busy() { return this.#activeStreams > 0 || this.#turnsBySession.size > 0 || this.#pendingCancels.size > 0; }
    /** 指定 `AgentLink` 上是否仍有活跃流、挂起工具续轮或未确认取消。 */
    isLinkBusy(link) {
        if ((this.#streamsByLink.get(link) ?? 0) > 0)
            return true;
        for (const active of this.#turnsBySession.values()) {
            if (active.link === link)
                return true;
        }
        for (const pending of this.#pendingCancels.values()) {
            if (pending.link === link)
                return true;
        }
        return false;
    }
    providerInfo(provider) {
        return { id: provider, name: 'Antigravity (ACP)' };
    }
    async listModels(provider) {
        // 账号插件已把每个 Google 账号作为独立 provider 列出时，本桥不再重复列同一批模型。
        if (this.#options.hasAccountProviders?.() === true)
            return [];
        const models = await this.#catalog.listVisibleModels(provider);
        // agy 内置 Orchestrator 条目只是 CLI 的编排入口，不是可选模型；仍可被 resolveModel 解析。
        return models.filter((model) => !isOrchestratorModelId(model.id));
    }
    async resolveModel(provider, model) {
        return this.#catalog.resolveModel(provider, model);
    }
    async prepareCall(provider, model, signal) {
        if ((this.#options.canReadImages?.() ?? false) && this.#catalog.imageSupported === undefined) {
            const link = await this.#options.getLink(this.#handlers, signal);
            this.#observeLink(link);
            this.#notifyIdleIfUnused(link);
            this.#scheduleIdleTimer();
        }
        const resolved = await this.resolveModel(provider, model);
        return {
            model: resolved,
            stream: (options) => this.stream(options),
        };
    }
    /** 热更新 `idleRecycleMs` 时重排空闲回收计时器。 */
    refreshIdleTimer() {
        this.#scheduleIdleTimer();
    }
    /** 显式拉取 ACP 模型目录（不发任何聊天 prompt）。 */
    async discoverModels(signal) {
        if (this.#disposed)
            throw new LlmError('Antigravity ACP adapter 已卸载', 'AGY_LINK_CLOSED');
        throwIfAborted(signal);
        const account = this.#options.resolveAccount?.();
        const accountKey = `${account?.id ?? ''}:${account?.revision ?? 0}`;
        let inflight = this.#discoverInflight?.accountKey === accountKey ? this.#discoverInflight : undefined;
        if (!inflight) {
            const abort = new AbortController();
            let entry;
            const promise = this.#runDiscoverModels(account, abort.signal).finally(() => {
                if (this.#discoverInflight === entry)
                    this.#discoverInflight = undefined;
            });
            // 防止所有调用方提前取消后底层 promise 产生 unhandledRejection。
            void promise.catch(() => undefined);
            entry = { accountKey, abort, promise, waiters: 0 };
            this.#discoverInflight = entry;
            inflight = entry;
        }
        inflight.waiters += 1;
        try {
            return await withAbort(inflight.promise, signal, '拉取 ACP 模型目录已取消');
        }
        finally {
            inflight.waiters -= 1;
            if (inflight.waiters === 0 && signal?.aborted) {
                inflight.abort.abort(signal.reason ?? new Error('所有等待方已取消'));
            }
        }
    }
    async #runDiscoverModels(account, signal) {
        if (this.#disposed)
            throw new LlmError('Antigravity ACP adapter 已卸载', 'AGY_LINK_CLOSED');
        this.#clearIdleTimer();
        const link = await this.#options.getLink(this.#handlers, signal);
        this.#observeLink(link);
        this.#retainLinkStream(link);
        try {
            throwIfAborted(signal);
            if (this.#disposed)
                throw new LlmError('Antigravity ACP adapter 已卸载', 'AGY_LINK_CLOSED');
            const session = await link.newSession({
                cwd: this.#cwd,
                mcpServers: [],
                _meta: { disableBuiltInTools: true },
            }, { signal });
            this.#observeSessionTier(session._meta, account);
            try {
                // 探针会话只为读模型清单：它的 currentValue 是 agent 自己的默认档位，
                // 不是用户的思考强度选择，绝不能写进 defaultEffort。
                this.#catalog.observeConfigOptions(session.configOptions, { authoritative: false });
                this.#catalog.observeAvailableModels(session);
                return await this.#catalog.listVisibleModels(AGY_PROVIDER_ID);
            }
            finally {
                void this.#closeSessionQuietly(link, session.sessionId);
            }
        }
        finally {
            this.#releaseLinkStream(link);
            this.#scheduleIdleTimer();
        }
    }
    /**
     * 宿主卸载内存活会话（如 `session/disposed`：进程关闭/重启或 live → cold 切换）时调用。
     *
     * 默认仅清理内存句柄、MCP 作用域并关闭 ACP 进程侧活跃会话，保留磁盘持久化映射以便
     * 重新打开或重启后通过 `session/resume` 接回；仅当显式传入 `deletePersisted: true` 时才删磁盘映射。
     */
    releaseConversation(dshSessionId, options) {
        const key = `${dshSessionId}::chat`;
        const live = this.#coordinator.drop(key, options?.deletePersisted === true);
        this.#bridge.releaseScope(key);
        if (live) {
            void this.#closeSessionQuietly(live.link, live.sessionId);
        }
    }
    async *stream(options) {
        const unsupported = [];
        if (options.temperature !== undefined)
            unsupported.push('temperature');
        if (options.stop !== undefined)
            unsupported.push('stop');
        if (unsupported.length > 0) {
            this.#options.log?.warn(`antigravity-acp: 忽略不支持的请求项 ${unsupported.join('、')}（ACP v1 无对应通道）`);
        }
        if (options.signal?.aborted) {
            yield {
                type: 'finish',
                reason: { kind: 'aborted', failure: { code: AGY_TURN_ERROR.ABORTED, message: 'Antigravity ACP 请求在发起前已取消' } },
            };
            return;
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
        let round;
        try {
            round = this.#resolveRoundAccount(options);
        }
        catch (error) {
            if (options.signal?.aborted)
                throw error;
            yield {
                type: 'finish',
                reason: { kind: 'error', failure: {
                        code: error?.code ?? AGY_TURN_UNEXPECTED,
                        message: error instanceof Error ? error.message : String(error),
                    } },
            };
            return;
        }
        const lockKey = reusableSessionKey(options) ?? `ephemeral:${randomUUID()}`;
        const releaseLock = await this.#acquireConversationLock(lockKey, options.signal);
        this.#activeStreams += 1;
        this.#clearIdleTimer();
        let handedOff = false;
        try {
            for await (const chunk of this.#streamSerialized(lockKey, options, round)) {
                if (chunk.type === 'finish')
                    handedOff = true;
                yield chunk;
            }
        }
        finally {
            if (!handedOff) {
                const active = this.#turnsByKey.get(lockKey);
                if (active && !active.turn.terminated && !active.turn.promptSettled) {
                    active.turn.abort('消费者提前关闭流，取消未完成回合');
                }
            }
            this.#activeStreams -= 1;
            this.#scheduleIdleTimer();
            releaseLock();
        }
    }
    async dispose() {
        if (this.#disposed)
            return;
        this.#disposed = true;
        this.#clearIdleTimer();
        if (this.#discoverInflight) {
            this.#discoverInflight.abort.abort(new Error('adapter 已卸载'));
            this.#discoverInflight = undefined;
        }
        for (const pending of this.#pendingCancels.values()) {
            if (pending.timer)
                clearTimeout(pending.timer);
        }
        this.#pendingCancels.clear();
        for (const active of [...this.#turnsBySession.values()]) {
            active.turn.abort('adapter 已卸载');
            active.unsubBridge();
        }
        this.#turnsBySession.clear();
        this.#turnsByKey.clear();
        this.#streamsByLink.clear();
        this.#links.clear();
        this.#coordinator.clearMemory();
        await this.#bridge.close();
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
    #resolveRoundAccount(options) {
        const requested = readRequestedAccount(options);
        if (!requested) {
            return { account: this.#options.resolveAccount?.() ?? { id: 'primary' } };
        }
        const account = resolveRequestedAccount(requested);
        assertRequestedAccountReady(account);
        return { account, explicit: account };
    }
    /* ── 核心回合编排 ────────────────────────────────────────────────── */
    async *#streamSerialized(lockKey, options, round) {
        if (this.#disposed)
            throw new LlmError('Antigravity ACP adapter 已卸载', 'AGY_LINK_CLOSED');
        // 1. 检查是否是正在等待工具回喂的续轮（跨账号切换时即便模型名相同也不得沿用旧账号的挂起回合）
        const existing = this.#turnsByKey.get(lockKey);
        if (existing && !existing.turn.terminated && !existing.turn.promptSettled) {
            const tail = trailingToolResults(options.messages, existing.continuation);
            const sameAccount = existing.accountId === round.account?.id;
            if (sameAccount && matchesParkedCalls(existing.turn, tail, this.#bridge) && existing.continuation.accepts(options, tail.length)) {
                // 必须在 rotateContinuation 刷新 #knownIds 前提取步间新增的宿主消息，避免被静默吞掉（Issue #10）。
                const midTurnHostMessages = existing.continuation.collectMidTurnHostMessages(options, tail.length);
                rotateContinuation(existing, options);
                yield* this.#runContinuation(lockKey, existing, options, round, tail, midTurnHostMessages);
                return;
            }
            // 不能续接：终止旧回合再开新轮
            existing.turn.abort('输入已偏离当前工具续轮，放弃旧回合');
            this.#cleanupActive(lockKey, existing);
        }
        // 2. 走新回合（可能复用内存会话 / 跨进程 resume / 新开会话）
        yield* this.#runNewRound(lockKey, options, round);
    }
    async *#runNewRound(lockKey, options, round) {
        const settings = this.#options.readSettings();
        const account = round.account;
        // 取链路时带上本轮账号：有请求级账号时它单独一条进程，否则就是活动账号那条。
        const getLink = (handlers, signal) => this.#options.getLink(handlers, signal, round.explicit);
        const chatKey = reusableSessionKey(options);
        const bridgeOwner = chatKey ?? lockKey;
        const tools = options.tools ?? [];
        const requestedRoute = readRequestedRoute(options);
        const ownedProviders = requestedRoute && requestedRoute !== options.provider
            ? [options.provider, requestedRoute]
            : options.provider;
        const priorHistory = options.purpose === undefined && hasPriorConversation(options.messages);
        const priorProviderHistory = options.purpose === undefined && hasPriorProviderConversation(options.messages, ownedProviders);
        const isSeededSession = options.purpose === undefined && options.sessionId !== undefined
            ? this.#options.isSeededSession?.(String(options.sessionId)) === true
            : false;
        const parentSessionId = isSeededSession && options.sessionId !== undefined
            ? this.#options.resolveParentSessionId?.(String(options.sessionId))
            : undefined;
        const parentKey = parentSessionId
            ? reusableSessionKey({ sessionId: parentSessionId, purpose: undefined })
            : undefined;
        // 若该对话上一轮刚取消且 agent 尚未确认停止，先等宽限期收尾，
        // 绝不抢在确认前向同一 sessionId 发新 prompt（实测 agent 会直接拒成 wait for it to finish）。
        if (chatKey !== undefined) {
            const existingLive = this.#coordinator.getLive(chatKey);
            const pendingCancel = existingLive ? this.#pendingCancels.get(existingLive.sessionId) : undefined;
            if (pendingCancel) {
                await withAbort(pendingCancel.promise, options.signal, 'Antigravity ACP 请求在等待上轮取消确认时被取消');
            }
        }
        let live;
        let reused = false;
        let deltaStartIndex;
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
            });
            if (decision.kind === 'unrecoverable') {
                throw new LlmError(`无法接上原 ACP 会话（${decision.reason}）。请新开一个会话后再试。`, AGY_ADAPTER_ERROR.SESSION_UNRECOVERABLE);
            }
            if (decision.kind === 'reuse') {
                live = decision.live;
                reused = true;
                deltaStartIndex = decision.deltaStartIndex;
                const forceConfigSync = live.configDirty === true;
                if (forceConfigSync || decision.needsConfigUpdate || selectionNeedsUpdate(live.configOptions, options.model, options.reasoningEffort)) {
                    const liveRef = live;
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
                                liveRef.configOptions = opts;
                            },
                        });
                        if (updated) {
                            liveRef.configOptions = updated;
                            // 单次会话的模型/档位切换只同步该模型的选项表，不改写全局默认档位。
                            this.#catalog.observeConfigOptions(updated, { authoritative: false, modelId: options.model });
                        }
                        this.#coordinator.updateLiveRoute(liveRef, options, updated ?? liveRef.configOptions);
                        this.#options.log?.info(`antigravity-acp: ${forceConfigSync ? '强制校准' : '原位切换'}会话配置 session=${liveRef.sessionId} model=${options.model}`
                            + ` effort=${options.reasoningEffort?.toString() ?? 'default'}（免重放复用）`);
                    }
                    catch (error) {
                        if (isResourceNotFoundError(error)) {
                            this.#options.log?.warn(`antigravity-acp: 复用会话 session=${liveRef.sessionId} 在远端已不存在（-32002），已清理失效映射并重建会话`);
                            this.#coordinator.drop(chatKey, true, { allowFreshRetry: true });
                            this.#bridge.invalidateScope(bridgeOwner, '远端 ACP 会话已不存在（-32002）');
                            live = undefined;
                            reused = false;
                            deltaStartIndex = undefined;
                        }
                        else {
                            throw error;
                        }
                    }
                }
                if (live) {
                    if (tools.length > 0)
                        this.#bridge.activateRound(tools, bridgeOwner);
                    else
                        this.#bridge.resetPending('已切换 ACP 回合', bridgeOwner);
                }
            }
            else if (decision.kind === 'resume') {
                live = await this.#resumeSession(chatKey, bridgeOwner, decision.entry, options, settings, account, decision.needsConfigUpdate, round.explicit);
                reused = true;
                deltaStartIndex = decision.deltaStartIndex;
            }
            else if (decision.kind === 'fork') {
                live = await this.#forkSession(chatKey, bridgeOwner, decision.parentEntry, options, settings, account, decision.needsConfigUpdate, round.explicit);
                reused = live !== undefined;
                if (reused)
                    deltaStartIndex = decision.deltaStartIndex;
                else if (priorHistory) {
                    this.#options.log?.info('antigravity-acp: session/fork 不可用或未命中，将新建会话并重放当前历史');
                }
            }
            else if (priorHistory) {
                this.#options.log?.info(`antigravity-acp: ${decision.reason}（将新建会话并重放当前历史）`);
            }
        }
        let link;
        let sessionId;
        let systemViaMeta = false;
        if (live) {
            link = live.link;
            sessionId = live.sessionId;
            systemViaMeta = live.systemViaMeta;
        }
        else {
            const prepared = await this.#openNewSession(bridgeOwner, options, settings, round);
            link = prepared.link;
            sessionId = prepared.sessionId;
            systemViaMeta = prepared.systemViaMeta;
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
                });
            }
        }
        let promptContent;
        try {
            const imageOpts = this.#imageOptions(options.signal);
            if (reused && live) {
                const baseOffset = deltaStartIndex ?? live.sentCount;
                const skipToolResults = shouldSkipToolResultsForRecord(options.messages, baseOffset, live.cancelled);
                const delta = incrementalMessages(options.messages, baseOffset, { skipToolResults });
                promptContent = await buildDeltaPrompt(delta, imageOpts);
            }
            else {
                const systemBlock = systemViaMeta ? undefined : options.system;
                promptContent = await buildFullPrompt(systemBlock, options.messages, tools, {
                    ...imageOpts,
                    onBudget: (report) => {
                        this.#options.log?.warn(`antigravity-acp: 冷重放超出字节预算 ${report.originalBytes}B → ${report.finalBytes}B，`
                            + `省略工具结果 ${report.elidedToolResults} 条、较早消息 ${report.droppedMessages} 条`);
                    },
                });
            }
        }
        catch (error) {
            this.#bridge.invalidateScope(bridgeOwner, 'prompt 构造失败');
            void this.#closeSessionQuietly(link, sessionId);
            if (chatKey !== undefined && live)
                this.#coordinator.drop(chatKey, !reused);
            throw error;
        }
        const retryDelays = this.#transientRetryDelays();
        let currentLink = link;
        let currentSessionId = sessionId;
        let currentLive = live;
        let currentPrompt = promptContent;
        for (let freshAttempt = 0;; freshAttempt += 1) {
            this.#retainLinkStream(currentLink);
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
            });
            const { turn, continuation } = active;
            let retryWithFreshSession = false;
            let retryFailureMessage = '';
            let deferredFinish;
            try {
                if (currentLive)
                    await withAbort(this.#coordinator.markInFlightBeforePrompt(currentLive), options.signal);
                if (this.#disposed) {
                    turn.abort('adapter 已卸载');
                    throw new LlmError('Antigravity ACP adapter 已卸载', 'AGY_LINK_CLOSED');
                }
                this.#options.log?.info(`antigravity-acp: 回合开始 model=${options.model} purpose=${options.purpose ?? 'chat'} session=${currentSessionId} tools=${tools.length}`
                    + `${reused ? ' reused=true' : ''}${freshAttempt > 0 ? ` retry=${freshAttempt}` : ''}`);
                turn.startPrompt(currentPrompt, options.signal);
                const emitted = [];
                for await (const chunk of drainTurn(turn)) {
                    if (chunk.type === 'block-end') {
                        continuation.emitted(chunk.block);
                        emitted.push(structuredClone(chunk.block));
                    }
                    if (chunk.type === 'finish') {
                        const canRetry = this.#canAutoRetryTransient(turn, chunk, options.signal);
                        if (canRetry && reused && currentLive && !currentLink.closed && retryDelays.length > 0) {
                            // 复用会话：本步 delta 已由 agy 接收进轨迹，保留原 sessionId 与提示缓存，原地续发重试提示。
                            this.#coordinator.advance(currentLive, options, [], true, 'cancelled');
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
                            });
                            return;
                        }
                        if (canRetry && !reused && freshAttempt < retryDelays.length) {
                            // 全新会话（含 one-shot）：尚无缓存，直接关闭未生效会话并重建干净 session/new 重发原始 prompt。
                            retryWithFreshSession = true;
                            retryFailureMessage = chunk.reason.kind === 'error' ? chunk.reason.failure.message : '';
                            deferredFinish = chunk;
                            break;
                        }
                        if (currentLive) {
                            this.#commitTurnFinish(currentLive, options, emitted, turn, chunk, reused, bridgeOwner, '回合失败，清理失效 ACP 会话');
                        }
                    }
                    yield chunk;
                }
            }
            finally {
                if (turn.promptSettled || turn.terminated) {
                    this.#cleanupActive(lockKey, active);
                    if (chatKey === undefined) {
                        if (!retryWithFreshSession)
                            this.#bridge.releaseScope(bridgeOwner);
                        void this.#closeSessionQuietly(currentLink, currentSessionId).finally(() => {
                            this.#options.onEphemeralSessionClosed?.(currentSessionId, account);
                        });
                    }
                    else if (retryWithFreshSession) {
                        this.#coordinator.drop(chatKey, true, { allowFreshRetry: true });
                        void this.#closeSessionQuietly(currentLink, currentSessionId);
                    }
                }
                this.#releaseLinkStream(currentLink);
            }
            if (!retryWithFreshSession)
                return;
            const delayMs = retryDelays[freshAttempt] ?? 0;
            this.#options.log?.warn(`antigravity-acp: 检测到上游瞬态错误（${retryFailureMessage}），将在 ${delayMs}ms 后重建 ACP 会话自动重试`
                + `（第 ${freshAttempt + 1}/${retryDelays.length} 次） oldSession=${currentSessionId}`);
            try {
                await sleepWithAbort(delayMs, options.signal);
            }
            catch {
                yield {
                    type: 'finish',
                    reason: { kind: 'aborted', failure: { code: AGY_TURN_ERROR.ABORTED, message: 'Antigravity ACP 自动重试在等待期间被取消' } },
                };
                return;
            }
            if (this.#disposed) {
                if (deferredFinish)
                    yield deferredFinish;
                return;
            }
            const prepared = await this.#openNewSession(bridgeOwner, options, settings, round);
            currentLink = prepared.link;
            currentSessionId = prepared.sessionId;
            if (prepared.systemViaMeta !== systemViaMeta) {
                const imageOpts = this.#imageOptions(options.signal);
                const systemBlock = prepared.systemViaMeta ? undefined : options.system;
                currentPrompt = await buildFullPrompt(systemBlock, options.messages, tools, imageOpts);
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
                });
            }
            else {
                currentLive = undefined;
            }
        }
    }
    /**
     * [antigravity-acp team 2026-12-07 -06:00] 封装活跃 PromptTurn 构造与事件绑定，供首轮与瞬态自动重试共用。
     */
    #createActiveTurn(input) {
        const { lockKey, chatKey, bridgeOwner, link, sessionId, live, options, settings, account } = input;
        const continuation = new ContinuationState(options);
        const turn = new PromptTurn(sessionId, {
            link,
            bridge: this.#bridge,
            bridgeOwner,
            promptTimeoutMs: purposeTimeoutMs(options.purpose, settings.promptTimeoutMs ?? 1_800_000),
            parkSettleMs: settings.bridgeParkSettleMs ?? 50,
            oneShot: options.purpose !== undefined,
            // 回合中收到的 `config_option_update` 反映的是当前会话所选档位（可能被用户覆写或由后台任务触发），
            // 仅用于同步该会话内存快照与模型选项表，绝不覆盖其它对话共享的全局默认思考档位。
            onConfigOptions: (opts) => {
                if (live)
                    live.configOptions = opts;
                this.#catalog.observeConfigOptions(opts, { authoritative: false, modelId: options.model });
            },
            onUsageUpdate: (size) => {
                if (typeof size === 'number' && size > 0)
                    this.#catalog.noteContextWindow(options.model, size);
            },
            onPromptSettled: (settledTurn, response) => {
                this.#resolvePendingCancel(settledTurn);
                if (response) {
                    const own = this.#coordinator.findBySessionId(settledTurn.sessionId);
                    if (own?.cancelled)
                        this.#coordinator.persist(own);
                }
                else if (settledTurn.terminated && (link.closed || !this.isLinkBusy(link))) {
                    void this.#recycleLinkQuietly(link);
                }
                this.#notifyIdleIfUnused(link);
            },
            onTerminate: (reason, info) => {
                if (isModelNotFoundErrorText(reason)) {
                    const marked = this.#coordinator.markLinkConfigDirty(link);
                    if (marked > 0) {
                        this.#options.log?.warn(`antigravity-acp: 检测到上游模型缺失错误，已标记同链路 ${marked} 个会话下次复用前强制校准模型`);
                    }
                }
                const active = this.#turnsBySession.get(sessionId);
                const cancelled = info?.aborted === true && turn.promptStarted;
                if (cancelled) {
                    this.#coordinator.markCancelled(sessionId, turn.promptSettled);
                    this.#bridge.resetPending(reason, bridgeOwner);
                    if (active)
                        this.#cleanupActive(lockKey, active);
                    if (!turn.promptSettled) {
                        this.#trackPendingCancel(chatKey, sessionId, link, turn, Math.max(0, settings.cancelGraceMs ?? 30_000));
                    }
                    return;
                }
                if (info?.clean === true) {
                    this.#bridge.resetPending(reason, bridgeOwner);
                    if (active)
                        this.#cleanupActive(lockKey, active);
                    return;
                }
                this.#bridge.invalidateScope(bridgeOwner, reason);
                if (chatKey !== undefined) {
                    this.#coordinator.drop(chatKey, info?.resourceNotFound === true, { allowFreshRetry: true });
                }
                if (active)
                    this.#cleanupActive(lockKey, active);
                // 方案 A 故障隔离：若共享链路仍存活且有其它并发对话运行中，只关闭故障会话，不误杀其它会话。
                if (!link.closed && this.#hasOtherActiveTurnsOnLink(link, sessionId)) {
                    void this.#closeSessionQuietly(link, sessionId);
                }
                else {
                    void this.#recycleLinkQuietly(link);
                }
            },
            onBridgePermission: (tool) => {
                this.#options.log?.info(`antigravity-acp: 私有 MCP 桥放行 tool=${tool}（审批与执行由 DSH 负责）`);
            },
            onArgumentIssues: (info) => {
                this.#options.log?.warn(`antigravity-acp: 工具参数预检 tool=${info.tool} missing=[${info.missing.join(',')}] unknown=${info.unknownCount}`);
            },
            onPermissionDiagnostic: (diag) => {
                this.#options.log?.warn(`antigravity-acp: 权限请求诊断 ${JSON.stringify(diag)}`);
            },
            onNativeRefusal: (info) => {
                this.#options.log?.warn(`antigravity-acp: 拒绝原生能力请求 ${info.detail}（第 ${info.count} 次）`);
            },
            onNativeAutoApproved: (info) => {
                this.#options.log?.warn(`antigravity-acp: 检测到 agy 自动放行了非桥原生工具（autoReview=${JSON.stringify(info.autoReview)}）`
                    + ` tool=${info.toolName ?? 'unknown'} id=${info.toolCallId ?? 'unknown'} session=${sessionId}`);
            },
        });
        const unsubBridge = this.#bridge.onParked(bridgeOwner, (call) => turn.handleParkedCall(call));
        const active = {
            turn,
            link,
            continuation,
            routeModel: options.model,
            ...(account?.id === undefined ? {} : { accountId: account.id }),
            unsubBridge,
        };
        this.#turnsBySession.set(sessionId, active);
        this.#turnsByKey.set(lockKey, active);
        return active;
    }
    #transientRetryDelays() {
        return this.#options.transientRetryDelaysMs ?? DEFAULT_TRANSIENT_RETRY_DELAYS_MS;
    }
    #canAutoRetryTransient(turn, finishChunk, signal) {
        return finishChunk.reason.kind === 'error'
            && turn.retryableUpstreamFailure
            && !turn.hasEmittedChunks
            && turn.promptSettled
            && !this.#disposed
            && !signal?.aborted;
    }
    #commitTurnFinish(live, options, emitted, turn, chunk, reused, bridgeOwner, failReason) {
        const outcome = classifyTurnOutcome(chunk.reason.kind, turn.promptSettled, {
            reused,
            consecutiveErrors: live.consecutiveErrors,
        });
        if (chunk.reason.kind === 'error' && outcome === 'cancelled') {
            live.consecutiveErrors = (live.consecutiveErrors ?? 0) + 1;
        }
        this.#coordinator.advance(live, options, emitted, turn.promptSettled, outcome, {
            allowFreshRetry: chunk.reason.kind === 'error' && turn.promptSettled,
        });
        if (outcome === 'failed') {
            this.#bridge.invalidateScope(bridgeOwner, failReason);
            void this.#closeSessionQuietly(live.link, turn.sessionId);
        }
    }
    /**
     * [antigravity-acp team 2026-12-07 -06:00] 在原 ACP 会话上原地自动重试上游瞬态错误。
     *
     * 现象：复用会话的首步增量或工具续轮步遭遇 daily-cloudcode-pa.googleapis.com 瞬态 HTTP 404 / 5xx 时，
     * agy 已经把本步输入/工具结果写入轨迹并以 end_turn 结束 prompt，原会话与提示缓存依然完整可用。
     * 证据：2026-12-07 21:59:19 acp-server 日志与 DSH 会话 seq 2567/2575（同 session 下一步命中 18.15 万缓存）。
     * 选择：仅在尚未向 DSH 产出任何可见块（!turn.hasEmittedChunks）且错误属于瞬态白名单时，按有限退避在原
     * sessionId 发起新 PromptTurn 并发送 buildTransientRetryPrompt()；若重试产出工具调用则自然停泊等待后续续轮。
     * 验证：tests/session-core.test.ts 覆盖工具续轮/复用首轮瞬态重试成功、耗尽回退与中途取消。
     */
    async *#runTransientRetryOnSession(input) {
        const delays = this.#transientRetryDelays();
        let lastFinishChunk = input.initialFailureChunk;
        const tools = input.options.tools ?? [];
        for (let attempt = 0; attempt < delays.length; attempt += 1) {
            if (this.#disposed || input.link.closed)
                break;
            const delayMs = delays[attempt] ?? 0;
            const failureMessage = lastFinishChunk.reason.kind === 'error' ? lastFinishChunk.reason.failure.message : '';
            this.#options.log?.warn(`antigravity-acp: ${input.failureLabel}检测到上游瞬态错误（${failureMessage}），将在 ${delayMs}ms 后在原 ACP 会话自动重试`
                + `（第 ${attempt + 1}/${delays.length} 次） session=${input.sessionId}`);
            try {
                await sleepWithAbort(delayMs, input.options.signal);
            }
            catch {
                yield {
                    type: 'finish',
                    reason: { kind: 'aborted', failure: { code: AGY_TURN_ERROR.ABORTED, message: 'Antigravity ACP 自动重试在等待期间被取消' } },
                };
                return;
            }
            if (this.#disposed || input.link.closed)
                break;
            if (tools.length > 0)
                this.#bridge.activateRound(tools, input.bridgeOwner);
            else
                this.#bridge.resetPending('上游瞬态错误自动重试', input.bridgeOwner);
            if (input.live) {
                await withAbort(this.#coordinator.markInFlightBeforePrompt(input.live), input.options.signal);
            }
            if (this.#disposed || input.link.closed)
                break;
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
            });
            const { turn: retryTurn, continuation: retryContinuation } = retryActive;
            let retryAgain = false;
            try {
                retryTurn.startPrompt(buildTransientRetryPrompt(), input.options.signal);
                const retryEmitted = [];
                for await (const chunk of drainTurn(retryTurn)) {
                    if (chunk.type === 'block-end') {
                        retryContinuation.emitted(chunk.block);
                        retryEmitted.push(structuredClone(chunk.block));
                    }
                    if (chunk.type === 'finish') {
                        if (this.#canAutoRetryTransient(retryTurn, chunk, input.options.signal)
                            && attempt + 1 < delays.length
                            && !input.link.closed) {
                            lastFinishChunk = chunk;
                            retryAgain = true;
                            break;
                        }
                        if (input.live) {
                            this.#commitTurnFinish(input.live, input.options, retryEmitted, retryTurn, chunk, true, input.bridgeOwner, `${input.failureLabel}失败，清理失效 ACP 会话`);
                        }
                        yield chunk;
                        return;
                    }
                    yield chunk;
                }
            }
            finally {
                if (retryTurn.promptSettled || retryTurn.terminated) {
                    this.#cleanupActive(input.lockKey, retryActive);
                }
            }
            if (!retryAgain)
                return;
        }
        if (input.live) {
            const outcome = classifyTurnOutcome(lastFinishChunk.reason.kind, true, {
                reused: true,
                consecutiveErrors: input.live.consecutiveErrors,
            });
            if (lastFinishChunk.reason.kind === 'error' && outcome === 'cancelled') {
                input.live.consecutiveErrors = (input.live.consecutiveErrors ?? 0) + 1;
            }
            this.#coordinator.advance(input.live, input.options, [], true, outcome, {
                allowFreshRetry: lastFinishChunk.reason.kind === 'error',
            });
            if (outcome === 'failed') {
                this.#bridge.invalidateScope(input.bridgeOwner, `${input.failureLabel}失败，清理失效 ACP 会话`);
                void this.#closeSessionQuietly(input.link, input.sessionId);
            }
        }
        yield lastFinishChunk;
    }
    async *#runContinuation(lockKey, active, options, round, tail, midTurnHostMessages = []) {
        const { turn, link } = active;
        const settings = this.#options.readSettings();
        this.#retainLinkStream(link);
        let failed = false;
        try {
            this.#bridge.publishTools(options.tools ?? [], turn.bridgeOwner);
            const imageOpts = this.#imageOptions(options.signal);
            const results = [];
            for (const message of tail) {
                if (message.role !== 'tool')
                    continue;
                const content = await buildToolResultContent(message.content, imageOpts);
                const text = content.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
                results.push({ callId: message.toolCallId, text, content, isError: message.isError === true });
            }
            if (midTurnHostMessages.length > 0 && results.length > 0) {
                const extraContent = await buildMidTurnHostContent(midTurnHostMessages, imageOpts);
                if (extraContent.length > 0) {
                    const extraText = extraContent
                        .filter((b) => b.type === 'text')
                        .map((b) => b.text)
                        .join('\n');
                    // 优先挂载到最后一个非报错工具回包（如 wait_agent 成功返回），全报错时退回最后一个。
                    const targetIdx = results.findLastIndex((item) => !item.isError);
                    const target = results[targetIdx >= 0 ? targetIdx : results.length - 1];
                    const mergedContent = [...(target.content ?? [{ type: 'text', text: target.text }]), ...extraContent];
                    const mergedText = target.text ? `${target.text}\n\n${extraText}` : extraText;
                    results[targetIdx >= 0 ? targetIdx : results.length - 1] = {
                        ...target,
                        text: mergedText,
                        content: mergedContent,
                    };
                    const kinds = midTurnHostMessages
                        .map((m) => `${m.role}:${messageSourceKind(m) ?? 'none'}`)
                        .join(',');
                    this.#options.log?.info(`antigravity-acp: 工具续轮透传步间宿主消息 count=${midTurnHostMessages.length} [${kinds}] → callId=${target.callId}`);
                }
            }
            turn.resume(options.signal);
            await turn.deliverToolResults(results);
            const chatKey = reusableSessionKey(options);
            const live = chatKey ? this.#coordinator.getLive(chatKey) : undefined;
            const emitted = [];
            for await (const chunk of drainTurn(turn)) {
                if (chunk.type === 'block-end') {
                    active.continuation.emitted(chunk.block);
                    emitted.push(structuredClone(chunk.block));
                }
                if (chunk.type === 'finish') {
                    if (this.#canAutoRetryTransient(turn, chunk, options.signal)
                        && !link.closed
                        && this.#transientRetryDelays().length > 0) {
                        // 工具结果已通过 MCP 写入 agy 轨迹，先将本地游标对齐到包含本步工具结果的位置，再原地重试。
                        if (live)
                            this.#coordinator.advance(live, options, [], true, 'cancelled');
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
                        });
                        return;
                    }
                    if (live) {
                        this.#commitTurnFinish(live, options, emitted, turn, chunk, true, turn.bridgeOwner, '工具续轮失败，清理失效 ACP 会话');
                    }
                }
                yield chunk;
            }
        }
        catch (error) {
            failed = true;
            if (!turn.terminated && !turn.promptSettled) {
                turn.abort('工具续轮失败，终止当前回合');
            }
            throw error;
        }
        finally {
            if (failed || turn.promptSettled || turn.terminated) {
                this.#cleanupActive(lockKey, active);
            }
            this.#releaseLinkStream(link);
        }
    }
    /* ── 取消宽限追踪 ────────────────────────────────────────────────── */
    #trackPendingCancel(chatKey, sessionId, link, turn, graceMs) {
        const dropLiveOnTimeout = () => {
            if (chatKey !== undefined) {
                const live = this.#coordinator.getLive(chatKey);
                if (live?.sessionId === sessionId)
                    this.#coordinator.drop(chatKey, false);
            }
        };
        const forceReclaim = async () => {
            dropLiveOnTimeout();
            if (!link.closed && this.#hasOtherActiveTurnsOnLink(link, sessionId)) {
                await this.#closeSessionQuietly(link, sessionId);
            }
            else {
                await this.#recycleLinkQuietly(link);
            }
        };
        if (graceMs === 0) {
            const promise = forceReclaim().finally(() => {
                if (this.#pendingCancels.get(sessionId)?.turn === turn)
                    this.#pendingCancels.delete(sessionId);
                this.#notifyIdleIfUnused(link);
            });
            this.#pendingCancels.set(sessionId, { turn, link, sessionId, promise, timer: undefined });
            return;
        }
        let timer;
        const promise = new Promise((resolve) => {
            let finished = false;
            const done = () => {
                if (finished)
                    return;
                finished = true;
                if (timer) {
                    clearTimeout(timer);
                    timer = undefined;
                }
                if (this.#pendingCancels.get(sessionId)?.turn === turn)
                    this.#pendingCancels.delete(sessionId);
                this.#notifyIdleIfUnused(link);
                resolve();
            };
            void turn.settled().then(done);
            timer = setTimeout(() => {
                timer = undefined;
                if (turn.promptSettled) {
                    done();
                    return;
                }
                void forceReclaim().finally(done);
            }, graceMs);
            timer.unref?.();
        });
        this.#pendingCancels.set(sessionId, { turn, link, sessionId, promise, timer });
    }
    #resolvePendingCancel(turn) {
        const entry = this.#pendingCancels.get(turn.sessionId);
        if (!entry || entry.turn !== turn)
            return;
        if (entry.timer)
            clearTimeout(entry.timer);
        this.#pendingCancels.delete(turn.sessionId);
    }
    /* ── ACP 会话建立与恢复 ──────────────────────────────────────────── */
    async #prepareBridgeRegistration(tools, bridgeOwner, signal) {
        if (tools.length === 0)
            return [];
        this.#bridge.beginRound(tools, bridgeOwner);
        if (!this.#bridge.listening)
            await this.#bridge.start();
        throwIfAborted(signal);
        return this.#bridge.acpRegistration(bridgeOwner);
    }
    async #syncOpenedSession(input) {
        const { link, sessionId, response, options, authoritative } = input;
        this.#catalog.observeConfigOptions(response.configOptions, { authoritative });
        this.#catalog.observeAvailableModels(response);
        const drifted = this.#coordinator.markLinkConfigDirtyIfModelMissing(link, response.configOptions);
        if (authoritative && drifted > 0) {
            this.#options.log?.warn(`antigravity-acp: 观测到上游模型列表收缩，已标记同链路 ${drifted} 个会话下次复用前强制校准模型`);
        }
        const updated = await applySessionSelection({
            link,
            sessionId,
            configOptions: response.configOptions,
            model: options.model,
            effort: options.reasoningEffort,
            signal: options.signal,
            log: this.#options.log,
        });
        if (updated)
            this.#catalog.observeConfigOptions(updated, { authoritative: false, modelId: options.model });
        await enforceDefaultAgentMode({
            link,
            sessionId,
            modes: response.modes,
            signal: options.signal,
            log: this.#options.log,
        });
        return updated ?? response.configOptions ?? undefined;
    }
    async #openNewSession(bridgeOwner, options, _settings, round) {
        const link = await this.#options.getLink(this.#handlers, options.signal, round.explicit);
        this.#observeLink(link);
        throwIfAborted(options.signal);
        const tools = options.tools ?? [];
        let bridgeBegun = false;
        let sessionId;
        try {
            const mcpServers = await this.#prepareBridgeRegistration(tools, bridgeOwner, options.signal);
            bridgeBegun = tools.length > 0;
            // 仅显式 one-shot `options.system` 走 `_meta.antigravity.systemPrompt.append`。
            // 严禁将 DSH 主循环的前导 `role === 'system'` 提升进 `systemPrompt.append`（见 claims.md #39）。
            const systemViaMeta = Boolean(options.system) && link.supportsSystemPromptAppend();
            const session = await link.newSession({
                cwd: this.#cwd,
                mcpServers,
                _meta: {
                    disableBuiltInTools: true,
                    ...(systemViaMeta ? { antigravity: { systemPrompt: { append: options.system } } } : {}),
                },
            }, { signal: options.signal });
            sessionId = session.sessionId;
            this.#observeSessionTier(session._meta, round.account);
            throwIfAborted(options.signal);
            const configOptions = await this.#syncOpenedSession({
                link,
                sessionId,
                response: session,
                options,
                authoritative: options.purpose === undefined,
            });
            return { link, sessionId, systemViaMeta, configOptions };
        }
        catch (error) {
            if (isModelNotFoundErrorText(error instanceof Error ? error.message : String(error))) {
                this.#coordinator.markLinkConfigDirty(link);
            }
            if (bridgeBegun)
                this.#bridge.invalidateScope(bridgeOwner, '会话初始化失败');
            void this.#closeSessionQuietly(link, sessionId);
            throw error;
        }
    }
    async #resumeSession(chatKey, bridgeOwner, entry, options, settings, account, needsConfigUpdate = false, explicit) {
        const link = await this.#options.getLink(this.#handlers, options.signal, explicit);
        this.#observeLink(link);
        const tools = options.tools ?? [];
        try {
            const mcpServers = await this.#prepareBridgeRegistration(tools, bridgeOwner, options.signal);
            const timeoutMs = Math.min(settings.promptTimeoutMs ?? 1_800_000, 120_000);
            const response = await link.resumeSession({
                sessionId: entry.sessionId,
                cwd: this.#cwd,
                mcpServers,
                _meta: { disableBuiltInTools: true },
            }, { signal: options.signal, timeoutMs });
            const configOptions = await this.#syncOpenedSession({
                link,
                sessionId: entry.sessionId,
                response,
                options,
                authoritative: false,
            });
            this.#options.log?.info(`antigravity-acp: 已恢复 ACP 会话 session=${entry.sessionId} sent=${entry.sentCount}`
                + `${needsConfigUpdate ? `（原位切换配置 model=${options.model} effort=${options.reasoningEffort?.toString() ?? 'default'}，免重放）` : ''}`);
            return this.#coordinator.registerResumed({
                key: chatKey,
                entry,
                link,
                usesTools: tools.length > 0,
                route: routeFingerprint(options),
                routeBase: routeBaseFingerprint(options),
                routeSystem: routeSystemFingerprint(options),
                configOptions,
                systemDigest: systemMessagesDigest(options.messages),
                accountId: account?.id,
                accountRevision: account?.revision,
            });
        }
        catch (error) {
            if (isModelNotFoundErrorText(error instanceof Error ? error.message : String(error))) {
                this.#coordinator.markLinkConfigDirty(link);
            }
            this.#bridge.invalidateScope(bridgeOwner, '恢复失败');
            if (options.signal?.aborted) {
                this.#coordinator.drop(chatKey, false);
                throwIfAborted(options.signal);
            }
            if (error instanceof LlmError
                && (error.code === AGY_ROUTING_ERROR.EFFORT_UNSUPPORTED || error.code === AGY_ROUTING_ERROR.MODEL_SELECTION_MISMATCH)) {
                this.#coordinator.drop(chatKey, false);
                throw error;
            }
            this.#coordinator.drop(chatKey, true);
            const detail = isResourceNotFoundError(error)
                ? `远端 ACP 会话不存在或已失效（-32002）：${error instanceof Error ? error.message : String(error)}`
                : `session/resume 失败：${error instanceof Error ? error.message : String(error)}`;
            throw new LlmError(`无法接上原 ACP 会话（${detail}）。请新开会话后再试。`, AGY_ADAPTER_ERROR.SESSION_UNRECOVERABLE);
        }
    }
    async #forkSession(chatKey, bridgeOwner, parentEntry, options, settings, account, needsConfigUpdate = false, explicit) {
        const link = await this.#options.getLink(this.#handlers, options.signal, explicit);
        this.#observeLink(link);
        const tools = options.tools ?? [];
        let bridgeBegun = false;
        let forkedSessionId;
        try {
            const mcpServers = await this.#prepareBridgeRegistration(tools, bridgeOwner, options.signal);
            bridgeBegun = tools.length > 0;
            const timeoutMs = Math.min(settings.promptTimeoutMs ?? 1_800_000, 120_000);
            const response = await link.forkSession({
                sessionId: parentEntry.sessionId,
                cwd: this.#cwd,
                mcpServers,
                _meta: { disableBuiltInTools: true },
            }, { signal: options.signal, timeoutMs });
            forkedSessionId = response.sessionId;
            throwIfAborted(options.signal);
            const configOptions = await this.#syncOpenedSession({
                link,
                sessionId: forkedSessionId,
                response,
                options,
                authoritative: false,
            });
            this.#options.log?.info(`antigravity-acp: 已免重放分叉 ACP 会话 parent=${parentEntry.sessionId} -> session=${forkedSessionId} sent=${parentEntry.sentCount}`
                + `${needsConfigUpdate ? `（同步配置 model=${options.model} effort=${options.reasoningEffort?.toString() ?? 'default'}）` : ''}`);
            return this.#coordinator.registerForked({
                key: chatKey,
                sessionId: forkedSessionId,
                parentEntry,
                link,
                usesTools: tools.length > 0,
                route: routeFingerprint(options),
                routeBase: routeBaseFingerprint(options),
                routeSystem: routeSystemFingerprint(options),
                configOptions,
                systemDigest: systemMessagesDigest(options.messages),
                accountId: account?.id,
                accountRevision: account?.revision,
            });
        }
        catch (error) {
            if (isModelNotFoundErrorText(error instanceof Error ? error.message : String(error))) {
                this.#coordinator.markLinkConfigDirty(link);
            }
            if (bridgeBegun)
                this.#bridge.invalidateScope(bridgeOwner, '分叉失败');
            void this.#closeSessionQuietly(link, forkedSessionId);
            if (options.signal?.aborted)
                throwIfAborted(options.signal);
            if (isResourceNotFoundError(error)) {
                this.#options.log?.warn('antigravity-acp: session/fork 父 ACP 会话已不存在（-32002），将回退到新会话冷重放');
                return undefined;
            }
            if (error instanceof AgentLinkError && error.code === AGY_LINK_ERROR.UNSUPPORTED_CAPABILITY) {
                throw new LlmError(error.message, AGY_LINK_ERROR.UNSUPPORTED_CAPABILITY);
            }
            throw error;
        }
    }
    /* ── 入站事件按 sessionId 路由 ───────────────────────────────────── */
    #dispatchUpdate(notification) {
        const active = this.#turnsBySession.get(notification.sessionId);
        if (active) {
            active.turn.handleSessionUpdate(notification);
            return;
        }
        if (notification.update.sessionUpdate === 'config_option_update') {
            // 无法确认这是哪一类回合：只学习档位选项表，不改写用户聊天路由的默认档位。
            this.#catalog.observeConfigOptions(notification.update.configOptions, { authoritative: false });
        }
    }
    #dispatchPermission(request) {
        const active = this.#turnsBySession.get(request.sessionId);
        if (active)
            return active.turn.handleRequestPermission(request);
        return { outcome: { outcome: 'cancelled' } };
    }
    #dispatchUnexpected(request) {
        const params = request.params;
        const sid = typeof params?.sessionId === 'string' ? params.sessionId : undefined;
        if (sid) {
            this.#turnsBySession.get(sid)?.turn.handleUnexpectedNativeRequest(request.method);
            return;
        }
        for (const active of this.#turnsBySession.values()) {
            active.turn.handleUnexpectedNativeRequest(request.method);
        }
    }
    /* ── 并发锁、空闲回收与清理 ──────────────────────────────────────── */
    #observeLink(link) {
        this.#links.add(link);
        const imageSupported = link.initializeResponse?.agentCapabilities?.promptCapabilities?.image === true;
        this.#catalog.setImageSupported(imageSupported);
    }
    #retainLinkStream(link) {
        this.#streamsByLink.set(link, (this.#streamsByLink.get(link) ?? 0) + 1);
    }
    #releaseLinkStream(link) {
        const next = (this.#streamsByLink.get(link) ?? 0) - 1;
        if (next <= 0)
            this.#streamsByLink.delete(link);
        else
            this.#streamsByLink.set(link, next);
        this.#notifyIdleIfUnused(link);
    }
    #hasOtherActiveTurnsOnLink(link, excludeSessionId) {
        for (const [sid, active] of this.#turnsBySession) {
            if (sid !== excludeSessionId && active.link === link)
                return true;
        }
        return false;
    }
    #notifyIdleIfUnused(link) {
        if (!this.isLinkBusy(link))
            this.#options.onLinkIdle?.(link);
    }
    #imageOptions(signal) {
        return {
            readImage: this.#options.readImage,
            supported: this.#catalog.imageSupported === true && (this.#options.canReadImages?.() ?? false),
            signal,
        };
    }
    #cleanupActive(lockKey, active) {
        active.unsubBridge();
        if (this.#turnsBySession.get(active.turn.sessionId) === active) {
            this.#turnsBySession.delete(active.turn.sessionId);
        }
        if (this.#turnsByKey.get(lockKey) === active) {
            this.#turnsByKey.delete(lockKey);
        }
        this.#notifyIdleIfUnused(active.link);
    }
    async #acquireConversationLock(key, signal) {
        const previous = this.#locks.get(key) ?? Promise.resolve();
        let release;
        const current = new Promise((resolve) => { release = resolve; });
        const tail = previous.then(() => current);
        this.#locks.set(key, tail);
        try {
            await withAbort(previous, signal, 'Antigravity ACP 请求在等待同对话锁时被取消');
        }
        catch (error) {
            release();
            if (this.#locks.get(key) === tail)
                this.#locks.delete(key);
            throw error;
        }
        return () => {
            release();
            if (this.#locks.get(key) === tail)
                this.#locks.delete(key);
        };
    }
    #observeSessionTier(meta, account) {
        const tierName = extractAntigravityTierName(meta);
        if (tierName)
            this.#options.onTierObserved?.(tierName, account);
    }
    #closeSessionQuietly(link, sessionId) {
        if (!sessionId || link.closed)
            return Promise.resolve();
        return link.closeSession(sessionId).catch(() => undefined);
    }
    #recycleLinkQuietly(link) {
        return this.#options.recycleLink(link).catch(() => undefined);
    }
    #clearIdleTimer() {
        if (this.#idleTimer) {
            clearTimeout(this.#idleTimer);
            this.#idleTimer = undefined;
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
    #scheduleIdleTimer() {
        this.#clearIdleTimer();
        if (this.#disposed || this.busy)
            return;
        const idleLinks = [...this.#links].filter((link) => !link.closed);
        for (const link of this.#links) {
            if (link.closed)
                this.#links.delete(link);
        }
        if (idleLinks.length === 0)
            return;
        const idleMs = this.#options.readSettings().idleRecycleMs ?? 0;
        if (idleMs <= 0)
            return;
        this.#idleTimer = setTimeout(() => {
            this.#idleTimer = undefined;
            if (this.#disposed || this.busy)
                return;
            for (const link of idleLinks) {
                if (this.#links.has(link) === false || this.isLinkBusy(link))
                    continue;
                this.#links.delete(link);
                this.#coordinator.evictForLink(link);
                void this.#recycleLinkQuietly(link);
            }
        }, idleMs);
        this.#idleTimer.unref?.();
    }
}
/** 提取 `agy 1.5.25+` `session/new` 响应中 `_meta.antigravity.tier.name` 套餐名。 */
export function extractAntigravityTierName(meta) {
    if (!meta || typeof meta !== 'object')
        return undefined;
    const antigravity = meta.antigravity;
    if (!antigravity || typeof antigravity !== 'object')
        return undefined;
    const tier = antigravity.tier;
    if (!tier || typeof tier !== 'object')
        return undefined;
    const name = tier.name;
    return typeof name === 'string' && name.trim().length > 0 ? name.trim() : undefined;
}
function sleepWithAbort(ms, signal) {
    if (ms <= 0) {
        throwIfAborted(signal);
        return Promise.resolve();
    }
    throwIfAborted(signal);
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            clearTimeout(timer);
            reject(signal?.reason instanceof Error ? signal.reason : new Error('Antigravity ACP 自动重试已取消'));
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        timer.unref?.();
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}
async function* drainTurn(turn) {
    for (;;) {
        const chunk = await turn.nextChunk();
        if (chunk === undefined)
            return;
        yield chunk;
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
export function isOrchestratorModelId(modelId) {
    return /^gemini-pro-orchestrator(?:-[a-z0-9_-]+)*$/i.test(modelId);
}
export function classifyTurnOutcome(kind, promptSettled, context) {
    if (kind === 'aborted')
        return 'cancelled';
    if (kind === 'error') {
        if (!promptSettled)
            return 'failed';
        // 新建会话首轮即以 error 结束（例如冷重放超大历史触发 429 UPSTREAM_ERROR_NOTICE）：
        // 该 ACP 会话从未成功建立有效状态，绝不保留复用，避免下一轮「继续」重复踩坑。
        if (context?.reused === false)
            return 'failed';
        // 复用的老会话连续两次以 error 结束：说明该 ACP 会话自身已无法推进，放弃复用。
        if ((context?.consecutiveErrors ?? 0) >= 1)
            return 'failed';
        return 'cancelled';
    }
    return 'delivered';
}
function purposeTimeoutMs(purpose, fallback) {
    if (purpose === 'session-title')
        return Math.min(fallback, 90_000);
    if (purpose === 'compaction')
        return Math.min(fallback, 600_000);
    return fallback;
}
function trailingToolResults(messages, state) {
    const trimmed = state.trimTrailingHostContext(messages);
    const tail = [];
    for (let index = trimmed.length - 1; index >= 0; index -= 1) {
        const message = trimmed[index];
        if (!message || message.role !== 'tool')
            break;
        tail.unshift(message);
    }
    return tail;
}
function matchesParkedCalls(turn, tail, bridge) {
    if (tail.length === 0)
        return false;
    const parked = turn.parkedCalls.filter((call) => bridge.hasPending(call.callId));
    if (parked.length !== tail.length)
        return false;
    const remaining = new Set(parked.map((call) => call.callId));
    return tail.every((message) => message.role === 'tool' && remaining.delete(message.toolCallId));
}
//# sourceMappingURL=adapter.js.map