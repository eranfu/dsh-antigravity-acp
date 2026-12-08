/**
 * 私有 loopback MCP 桥（v1.0 多会话并发 + 纯 2 入口实时动态发现版）。
 *
 * 核心设计：
 * - 每个对话作用域（`owner`）独立拥有 Bearer token、实时 `options.tools` 引用、HTTP 会话表、
 *   `pending` 挂起调用队列与 `onParked` 监听器，同一共享 ACP 进程上的多个并发对话互不干扰；
 * - 唯一真源：对 `agy` 永远只暴露 `dsh_discover_tools` 与 `dsh_call_tool` 两个固定入口，
 *   所有发现与参数校验均在调用当下直接读取 `scope.tools`（DSH 最新传入的 `options.tools`），
 *   彻底消除静态签名表、核心白名单、字节预算切分器与门卫派生名单的一致性漂移。
 */
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { gunzipSync } from 'node:zlib'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js'
import type { McpServer as AcpMcpServer } from '@agentclientprotocol/sdk'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import {
  matchesOtelToken,
  OTEL_AUTH_HEADER,
  OTEL_MAX_BODY_BYTES,
  OTEL_TRACES_PATH,
  parseOtlpTracesPayload,
} from './otel-receiver.js'
import type { OtelBridgeConfig, OtelUsageSample } from './otel-receiver.js'
export type { OtelBridgeConfig, OtelUsageSample }
import {
  BRIDGE_CALL_TOOL_NAME,
  BRIDGE_DISCOVER_TOOL_NAME,
  BRIDGE_EXPOSED_TOOL_SCHEMAS,
  MCP_TOOL_ALWAYS_LOAD_META,
  discoverToolsLocally,
  formatMissingParameterHints,
  inspectToolArguments,
  renderToolSignature,
} from '../session/tool-args.js'

export const AGY_BRIDGE_ERROR = {
  NOT_LISTENING: 'AGY_BRIDGE_NOT_LISTENING',
  UNAUTHORIZED: 'AGY_BRIDGE_UNAUTHORIZED',
  UNKNOWN_TOOL: 'AGY_BRIDGE_UNKNOWN_TOOL',
  CLOSED: 'AGY_BRIDGE_CLOSED',
  UNKNOWN_SESSION: 'AGY_BRIDGE_UNKNOWN_SESSION',
  INVALID_ARGUMENTS: 'AGY_BRIDGE_INVALID_ARGUMENTS',
} as const

export const BRIDGE_MCP_SERVER_NAME = 'dsh-tools'
/**
 * 生成一个桥实例专属的调用号前缀。
 *
 * [antigravity-acp team 2026-12-07 -06:00] 现象：一个会话切到 Gemini 后再切回来，
 * 历史就读不出来，界面报「stored log is corrupt: PTC dispatch repeats subCallId」。
 * 证据：本机会话里工具调用号是 `dsh-tools-<n>`，n 由每个桥实例自己的 `#callSeq`
 * 从 1 数起；适配器重载后实例重建，编号又从 1 开始，撞上本会话已经用过的编号
 * （实测 `dsh-tools-184`、`-186`、`-5` 各出现两次）。宿主把「同一个调用号出现两次」
 * 判成整份日志损坏，于是连历史一起打不开，尽管事件一条没丢。
 * 选择：前缀必须是**每个实例各取一份**，不能做成模块级常量——适配器重载发生在同一个
 * 进程里，模块级常量对前后两个实例是同一个值，等于没修（临时回归已实测到这一点，
 * 两个实例仍然给出同一个调用号）。递增计数保留，同一实例内仍可读。
 * 宿主只把调用号当不透明字符串，不解析格式。
 * 验证：临时回归用两个桥实例各取首个调用号断言互不相同，通过后按团队规则删除。
 */
const newCallIdNamespace = (): string => randomBytes(6).toString('hex')
export const BRIDGE_AUTH_HEADER = 'authorization'
export const BRIDGE_SESSION_HEADER = 'mcp-session-id'

const DEFAULT_SCOPE_OWNER = '__default__'
const MAX_SCOPES = 128
const ROUTER_PREFIX_RE = new RegExp(`^mcp_${BRIDGE_MCP_SERVER_NAME}_(?:[0-9a-f]{8}_)?`, 'i')

export function matchesBridgeToken(header: string | string[] | undefined, token: string): boolean {
  if (typeof header !== 'string') return false
  const expected = Buffer.from(`Bearer ${token}`, 'utf8')
  const actual = Buffer.from(header, 'utf8')
  if (actual.length !== expected.length) return false
  return timingSafeEqual(actual, expected)
}

export interface BridgeParkedCall {
  callId: string
  name: string
  arguments: string
}

export interface BridgeToolResult {
  callId: string
  text: string
  content?: CallToolResult['content']
  isError: boolean
}

interface PendingEntry {
  owner: string
  call: BridgeParkedCall
  settle: (result: CallToolResult) => void
}

interface HttpChannel {
  owner: string
  server: McpServer
  transport: StreamableHTTPServerTransport
}

interface BridgeScope {
  readonly owner: string
  token: string
  generation: number
  valid: boolean
  tools: readonly ToolSchema[]
  readonly sessions: Map<string, HttpChannel>
  readonly pending: Map<string, PendingEntry>
  readonly listeners: Set<(call: BridgeParkedCall) => void>
}

export interface ToolsListedDiagnostic {
  readonly owner: string
  readonly totalTools: number
  readonly exposedTools: number
}

export interface McpToolBridgeOptions {
  port?: number
  token?: string
  onToolsListed?: (diag: ToolsListedDiagnostic) => void
  onError?: (context: string, error: unknown) => void
}

export class McpToolBridge {
  readonly #requestedPort: number
  readonly #onToolsListed: ((diag: ToolsListedDiagnostic) => void) | undefined
  readonly #onError: ((context: string, error: unknown) => void) | undefined
  readonly #scopes = new Map<string, BridgeScope>()
  readonly #callOwners = new Map<string, string>()
  readonly #otelToken = randomBytes(32).toString('hex')
  readonly #otelListeners = new Set<(sample: OtelUsageSample) => void>()
  #http: Server | undefined
  #starting: Promise<void> | undefined
  #bound = false
  #closed = false
  #address: string | undefined
  #otelEndpoint: string | undefined
  #callSeq = 0
  /** 本实例专属的调用号前缀：实例重建即换新，调用号因此不会跨实例相撞。 */
  readonly #callIdNamespace = newCallIdNamespace()

  constructor(options: McpToolBridgeOptions = {}) {
    this.#requestedPort = options.port ?? 0
    this.#onToolsListed = options.onToolsListed
    this.#onError = options.onError
    this.#getOrCreateScope(DEFAULT_SCOPE_OWNER, options.token)
  }

  get url(): string | undefined { return this.#address }
  get listening(): boolean { return this.#bound }
  get otelConfig(): OtelBridgeConfig | undefined {
    return this.#otelEndpoint ? { endpoint: this.#otelEndpoint, token: this.#otelToken } : undefined
  }

  /** 订阅通过 `/v1/traces` 接收到的 `antigravity.gen_ai.usage` 实时用量样本；返回退订函数。 */
  onOtelUsage(listener: (sample: OtelUsageSample) => void): () => void {
    this.#otelListeners.add(listener)
    return () => { this.#otelListeners.delete(listener) }
  }

  tokenFor(owner = DEFAULT_SCOPE_OWNER): string {
    return this.#getOrCreateScope(owner).token
  }

  /** 订阅指定对话作用域的 park 事件；返回退订函数。 */
  onParked(ownerOrListener: string | ((call: BridgeParkedCall) => void), maybeListener?: (call: BridgeParkedCall) => void): () => void {
    const owner = typeof ownerOrListener === 'string' ? ownerOrListener : DEFAULT_SCOPE_OWNER
    const listener = typeof ownerOrListener === 'function' ? ownerOrListener : maybeListener!
    const scope = this.#getOrCreateScope(owner)
    scope.listeners.add(listener)
    return () => { scope.listeners.delete(listener) }
  }

  /** 实时更新当前对话作用域唯一权威的 `options.tools` 引用。 */
  publishTools(tools: readonly ToolSchema[], owner = DEFAULT_SCOPE_OWNER): void {
    const scope = this.#getOrCreateScope(owner)
    scope.tools = tools
  }

  hasScope(owner: string): boolean {
    return this.#scopes.get(owner)?.valid === true
  }

  /** 为新 ACP 会话准备隔离作用域：轮换该 owner 的 token 与代次，绝不影响其他并发对话。 */
  beginRound(tools: readonly ToolSchema[], owner = DEFAULT_SCOPE_OWNER): void {
    this.resetPending('已切换 ACP 回合', owner)
    const existing = this.#scopes.get(owner)
    if (existing) {
      existing.generation += 1
      existing.token = randomBytes(32).toString('hex')
      existing.valid = true
      existing.tools = tools
      this.#closeScopeChannels(existing)
      this.#touchScope(existing)
    } else {
      const created = this.#getOrCreateScope(owner)
      created.tools = tools
    }
  }

  /** 复用已有 ACP 会话：刷新该作用域的实时工具目录，保留 token 与既有 MCP 通道。 */
  activateRound(tools: readonly ToolSchema[], owner: string): boolean {
    const scope = this.#scopes.get(owner)
    if (!scope || !scope.valid) return false
    this.resetPending('已切换 ACP 回合', owner)
    scope.tools = tools
    this.#touchScope(scope)
    return true
  }

  /** 作废指定作用域的凭证、挂起调用与 HTTP 通道（不触碰其他对话）。 */
  invalidateScope(owner: string, reason: string): void {
    const scope = this.#scopes.get(owner)
    if (!scope) return
    scope.generation += 1
    scope.token = randomBytes(32).toString('hex')
    scope.valid = false
    scope.tools = []
    this.resetPending(reason, owner)
    this.#closeScopeChannels(scope)
  }

  /** 彻底释放指定对话作用域及其全部 HTTP 通道。 */
  releaseScope(owner: string): void {
    if (owner === DEFAULT_SCOPE_OWNER) return
    const scope = this.#scopes.get(owner)
    if (!scope) return
    this.resetPending('对话作用域已释放', owner)
    scope.generation += 1
    scope.valid = false
    scope.tools = []
    scope.listeners.clear()
    this.#closeScopeChannels(scope)
    this.#scopes.delete(owner)
  }

  acpRegistration(owner = DEFAULT_SCOPE_OWNER): AcpMcpServer[] {
    if (!this.#address) {
      throw new Error(`${AGY_BRIDGE_ERROR.NOT_LISTENING}: MCP 桥尚未监听，无法生成 ACP 注册信息`)
    }
    const scope = this.#getOrCreateScope(owner)
    return [{
      type: 'http',
      name: BRIDGE_MCP_SERVER_NAME,
      url: this.#address,
      headers: [{ name: BRIDGE_AUTH_HEADER, value: `Bearer ${scope.token}` }],
    }]
  }

  hasPending(callId: string): boolean {
    return this.#callOwners.has(callId)
  }

  async deliverResults(results: readonly BridgeToolResult[]): Promise<void> {
    if (this.#closed) throw new Error(`${AGY_BRIDGE_ERROR.CLOSED}: MCP 桥已关闭，无法回喂工具结果`)
    for (const result of results) {
      const owner = this.#callOwners.get(result.callId)
      const scope = owner === undefined ? undefined : this.#scopes.get(owner)
      const entry = scope?.pending.get(result.callId)
      if (!entry || !scope) {
        throw new Error(`${AGY_BRIDGE_ERROR.UNKNOWN_TOOL}: 未登记的 park 调用 ${result.callId}`)
      }
      scope.pending.delete(result.callId)
      this.#callOwners.delete(result.callId)
      entry.settle({
        content: result.content ?? [{ type: 'text', text: result.text }],
        isError: result.isError,
      })
    }
  }

  resetPending(reason: string, owner?: string): void {
    const scopes = owner === undefined
      ? [...this.#scopes.values()]
      : (this.#scopes.has(owner) ? [this.#scopes.get(owner)!] : [])
    for (const scope of scopes) {
      for (const [callId, entry] of scope.pending) {
        this.#callOwners.delete(callId)
        entry.settle({ content: [{ type: 'text', text: reason }], isError: true })
      }
      scope.pending.clear()
    }
  }

  async start(): Promise<void> {
    if (this.#closed) throw new Error(`${AGY_BRIDGE_ERROR.CLOSED}: MCP 桥已关闭`)
    if (this.#bound) return
    if (this.#starting) return this.#starting
    const run = (async () => {
      const http = createServer((req: IncomingMessage, res: ServerResponse) => {
        this.#handleHttp(req, res).catch((error) => {
          this.#onError?.('HTTP 请求处理异常', error)
          if (!res.headersSent) res.statusCode = 500
          if (!res.writableEnded) res.end()
        })
      })
      http.on('error', () => undefined)
      try {
        await new Promise<void>((resolve, reject) => {
          http.once('error', reject)
          http.listen(this.#requestedPort, '127.0.0.1', () => {
            http.removeListener('error', reject)
            resolve()
          })
        })
      } catch (error) {
        await new Promise<void>((resolve) => http.close(() => resolve())).catch(() => undefined)
        throw error
      }
      if (this.#closed) {
        await new Promise<void>((resolve) => {
          http.close(() => resolve())
          http.closeIdleConnections?.()
          http.closeAllConnections?.()
        })
        throw new Error(`${AGY_BRIDGE_ERROR.CLOSED}: MCP 桥在启动期间已关闭`)
      }
      this.#http = http
      const address = http.address() as AddressInfo | null
      const port = address?.port ?? this.#requestedPort
      this.#otelEndpoint = `http://127.0.0.1:${port}`
      this.#address = `${this.#otelEndpoint}/mcp`
      this.#bound = true
    })()
    this.#starting = run
    try {
      await run
    } finally {
      if (this.#starting === run) this.#starting = undefined
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    await this.#starting?.catch(() => undefined)
    this.resetPending(`${AGY_BRIDGE_ERROR.CLOSED}: MCP 桥已关闭，未执行的工具调用作废`)
    const http = this.#http
    this.#http = undefined
    if (http) {
      await new Promise<void>((resolve) => {
        http.close(() => resolve())
        http.closeIdleConnections?.()
        http.closeAllConnections?.()
      })
    }
    const channels: HttpChannel[] = []
    for (const scope of this.#scopes.values()) {
      channels.push(...scope.sessions.values())
      scope.sessions.clear()
      scope.listeners.clear()
      scope.valid = false
      scope.tools = []
    }
    await Promise.all(channels.map((channel) => this.#closeChannelQuietly(channel)))
    this.#otelListeners.clear()
    this.#otelEndpoint = undefined
    this.#address = undefined
    this.#bound = false
  }

  /* ── 内部实现 ────────────────────────────────────────────────────── */

  #getOrCreateScope(owner: string, initialToken?: string): BridgeScope {
    const existing = this.#scopes.get(owner)
    if (existing) {
      this.#touchScope(existing)
      return existing
    }
    const created: BridgeScope = {
      owner,
      token: initialToken ?? randomBytes(32).toString('hex'),
      generation: 0,
      valid: true,
      tools: [],
      sessions: new Map(),
      pending: new Map(),
      listeners: new Set(),
    }
    this.#scopes.set(owner, created)
    this.#evictOverflowScopes()
    return created
  }

  #touchScope(scope: BridgeScope): void {
    this.#scopes.delete(scope.owner)
    this.#scopes.set(scope.owner, scope)
  }

  #evictOverflowScopes(): void {
    while (this.#scopes.size > MAX_SCOPES) {
      let victim: BridgeScope | undefined
      for (const candidate of this.#scopes.values()) {
        if (candidate.owner === DEFAULT_SCOPE_OWNER) continue
        if (candidate.pending.size > 0 || candidate.listeners.size > 0) continue
        victim = candidate
        break
      }
      if (!victim) break
      victim.generation += 1
      victim.valid = false
      victim.tools = []
      this.#closeScopeChannels(victim)
      this.#scopes.delete(victim.owner)
    }
  }

  #closeChannelQuietly(channel: HttpChannel): Promise<void> {
    return Promise.all([
      channel.transport.close().catch(() => undefined),
      channel.server.close().catch(() => undefined),
    ]).then(() => undefined)
  }

  #closeScopeChannels(scope: BridgeScope): void {
    const channels = [...scope.sessions.values()]
    scope.sessions.clear()
    for (const channel of channels) {
      void this.#closeChannelQuietly(channel)
    }
  }

  #resolveScopeByAuth(header: string | string[] | undefined): BridgeScope | undefined {
    let matched: BridgeScope | undefined
    for (const scope of this.#scopes.values()) {
      if (scope.valid && matchesBridgeToken(header, scope.token)) matched = scope
    }
    return matched
  }

  async #handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const pathname = (req.url ?? '').split('?')[0] ?? ''
    if (pathname === OTEL_TRACES_PATH) {
      await this.#handleOtelTraces(req, res)
      return
    }
    const scope = this.#resolveScopeByAuth(req.headers[BRIDGE_AUTH_HEADER])
    if (!scope) {
      res.statusCode = 401
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message: AGY_BRIDGE_ERROR.UNAUTHORIZED }, id: null }))
      return
    }
    let channel: HttpChannel | undefined
    const sessionId = req.headers[BRIDGE_SESSION_HEADER]
    if (typeof sessionId === 'string' && sessionId.length > 0) {
      channel = scope.sessions.get(sessionId)
      if (!channel) {
        res.statusCode = 404
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          error: { code: -32001, message: `${AGY_BRIDGE_ERROR.UNKNOWN_SESSION}: 未知的 MCP 会话` },
          id: null,
        }))
        return
      }
    } else {
      channel = await this.#createHttpChannel(scope)
    }
    try {
      await channel.transport.handleRequest(req, res)
    } catch (error) {
      this.#onError?.('MCP transport 处理失败', error)
      if (!res.headersSent) {
        res.statusCode = 500
        res.end()
      }
    } finally {
      if (!channel.transport.sessionId) {
        await channel.transport.close().catch(() => undefined)
      }
    }
  }

  async #handleOtelTraces(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'POST') {
      res.statusCode = 405
      res.end()
      return
    }
    if (!matchesOtelToken(req.headers[OTEL_AUTH_HEADER], this.#otelToken)) {
      res.statusCode = 401
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ error: AGY_BRIDGE_ERROR.UNAUTHORIZED }))
      return
    }

    const chunks: Buffer[] = []
    let totalBytes = 0
    let tooLarge = false
    for await (const rawChunk of req) {
      const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk)
      totalBytes += buf.length
      if (totalBytes > OTEL_MAX_BODY_BYTES) {
        tooLarge = true
        break
      }
      chunks.push(buf)
    }
    if (tooLarge) {
      res.statusCode = 413
      res.end()
      return
    }

    if (chunks.length > 0 && this.#otelListeners.size > 0) {
      try {
        let body: Buffer = Buffer.concat(chunks)
        const encoding = typeof req.headers['content-encoding'] === 'string'
          ? req.headers['content-encoding'].trim().toLowerCase()
          : ''
        if (encoding === 'gzip') body = gunzipSync(body)
        const parsed = JSON.parse(body.toString('utf8')) as unknown
        for (const sample of parseOtlpTracesPayload(parsed)) {
          for (const listener of this.#otelListeners) {
            try {
              listener(sample)
            } catch (error) {
              this.#onError?.('OTel 用量回调执行异常', error)
            }
          }
        }
      } catch {
        // 畸形或非 JSON 追踪帧静默忽略，绝不因观测链路影响主对话与 MCP 桥。
      }
    }

    res.statusCode = 200
    res.setHeader('content-type', 'application/json')
    res.end('{}')
  }

  async #createHttpChannel(scope: BridgeScope): Promise<HttpChannel> {
    const server = this.#createServer(scope)
    let channel: HttpChannel | undefined
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (sessionId) => {
        if (channel) scope.sessions.set(sessionId, channel)
      },
    })
    channel = { owner: scope.owner, server, transport }
    transport.onclose = () => {
      const closedId = transport.sessionId
      if (closedId && scope.sessions.get(closedId) === channel) scope.sessions.delete(closedId)
      void server.close().catch(() => undefined)
    }
    await server.connect(transport)
    return channel
  }

  #createServer(scope: BridgeScope): McpServer {
    const generation = scope.generation
    const server = new McpServer({ name: BRIDGE_MCP_SERVER_NAME, version: '1.0.0' }, { capabilities: { tools: {} } })
    server.server.setRequestHandler(ListToolsRequestSchema, () => {
      if (!scope.valid || generation !== scope.generation) return { tools: [] }
      return { tools: this.#mcpTools(scope) }
    })
    server.server.setRequestHandler(CallToolRequestSchema, (request) =>
      this.#handleToolCall(scope, request.params.name, request.params.arguments, generation),
    )
    return server
  }

  #mcpTools(scope: BridgeScope): Tool[] {
    this.#onToolsListed?.({
      owner: scope.owner,
      totalTools: scope.tools.length,
      exposedTools: BRIDGE_EXPOSED_TOOL_SCHEMAS.length,
    })
    return BRIDGE_EXPOSED_TOOL_SCHEMAS.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.parameters as Tool['inputSchema'],
      _meta: { ...MCP_TOOL_ALWAYS_LOAD_META },
    }))
  }

  #parseSuppliedArguments(supplied: unknown): { ok: true; args: Record<string, unknown> } | { ok: false; message: string } {
    if (supplied === undefined || supplied === null) {
      return { ok: true, args: {} }
    }
    if (typeof supplied === 'string') {
      const trimmed = supplied.trim()
      if (!trimmed) return { ok: true, args: {} }
      try {
        const parsed: unknown = JSON.parse(trimmed)
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return { ok: true, args: parsed as Record<string, unknown> }
        }
      } catch {
        // 下方统一报 INVALID_ARGUMENTS
      }
      return {
        ok: false,
        message: `${AGY_BRIDGE_ERROR.INVALID_ARGUMENTS}: ${BRIDGE_CALL_TOOL_NAME}.arguments 必须是合法 JSON 对象。`,
      }
    }
    if (typeof supplied === 'object' && !Array.isArray(supplied)) {
      return { ok: true, args: supplied as Record<string, unknown> }
    }
    return {
      ok: false,
      message: `${AGY_BRIDGE_ERROR.INVALID_ARGUMENTS}: ${BRIDGE_CALL_TOOL_NAME}.arguments 必须是 JSON 对象。`,
    }
  }

  #handleToolCall(
    scope: BridgeScope,
    name: string,
    args: Record<string, unknown> | undefined,
    generation: number,
  ): Promise<CallToolResult> {
    if (this.#closed || !scope.valid || generation !== scope.generation) {
      return Promise.resolve({
        content: [{ type: 'text', text: `${this.#closed ? AGY_BRIDGE_ERROR.CLOSED : AGY_BRIDGE_ERROR.UNKNOWN_TOOL}: ${name}` }],
        isError: true,
      })
    }

    if (name === BRIDGE_DISCOVER_TOOL_NAME) {
      const result = discoverToolsLocally(scope.tools, args, {
        stripPrefixRe: ROUTER_PREFIX_RE,
        invalidArgsCode: AGY_BRIDGE_ERROR.INVALID_ARGUMENTS,
        unknownToolCode: AGY_BRIDGE_ERROR.UNKNOWN_TOOL,
      })
      return Promise.resolve({
        content: [{ type: 'text', text: result.text }],
        isError: result.isError,
      })
    }

    if (name !== BRIDGE_CALL_TOOL_NAME) {
      return Promise.resolve({
        content: [{
          type: 'text',
          text: `${AGY_BRIDGE_ERROR.UNKNOWN_TOOL}: ${name}（本桥仅暴露 ${BRIDGE_DISCOVER_TOOL_NAME} 与 ${BRIDGE_CALL_TOOL_NAME} 两个固定入口；请通过 ${BRIDGE_CALL_TOOL_NAME}({ name: "<DSH 工具名>", arguments: ... }) 调用 DSH 工具）`,
        }],
        isError: true,
      })
    }

    if (args && Object.hasOwn(args, 'describe')) {
      return Promise.resolve({ content: [{ type: 'text', text: 'Use dsh_discover_tools({names:[name]}) to inspect a tool. No tool was called.' }], isError: true })
    }
    const rawName = typeof args?.name === 'string' ? args.name.trim() : ''
    if (!rawName) {
      return Promise.resolve({
        content: [{
          type: 'text',
          text: `${AGY_BRIDGE_ERROR.INVALID_ARGUMENTS}: ${BRIDGE_CALL_TOOL_NAME} 缺少必填参数 name（目标 DSH 工具名，可由 ${BRIDGE_DISCOVER_TOOL_NAME} 实时获取）。`,
        }],
        isError: true,
      })
    }

    const parsedArgs = this.#parseSuppliedArguments(args?.arguments)
    if (!parsedArgs.ok) {
      return Promise.resolve({
        content: [{ type: 'text', text: parsedArgs.message }],
        isError: true,
      })
    }
    const resolvedArgs = parsedArgs.args

    const tool = scope.tools.find((candidate) => candidate.name === rawName)
    if (!tool) {
      return Promise.resolve({
        content: [{
          type: 'text',
          text: `${AGY_BRIDGE_ERROR.UNKNOWN_TOOL}: ${rawName}（当前会话实时工具表中不存在该工具；请先调用 ${BRIDGE_DISCOVER_TOOL_NAME} 查询当前可用工具名）`,
        }],
        isError: true,
      })
    }

    const { missing } = inspectToolArguments(tool, resolvedArgs)
    if (missing.length > 0) {
      const hints = formatMissingParameterHints(tool, missing)
      return Promise.resolve({
        content: [{
          type: 'text',
          text: `${AGY_BRIDGE_ERROR.INVALID_ARGUMENTS}: ${tool.name} 缺少必填参数 ${missing.join(', ')}。实时签名：${renderToolSignature(tool)}。${hints}\n请补齐后重新调用。`,
        }],
        isError: true,
      })
    }

    // 前缀保证跨实例唯一：适配器重载后计数器归零，只靠递增会撞上本会话已用过的调用号，
    // 宿主据此判定整份会话日志损坏（见 newCallIdNamespace 的说明）。
    const callId = `${BRIDGE_MCP_SERVER_NAME}-${this.#callIdNamespace}-${++this.#callSeq}`
    const call: BridgeParkedCall = { callId, name: tool.name, arguments: JSON.stringify(resolvedArgs) }
    return new Promise<CallToolResult>((resolve) => {
      scope.pending.set(callId, {
        owner: scope.owner,
        call,
        settle: resolve,
      })
      this.#callOwners.set(callId, scope.owner)
      for (const listener of scope.listeners) listener(call)
    })
  }
}
