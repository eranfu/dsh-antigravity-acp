/**
 * Host 与 Web Client 共享的 Typert RPC 契约（无 Node 依赖）。
 *
 * 1.0 破坏性重命名：统一命名空间 `remote.antigravity`，按领域拆出明确方法，
 * 不再把账号管理、CLI 安装、模型查询全部塞进 `agyQuota/account`。
 */
import type { InvocationDescriptor } from '@deepseek-ai/dsh-typert-protocol';
export declare const PACKAGE_NAME = "dsh-bundle-antigravity-acp";
export declare const REMOTE_SERVICE_NAME = "antigravity";
export declare const PROVIDER_ID = "antigravity-acp";
export declare const SETTINGS_ENTRY_ID = "llm-antigravity-acp";
export interface SettingsNamespaceLike {
    ns?: string;
    patchId?: string;
    plugin?: string;
    name?: string;
    revision?: number;
    value?: Record<string, unknown>;
}
/** 兼容精确 `llm-antigravity-acp`、带前缀 `include:llm-antigravity-acp` 及元信息匹配。 */
export declare function matchSettingsNamespace<T extends SettingsNamespaceLike>(namespaces: readonly T[] | undefined): T | undefined;
export type QuotaErrorCode = 'cli-missing' | 'token-missing' | 'verification-required' | 'request-failed' | 'bad-response';
export interface QuotaBucket {
    name: string;
    description?: string;
    window?: string;
    remainingFraction?: number;
    remainingPct?: number;
    resetTime?: string;
    disabled: boolean;
}
export interface QuotaGroup {
    id?: string;
    name: string;
    description?: string;
    models?: string[];
    buckets: QuotaBucket[];
}
export interface QuotaSnapshot {
    status: 'ok' | 'error';
    updatedAt: string;
    plan?: string;
    groups: QuotaGroup[];
    requestedModel?: string;
    error?: {
        code: QuotaErrorCode;
        message: string;
        verificationUrl?: string;
    };
}
export interface AccountView {
    id: string;
    alias: string;
    email?: string;
    system: boolean;
    active: boolean;
    ready: boolean;
    createdAt: number;
}
export type AccountAuthPhase = 'idle' | 'preparing' | 'waiting' | 'exchanging' | 'done' | 'failed' | 'cancelled';
export interface AccountAuthView {
    phase: AccountAuthPhase;
    message?: string;
    authUrl?: string;
    accountId?: string;
    startedAt?: number;
}
export interface AccountsResult {
    accounts: AccountView[];
    activeAccountId: string;
    auth: AccountAuthView;
    cliInstalled: boolean;
    message?: string;
}
export interface ModelRowView {
    id: string;
    name: string;
}
export interface ModelsResult {
    status: 'ok' | 'error';
    models: ModelRowView[];
    message?: string;
}
export interface InstallCliResult {
    installed: boolean;
    message: string;
}
export type StorageMaintenanceAction = 'compact' | 'clean-old';
export interface MaintainStorageRequest {
    action: StorageMaintenanceAction;
}
export interface StorageStatsResult {
    status: 'ok' | 'error';
    count: number;
    totalSize: string;
    backupsSize?: string;
    message?: string;
}
export interface ReadQuotaRequest {
    force?: boolean;
    model?: string;
    accountId?: string;
}
export interface ListModelsRequest {
    force?: boolean;
}
export interface StartLoginRequest {
    mode: 'add' | 'relogin';
    id?: string;
    alias?: string;
}
export interface ImportRefreshTokenRequest {
    mode?: 'add' | 'relogin';
    id?: string;
    alias?: string;
    refreshToken: string;
}
export interface SubmitCallbackRequest {
    callbackUrl: string;
}
export interface AccountIdRequest {
    id: string;
}
export declare function parseReadQuotaRequest(value: unknown): ReadQuotaRequest | undefined;
export declare function parseQuotaSnapshot(value: unknown): QuotaSnapshot;
export declare function parseListModelsRequest(value: unknown): ListModelsRequest | undefined;
export declare function parseModelsResult(value: unknown): ModelsResult;
export declare function parseStartLoginRequest(value: unknown): StartLoginRequest;
export declare function parseImportRefreshTokenRequest(value: unknown): ImportRefreshTokenRequest;
export declare function parseSubmitCallbackRequest(value: unknown): SubmitCallbackRequest;
export declare function parseAccountIdRequest(value: unknown): AccountIdRequest;
export declare function parseAccountsResult(value: unknown): AccountsResult;
export declare function parseInstallCliResult(value: unknown): InstallCliResult;
export declare function parseMaintainStorageRequest(value: unknown): MaintainStorageRequest;
export declare function parseStorageStatsResult(value: unknown): StorageStatsResult;
export declare const ANTIGRAVITY_REMOTE_INVOCATIONS: readonly InvocationDescriptor[];
