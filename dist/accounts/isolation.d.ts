export declare const APP_DATA_DIR_NAME = "antigravity-cli";
export declare const CLI_TOKEN_FILENAME = "antigravity-oauth-token";
export declare const CLI_TOKEN_SUBPATH: readonly [".gemini", "antigravity-cli", "antigravity-oauth-token"];
export declare const ISOLATION_UNVERIFIED_FILENAME = ".dsh-isolation-unverified";
export interface StoreFileStat {
    readonly size: number;
    readonly mtimeMs: number;
    readonly ctimeMs: number;
    readonly ino: number;
}
export declare function geminiDirOf(accountDir: string): string;
export declare function appDataDirOf(accountDir: string): string;
export declare function isolationUnverifiedFileOf(accountDir: string): string;
export declare function ensureAccountSubdirs(accountDir: string): void;
/** 为官方 `agy acp` 构造隔离目录参数；系统账号返回空数组。 */
export declare function isolationArgsForAccount(accountDir?: string): string[];
export declare function isIsolationUnverified(accountDir: string): boolean;
export declare function markIsolationUnverified(accountDir: string): void;
export declare function clearIsolationUnverified(accountDir: string): void;
/**
 * 仅通过目录元数据（`readdirSync` + `lstatSync`，绝不打开或读取文件内容）
 * 快照 `<accountDir>/.gemini/antigravity-cli` 下由 `agy` 写入的非空凭据存储文件。
 */
export declare function snapshotIsolatedStoreFiles(accountDir: string): Map<string, StoreFileStat>;
export declare function hasIsolatedStoreFile(accountDir: string): boolean;
export declare function hasVerifiedIsolatedSignIn(accountDir: string): boolean;
export declare function hasUpdatedIsolatedStoreFile(before: ReadonlyMap<string, StoreFileStat>, after: ReadonlyMap<string, StoreFileStat>): boolean;
/**
 * 从官方 `agy acp --log-file` 日志中提取最后一次记录的登录邮箱（不含任何凭据）。
 */
export declare function emailFromAgyLog(text: string): string | undefined;
/**
 * 为「导入 Refresh Token」在隔离账号目录写入最小过期种子文件（0600 原子落盘）。
 *
 * 不含任何 `client_id` / `client_secret`，也不调用 Google OAuth HTTP；
 * 写入后立刻交由官方 `agy` 自身用内置 OAuth 客户端刷新、校验并回写正式凭据。
 */
export declare function writeRefreshTokenSeed(accountDir: string, refreshToken: string): Promise<string>;
