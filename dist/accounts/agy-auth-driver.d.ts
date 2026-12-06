import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess';
import type { ProxySettings } from '../runtime/proxy.js';
export interface AgyInteractiveLoginSession {
    readonly authUrl: string;
    /** 向 `agy acp --login` 的 stdin 提交浏览器回调 URL 或授权码。 */
    submitCode(raw: string): void;
    cancel(): void;
    /** 等待官方 `agy acp --login` 完成退出并返回日志中观测到的邮箱（若有）。 */
    readonly result: Promise<{
        email?: string;
    }>;
}
export interface AgyAccountStatusProbe {
    readonly signedIn: boolean;
    readonly email?: string;
    readonly error?: string;
}
export interface AgyAuthDriver {
    startInteractiveLogin(options: {
        accountDir: string;
        timeoutMs: number;
    }): Promise<AgyInteractiveLoginSession>;
    probeAccountStatus(options: {
        accountDir?: string;
        timeoutMs?: number;
    }): Promise<AgyAccountStatusProbe>;
}
export interface AgyAuthDriverOptions {
    subprocess: SubprocessRuntime;
    resolveCliPath: () => string | undefined;
    readProxy?: () => ProxySettings | undefined;
    log?: {
        info(message: string): void;
        warn(message: string, error?: unknown): void;
    };
}
export declare function createAgyAuthDriver(options: AgyAuthDriverOptions): AgyAuthDriver;
