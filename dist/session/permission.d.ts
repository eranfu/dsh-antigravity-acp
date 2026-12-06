/**
 * ACP 权限请求识别（私有 MCP 桥放行）与固定词表脱敏诊断。
 * 合并原 permission-handoff.ts 与 permission-diagnostic.ts。
 */
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk';
import type { ToolSchema } from '@deepseek-ai/dsh-llm';
export declare function parsePermissionHandoff(request: RequestPermissionRequest, context: {
    sessionId: string;
    serverName: string;
    tools: readonly ToolSchema[];
}): {
    name: string;
    arguments: string;
} | undefined;
export interface AutoReviewDiagnostic {
    readonly decision?: string;
    readonly trigger?: string;
    readonly escalated?: boolean;
}
/**
 * 提取 `agy 1.5.25+` 在 `tool_call` / `session/request_permission` 上附带的
 * `_meta.antigravity.autoReview` 元数据（只保留固定枚举与脱敏短字段，不泄露用户输入）。
 */
export declare function extractAutoReviewMeta(meta: unknown): AutoReviewDiagnostic | undefined;
/** 判断 ACP `tool_call` 通知是否属于私有 DSH MCP 桥工具。 */
export declare function isBridgeMcpToolCallUpdate(update: unknown, serverName: string): boolean;
export declare function describePermissionRequest(request: RequestPermissionRequest, context: {
    sessionId: string;
    serverName: string;
    toolNames: readonly string[];
}): {
    mcpMeta: {
        marked: boolean;
        serverMatches: boolean;
        toolAdvertised: boolean;
    };
    input: {
        shape: string;
        fields: ("name" | "parameters" | "input" | "arguments" | "args" | "ServerName" | "ToolName" | "Arguments" | "tool_name" | "toolName" | "server_name" | "serverName" | "tool_input" | "toolInput")[];
        serverMatches: boolean;
        toolAdvertised: boolean;
    };
    nested: {
        shape: string;
        fields: ("name" | "parameters" | "input" | "arguments" | "args" | "ServerName" | "ToolName" | "Arguments" | "tool_name" | "toolName" | "server_name" | "serverName" | "tool_input" | "toolInput")[];
        serverMatches: boolean;
        toolAdvertised: boolean;
        field: string;
    }[];
    options: ("allow_once" | "allow_always" | "reject_once" | "reject_always")[];
    autoReview?: AutoReviewDiagnostic | undefined;
    sessionMatches: boolean;
    programmaticName: string;
    kind: string;
    titlePresent: boolean;
    metaPresent: boolean;
};
export type PermissionDiagnostic = ReturnType<typeof describePermissionRequest>;
