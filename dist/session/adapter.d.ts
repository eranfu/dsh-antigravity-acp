import { LlmAdapter } from '@deepseek-ai/dsh-llm';
import type { GenerateOptions, LlmModelInfo, LlmProviderInfo, LlmResolvedModelInfo, PreparedAdapterCall, StreamChunk } from '@deepseek-ai/dsh-llm';
import type { AgentLink, AgentLinkHandlers } from '../protocol/agent-link.js';
import type { CatalogStore } from './catalog-store.js';
import type { ResolvedAccount } from '../accounts/types.js';
import type { TurnDeliveryOutcome } from './session-coordinator.js';
import type { SessionStore } from './session-store.js';
import type { ImageReader } from './transcript.js';
export declare const AGY_PROVIDER_ID = "antigravity-acp";
export declare const AGY_ADAPTER_ERROR: {
    readonly SESSION_UNRECOVERABLE: "AGY_SESSION_UNRECOVERABLE";
};
export interface AdapterLog {
    info(message: string): void;
    warn(message: string, error?: unknown): void;
}
export interface AdapterAccountRef {
    id: string;
    revision?: number;
    home?: string;
    dir?: string;
}
export interface AntigravityAdapterOptions {
    catalog: CatalogStore;
    /** 取指定账号（省略=当前活动账号）的共享链路。 */
    getLink: (handlers: AgentLinkHandlers, signal?: AbortSignal, account?: ResolvedAccount) => Promise<AgentLink>;
    recycleLink: (link: AgentLink) => Promise<void>;
    resolveAccount?: () => AdapterAccountRef;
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
    hasAccountProviders?: () => boolean;
    /** 查询指定 DSH 会话是否为分叉/种子会话（`session.header.isSeeded === true`），用于首轮允许平滑 `reset-fresh`。 */
    isSeededSession?: (dshSessionId: string) => boolean;
    /** 查询分叉/种子会话的父会话 ID（`session.header.parentSession`），用于首轮尝试标准 ACP `session/fork` 免冷重放。 */
    resolveParentSessionId?: (dshSessionId: string) => string | undefined;
    /** 一次性辅助会话（`purpose !== undefined`）关闭后的磁盘清理回调（异步执行 `agy conversations clean --yes <id>`）。 */
    onEphemeralSessionClosed?: (sessionId: string, account?: AdapterAccountRef) => void;
    /** 从 `session/new` 响应的 `_meta.antigravity.tier.name` 观察到当前账号订阅套餐名时的回调。 */
    onTierObserved?: (tierName: string, account?: AdapterAccountRef) => void;
    onLinkIdle?: (link: AgentLink) => void;
    sessionStore?: SessionStore;
    cwd?: string;
    readSettings: () => {
        resumeSessions?: boolean;
        cancelGraceMs?: number;
        idleRecycleMs?: number;
        promptTimeoutMs?: number;
        bridgeParkSettleMs?: number;
    };
    readImage?: ImageReader;
    canReadImages?: () => boolean;
    /** 覆盖上游瞬态错误自动重试退避序列（毫秒）；空数组可禁用自动重试（测试用）。 */
    transientRetryDelaysMs?: readonly number[];
    log?: AdapterLog;
}
export declare class AntigravityAcpAdapter extends LlmAdapter {
    #private;
    constructor(options: AntigravityAdapterOptions);
    get busy(): boolean;
    /** 指定 `AgentLink` 上是否仍有活跃流、挂起工具续轮或未确认取消。 */
    isLinkBusy(link: AgentLink): boolean;
    providerInfo(provider: string): LlmProviderInfo;
    listModels(provider: string): Promise<readonly LlmModelInfo[]>;
    resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo>;
    prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall>;
    /** 热更新 `idleRecycleMs` 时重排空闲回收计时器。 */
    refreshIdleTimer(): void;
    /** 显式拉取 ACP 模型目录（不发任何聊天 prompt）。 */
    discoverModels(signal?: AbortSignal): Promise<readonly LlmModelInfo[]>;
    /**
     * 宿主卸载内存活会话（如 `session/disposed`：进程关闭/重启或 live → cold 切换）时调用。
     *
     * 默认仅清理内存句柄、MCP 作用域并关闭 ACP 进程侧活跃会话，保留磁盘持久化映射以便
     * 重新打开或重启后通过 `session/resume` 接回；仅当显式传入 `deletePersisted: true` 时才删磁盘映射。
     */
    releaseConversation(dshSessionId: string, options?: {
        deletePersisted?: boolean;
    }): void;
    stream(options: GenerateOptions): AsyncIterable<StreamChunk>;
    dispose(): Promise<void>;
}
/** 提取 `agy 1.5.25+` `session/new` 响应中 `_meta.antigravity.tier.name` 套餐名。 */
export declare function extractAntigravityTierName(meta: unknown): string | undefined;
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
export declare function isOrchestratorModelId(modelId: string): boolean;
export declare function classifyTurnOutcome(kind: Extract<StreamChunk, {
    type: 'finish';
}>['reason']['kind'], promptSettled: boolean, context?: {
    reused?: boolean;
    consecutiveErrors?: number;
}): TurnDeliveryOutcome;
