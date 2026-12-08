import type { StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm';
import type { ContentBlock, PromptResponse, RequestPermissionRequest, RequestPermissionResponse, SessionConfigOption, SessionNotification } from '@agentclientprotocol/sdk';
import type { AgentLink } from '../protocol/agent-link.js';
import type { BridgeParkedCall, BridgeToolResult, McpToolBridge } from '../bridge/mcp-bridge.js';
import type { AutoReviewDiagnostic, PermissionDiagnostic } from './permission.js';
export declare const AGY_TURN_ERROR: {
    readonly NATIVE_ACTIVITY_REFUSED: "AGY_NATIVE_ACTIVITY_REFUSED";
    readonly ABORTED: "AGY_ABORTED";
    readonly REFUSED: "AGY_AGENT_REFUSED";
    readonly NO_PENDING_TOOL_CALL: "AGY_NO_PENDING_TOOL_CALL";
    readonly EMPTY_RESPONSE: "AGY_EMPTY_RESPONSE";
    readonly UPSTREAM_ERROR_NOTICE: "AGY_UPSTREAM_ERROR_NOTICE";
};
export declare const AGY_TURN_UNEXPECTED = "AGY_UNEXPECTED";
export type PromptContent = ContentBlock[];
export interface PromptTurnOptions {
    link: AgentLink;
    bridge: McpToolBridge;
    /** MCP 桥作用域键（并发多对话隔离）。 */
    bridgeOwner: string;
    promptTimeoutMs: number;
    parkSettleMs: number;
    oneShot?: boolean;
    onConfigOptions?(options: readonly SessionConfigOption[]): void;
    onUsageUpdate?(size: number | undefined, used: number | undefined): void;
    onTerminate(reason: string, info?: {
        clean?: boolean;
        aborted?: boolean;
        resourceNotFound?: boolean;
    }): void;
    onPromptSettled?(turn: PromptTurn, response?: PromptResponse): void;
    onNativeRefusal?(info: {
        kind: 'permission' | 'request';
        detail: string;
        count: number;
    }): void;
    onNativeAutoApproved?(info: {
        toolCallId?: string;
        toolName?: string;
        autoReview: AutoReviewDiagnostic;
    }): void;
    onPermissionDiagnostic?(diagnostic: PermissionDiagnostic): void;
    onBridgePermission?(tool: string): void;
    onArgumentIssues?(info: {
        tool: string;
        missing: string[];
        unknown: string[];
        unknownCount: number;
    }): void;
}
export declare class PromptTurn {
    #private;
    readonly sessionId: string;
    readonly bridgeOwner: string;
    constructor(sessionId: string, options: PromptTurnOptions);
    get promptSettled(): boolean;
    get promptStarted(): boolean;
    get hasEmittedChunks(): boolean;
    get retryableUpstreamFailure(): boolean;
    get terminated(): boolean;
    get parkedCalls(): readonly BridgeParkedCall[];
    get awaitingToolResults(): boolean;
    handleSessionUpdate(notification: SessionNotification): void;
    handleRequestPermission(request: RequestPermissionRequest): RequestPermissionResponse;
    handleUnexpectedNativeRequest(method: string): void;
    handleParkedCall(call: BridgeParkedCall): void;
    startPrompt(prompt: PromptContent, signal?: AbortSignal): void;
    resume(signal?: AbortSignal): void;
    deliverToolResults(results: readonly BridgeToolResult[]): Promise<void>;
    abort(reason: string): void;
    nextChunk(): Promise<StreamChunk | undefined>;
    settled(): Promise<void>;
    dispose(): void;
    finishRound(usage?: TokenUsage): void;
    closeOpenBlock(): void;
}
export declare function mayStillBecomeUpstreamErrorNotice(text: string, toolCallSeen: boolean): boolean;
export declare function isModelNotFoundErrorText(text: string): boolean;
/**
 * [antigravity-acp team 2026-12-07 -06:00] 判定已被拦截的伪正文上游通告是否属于无副作用的瞬态故障。
 *
 * 现象：上游 daily-cloudcode-pa.googleapis.com 偶发在工具续轮或对话请求时返回瞬态 HTTP 404
 * （`NOT_FOUND (code 404): Requested entity was not found.`）或 5xx/传输超时，agy 将其转为单行
 * `⚠ ...` 正文并结束本轮；同会话下一请求立即命中缓存成功。
 * 证据：acp-server-20261207_213544-63048.log:1582 与 DSH 会话 seq 2567/2575。
 * 选择：仅放行明确可重试的瞬态传输/服务端错误（404 Requested entity was not found、408/409/5xx、
 * 瞬态 executor 传输/超时错误）；账号验证、5 小时限额、429 quota、403 账单/封禁、模型目录缺失均不原地重试，
 * 以便调用方或编排器立即换号或提示用户。
 * 验证：tests/tool-schema-and-refusal.test.ts 与 tests/session-core.test.ts。
 */
export declare function isRetryableUpstreamErrorNotice(text: string): boolean;
export declare function describeUpstreamErrorNotice(text: string, toolCallSeen: boolean): string | undefined;
