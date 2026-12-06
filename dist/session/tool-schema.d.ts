/**
 * MCP 工具 JSON Schema 兼容性清洗（纯函数，无 IO）：
 * 1. 剥离纯装饰关键字（`$schema` / `title` / `examples`，绝不误删同名参数）；
 * 2. 轻量展开本地 `$ref`、`allOf`、`const`，将可空联合降维为 `type: [T, "null"]`，
 *    并为复杂 `oneOf` / `anyOf` 变体生成 `Variants:` / `Accepts anyOf:` 契约提示；
 * 3. 转写/降级 Go RE2 不兼容的 `pattern` / `patternProperties`（避免 `agy` 在 building toolbox 阶段整轮失败）；
 * 4. 为缺少 `items` 的 `type: "array"` 与 `prefixItems` 补齐兼容 `items`（避免 Gemini / CloudCode 400）。
 */
import type { ToolSchema } from '@deepseek-ai/dsh-llm';
/**
 * 将 ECMA-262 正则改写为 Go RE2 兼容正则；无法安全表达时返回 `undefined`。
 */
export declare function sanitizeRe2Pattern(source: string): string | undefined;
export declare function sanitizeToolParameters(parameters: ToolSchema['parameters']): ToolSchema['parameters'];
export declare function sanitizeToolSchema(tool: ToolSchema): ToolSchema;
