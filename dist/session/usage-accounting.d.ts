/**
 * ACP 回合用量与上下文水位对账（保留 2026-11-25 真机实测验证的对账模型）。
 */
import type { Usage as AcpUsage } from '@agentclientprotocol/sdk';
import type { TokenUsage } from '@deepseek-ai/dsh-llm';
interface NormalizedAcpUsage {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    reasoningTokens?: number;
    totalTokens: number;
}
export declare function normalizeAcpUsage(raw: AcpUsage | null | undefined): NormalizedAcpUsage | undefined;
export declare class TurnUsageAccounting {
    #private;
    noteObservedUsed(used: number): void;
    emitIntermediateStep(): TokenUsage | undefined;
    reconcileFinalStep(rawUsage?: AcpUsage | null): TokenUsage | undefined;
}
export {};
