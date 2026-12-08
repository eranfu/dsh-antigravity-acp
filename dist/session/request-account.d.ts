import type { ResolvedAccount } from '../accounts/types.js';
/** `GenerateOptions` 上的扩展字段名（不属于上游 `@deepseek-ai/dsh-llm` 契约）。 */
export declare const REQUEST_ACCOUNT_FIELD = "antigravityAccount";
export declare const REQUEST_ROUTE_FIELD = "antigravityRoute";
/**
 * [antigravity-acp team 2026-12-07 -06:00] 失败码必须是 `AUTH`。
 *
 * 现象：账号插件在一条账号上被拒后要立刻把这次请求换到下一条账号，它只把 `AUTH` 当成
 * 「这条通道拒绝服务，试下一条」。证据：上游 `@deepseek-ai/dsh-llm` 的 `LlmError` 代码是
 * 跨 provider 共享的分类（`AUTH`、`RATE_LIMIT`、`NO_ADAPTER`），账号插件的恢复逻辑按它分流。
 * 为什么需要：若这里沿用本插件内部的 `AGY_LINK_LAUNCH_FAILED`，账号插件会当成桥自身故障，
 * 既不会换账号，也会把一次未登录的隔离目录报成插件崩溃。选择：仅在「隔离目录未通过官方登录
 * 校验」这一种明确原因上用 `AUTH`，其余启动失败保持原有内部码。验证：
 * `tests/account-routing.test.ts` 的「未验证隔离目录在产出任何输出前以 AUTH 拒绝」用例。
 */
export declare const REQUEST_ACCOUNT_ERROR: {
    readonly AUTH: "AUTH";
};
/** 请求级账号字段（账号插件传入）。 */
export interface RequestedAccount {
    id: string;
    /** 隔离 home；省略表示使用本机默认 `agy` 登录态（系统账号）。 */
    dir?: string;
    revision?: number;
    /** 仅用于日志与错误文案展示。 */
    label?: string;
}
/**
 * 读取并校验请求上的账号字段。
 *
 * 缺失或无法使用时返回 `undefined`，调用方退回 `accounts.active()` 的原有行为：
 * 契约只承诺「格式正确时按它服务」，任何形状错误都必须保持既有单账号路径可用，
 * 绝不因为第三方传错字段就让整条链路停止服务。
 */
export declare function readRequestedAccount(options: unknown): RequestedAccount | undefined;
/** 读取账号插件透传的本轮外部路由 provider ID（如 `agy-<slug>`），用于跨进程恢复时匹配 `assistant.source.provider`。 */
export declare function readRequestedRoute(options: unknown): string | undefined;
/**
 * 把请求级账号展开为本插件内部统一的 `ResolvedAccount`。
 *
 * `id` 来自账号插件自己的命名空间（如 `cxa-<slug>`），**不查** `AccountsManager`——两张表
 * 互不隶属，按 id 反查只会在每次新增账号时错配或回退到系统账号。
 */
export declare function resolveRequestedAccount(requested: RequestedAccount, systemHome?: string): ResolvedAccount;
/**
 * [antigravity-acp team 2026-12-07 -06:00] 隔离目录未完成官方登录时，在产出任何输出前拒绝。
 *
 * 现象：把一条尚未完成官方 `agy` 登录的隔离目录直接交给子进程，只会在握手阶段得到
 * `-32000 Authentication required` 或长时间挂起，DSH 侧已经产出「回合开始」等进度。证据：
 * `docs/claims.md` #40 记录空隔离目录 `session/list` 严格返回 `-32000 Authentication required`；
 * `isolation.ts` 用 `.dsh-isolation-unverified` 标记表达「隔离未自证」。为什么需要：账号插件
 * 要按 `AUTH` 立刻换下一条账号，而不是让用户等一次注定失败的握手。选择：在解析账号之后、
 * 取链路之前同步判定，`LlmError` 带中文原因与 `AUTH` 码。验证：`tests/account-routing.test.ts`。
 */
export declare function assertRequestedAccountReady(account: ResolvedAccount): void;
