import type { ContentBlock as DshContentBlock, RequestMessage, ToolSchema } from '@deepseek-ai/dsh-llm';
import type { ImageAttachmentRef, StoredImageAttachment } from '@deepseek-ai/dsh-attachment';
import type { ContentBlock } from '@agentclientprotocol/sdk';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
export declare const HISTORY_OPEN = "<dsh-conversation-history>";
export declare const HISTORY_CLOSE = "</dsh-conversation-history>";
export declare const CURRENT_REQUEST_OPEN = "<dsh-current-request>";
export declare const CURRENT_REQUEST_CLOSE = "</dsh-current-request>";
export declare const MID_TURN_EVENTS_OPEN = "<dsh-mid-turn-events>";
export declare const MID_TURN_EVENTS_CLOSE = "</dsh-mid-turn-events>";
export declare const MID_TURN_EVENTS_NOTICE_TEXT = "\u4EE5\u4E0B\u662F\u672C\u6B65\u5DE5\u5177\u6267\u884C\u671F\u95F4 DSH \u6295\u9012\u7684\u5BBF\u4E3B\u4E8B\u4EF6\u4E0E\u4E0A\u4E0B\u6587\u901A\u77E5\uFF08\u4F8B\u5982\u5B50\u667A\u80FD\u4F53\u5B8C\u6210\u6C47\u62A5\u3001\u540E\u53F0\u4EFB\u52A1\u7ED3\u679C\u3001\u6280\u80FD\u5185\u5BB9\u6216\u73AF\u5883\u66F4\u65B0\uFF09\uFF0C\u5B83\u4EEC\u5E76\u975E\u4E0A\u8FF0\u5DE5\u5177\u81EA\u8EAB\u7684\u8FD4\u56DE\u5185\u5BB9\uFF0C\u8BF7\u4E00\u5E76\u9605\u8BFB\u5E76\u5904\u7406\uFF1A";
export declare const TRANSIENT_RETRY_OPEN = "<dsh-transient-retry>";
export declare const TRANSIENT_RETRY_CLOSE = "</dsh-transient-retry>";
export declare const TRANSIENT_RETRY_NOTICE_TEXT: string;
export declare const TOOL_POLICY_TEXT: string;
export declare const HISTORY_NOTICE_TEXT: string;
export declare const CURRENT_REQUEST_NOTICE_TEXT: string;
export declare const MID_TURN_CURRENT_REQUEST_NOTICE_TEXT: string;
export type ImageReader = (ref: ImageAttachmentRef, signal?: AbortSignal) => Promise<StoredImageAttachment>;
export interface ImageContentOptions {
    readImage?: ImageReader;
    supported: boolean;
    signal?: AbortSignal;
}
export declare function hasPriorConversation(messages: readonly RequestMessage[]): boolean;
/**
 * 判断消息历史里是否存在归属当前 provider（或同一账号关联的 `antigravityRoute`，如 `agy-<slug>`）的已交付回复。
 *
 * - 若老会话此前全部回复都来自其它 provider（例如 DeepSeek / Qwenwork 或另一条 `agy-*` 账号路由），首次切入
 *   当前 Antigravity 路由时本地不可能存在匹配的 ACP 映射，应返回 `false` 让协调器平滑 `reset-fresh`；
 * - 若已有当前 provider/route 的回复（或无 provider 标注的历史/测试消息），返回 `true` 继续走映射恢复校验。
 */
export declare function hasPriorProviderConversation(messages: readonly RequestMessage[], provider: string | readonly string[]): boolean;
/**
 * 最近一条 assistant 回复是否**明确**来自其它 provider（`source.provider` 为非空字符串且不属于当前 provider/route）。
 *
 * 用于 Gemini → 其它 provider → Gemini 的切回：期间 ACP 会话从未看到外部回复，即使映射缺失也可以安全
 * `reset-fresh` 冷重放。来源不明（无 source / 空 provider）一律返回 `false`，保留原有不可恢复保护。
 */
export declare function lastAssistantFromOtherProvider(messages: readonly RequestMessage[], provider: string | readonly string[]): boolean;
export declare function encodeMessage(message: RequestMessage): string;
export declare function latestUserRequest(messages: readonly RequestMessage[]): RequestMessage | undefined;
export declare function currentRequestBlock(messages: readonly RequestMessage[]): ContentBlock | undefined;
/**
 * 冷重放（`buildFullPrompt`）单次发送的 UTF-8 字节预算。
 *
 * `agy acp` 单次 `USER_INPUT` 约 178 KB 起会从尾部静默截断（claims #37），截掉的恰是最近几轮与
 * `<dsh-current-request>`。按 UTF-8 字节计（≥ 字符数）并留出余量，保证当前请求必定送达。
 */
export declare const FULL_PROMPT_BYTE_BUDGET = 150000;
export interface FullPromptBudgetReport {
    /** 裁剪前文本总字节数。 */
    originalBytes: number;
    /** 裁剪后文本总字节数。 */
    finalBytes: number;
    /** 被替换为省略标记的工具结果条数。 */
    elidedToolResults: number;
    /** 被整体省略的较早消息条数。 */
    droppedMessages: number;
}
export interface FullPromptOptions extends ImageContentOptions {
    /** 覆盖默认字节预算（测试用）；`Infinity` 关闭裁剪。 */
    byteBudget?: number;
    onBudget?: (report: FullPromptBudgetReport) => void;
}
/**
 * 在字节预算内挑选要重放的消息：
 * 1. 先把「当前请求之前」的工具结果从最旧开始替换为显式省略标记；
 * 2. 仍超出则从最旧开始整条省略当前请求之前的非 system 消息，并插入一条省略说明；
 * 3. 仍超出再省略当前请求之后（本轮）较早的工具结果，最后一条工具结果保留。
 * 系统消息、最新用户请求及其后的 assistant 消息永不丢弃；短对话原样返回。
 */
export declare function fitMessagesToBudget(messages: readonly RequestMessage[], fixedBytes: number, budget: number): {
    messages: RequestMessage[];
    report: FullPromptBudgetReport;
};
export declare function buildFullPrompt(system: string | undefined, messages: readonly RequestMessage[], tools: readonly ToolSchema[], options: FullPromptOptions): Promise<ContentBlock[]>;
export declare function buildDeltaPrompt(messages: readonly RequestMessage[], options: ImageContentOptions): Promise<ContentBlock[]>;
/**
 * [antigravity-acp team 2026-12-07 -06:00] 原会话上游瞬态错误自动重试续发提示。
 *
 * 现象：上游 daily-cloudcode-pa.googleapis.com 偶发返回瞬态 HTTP 404（Requested entity was not found.）
 * 或 5xx/传输中断，agy 在已接收本步用户消息或 MCP 工具回包后以 `⚠ ...` 伪正文和 `end_turn` 结束 prompt。
 * 证据：2026-12-07 21:59:19 acp-server 日志 errorreport.go:282 与 DSH 会话事件 seq 2567/2575 证实，
 * 同一 ACP sessionId 仍存活且保留完整轨迹与 18.15 万提示缓存，下一条 session/prompt 可直接命中缓存继续。
 * 为什么需要：复用原 ACP sessionId 重试时，本步增量消息或工具回包已写入 agy 轨迹，不能重复发送原消息体，
 * 也不能冷重放丢掉缓存，需要一条最小续发指令驱动模型继续产出本步回复或下一步工具调用。
 * 选择：以 `<dsh-transient-retry>` 显式包裹最小指令，明确禁止提及瞬态错误与重复执行已成功工具。
 * 验证：`tests/session-core.test.ts` 覆盖工具续轮与复用首轮瞬态错误原会话自动重试。
 */
export declare function buildTransientRetryPrompt(): ContentBlock[];
export declare function buildToolResultContent(blocks: readonly DshContentBlock[], options: ImageContentOptions): Promise<CallToolResult['content']>;
/**
 * 将工具续轮步间到达的宿主事件/上下文消息编码为可随 MCP 工具回包附带透传的内容块。
 *
 * 使用 `<dsh-mid-turn-events>` 显式隔离边界，并保留标准的 `<dsh-message role="...">` 编码；
 * 若步间通知附带图像块，同步转为 MCP image content block 一并透传。
 */
export declare function buildMidTurnHostContent(messages: readonly RequestMessage[], options: ImageContentOptions): Promise<CallToolResult['content']>;
