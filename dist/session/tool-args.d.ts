/**
 * 工具参数签名渲染、参数预检与暴露预算规划（纯函数，无 IO）。
 */
import type { ToolSchema } from '@deepseek-ai/dsh-llm';
export interface ToolArgumentIssues {
    missing: string[];
    unknown: string[];
}
export declare function renderToolSignature(tool: ToolSchema): string;
export declare function renderToolSignatures(tools: readonly ToolSchema[], options?: {
    maxBytes?: number;
    hardBudgetBytes?: number;
    perToolOverheadBytes?: number;
}): string | undefined;
export declare function inspectToolArguments(tool: Pick<ToolSchema, 'parameters'>, args: unknown): ToolArgumentIssues;
export declare function safeKeyNames(keys: readonly string[], limit?: number): string[];
/**
 * `agy 1.5+` 对暴露给模型的 MCP 工具存在全局 `20,000` customization tokens 上限
 * （`ceil(utf8Bytes / 3)`，且每工具附加 ~340 B 的 `toolSummary` 与前缀开销）以及 64 字符全名上限。
 *
 * 采用「Schema 清洗 + 固定截断阶梯 + 单一溢出路由 `dsh_call_tool`」策略：
 * 1. 先经 `sanitizeToolSchema` 完成 RE2 / `items` / `$ref` 兼容性清洗；
 * 2. 短名超 41 字符（加最坏前缀 >64 字符）或含非法字符的工具无条件收口至 `dsh_call_tool`；
 * 3. 若总估算超预算，按固定阶梯（240 B → 96 B → 0 B）裁剪描述；
 * 4. 若仍超出硬阈值，按 `deferLoading → mcp__* → 非核心` 将长尾工具收口至 `dsh_call_tool`，
 *    并为留下的核心直出工具重新放宽描述阶梯。
 */
export declare const BRIDGE_ROUTER_TOOL_NAME = "dsh_call_tool";
/** `agy 1.5.25` 强制校验 MCP 工具全名不超过 64 字符且仅含合法标识符字符。 */
export declare const MCP_TOOL_MAX_FULL_NAME_LEN = 64;
/** 私有桥最坏前缀 `mcp_dsh-tools_<8位hex>_` 占 23 字符，剩余短名安全上限 41 字符。 */
export declare const MCP_BRIDGE_MAX_PREFIX_LEN = 23;
export declare const MCP_TOOL_MAX_SHORT_NAME_LEN: number;
/** 判断工具短名加上最坏前缀后是否超长（>64 字符）或含非法字符，须强制收口至 `dsh_call_tool`。 */
export declare function requiresRouterForNameSafety(name: string): boolean;
export declare const MCP_TOOLS_SAFE_BUDGET_BYTES = 40000;
export declare const MCP_TOOLS_HARD_BUDGET_BYTES = 46000;
export declare const MCP_TOOL_OVERHEAD_BYTES = 340;
export declare const MCP_TOOLS_MIN_BUDGET_BYTES = 10000;
export declare const MIN_TEXT_BYTES = 24;
export declare const MCP_TOOL_ALWAYS_LOAD_META: Readonly<Record<string, unknown>>;
export interface ToolBudgetOptions {
    maxBytes?: number;
    hardBudgetBytes?: number;
    perToolOverheadBytes?: number;
    /** 为 `false` 时关闭溢出路由，仅执行 Schema 清洗与二分水位压缩。默认 `true`。 */
    allowOverflowRouter?: boolean;
}
export interface ExposedToolsPlan {
    readonly exposed: readonly ToolSchema[];
    readonly routedNames: readonly string[];
    readonly rawBytes: number;
    readonly exposedBytes: number;
    readonly estimatedAgyBytes: number;
    readonly estimatedAgyTokens: number;
    readonly compacted: boolean;
}
/** `agy` customization 预算的精确 token 计费公式：`ceil(UTF-8 bytes / 3)`。 */
export declare function agyTokens(text: string): number;
/**
 * 按 UTF-8 字节上限安全裁剪描述文本：
 * - 先剥离末尾 `Examples?: ...` 块，能直接塞下则不加省略号；
 * - 否则按完整码点截断并尽量收束在句末边界；
 * - 若截断上限低于 `MIN_TEXT_BYTES`（24 B），直接返回 `undefined` 丢弃碎片。
 */
export declare function cutUtf8Text(text: string, maxBytes: number): string | undefined;
export declare function buildRouterToolSchema(routedNames: readonly string[]): ToolSchema;
/** 渲染单个 DSH 工具未压缩的完整说明与参数 schema，供桥侧本地查表即时返回。 */
export declare function formatFullToolSchema(tool: ToolSchema): string;
/** 为缺参报错提取缺失字段的原始约束与说明，避免模型反复盲猜。 */
export declare function formatMissingParameterHints(tool: ToolSchema, missing: readonly string[]): string;
/**
 * 规划暴露给 `agy` 的 MCP 工具集：
 * - 先经 `sanitizeToolSchema` 完成兼容性清洗与装饰键剥离；
 * - 超长/非法字符工具名无条件收口至 `dsh_call_tool`；
 * - 其余工具走固定阶梯（240 B → 96 B → 0 B）压缩，超出硬预算时将低优先级长尾工具收口到 `dsh_call_tool`。
 */
export declare function planExposedTools(tools: readonly ToolSchema[], options?: ToolBudgetOptions): ExposedToolsPlan;
