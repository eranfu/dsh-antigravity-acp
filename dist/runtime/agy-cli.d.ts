import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess';
import type { QuotaSnapshot } from '../shared/rpc-contract.js';
import type { ProxySettings } from './proxy.js';
export interface CliRunResult {
    exitCode: number | null;
    stdout: string;
    stderr: string;
}
export interface CliRunRequest {
    argv: readonly string[];
    timeoutMs?: number;
    homeDir?: string;
}
export type CliRun = (request: CliRunRequest) => Promise<CliRunResult>;
export declare const AGY_CLI_TIMEOUT_MS = 45000;
/** Host 侧额度快照缓存有效期（CLI 单次冷启约 6–7s，2 分钟缓存 + SWR 兼顾实时性与流畅度）。 */
export declare const QUOTA_CACHE_MS = 120000;
export interface AgyAccountRefusal {
    readonly kind: 'verification-required' | 'license-refused' | 'account-disabled';
    readonly code: 'verification-required' | 'request-failed';
    readonly message: string;
    readonly verificationUrl?: string;
}
/**
 * 从 `agy /usage` 等错误报告中提取 Google 账号二次验证链接（VALIDATION_REQUIRED）。
 * 先反转义 JSON/HTML 中的 `\u0026` / `&amp;`，再执行严格白名单校验：
 * 仅接受 `https://accounts.google.com/v3/signin/continue?...` 且 `continue`
 * 参数精确指向 `developers.google.com/gemini-code-assist/auth/auth_success_gemini` 的链接，
 * 绝不透传其它来源 URL。
 */
export declare function extractVerificationUrl(text: string): string | undefined;
/**
 * 识别官方 `agy` 明确返回的三类 Google 账号拒绝：
 * - `verification-required`（403 VALIDATION_REQUIRED，含带/不带验证链接及裸行 `⚠ Verification Required`）
 * - `license-refused`（403 #3501 无产品授权）
 * - `account-disabled`（账号访问已被 Google 停用）
 */
export declare function classifyAgyAccountRefusal(text: string): AgyAccountRefusal | undefined;
export declare class AgyCliError extends Error {
    readonly code: 'cli-missing' | 'cli-failed' | 'cli-bad-output';
    constructor(code: 'cli-missing' | 'cli-failed' | 'cli-bad-output', message: string);
}
export declare function agyCliCandidates(env?: Readonly<Record<string, string | undefined>>, home?: string, explicitPath?: string, platform?: NodeJS.Platform): readonly string[];
export interface CliModelEntry {
    id: string;
    name: string;
    /** 该家族在 `agy models` 原始清单中实际出现过的思考档位（`[]` 表示无档位模型）。 */
    tiers?: readonly string[];
}
export declare function parseAgyModels(text: string): CliModelEntry[];
/**
 * 把 `agy models` 档位化的原始行（如 `claude-opus-5-5-high`、`gemini-4-hydrogen-xhigh`）
 * 折叠成家族行，并保留每个家族实际声明的档位清单（供 `CatalogStore` 精准按模型暴露档位）。
 */
export declare function foldCliModelFamilies(rows: readonly CliModelEntry[]): CliModelEntry[];
export declare function fetchAgyModels(run: CliRun, cliPath: string, homeDir?: string): Promise<CliModelEntry[]>;
export declare function parseAgyUsage(value: unknown, updatedAt?: string): QuotaSnapshot;
export declare function fetchAgyUsage(run: CliRun, cliPath: string, homeDir?: string): Promise<QuotaSnapshot>;
export interface ConversationsStorageSummary {
    count: number;
    totalSize: string;
    backupsSize?: string;
}
export declare function parseAgyConversationsList(stdout: string): ConversationsStorageSummary;
export declare function fetchAgyConversationsSummary(run: CliRun, cliPath: string, homeDir?: string): Promise<ConversationsStorageSummary>;
export declare function cleanAgyConversationIds(run: CliRun, cliPath: string, ids: readonly string[], homeDir?: string): Promise<boolean>;
export interface EphemeralConversationCleaner {
    /** 将待清理的一次性会话 ID 加入对应 homeDir 的防抖合批队列。 */
    enqueue(sessionId: string, homeDir?: string): void;
    /** 立即触发已入队批次并等待当前已排队的清理执行完毕。 */
    flush(): Promise<void>;
    /** 取消所有未触发的防抖定时器并停止接受新任务。 */
    dispose(): void;
}
/**
 * 按 `homeDir` 防抖合批并串行执行 `agy conversations clean --yes <ids...>`：
 * 避免多个一次性辅助会话（标题 / 压缩等）并发结束时同时拉起多个 318 MB `agy` 子进程并争抢 SQLite 会话库。
 */
export declare function createEphemeralConversationCleaner(options: {
    run: CliRun;
    resolveCliPath: () => string | undefined;
    debounceMs?: number;
}): EphemeralConversationCleaner;
export type ConversationsMaintenanceAction = 'compact' | 'clean-old';
export declare function maintainAgyConversations(run: CliRun, cliPath: string, action: ConversationsMaintenanceAction, homeDir?: string): Promise<{
    summary: ConversationsStorageSummary;
    detail: string;
}>;
export declare function createSubprocessCliRun(subprocess: SubprocessRuntime, readProxy?: () => ProxySettings | undefined): CliRun;
