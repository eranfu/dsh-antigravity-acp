export declare const CACHE_SUBPATH: readonly ["cache", "antigravity-acp"];
export declare const AGY_BINARY_ERROR: {
    readonly BINARY_MISSING: "AGY_BINARY_MISSING";
    readonly LOW_INTEGRITY: "AGY_BINARY_LOW_INTEGRITY";
};
export declare class AgyBinaryError extends Error {
    readonly code: string;
    constructor(code: string, message: string, options?: {
        cause?: unknown;
    });
}
/**
 * 构造 `agy acp` 启动参数：
 * - 若 `extraArgs` 首位已是 `acp` 则不重复拼接；
 * - 默认追加 `--disable-telemetry` 与 `--include-default-customizations=false`
 *   （关闭后台遥测与 Antigravity 内置 skill/定制注入，释放 customization 预算并避免提示词冲突）；
 * - 若用户在 `extraArgs` 中已显式指定同名 flag，则尊重用户配置不覆盖。
 */
export declare function resolveAgentArgs(extraArgs?: readonly string[]): string[];
/** 数据缓存目录（模型目录缓存、会话映射等非可执行文件）。 */
export declare function resolveCacheDir(env?: Readonly<Record<string, string | undefined>>, home?: string): string;
export interface RuntimeDirectory {
    root: string;
    tmpDir: string;
}
export declare function createRuntimeDirectory(baseDir?: string): Promise<RuntimeDirectory>;
export declare function releaseRuntimeDirectory(directory: RuntimeDirectory): Promise<void>;
export interface AgentBinaryResolution {
    executablePath: string;
    source: 'config' | 'cli';
}
export interface AgentBinaryOptions {
    cliPath?: string;
    env?: Readonly<Record<string, string | undefined>>;
    home?: string;
    platform?: NodeJS.Platform;
}
export declare function ensureAgentBinary(options?: AgentBinaryOptions): Promise<AgentBinaryResolution>;
