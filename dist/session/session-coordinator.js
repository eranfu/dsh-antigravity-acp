import { findModelSelector } from './model-router.js';
import { coreMessages, corePrefixHash, developerMessageDigests, emittedToolCallIds, hasCompactionCheckpoint, hasMatchingTailOutputWithNewInput, incrementalMessages, looksLikeInterruptedTurn, outputHash, outputMatches, prefixHash, prefixMatches, resolveDeveloperRetirementOffset, ROUTE_FINGERPRINT_VERSION, routeBaseFingerprint, routeFingerprint, routeSystemFingerprint, shouldSkipToolResultsForRecord, systemMessagesDigest, toolsDigest, } from './session-reuse.js';
/**
 * 内存与磁盘共用的纯校验函数。
 */
export function evaluateRecordContinuity(record, options, cwd, currentAccountId) {
    if (record.inFlight === true) {
        return { ok: false, kind: 'reset-fresh', reason: '上一轮在途时进程中断或未正常收尾，按新会话继续（历史保留）' };
    }
    if (record.cwd !== cwd) {
        return { ok: false, kind: 'reset-fresh', reason: '会话工作目录已变化，按新会话继续（历史保留）' };
    }
    if (record.routeVersion !== ROUTE_FINGERPRINT_VERSION) {
        return { ok: false, kind: 'reset-fresh', reason: '会话映射来自旧的路由指纹版本，按新会话重新开始' };
    }
    if (currentAccountId !== undefined && record.accountId !== undefined && record.accountId !== currentAccountId) {
        return { ok: false, kind: 'reset-fresh', reason: '当前账号已切换，按新会话继续（历史保留）' };
    }
    let needsConfigUpdate = false;
    if (record.route !== routeFingerprint(options)) {
        // 模型与思考档位均是 ACP 运行时可调的 `config_option`（真机实测：live 复用与跨进程 resume
        // 均支持原位 `session/set_config_option` 热切模型与思考档位并保留上下文）。
        // 只要 provider 与 system 保持一致（routeBase 或 routeSystem 匹配），就原位切换而非冷重放，
        // 彻底避免长会话重放撞上 agy 单次 USER_INPUT ~180KB 截断上限。
        const sameBase = record.routeBase !== undefined && record.routeBase === routeBaseFingerprint(options);
        const sameSystem = record.routeSystem !== undefined && record.routeSystem === routeSystemFingerprint(options);
        if (!sameBase && !sameSystem) {
            return { ok: false, kind: 'unrecoverable', reason: '模型、思考档位或系统提示已变化' };
        }
        needsConfigUpdate = true;
    }
    let deltaStartIndex;
    let adjustedByDevRetirement = false;
    if (options.messages.length > record.sentCount && prefixMatches(options.messages, record.sentCount, record.sentHash)) {
        deltaStartIndex = record.sentCount;
    }
    else {
        const retiredOffset = resolveDeveloperRetirementOffset(options.messages, record);
        if (retiredOffset !== undefined && retiredOffset < options.messages.length) {
            deltaStartIndex = retiredOffset;
            adjustedByDevRetirement = true;
        }
    }
    if (deltaStartIndex === undefined) {
        // 上下文压缩（/compact）会把消息条数大幅缩减并插入 compact-checkpoint；
        // 必须在长度检查阶段识别，否则会被误判为「没有严格追加的新输入」而判死对话。
        if (hasCompactionCheckpoint(options.messages)) {
            return { ok: false, kind: 'reset-fresh', reason: '会话已触发上下文压缩，按新会话开始' };
        }
        if (options.messages.length <= record.sentCount) {
            const exactSamePrefix = options.messages.length === record.sentCount
                && prefixMatches(options.messages, record.sentCount, record.sentHash);
            if (!exactSamePrefix && hasMatchingTailOutputWithNewInput(options.messages, record.outputHash)) {
                return { ok: false, kind: 'reset-fresh', reason: '历史注入消息已缩减或改写，按新会话继续（历史保留）' };
            }
            return { ok: false, kind: 'unrecoverable', reason: '没有严格追加的新输入' };
        }
        return { ok: false, kind: 'reset-fresh', reason: '历史前缀已变化（如触发上下文压缩），按新会话开始' };
    }
    const fresh = options.messages.slice(deltaStartIndex);
    if (record.cancelled !== true && !outputMatches(fresh, record.outputHash)) {
        if (looksLikeInterruptedTurn(fresh, record.outputHash)) {
            return { ok: false, kind: 'reset-fresh', reason: `上一轮疑似异常中断（映射停在 sent=${record.sentCount}），按新会话开始` };
        }
        return { ok: false, kind: 'unrecoverable', reason: '上一轮输出已变化或来自其他会话' };
    }
    // [antigravity-acp team 2026-12-07 -06:00] 取消态下若历史出现了与本记录输出不符的 assistant 回复
    // （例如编排器第 1 步由本 Google 账号挂起工具、第 2 步切到 Codex 产出了新 assistant 回复、第 3 步或下一轮
    // 再切回本账号），原 ACP 会话并未见过中间外部步骤，必须走 `reset-fresh` 完整保留历史，不能盲目复用把中间回复丢掉，
    // 也不能在半路无新用户消息时落入「没有可发送的增量消息」。无新增 assistant 或仅含本记录刚发出的那段输出时照常原位复用。
    // 验证：临时回归用例覆盖「跨服务方中间步骤切回触发 reset-fresh」与「同账号切模型原位复用」。
    if (record.cancelled === true && fresh.some((message) => message.role === 'assistant') && !outputMatches(fresh, record.outputHash)) {
        return { ok: false, kind: 'reset-fresh', reason: '取消后历史包含未同步的助手回复，按新会话继续（历史保留）' };
    }
    // [dsh-antigravity-acp 2026-12-07 -06:00] 迟到的工具结果按增量消息续接，不再判死对话。
    // 现象：`ask_user_question` 等需要人回答的工具超过 agy 对单次 MCP tools/call 的 3 分钟硬上限
    // （agy transcript：`MCP tool call to server "dsh-tools_…" timed out after 3m0s`），agy 判该调用失败后
    // 继续并结束了 prompt；DSH 随后送来真实工具结果时旧回合已 settled，只能走新回合，于是这里报
    // `AGY_SESSION_UNRECOVERABLE（新增消息包含未匹配的工具结果）`，用户点「重试」也同样失败。
    // 选择：仅当每条工具结果都对应本记录刚校验过（outputMatches）的那段输出里的工具调用时，才把它们作为
    // 增量消息发回同一 ACP 会话；来源不明的工具结果仍判 unrecoverable，避免把别处的结果混入会话。
    // 验证：本次在 fork 内以 evaluateRecordContinuity 单测覆盖「迟到结果续接 / 陌生结果仍拒绝」两种输入。
    if (record.cancelled !== true && fresh.some((message) => message.role === 'tool')) {
        const emittedCallIds = emittedToolCallIds(fresh);
        const allLate = fresh.every((message) => message.role !== 'tool' || emittedCallIds.has(String(message.toolCallId)));
        if (!allLate) {
            return { ok: false, kind: 'unrecoverable', reason: '新增消息包含未匹配的工具结果' };
        }
    }
    const skipToolResults = shouldSkipToolResultsForRecord(options.messages, deltaStartIndex, record.cancelled);
    if (incrementalMessages(options.messages, deltaStartIndex, { skipToolResults }).length === 0) {
        return { ok: false, kind: 'unrecoverable', reason: '没有可发送的增量消息' };
    }
    return adjustedByDevRetirement
        ? { ok: true, needsConfigUpdate, deltaStartIndex }
        : { ok: true, needsConfigUpdate };
}
export class SessionCoordinator {
    #live = new Map();
    /** 记录刚因首轮上游错误或连续失败主动清理掉失效 ACP 会话的键，允许下一次明确以全新会话重试。 */
    #recoverableFreshResets = new Set();
    #cwd;
    #store;
    constructor(cwd, store) {
        this.#cwd = cwd;
        this.#store = store;
    }
    getLive(key) {
        return this.#live.get(key);
    }
    findBySessionId(sessionId) {
        for (const item of this.#live.values()) {
            if (item.sessionId === sessionId)
                return item;
        }
        return undefined;
    }
    /**
     * 决定本轮聊天对指定 `key` 应走哪条路径。
     */
    async decide(input) {
        const { key, options, hasPriorHistory, isSeededSession = false, parentKey, lastAssistantForeign = false, resumeEnabled, hasValidBridgeScope, currentAccountId, currentAccountRevision, log, } = input;
        const live = this.#live.get(key);
        // 1. 优先检查内存句柄
        if (live) {
            // 当前账号重新登录（同 accountId 但 revision 递增）：清掉旧句柄并新建会话以启用新凭据。
            if (currentAccountId !== undefined
                && live.accountId === currentAccountId
                && currentAccountRevision !== undefined
                && live.accountRevision !== undefined
                && live.accountRevision !== currentAccountRevision) {
                this.drop(key, true);
                return { kind: 'reset-fresh', reason: '当前账号已重新登录，按新会话继续（历史保留）' };
            }
            const check = evaluateRecordContinuity(live, options, this.#cwd, currentAccountId);
            if (!check.ok) {
                // 仅 reset-fresh 需要销毁旧映射准备重建；unrecoverable 仅拒绝本次异常请求，
                // 绝不顺手清空原本有效的会话映射，避免把一次性异常放大为永久「无映射」死锁。
                if (check.kind === 'reset-fresh')
                    this.drop(key, true);
                return { kind: check.kind, reason: check.reason };
            }
            // 第 1 轮未挂 MCP 桥，本轮首次带上工具：旧 ACP 会话上没有 dsh-tools server，必须重建挂载。
            const needsTools = (options.tools?.length ?? 0) > 0;
            if (!live.usesTools && needsTools) {
                this.drop(key, true);
                return { kind: 'reset-fresh', reason: '当前会话首次启用工具，需新建 ACP 会话以挂载 MCP 桥' };
            }
            const linkAlive = !live.link.closed;
            const bridgeValid = !live.usesTools || hasValidBridgeScope(key);
            if (linkAlive && bridgeValid) {
                const currentTools = toolsDigest(options.tools);
                if (live.toolsDigest !== undefined && live.toolsDigest !== currentTools) {
                    log?.info(`antigravity-acp: 工具目录已变化（${live.toolsDigest.slice(0, 8)} → ${currentTools.slice(0, 8)}），`
                        + '本轮仍复用原 ACP 会话；新工具从下一个新会话开始可用');
                }
                const currentSystem = systemMessagesDigest(options.messages);
                if (live.systemDigest !== undefined && live.systemDigest !== currentSystem) {
                    live.systemDigest = currentSystem;
                    log?.info('antigravity-acp: 系统提示消息已刷新，本轮仍复用原 ACP 会话；'
                        + '新系统提示从下一个新会话开始生效');
                }
                if (check.deltaStartIndex !== undefined) {
                    log?.info(`antigravity-acp: 检测到历史 developer 注入消息已退休（offset ${live.sentCount} → ${check.deltaStartIndex}），`
                        + '已按主干原位对齐复用原 ACP 会话（免冷重放）');
                }
                return {
                    kind: 'reuse',
                    live,
                    needsConfigUpdate: check.needsConfigUpdate,
                    ...(check.deltaStartIndex === undefined ? {} : { deltaStartIndex: check.deltaStartIndex }),
                };
            }
            // 链路已断或桥作用域失效：清内存句柄但保留磁盘映射，转入 resume 路径。
            this.#live.delete(key);
        }
        // 2. 没有历史的新对话直接开新会话
        if (!hasPriorHistory) {
            this.#recoverableFreshResets.delete(key);
            return { kind: 'reset-fresh', reason: '新对话首次请求' };
        }
        // 2.5 上一轮因新建会话首轮失败或连续上游失败主动丢弃了废 ACP 会话：允许干净重开，避免复用毒丸会话或误判不可恢复。
        if (this.#recoverableFreshResets.delete(key)) {
            return { kind: 'reset-fresh', reason: '上一轮失效的 ACP 会话已清理，按全新会话重试' };
        }
        // 3. 有历史：尝试从磁盘映射恢复（分叉会话无自身映射时优先尝试 `session/fork` 父会话）
        const tryForkFromParent = async () => {
            if (!isSeededSession || !parentKey || parentKey === key)
                return undefined;
            const parentLive = this.#live.get(parentKey);
            if (parentLive
                && currentAccountId !== undefined
                && parentLive.accountId === currentAccountId
                && currentAccountRevision !== undefined
                && parentLive.accountRevision !== undefined
                && parentLive.accountRevision !== currentAccountRevision) {
                return undefined;
            }
            const parentRecord = parentLive ?? (await this.#store?.get(parentKey));
            if (!parentRecord)
                return undefined;
            const parentCheck = evaluateRecordContinuity(parentRecord, options, this.#cwd, currentAccountId);
            if (!parentCheck.ok)
                return undefined;
            return {
                kind: 'fork',
                parentKey,
                parentEntry: parentRecord,
                needsConfigUpdate: parentCheck.needsConfigUpdate,
                ...(parentCheck.deltaStartIndex === undefined ? {} : { deltaStartIndex: parentCheck.deltaStartIndex }),
            };
        };
        if (!resumeEnabled) {
            const existing = await this.#store?.get(key);
            if (isSeededSession && !existing) {
                const forkDecision = await tryForkFromParent();
                if (forkDecision)
                    return forkDecision;
                return { kind: 'reset-fresh', reason: '分叉会话首次接入 ACP，按新会话开始（历史保留）' };
            }
            this.#store?.delete(key);
            return { kind: 'unrecoverable', reason: 'resumeSessions 未开启' };
        }
        const entry = await this.#store?.get(key);
        if (!entry) {
            if (isSeededSession) {
                const forkDecision = await tryForkFromParent();
                if (forkDecision)
                    return forkDecision;
                return { kind: 'reset-fresh', reason: '分叉会话首次接入 ACP，按新会话开始（历史保留）' };
            }
            if (lastAssistantForeign) {
                // 切回场景：上一条回复明确来自其它 provider，ACP 侧不存在需要对齐的输出，冷重放安全。
                return { kind: 'reset-fresh', reason: '从其它 provider 切回且缺少会话映射，按新会话继续（历史保留）' };
            }
            return { kind: 'unrecoverable', reason: '没有可用的会话映射' };
        }
        const check = evaluateRecordContinuity(entry, options, this.#cwd, currentAccountId);
        if (!check.ok) {
            if (check.kind === 'reset-fresh')
                this.#store?.delete(key);
            return { kind: check.kind, reason: check.reason };
        }
        if (check.deltaStartIndex !== undefined) {
            log?.info(`antigravity-acp: 检测到历史 developer 注入消息已退休（offset ${entry.sentCount} → ${check.deltaStartIndex}），`
                + '将按主干原位对齐 session/resume（免冷重放）');
        }
        return {
            kind: 'resume',
            entry,
            needsConfigUpdate: check.needsConfigUpdate,
            ...(check.deltaStartIndex === undefined ? {} : { deltaStartIndex: check.deltaStartIndex }),
        };
    }
    registerNew(input) {
        this.#recoverableFreshResets.delete(input.key);
        const core = coreMessages(input.options.messages);
        const live = {
            key: input.key,
            sessionId: input.sessionId,
            link: input.link,
            cwd: this.#cwd,
            sentCount: input.options.messages.length,
            sentHash: prefixHash(input.options.messages),
            coreSentCount: core.length,
            coreSentHash: corePrefixHash(input.options.messages),
            sentDeveloperDigests: developerMessageDigests(input.options.messages),
            route: routeFingerprint(input.options),
            routeBase: routeBaseFingerprint(input.options),
            routeSystem: routeSystemFingerprint(input.options),
            routeVersion: ROUTE_FINGERPRINT_VERSION,
            ...(input.accountId === undefined ? {} : { accountId: input.accountId }),
            ...(input.accountRevision === undefined ? {} : { accountRevision: input.accountRevision }),
            usesTools: (input.options.tools?.length ?? 0) > 0,
            toolsDigest: toolsDigest(input.options.tools),
            systemDigest: systemMessagesDigest(input.options.messages),
            systemViaMeta: input.systemViaMeta,
            ...(input.configOptions ? { configOptions: input.configOptions } : {}),
        };
        this.#live.set(input.key, live);
        return live;
    }
    registerResumed(input) {
        this.#recoverableFreshResets.delete(input.key);
        const resolvedAccountId = input.entry.accountId ?? input.accountId;
        const resolvedRoute = input.route ?? input.entry.route;
        const resolvedRouteBase = input.routeBase ?? input.entry.routeBase;
        const resolvedRouteSystem = input.routeSystem ?? input.entry.routeSystem;
        const live = {
            key: input.key,
            sessionId: input.entry.sessionId,
            link: input.link,
            cwd: input.entry.cwd,
            sentCount: input.entry.sentCount,
            sentHash: input.entry.sentHash,
            ...(input.entry.coreSentCount === undefined ? {} : { coreSentCount: input.entry.coreSentCount }),
            ...(input.entry.coreSentHash === undefined ? {} : { coreSentHash: input.entry.coreSentHash }),
            ...(input.entry.sentDeveloperDigests === undefined ? {} : { sentDeveloperDigests: [...input.entry.sentDeveloperDigests] }),
            outputHash: input.entry.outputHash,
            route: resolvedRoute,
            // 旧映射没有 routeBase/routeSystem 时由调用方按当前请求补齐；两处都没有则留空，
            // 判定退回「不可恢复」的保守语义。
            ...(resolvedRouteBase === undefined ? {} : { routeBase: resolvedRouteBase }),
            ...(resolvedRouteSystem === undefined ? {} : { routeSystem: resolvedRouteSystem }),
            routeVersion: input.entry.routeVersion,
            ...(resolvedAccountId === undefined ? {} : { accountId: resolvedAccountId }),
            ...(input.accountRevision === undefined ? {} : { accountRevision: input.accountRevision }),
            usesTools: input.usesTools,
            ...(input.systemDigest === undefined ? {} : { systemDigest: input.systemDigest }),
            systemViaMeta: true,
            ...(input.configOptions ? { configOptions: input.configOptions } : {}),
            ...(input.entry.cancelled === true ? { cancelled: true } : {}),
        };
        this.#live.set(input.key, live);
        return live;
    }
    registerForked(input) {
        this.#recoverableFreshResets.delete(input.key);
        const resolvedAccountId = input.parentEntry.accountId ?? input.accountId;
        const live = {
            key: input.key,
            sessionId: input.sessionId,
            link: input.link,
            cwd: input.parentEntry.cwd,
            sentCount: input.parentEntry.sentCount,
            sentHash: input.parentEntry.sentHash,
            ...(input.parentEntry.coreSentCount === undefined ? {} : { coreSentCount: input.parentEntry.coreSentCount }),
            ...(input.parentEntry.coreSentHash === undefined ? {} : { coreSentHash: input.parentEntry.coreSentHash }),
            ...(input.parentEntry.sentDeveloperDigests === undefined ? {} : { sentDeveloperDigests: [...input.parentEntry.sentDeveloperDigests] }),
            ...(input.parentEntry.outputHash === undefined ? {} : { outputHash: input.parentEntry.outputHash }),
            route: input.route,
            routeBase: input.routeBase,
            routeSystem: input.routeSystem,
            routeVersion: ROUTE_FINGERPRINT_VERSION,
            ...(resolvedAccountId === undefined ? {} : { accountId: resolvedAccountId }),
            ...(input.accountRevision === undefined ? {} : { accountRevision: input.accountRevision }),
            usesTools: input.usesTools,
            ...(input.systemDigest === undefined ? {} : { systemDigest: input.systemDigest }),
            systemViaMeta: true,
            ...(input.configOptions ? { configOptions: input.configOptions } : {}),
            ...(input.parentEntry.cancelled === true ? { cancelled: true } : {}),
        };
        this.#live.set(input.key, live);
        return live;
    }
    /** 原位 `session/set_config_option` 切换模型或思考档位成功后，同步内存句柄的路由指纹与配置快照。 */
    updateLiveRoute(live, options, configOptions) {
        live.route = routeFingerprint(options);
        live.routeBase = routeBaseFingerprint(options);
        live.routeSystem = routeSystemFingerprint(options);
        if (configOptions !== undefined)
            live.configOptions = configOptions;
        delete live.configDirty;
    }
    /** 标记指定共享链路上的内存会话需在下次复用前强制重发 `session/set_config_option`。 */
    markLinkConfigDirty(link) {
        let count = 0;
        for (const item of this.#live.values()) {
            if (item.link === link) {
                item.configDirty = true;
                count += 1;
            }
        }
        return count;
    }
    /** 当某次 `session/new` / `session/resume` 返回的模型列表不再包含某活跃会话所选模型时，标记其需强制校准配置。 */
    markLinkConfigDirtyIfModelMissing(link, advertised) {
        const selector = findModelSelector(advertised);
        if (!selector || selector.options.length === 0)
            return 0;
        const available = new Set(selector.options.map((opt) => opt.value));
        let count = 0;
        for (const item of this.#live.values()) {
            if (item.link !== link)
                continue;
            const activeModel = findModelSelector(item.configOptions)?.currentValue;
            if (activeModel && !available.has(activeModel)) {
                item.configDirty = true;
                count += 1;
            }
        }
        return count;
    }
    /**
     * 在 prompt 发出前将磁盘映射标记为 `inFlight: true` 并刷盘。
     *
     * 相比直接删条目：既保证进程崩溃/重启或取消宽限超时后绝不复用在途脏会话，
     * 又保留「该会话确实存在过且是在途中断」的证据，下一轮可安全 `reset-fresh` 而不是误报无映射。
     */
    async markInFlightBeforePrompt(live) {
        if (!this.#store)
            return;
        this.#store.set(live.key, {
            sessionId: live.sessionId,
            cwd: live.cwd,
            sentCount: live.sentCount,
            sentHash: live.sentHash,
            ...(live.coreSentCount !== undefined && live.coreSentHash !== undefined
                ? { coreSentCount: live.coreSentCount, coreSentHash: live.coreSentHash }
                : {}),
            ...(live.sentDeveloperDigests === undefined ? {} : { sentDeveloperDigests: [...live.sentDeveloperDigests] }),
            outputHash: live.outputHash ?? outputHash([]),
            route: live.route,
            ...(live.routeBase === undefined ? {} : { routeBase: live.routeBase }),
            ...(live.routeSystem === undefined ? {} : { routeSystem: live.routeSystem }),
            routeVersion: live.routeVersion,
            ...(live.accountId === undefined ? {} : { accountId: live.accountId }),
            updatedAt: Date.now(),
            ...(live.cancelled === true ? { cancelled: true } : {}),
            inFlight: true,
        });
        await this.#store.flush();
    }
    /** 回合完成、取消或干净失败后推进已发送游标并落盘；异常/不可复用失败时丢弃映射。 */
    advance(live, options, emitted, promptSettled, outcome, advanceOptions) {
        if (outcome === 'failed') {
            this.drop(live.key, true, { allowFreshRetry: advanceOptions?.allowFreshRetry });
            return;
        }
        if (this.#live.get(live.key) !== live)
            return;
        live.sentCount = options.messages.length;
        live.sentHash = prefixHash(options.messages);
        live.coreSentCount = coreMessages(options.messages).length;
        live.coreSentHash = corePrefixHash(options.messages);
        live.sentDeveloperDigests = developerMessageDigests(options.messages);
        live.outputHash = outputHash(emitted);
        live.systemDigest = systemMessagesDigest(options.messages);
        if (outcome === 'cancelled') {
            live.cancelled = true;
        }
        else {
            // 一旦新步骤已成功交付输出（包括以 `tool-calls` 挂起等待下一步，`promptSettled === false`），
            // 游标与 `outputHash` 已对齐到最新步骤，必须立即清除上一轮遗留的 `cancelled` 标记。
            delete live.cancelled;
            if (promptSettled) {
                delete live.consecutiveErrors;
                this.#recoverableFreshResets.delete(live.key);
            }
        }
        if (promptSettled)
            this.persist(live);
    }
    markCancelled(sessionId, promptSettled) {
        const live = this.findBySessionId(sessionId);
        if (!live)
            return;
        live.cancelled = true;
        if (promptSettled)
            this.persist(live);
    }
    persist(live) {
        if (!this.#store)
            return;
        const hash = live.outputHash ?? (live.cancelled === true ? outputHash([]) : undefined);
        if (hash === undefined)
            return;
        this.#store.set(live.key, {
            sessionId: live.sessionId,
            cwd: live.cwd,
            sentCount: live.sentCount,
            sentHash: live.sentHash,
            ...(live.coreSentCount !== undefined && live.coreSentHash !== undefined
                ? { coreSentCount: live.coreSentCount, coreSentHash: live.coreSentHash }
                : {}),
            ...(live.sentDeveloperDigests === undefined ? {} : { sentDeveloperDigests: [...live.sentDeveloperDigests] }),
            outputHash: hash,
            route: live.route,
            ...(live.routeBase === undefined ? {} : { routeBase: live.routeBase }),
            ...(live.routeSystem === undefined ? {} : { routeSystem: live.routeSystem }),
            routeVersion: live.routeVersion,
            ...(live.accountId === undefined ? {} : { accountId: live.accountId }),
            updatedAt: Date.now(),
            ...(live.cancelled === true ? { cancelled: true } : {}),
        });
    }
    /** 丢弃内存句柄；`deletePersisted=true` 时同步删磁盘映射。 */
    drop(key, deletePersisted, options) {
        const live = this.#live.get(key);
        this.#live.delete(key);
        if (deletePersisted)
            this.#store?.delete(key);
        if (options?.allowFreshRetry === true)
            this.#recoverableFreshResets.add(key);
        else
            this.#recoverableFreshResets.delete(key);
        return live;
    }
    /** 链路异常断连：清掉该链接上的所有内存句柄，但保留磁盘映射以便后续 resume。 */
    evictForLink(link) {
        const evicted = [];
        for (const [key, live] of this.#live) {
            if (live.link === link) {
                this.#live.delete(key);
                evicted.push(live);
            }
        }
        return evicted;
    }
    clearMemory() {
        const all = [...this.#live.values()];
        this.#live.clear();
        this.#recoverableFreshResets.clear();
        return all;
    }
}
//# sourceMappingURL=session-coordinator.js.map