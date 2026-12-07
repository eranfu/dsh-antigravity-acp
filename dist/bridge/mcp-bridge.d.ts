import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { McpServer as AcpMcpServer } from '@agentclientprotocol/sdk';
import type { ToolSchema } from '@deepseek-ai/dsh-llm';
import type { ExposedToolsPlan } from '../session/tool-args.js';
export declare const AGY_BRIDGE_ERROR: {
    readonly NOT_LISTENING: "AGY_BRIDGE_NOT_LISTENING";
    readonly UNAUTHORIZED: "AGY_BRIDGE_UNAUTHORIZED";
    readonly UNKNOWN_TOOL: "AGY_BRIDGE_UNKNOWN_TOOL";
    readonly CLOSED: "AGY_BRIDGE_CLOSED";
    readonly UNKNOWN_SESSION: "AGY_BRIDGE_UNKNOWN_SESSION";
    readonly INVALID_ARGUMENTS: "AGY_BRIDGE_INVALID_ARGUMENTS";
};
export declare const BRIDGE_MCP_SERVER_NAME = "dsh-tools";
export declare const BRIDGE_AUTH_HEADER = "authorization";
export declare const BRIDGE_SESSION_HEADER = "mcp-session-id";
export declare function matchesBridgeToken(header: string | string[] | undefined, token: string): boolean;
export interface BridgeParkedCall {
    callId: string;
    name: string;
    arguments: string;
}
export interface BridgeToolResult {
    callId: string;
    text: string;
    content?: CallToolResult['content'];
    isError: boolean;
}
export interface ToolsListedDiagnostic {
    readonly owner: string;
    readonly totalTools: number;
    readonly exposedTools: number;
    readonly routedTools: number;
    readonly rawBytes: number;
    readonly exposedBytes: number;
    readonly estimatedAgyBytes: number;
    readonly estimatedAgyTokens: number;
    readonly compacted: boolean;
}
export interface McpToolBridgeOptions {
    port?: number;
    token?: string;
    onToolsListed?: (diag: ToolsListedDiagnostic) => void;
    onError?: (context: string, error: unknown) => void;
}
export declare class McpToolBridge {
    #private;
    constructor(options?: McpToolBridgeOptions);
    get url(): string | undefined;
    get listening(): boolean;
    tokenFor(owner?: string): string;
    /** 订阅指定对话作用域的 park 事件；返回退订函数。 */
    onParked(ownerOrListener: string | ((call: BridgeParkedCall) => void), maybeListener?: (call: BridgeParkedCall) => void): () => void;
    publishTools(tools: readonly ToolSchema[], owner?: string): void;
    /** 暴露给 `agy` 的实际 MCP 工具清单（溢出时含合成路由工具 `dsh_call_tool`），供权限识别放行使用。 */
    exposedToolSchemas(owner?: string): readonly ToolSchema[];
    exposedToolNames(owner?: string): string[];
    exposedToolsPlan(owner?: string): ExposedToolsPlan;
    hasScope(owner: string): boolean;
    /** 为新 ACP 会话准备隔离作用域：轮换该 owner 的 token 与代次，绝不影响其他并发对话。 */
    beginRound(tools: readonly ToolSchema[], owner?: string): void;
    /** 复用已有 ACP 会话：仅刷新该作用域的工具目录，保留 token 与既有 MCP 通道。 */
    activateRound(tools: readonly ToolSchema[], owner: string): boolean;
    /** 作废指定作用域的凭证、挂起调用与 HTTP 通道（不触碰其他对话）。 */
    invalidateScope(owner: string, reason: string): void;
    /** 彻底释放指定对话作用域及其全部 HTTP 通道。 */
    releaseScope(owner: string): void;
    acpRegistration(owner?: string): AcpMcpServer[];
    hasPending(callId: string): boolean;
    deliverResults(results: readonly BridgeToolResult[]): Promise<void>;
    resetPending(reason: string, owner?: string): void;
    start(): Promise<void>;
    close(): Promise<void>;
}
