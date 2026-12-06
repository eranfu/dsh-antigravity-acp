/**
 * 单一权威的 ACP 会话协调器：统一内存句柄与持久化映射的复用/恢复决策。
 *
 * 彻底消除旧版 `#findReusableSession` 与 `#resumeSession` 两份平行且微妙分叉的校验逻辑，
 * 所有决策走同一个纯函数 `evaluateRecordContinuity`，结果显式分为四种：
 * - `reuse`：当前内存连接、账号与桥作用域均有效，直接增量发送（模型或思考档位变化时先原位 `session/set_config_option`，免重放）；
 * - `resume`：历史合法，走 `session/resume` 接回原 ACP 会话并同步当前模型/档位（免重放）；
 * - `reset-fresh`：账号切换 / 无工具切有工具 / 前缀压缩 / 异常中断 / 指纹升级 / 上轮失效会话清理后重试，
 *   丢弃旧映射并明确重开新会话（保留历史）；
 * - `unrecoverable`：系统提示变化、历史不合法或映射缺失，直接报 `AGY_SESSION_UNRECOVERABLE`。
 */
import type { SessionConfigOption } from '@agentclientprotocol/sdk';
import type { ContentBlock, GenerateOptions } from '@deepseek-ai/dsh-llm';
import type { AgentLink } from '../protocol/agent-link.js';
import type { SessionMapEntry, SessionStore } from './session-store.js';
export interface LiveSession {
    key: string;
    sessionId: string;
    link: AgentLink;
    cwd: string;
    sentCount: number;
    sentHash: string;
    coreSentCount?: number;
    coreSentHash?: string;
    sentDeveloperDigests?: readonly string[];
    outputHash?: string;
    route: string;
    routeBase?: string;
    routeSystem?: string;
    routeVersion: number;
    accountId?: string;
    accountRevision?: number;
    usesTools: boolean;
    toolsDigest?: string;
    systemDigest?: string;
    systemViaMeta: boolean;
    cancelled?: boolean;
    /** 仅内存态：当前 ACP 会话最近一次观测到的 `configOptions`（供复用轮原位切换模型/思考档位）。 */
    configOptions?: readonly SessionConfigOption[];
    /** 仅内存态：上游模型目录短暂收缩或报错后置位，下次复用前强制重发 `session/set_config_option` 防止静默漂移。 */
    configDirty?: boolean;
    /** 仅内存态：该 ACP 会话连续以 error 结束的次数，达到阈值后放弃复用。 */
    consecutiveErrors?: number;
}
export type SessionDecision = {
    kind: 'reuse';
    live: LiveSession;
    needsConfigUpdate: boolean;
    deltaStartIndex?: number;
} | {
    kind: 'resume';
    entry: SessionMapEntry;
    needsConfigUpdate: boolean;
    deltaStartIndex?: number;
} | {
    kind: 'fork';
    parentKey: string;
    parentEntry: EvaluatedRecord;
    needsConfigUpdate: boolean;
    deltaStartIndex?: number;
} | {
    kind: 'reset-fresh';
    reason: string;
} | {
    kind: 'unrecoverable';
    reason: string;
};
export type TurnDeliveryOutcome = 'delivered' | 'cancelled' | 'failed';
export interface EvaluatedRecord {
    sessionId: string;
    cwd: string;
    sentCount: number;
    sentHash: string;
    coreSentCount?: number;
    coreSentHash?: string;
    sentDeveloperDigests?: readonly string[];
    outputHash?: string;
    route: string;
    routeBase?: string;
    routeSystem?: string;
    routeVersion: number;
    accountId?: string;
    cancelled?: boolean;
    inFlight?: boolean;
}
/**
 * 内存与磁盘共用的纯校验函数。
 */
export declare function evaluateRecordContinuity(record: EvaluatedRecord, options: GenerateOptions, cwd: string, currentAccountId?: string): {
    ok: true;
    needsConfigUpdate: boolean;
    deltaStartIndex?: number;
} | {
    ok: false;
    kind: 'reset-fresh' | 'unrecoverable';
    reason: string;
};
export declare class SessionCoordinator {
    #private;
    constructor(cwd: string, store?: SessionStore);
    getLive(key: string): LiveSession | undefined;
    findBySessionId(sessionId: string): LiveSession | undefined;
    /**
     * 决定本轮聊天对指定 `key` 应走哪条路径。
     */
    decide(input: {
        key: string;
        options: GenerateOptions;
        hasPriorHistory: boolean;
        isSeededSession?: boolean;
        /** 分叉/种子会话的父会话键（`<parentSessionId>::chat`），用于尝试免冷重放 `session/fork`。 */
        parentKey?: string;
        /** 最近一条 assistant 回复明确来自其它 provider（见 `lastAssistantFromOtherProvider`）。 */
        lastAssistantForeign?: boolean;
        resumeEnabled: boolean;
        hasValidBridgeScope: (key: string) => boolean;
        currentAccountId?: string;
        currentAccountRevision?: number;
        log?: {
            info(msg: string): void;
        };
    }): Promise<SessionDecision>;
    registerNew(input: {
        key: string;
        sessionId: string;
        link: AgentLink;
        options: GenerateOptions;
        systemViaMeta: boolean;
        configOptions?: readonly SessionConfigOption[];
        accountId?: string;
        accountRevision?: number;
    }): LiveSession;
    registerResumed(input: {
        key: string;
        entry: SessionMapEntry;
        link: AgentLink;
        usesTools: boolean;
        /** 恢复时已完成原位模型/档位同步的新路由指纹（优先覆盖旧映射）。 */
        route?: string;
        /** 恢复时已完成原位模型同步的新 routeBase（优先覆盖旧映射，旧映射缺省时顺便补齐）。 */
        routeBase?: string;
        /** 旧映射没有 `routeSystem` 时用它补上（调用方按当前请求算）。 */
        routeSystem?: string;
        configOptions?: readonly SessionConfigOption[];
        systemDigest?: string;
        accountId?: string;
        accountRevision?: number;
    }): LiveSession;
    registerForked(input: {
        key: string;
        sessionId: string;
        parentEntry: EvaluatedRecord;
        link: AgentLink;
        usesTools: boolean;
        route: string;
        routeBase: string;
        routeSystem: string;
        configOptions?: readonly SessionConfigOption[];
        systemDigest?: string;
        accountId?: string;
        accountRevision?: number;
    }): LiveSession;
    /** 原位 `session/set_config_option` 切换模型或思考档位成功后，同步内存句柄的路由指纹与配置快照。 */
    updateLiveRoute(live: LiveSession, options: GenerateOptions, configOptions?: readonly SessionConfigOption[]): void;
    /** 标记指定共享链路上的内存会话需在下次复用前强制重发 `session/set_config_option`。 */
    markLinkConfigDirty(link: AgentLink): number;
    /** 当某次 `session/new` / `session/resume` 返回的模型列表不再包含某活跃会话所选模型时，标记其需强制校准配置。 */
    markLinkConfigDirtyIfModelMissing(link: AgentLink, advertised: readonly SessionConfigOption[] | null | undefined): number;
    /**
     * 在 prompt 发出前将磁盘映射标记为 `inFlight: true` 并刷盘。
     *
     * 相比直接删条目：既保证进程崩溃/重启或取消宽限超时后绝不复用在途脏会话，
     * 又保留「该会话确实存在过且是在途中断」的证据，下一轮可安全 `reset-fresh` 而不是误报无映射。
     */
    markInFlightBeforePrompt(live: LiveSession): Promise<void>;
    /** 回合完成、取消或干净失败后推进已发送游标并落盘；异常/不可复用失败时丢弃映射。 */
    advance(live: LiveSession, options: GenerateOptions, emitted: readonly ContentBlock[], promptSettled: boolean, outcome: TurnDeliveryOutcome, advanceOptions?: {
        allowFreshRetry?: boolean;
    }): void;
    markCancelled(sessionId: string, promptSettled: boolean): void;
    persist(live: LiveSession): void;
    /** 丢弃内存句柄；`deletePersisted=true` 时同步删磁盘映射。 */
    drop(key: string, deletePersisted: boolean, options?: {
        allowFreshRetry?: boolean;
    }): LiveSession | undefined;
    /** 链路异常断连：清掉该链接上的所有内存句柄，但保留磁盘映射以便后续 resume。 */
    evictForLink(link: AgentLink): LiveSession[];
    clearMemory(): LiveSession[];
}
