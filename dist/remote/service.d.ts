/**
 * `remote.antigravity` 宿主 RPC 服务（v1.0 规范化接口）。
 *
 * 注意：Cordis Service 方法经 Proxy 调度，成员字段必须使用 TS `private` 而非 ES `#private`。
 */
import type { Context } from '@deepseek-ai/cordis';
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
import type { AccountIdRequest, AccountsResult, ImportRefreshTokenRequest, InstallCliResult, ListModelsRequest, MaintainStorageRequest, ModelsResult, QuotaSnapshot, ReadQuotaRequest, StartLoginRequest, StorageStatsResult, SubmitCallbackRequest } from '../shared/rpc-contract.js';
import type { CliRun } from '../runtime/agy-cli.js';
import type { AccountsManager } from '../accounts/manager.js';
export declare function registerAntigravityRemote(ctx: Context): void;
export interface AntigravityRemoteOptions {
    accounts: AccountsManager;
    listModels: (force: boolean) => Promise<ModelsResult>;
    installCli: () => Promise<InstallCliResult>;
    resolveCli?: () => {
        run: CliRun;
        cliPath: string;
    } | undefined;
    /** 从活跃 ACP `session/new` 的 `_meta.antigravity.tier.name` 补齐 `agy usage --json` 缺失的套餐名。 */
    readPlanName?: (accountId: string) => string | undefined;
    log?: {
        info(message: string): void;
        warn(message: string, error?: unknown): void;
    };
}
export declare class AntigravityRemoteService extends TypertRemoteService {
    private readonly _entries;
    private readonly _storageLocks;
    private _installInflight;
    private readonly _options;
    constructor(ctx: Context, options: AntigravityRemoteOptions);
    /** 清理指定账号（或全部）额度缓存，防止重登后返回旧快照或已删账号常驻内存。 */
    invalidateQuotaCache(accountId?: string): void;
    listAccounts(): Promise<AccountsResult>;
    startAccountLogin(request?: StartLoginRequest): Promise<AccountsResult>;
    importAccountRefreshToken(request?: ImportRefreshTokenRequest): Promise<AccountsResult>;
    submitAccountCallback(request?: SubmitCallbackRequest): Promise<AccountsResult>;
    cancelAccountLogin(): Promise<AccountsResult>;
    activateAccount(request?: AccountIdRequest): Promise<AccountsResult>;
    removeAccount(request?: AccountIdRequest): Promise<AccountsResult>;
    listModels(request?: ListModelsRequest): Promise<ModelsResult>;
    installCli(): Promise<InstallCliResult>;
    getStorageStats(): Promise<StorageStatsResult>;
    maintainStorage(request?: MaintainStorageRequest): Promise<StorageStatsResult>;
    readQuota(request?: ReadQuotaRequest): Promise<QuotaSnapshot>;
    private buildAccountsResult;
    private hasCli;
    private resolveAccount;
    private entryFor;
    private storageLockFor;
    private pruneStorageLock;
    private finalizeQuota;
    private fetchQuotaForAccount;
}
