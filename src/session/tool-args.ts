/**
 * 纯 2 入口动态工具发现（`dsh_discover_tools` + `dsh_call_tool`）、
 * 实时工具参数签名渲染与必填参数预检（纯函数，无 IO，零派生名单）。
 *
 * 唯一真源：所有查询与调用直接读取 DSH 每步传入的实时 `options.tools` 数组，
 * 不维护任何静态签名表、核心直出白名单或直调/折叠切分子集。
 */
import type { ToolSchema } from '@deepseek-ai/dsh-llm'

export const BRIDGE_DISCOVER_TOOL_NAME = 'dsh_discover_tools'
export const BRIDGE_CALL_TOOL_NAME = 'dsh_call_tool'

/**
 * 标记为 `antigravity/alwaysLoad: true` 以确保 `agy 1.5+` 始终将桥的 2 个固定入口作为 Eager 工具加载。
 */
export const MCP_TOOL_ALWAYS_LOAD_META = { 'antigravity/alwaysLoad': true } as const

export const BRIDGE_DISCOVER_TOOL_SCHEMA: ToolSchema = {
  name: BRIDGE_DISCOVER_TOOL_NAME,
  description:
    'Discover available DSH tools in the current session in real time from the live host tool table (runs locally in bridge memory without a host round-trip). '
    + 'Call with no arguments to list all currently available tools (name, purpose summary, and parameter signature); '
    + 'pass `query` to search tools by keyword(s); '
    + 'pass `names` to fetch the verbatim, untruncated original description and full JSON Schema for one or more tools in a single batch.',
  parameters: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description:
          'Optional keyword(s) to search live DSH tool names, parameter names, and descriptions (case-insensitive; space-separated terms match any term and rank best matches first).',
      },
      names: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Optional list of exact DSH tool names to inspect. Returns the complete, untruncated description and original JSON Schema for all requested tools in one batch.',
      },
    },
  },
}

export const BRIDGE_CALL_TOOL_SCHEMA: ToolSchema = {
  name: BRIDGE_CALL_TOOL_NAME,
  description:
    'Invoke any currently available DSH tool by its exact name from `dsh_discover_tools`. '
    + 'Validates required parameters against the live DSH tool definition and unwraps the call transparently to DSH for approval and execution.',
  parameters: {
    type: 'object',
    properties: {
      name: {
        type: 'string',
        description: 'Exact DSH tool name discovered via `dsh_discover_tools`.',
      },
      arguments: {
        type: 'object',
        description: 'JSON object matching the target DSH tool parameters (omit or pass {} for parameterless tools).',
      },
    },
    required: ['name'],
  },
}

/** MCP 桥对 `agy` 固定且唯一暴露的 2 个工具定义。 */
export const BRIDGE_EXPOSED_TOOL_SCHEMAS: readonly ToolSchema[] = [
  BRIDGE_DISCOVER_TOOL_SCHEMA,
  BRIDGE_CALL_TOOL_SCHEMA,
]

export interface ToolArgumentIssues {
  missing: string[]
  unknown: string[]
}

const MAX_ENUM_VALUES = 6
const MAX_UNION_PARTS = 4
const MAX_PATTERN_CHARS = 48
const DIRECTORY_SUMMARY_MAX_CHARS = 160

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function requiredKeys(parameters: unknown): string[] {
  const required = asRecord(parameters)?.required
  return Array.isArray(required) ? required.filter((key): key is string => typeof key === 'string') : []
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function formatNumericRange(node: Record<string, unknown>): string | undefined {
  const min = finiteNumber(node.minimum)
  const exMin = finiteNumber(node.exclusiveMinimum)
  const max = finiteNumber(node.maximum)
  const exMax = finiteNumber(node.exclusiveMaximum)
  const parts: string[] = []
  const hasMin = min !== undefined || exMin !== undefined
  const hasMax = max !== undefined || exMax !== undefined
  if (hasMin && hasMax) {
    const lo = exMin !== undefined ? `>${exMin}` : `${min}`
    const hi = exMax !== undefined ? `<${exMax}` : `${max}`
    parts.push(`${lo}..${hi}`)
  } else if (exMin !== undefined) {
    parts.push(`>${exMin}`)
  } else if (min !== undefined) {
    parts.push(`>=${min}`)
  } else if (exMax !== undefined) {
    parts.push(`<${exMax}`)
  } else if (max !== undefined) {
    parts.push(`<=${max}`)
  }
  const multiple = finiteNumber(node.multipleOf)
  if (multiple !== undefined && multiple > 0) parts.push(`step ${multiple}`)
  return parts.length > 0 ? parts.join(', ') : undefined
}

function formatCountRange(min: number | undefined, max: number | undefined, prefix = ''): string | undefined {
  if (min !== undefined && max !== undefined) return `${prefix}${min}..${max}`
  if (min !== undefined) return `${prefix}>=${min}`
  if (max !== undefined) return `${prefix}<=${max}`
  return undefined
}

function formatStringConstraints(node: Record<string, unknown>): string | undefined {
  const parts: string[] = []
  if (typeof node.format === 'string' && node.format.trim().length > 0) {
    parts.push(node.format.trim())
  }
  const len = formatCountRange(finiteNumber(node.minLength), finiteNumber(node.maxLength), 'len ')
  if (len) parts.push(len)
  if (typeof node.pattern === 'string' && node.pattern.length > 0) {
    const compact = node.pattern.replace(/[\r\n]+/g, ' ')
    const shown = compact.length > MAX_PATTERN_CHARS ? `${compact.slice(0, MAX_PATTERN_CHARS)}…` : compact
    parts.push(`/${shown}/`)
  }
  return parts.length > 0 ? parts.join(', ') : undefined
}

function renderType(schema: unknown, depth = 0): string {
  const node = asRecord(schema)
  if (!node) return 'any'
  if (Array.isArray(node.enum) && node.enum.length > 0) {
    const values = node.enum.slice(0, MAX_ENUM_VALUES).map((value) => JSON.stringify(value))
    return node.enum.length > MAX_ENUM_VALUES ? `${values.join('|')}|…` : values.join('|')
  }
  if (node.const !== undefined) return JSON.stringify(node.const)
  for (const key of ['anyOf', 'oneOf'] as const) {
    const parts = node[key]
    if (Array.isArray(parts) && parts.length > 0 && depth < 2) {
      return parts.slice(0, MAX_UNION_PARTS).map((part) => renderType(part, depth + 1)).join('|')
    }
  }
  const type = node.type
  if (Array.isArray(type)) return type.filter((item): item is string => typeof item === 'string').join('|') || 'any'
  if (type === 'array') {
    const base = depth < 2 ? `${renderType(node.items, depth + 1)}[]` : 'array'
    const range = formatCountRange(finiteNumber(node.minItems), finiteNumber(node.maxItems))
    return range ? `${base}(${range})` : base
  }
  if (type === 'integer' || type === 'number') {
    const range = formatNumericRange(node)
    return range ? `${type}(${range})` : type
  }
  if (type === 'string') {
    const constraints = formatStringConstraints(node)
    return constraints ? `string(${constraints})` : 'string'
  }
  if (typeof type === 'string') return type
  return 'any'
}

export function renderToolSignature(tool: ToolSchema): string {
  const parameters = asRecord(tool.parameters)
  const properties = asRecord(parameters?.properties) ?? {}
  const required = new Set(requiredKeys(parameters))
  const names = Object.keys(properties)
  const ordered = [
    ...requiredKeys(parameters).filter((name, index, all) => all.indexOf(name) === index),
    ...names.filter((name) => !required.has(name)),
  ]
  const parts = ordered.map((name) => `${name}${required.has(name) ? '' : '?'}: ${renderType(properties[name])}`)
  return `${tool.name}(${parts.join(', ')})`
}

export function inspectToolArguments(tool: Pick<ToolSchema, 'parameters'>, args: unknown): ToolArgumentIssues {
  const input = asRecord(args) ?? {}
  const properties = asRecord(asRecord(tool.parameters)?.properties)
  const missing = requiredKeys(tool.parameters).filter((key) => !Object.hasOwn(input, key) || input[key] === undefined)
  const unknown = properties ? Object.keys(input).filter((key) => !Object.hasOwn(properties, key)) : []
  return { missing: [...new Set(missing)], unknown }
}

export function safeKeyNames(keys: readonly string[], limit = 8): string[] {
  return keys.filter((key) => /^[A-Za-z_][\w.-]{0,39}$/.test(key)).slice(0, limit)
}

/** 渲染单个 DSH 工具一字未裁的原始完整说明与完整 JSON Schema。 */
export function formatFullToolSchema(tool: ToolSchema): string {
  const lines = [
    `### ${tool.name}`,
    `Signature: ${renderToolSignature(tool)}`,
  ]
  if (tool.description.length > 0) {
    lines.push(`Description:\n${tool.description}`)
  }
  lines.push(`Parameters (JSON Schema):\n${JSON.stringify(tool.parameters, null, 2)}`)
  return lines.join('\n')
}

/** 为缺参报错提取缺失字段的原始约束与说明，避免模型盲猜。 */
export function formatMissingParameterHints(tool: ToolSchema, missing: readonly string[]): string {
  const properties = asRecord(asRecord(tool.parameters)?.properties)
  if (!properties) return ''
  const hints: string[] = []
  for (const key of missing) {
    const prop = asRecord(properties[key])
    if (!prop) continue
    const desc = typeof prop.description === 'string' ? prop.description.trim() : ''
    const typeText = renderType(prop)
    if (desc) {
      hints.push(`- ${key} (${typeText}): ${desc}`)
    } else {
      hints.push(`- ${key} (${typeText})`)
    }
  }
  return hints.length > 0 ? `\n缺失参数说明：\n${hints.join('\n')}` : ''
}

/** 在当前实时工具表中解析工具：优先原名精确匹配，未命中时兼容剥离 `mcp_dsh-tools_[<8hex>_]` 前缀。 */
export function resolveLiveTool(
  tools: readonly ToolSchema[],
  rawName: string,
  stripPrefixRe?: RegExp,
): ToolSchema | undefined {
  const trimmed = rawName.trim()
  if (!trimmed) return undefined
  const exact = tools.find((item) => item.name === trimmed)
  if (exact) return exact
  if (!stripPrefixRe) return undefined
  const stripped = trimmed.replace(stripPrefixRe, '')
  if (!stripped || stripped === trimmed) return undefined
  return tools.find((item) => item.name === stripped)
}

function summarizeToolPurpose(description: string): string {
  const firstLine = description
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0)
  if (!firstLine) return ''
  const collapsed = firstLine.replace(/\s+/g, ' ')
  if (collapsed.length <= DIRECTORY_SUMMARY_MAX_CHARS) return collapsed
  return `${collapsed.slice(0, DIRECTORY_SUMMARY_MAX_CHARS - 1).trimEnd()}…`
}

function formatDirectoryEntry(tool: ToolSchema): string {
  const summary = summarizeToolPurpose(tool.description)
  return summary ? `- ${renderToolSignature(tool)} — ${summary}` : `- ${renderToolSignature(tool)}`
}

function scoreToolMatch(tool: ToolSchema, fullQuery: string, terms: readonly string[]): number {
  const nameLower = tool.name.toLowerCase()
  const descLower = tool.description.toLowerCase()
  const props = asRecord(asRecord(tool.parameters)?.properties)
  const paramNamesLower = props ? Object.keys(props).join(' ').toLowerCase() : ''

  let score = 0
  if (nameLower === fullQuery) score += 200
  else if (nameLower.startsWith(fullQuery)) score += 120
  else if (nameLower.includes(fullQuery)) score += 90
  if (paramNamesLower.includes(fullQuery)) score += 40
  if (descLower.includes(fullQuery)) score += 30

  for (const term of terms) {
    if (!term) continue
    if (nameLower === term) score += 60
    else if (nameLower.startsWith(term) || nameLower.includes(`_${term}`) || nameLower.includes(`${term}_`)) score += 30
    else if (nameLower.includes(term)) score += 20
    if (paramNamesLower.includes(term)) score += 8
    if (descLower.includes(term)) score += 5
  }
  return score
}

const DISCOVER_FOOTER_TIP =
  `提示：通过 ${BRIDGE_CALL_TOOL_NAME}({ name: "<工具名>", arguments: { ... } }) 调用工具；`
  + `如需查看复杂对象或完整说明的原始 JSON Schema，可调用 ${BRIDGE_DISCOVER_TOOL_NAME}({ names: ["<工具名>", ...] })。`

/**
 * 桥内存本地实时执行 `dsh_discover_tools`：直接遍历当前作用域最新的 `tools`（`options.tools`）。
 */
export function discoverToolsLocally(
  tools: readonly ToolSchema[],
  rawArgs: Record<string, unknown> | undefined,
  options?: { stripPrefixRe?: RegExp; invalidArgsCode?: string; unknownToolCode?: string },
): { text: string; isError: boolean } {
  const invalidCode = options?.invalidArgsCode ?? 'AGY_BRIDGE_INVALID_ARGUMENTS'
  const unknownCode = options?.unknownToolCode ?? 'AGY_BRIDGE_UNKNOWN_TOOL'
  const stripPrefixRe = options?.stripPrefixRe

  if (rawArgs?.query !== undefined && rawArgs.query !== null && typeof rawArgs.query !== 'string') {
    return {
      text: `${invalidCode}: ${BRIDGE_DISCOVER_TOOL_NAME}.query 必须是字符串。`,
      isError: true,
    }
  }

  let rawNames: string[] = []
  if (rawArgs?.names !== undefined && rawArgs.names !== null) {
    if (Array.isArray(rawArgs.names) && rawArgs.names.every((item) => typeof item === 'string')) {
      rawNames = rawArgs.names as string[]
    } else if (typeof rawArgs.names === 'string') {
      rawNames = [rawArgs.names]
    } else {
      return {
        text: `${invalidCode}: ${BRIDGE_DISCOVER_TOOL_NAME}.names 必须是字符串数组。`,
        isError: true,
      }
    }
  } else if (typeof rawArgs?.name === 'string') {
    // 兼容模型偶发传入单数 { name: "<tool>" }
    rawNames = [rawArgs.name]
  }

  const requestedNames = rawNames.map((item) => item.trim()).filter((item) => item.length > 0)
  const query = typeof rawArgs?.query === 'string' ? rawArgs.query.trim() : ''

  const sections: string[] = []

  if (requestedNames.length > 0) {
    const found: ToolSchema[] = []
    const seenFound = new Set<string>()
    const unknown: string[] = []
    const seenUnknown = new Set<string>()

    for (const candidate of requestedNames) {
      const matched = resolveLiveTool(tools, candidate, stripPrefixRe)
      if (matched) {
        if (!seenFound.has(matched.name)) {
          seenFound.add(matched.name)
          found.push(matched)
        }
      } else {
        const cleaned = stripPrefixRe ? candidate.replace(stripPrefixRe, '') || candidate : candidate
        if (!seenUnknown.has(cleaned)) {
          seenUnknown.add(cleaned)
          unknown.push(cleaned)
        }
      }
    }

    if (found.length === 0 && !query) {
      return {
        text: `${unknownCode}: ${unknown.join(', ')}（当前会话实时工具表中不存在；可不带参数调用 ${BRIDGE_DISCOVER_TOOL_NAME} 查看全部 ${tools.length} 个可用工具）`,
        isError: true,
      }
    }
    if (found.length > 0) {
      sections.push(found.map((tool) => formatFullToolSchema(tool)).join('\n\n'))
    }
    if (unknown.length > 0) {
      sections.push(`未在当前会话实时工具表中找到：${unknown.join(', ')}`)
    }
  }

  if (query.length > 0) {
    const fullQuery = query.toLowerCase()
    const terms = fullQuery.split(/[\s,|]+/).filter((item) => item.length > 0)
    const matched = tools
      .map((tool, index) => ({ tool, index, score: scoreToolMatch(tool, fullQuery, terms) }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score || a.index - b.index)

    if (matched.length === 0) {
      sections.push(
        `未匹配到与 "${query}" 相关的 DSH 工具（当前会话共 ${tools.length} 个可用工具；可不带参数调用 ${BRIDGE_DISCOVER_TOOL_NAME} 查看完整实时工具目录）。`,
      )
    } else {
      sections.push([
        `匹配 "${query}" 的当前会话可用 DSH 工具（命中 ${matched.length} / 共 ${tools.length} 个）：`,
        ...matched.map((entry) => formatDirectoryEntry(entry.tool)),
        DISCOVER_FOOTER_TIP,
      ].join('\n'))
    }
  } else if (requestedNames.length === 0) {
    if (tools.length === 0) {
      sections.push('当前会话没有可用的 DSH 工具（共 0 个）。')
    } else {
      sections.push([
        `当前会话实时可用 DSH 工具（共 ${tools.length} 个）：`,
        ...tools.map((tool) => formatDirectoryEntry(tool)),
        DISCOVER_FOOTER_TIP,
      ].join('\n'))
    }
  }

  return {
    text: sections.join('\n\n'),
    isError: false,
  }
}
