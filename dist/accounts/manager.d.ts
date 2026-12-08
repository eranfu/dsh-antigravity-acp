import type { AgyAuthDriver } from './agy-auth-driver.js';
import { type AccountAuthView, type AccountView, type ResolvedAccount } from './types.js';
export interface AccountsSnapshot {
    accounts: AccountView[];
    activeAccountId: string;
    auth: AccountAuthView;
}
export interface AccountActionResult {
    snapshot: AccountsSnapshot;
    message: string;
}
export interface AccountsManagerOptions {
    baseDir: string;
    homeDir?: string;
    now?: () => number;
    randomId?: () => string;
    /** 官方 `agy` 登录与登录态探测驱动；未注入时仅能管理已有目录与切换账号。 */
    authDriver?: AgyAuthDriver;
    openBrowser?: (url: string) => Promise<boolean>;
    loginTimeoutMs?: number;
    onChange?: () => void;
    log?: {
        info(message: string): void;
        warn(message: string, error?: unknown): void;
    };
}
/**
 * 从用户输入提取 refresh_token：支持裸 token 字符串、`refresh_token=...` 键值行，
 * 以及包含 `refresh_token` / `refreshToken`（含嵌套 `token.{...}`）的 JSON 文本。
 */
export declare function extractRefreshTokenInput(raw: string): string;
export interface AccountChangeEvent {
    readonly kind: 'activate' | 'remove' | 'login';
    readonly accountId: string;
}
export declare class AccountsManager {
    private file;
    private auth;
    private login;
    private startingLogin;
    private importing;
    private authReset?;
    private disposed;
    private systemProbedReady;
    private systemEmail;
    private systemCheckedAt;
    private systemProbeInflight?;
    private lastDiskSig;
    private readonly revisions;
    private readonly knownIds;
    private readonly changeListeners;
    private readonly baseDir;
    private readonly homeDir;
    private readonly now;
    private readonly randomId;
    private readonly authDriver;
    private readonly openBrowser;
    private readonly loginTimeoutMs;
    private readonly onChange;
    private readonly log;
    constructor(options: AccountsManagerOptions);
    /** 订阅账号激活、删除或重登事件（返回退订函数），供额度缓存等联动失效。 */
    subscribe(listener: (event: AccountChangeEvent) => void): () => void;
    /**
     * 异步探测系统账号是否已通过本机官方 `agy` 登录（带 TTL 缓存与并发去重）。
     * 绝不打开凭据文件、不调系统钥匙串命令；文件元数据命中时立即返回 `true`。
     */
    refreshSystemReady(force?: boolean): Promise<boolean>;
    snapshot(): AccountsSnapshot;
    active(): ResolvedAccount;
    resolve(id: string): ResolvedAccount | undefined;
    startLogin(input: {
        mode: 'add' | 'relogin';
        id?: string;
        alias?: string;
    }): Promise<AccountActionResult>;
    submitCallback(callbackUrl: string): AccountActionResult;
    /**
     * 通过 refresh_token 导入隔离账号（无 `client_secret` / 无插件直连 Google OAuth）：
     * 仅向暂存目录写入最小过期种子文件 → 拉起官方 `agy` 自身完成刷新校验并落盘 →
     * 从临时 `--log-file` 读取邮箱 → 隔离自证通过后原子提交账号目录。
     */
    importRefreshToken(input: {
        mode?: 'add' | 'relogin';
        id?: string;
        alias?: string;
        refreshToken: string;
    }): Promise<AccountActionResult>;
    cancelLogin(): Promise<AccountActionResult>;
    activate(id: string): AccountActionResult;
    remove(id: string): Promise<AccountActionResult>;
    dispose(): Promise<void>;
    private removePathQuietly;
    private requireAuthDriver;
    private finishLogin;
    private commitNewAccount;
    private setAuth;
    private readDiskSig;
    private emitChange;
    private syncFromDisk;
    private persist;
    private activeRecordId;
    private systemResolved;
    private isSystemReady;
    private replaceAccountDir;
    private cleanupStagingDirs;
}
