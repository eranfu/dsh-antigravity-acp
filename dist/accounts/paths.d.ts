/** 可用环境变量覆盖账号根目录（测试与多 profile 隔离）。 */
export declare const ACCOUNTS_DIR_ENV = "AGY_ACP_ACCOUNTS_DIR";
/**
 * 账号根目录：默认 `~/.antigravity-acp-accounts`。
 *
 * 刻意**不放在** `$DSH_HOME` 下：Windows 上 DSH 会把整棵 `$DSH_HOME` 标成 Low
 * 强制完整性，官方 ACP server 在那里写登录态会被 MIC 拒绝；账号目录需要在
 * 普通用户 profile 里。也不放进缓存目录，避免被清理工具当作可丢弃数据。
 */
export declare function resolveAccountsDir(env?: Readonly<Record<string, string | undefined>>, home?: string): string;
export declare const ACCOUNTS_FILE = "accounts.json";
export declare function accountsFilePath(baseDir: string): string;
