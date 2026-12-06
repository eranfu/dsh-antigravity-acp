import type { ProxySettings } from './proxy.js';
export declare function isolatedHomeEnv(homeDir: string, platform?: NodeJS.Platform): Record<string, string>;
export interface SubprocessEnvOptions {
    /** 可选：追加到 PATH 前部的二进制目录（ACP server sibling 依赖）。 */
    binaryDir?: string;
    /** 可选：覆盖 TEMP/TMP/TMPDIR（PyInstaller 冻结二进制需要独立可写目录）。 */
    tmpDir?: string;
    /** 可选：隔离账号 HOME（同时开启 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`）。 */
    homeDir?: string;
    /** 可选：显式强制文件凭据存储（用于配合 `--gemini-dir` 隔离而不改 HOME）。 */
    forceFileTokenStorage?: boolean;
    /** 可选：在 Windows 上关闭 CLI 后台自动更新器弹窗。 */
    disableAutoUpdate?: boolean;
    /** 可选：显式代理配置；未传时继承 parent 中的代理环境。 */
    proxy?: ProxySettings | undefined;
    parent?: Readonly<Record<string, string | undefined>>;
    platform?: NodeJS.Platform;
}
export declare function buildSubprocessEnv(options?: SubprocessEnvOptions): Record<string, string>;
