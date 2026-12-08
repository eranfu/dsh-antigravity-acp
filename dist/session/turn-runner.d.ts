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
 * [antigravity-acp team 2026-12-08 -06:00] A finished prompt can contain only an
 * upstream error banner (see docs/claims.md). Match the observed generic 404
 * and explicit gateway/service failures, not refusal, quota or unknown transport
 * outcomes. Offline regression exercises eligible and excluded notices.
 */
export declare function isRetryableUpstreamErrorNotice(text: string): boolean;
export declare function describeUpstreamErrorNotice(text: string, toolCallSeen: boolean): string | undefined;
