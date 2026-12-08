/**
 * 私有 loopback MCP 桥（v1.0 真正多会话并发版）。
 *
 * 相比旧版的核心改造（方案 A）：
 * - 每个对话作用域（`owner`）独立拥有 Bearer token、工具目录、HTTP 会话表、
 *   `pending` 挂起调用队列与 `onParked` 监听器；
 * - 彻底移除全局单一 `#activeOwner` 瓶颈：同一共享 ACP 进程上的多个并发对话
 *   可同时运行回合、同时 park 工具调用、独立回喂与独立取消，互不干扰。
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { BRIDGE_ROUTER_TOOL_NAME, MCP_TOOL_ALWAYS_LOAD_META, formatFullToolSchema, formatMissingParameterHints, inspectToolArguments, planExposedTools, renderToolSignature, safeKeyNames, } from '../session/tool-args.js';
export const AGY_BRIDGE_ERROR = {
    NOT_LISTENING: 'AGY_BRIDGE_NOT_LISTENING',
    UNAUTHORIZED: 'AGY_BRIDGE_UNAUTHORIZED',
    UNKNOWN_TOOL: 'AGY_BRIDGE_UNKNOWN_TOOL',
    CLOSED: 'AGY_BRIDGE_CLOSED',
    UNKNOWN_SESSION: 'AGY_BRIDGE_UNKNOWN_SESSION',
    INVALID_ARGUMENTS: 'AGY_BRIDGE_INVALID_ARGUMENTS',
};
export const BRIDGE_MCP_SERVER_NAME = 'dsh-tools';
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
const newCallIdNamespace = () => randomBytes(6).toString('hex');
export const BRIDGE_AUTH_HEADER = 'authorization';
export const BRIDGE_SESSION_HEADER = 'mcp-session-id';
const DEFAULT_SCOPE_OWNER = '__default__';
const MAX_SCOPES = 128;
export function matchesBridgeToken(header, token) {
    if (typeof header !== 'string')
        return false;
    const expected = Buffer.from(`Bearer ${token}`, 'utf8');
    const actual = Buffer.from(header, 'utf8');
    if (actual.length !== expected.length)
        return false;
    return timingSafeEqual(actual, expected);
}
const EMPTY_PLAN = {
    exposed: [],
    routedNames: [],
    rawBytes: 0,
    exposedBytes: 0,
    estimatedAgyBytes: 0,
    estimatedAgyTokens: 0,
    compacted: false,
};
const ROUTER_PREFIX_RE = new RegExp(`^mcp_${BRIDGE_MCP_SERVER_NAME}_(?:[0-9a-f]{8}_)?`, 'i');
function fingerprintTools(tools) {
    if (tools.length === 0)
        return '';
    return createHash('sha256').update(JSON.stringify(tools)).digest('hex');
}
export class McpToolBridge {
    #requestedPort;
    #onToolsListed;
    #onError;
    #scopes = new Map();
    #callOwners = new Map();
    #http;
    #starting;
    #bound = false;
    #closed = false;
    #address;
    #callSeq = 0;
    /** 本实例专属的调用号前缀：实例重建即换新，调用号因此不会跨实例相撞。 */
    #callIdNamespace = newCallIdNamespace();
    constructor(options = {}) {
        this.#requestedPort = options.port ?? 0;
        this.#onToolsListed = options.onToolsListed;
        this.#onError = options.onError;
        this.#getOrCreateScope(DEFAULT_SCOPE_OWNER, options.token);
    }
    get url() { return this.#address; }
    get listening() { return this.#bound; }
    tokenFor(owner = DEFAULT_SCOPE_OWNER) {
        return this.#getOrCreateScope(owner).token;
    }
    /** 订阅指定对话作用域的 park 事件；返回退订函数。 */
    onParked(ownerOrListener, maybeListener) {
        const owner = typeof ownerOrListener === 'string' ? ownerOrListener : DEFAULT_SCOPE_OWNER;
        const listener = typeof ownerOrListener === 'function' ? ownerOrListener : maybeListener;
        const scope = this.#getOrCreateScope(owner);
        scope.listeners.add(listener);
        return () => { scope.listeners.delete(listener); };
    }
    publishTools(tools, owner = DEFAULT_SCOPE_OWNER) {
        const scope = this.#getOrCreateScope(owner);
        this.#updateScopeTools(scope, tools, true);
    }
    /** 暴露给 `agy` 的实际 MCP 工具清单（溢出时含合成路由工具 `dsh_call_tool`），供权限识别放行使用。 */
    exposedToolSchemas(owner = DEFAULT_SCOPE_OWNER) {
        return this.#scopes.get(owner)?.exposedPlan.exposed ?? [];
    }
    exposedToolNames(owner = DEFAULT_SCOPE_OWNER) {
        return this.exposedToolSchemas(owner).map((tool) => tool.name);
    }
    exposedToolsPlan(owner = DEFAULT_SCOPE_OWNER) {
        return this.#scopes.get(owner)?.exposedPlan ?? EMPTY_PLAN;
    }
    hasScope(owner) {
        return this.#scopes.get(owner)?.valid === true;
    }
    /** 为新 ACP 会话准备隔离作用域：轮换该 owner 的 token 与代次，绝不影响其他并发对话。 */
    beginRound(tools, owner = DEFAULT_SCOPE_OWNER) {
        this.resetPending('已切换 ACP 回合', owner);
        const existing = this.#scopes.get(owner);
        if (existing) {
            existing.generation += 1;
            existing.token = randomBytes(32).toString('hex');
            existing.valid = true;
            existing.lastListedVersion = undefined;
            existing.lastNotifiedVersion = undefined;
            this.#updateScopeTools(existing, tools, false);
            this.#closeScopeChannels(existing);
            this.#touchScope(existing);
        }
        else {
            const created = this.#getOrCreateScope(owner);
            this.#updateScopeTools(created, tools, false);
        }
    }
    /** 复用已有 ACP 会话：仅刷新该作用域的工具目录，保留 token 与既有 MCP 通道。 */
    activateRound(tools, owner) {
        const scope = this.#scopes.get(owner);
        if (!scope || !scope.valid)
            return false;
        this.resetPending('已切换 ACP 回合', owner);
        this.#updateScopeTools(scope, tools, true);
        this.#touchScope(scope);
        return true;
    }
    /** 作废指定作用域的凭证、挂起调用与 HTTP 通道（不触碰其他对话）。 */
    invalidateScope(owner, reason) {
        const scope = this.#scopes.get(owner);
        if (!scope)
            return;
        scope.generation += 1;
        scope.token = randomBytes(32).toString('hex');
        scope.valid = false;
        scope.tools = [];
        scope.exposedPlan = EMPTY_PLAN;
        scope.toolsFingerprint = '';
        scope.lastListedVersion = undefined;
        scope.lastNotifiedVersion = undefined;
        this.resetPending(reason, owner);
        this.#closeScopeChannels(scope);
    }
    /** 彻底释放指定对话作用域及其全部 HTTP 通道。 */
    releaseScope(owner) {
        if (owner === DEFAULT_SCOPE_OWNER)
            return;
        const scope = this.#scopes.get(owner);
        if (!scope)
            return;
        this.resetPending('对话作用域已释放', owner);
        scope.generation += 1;
        scope.valid = false;
        scope.tools = [];
        scope.exposedPlan = EMPTY_PLAN;
        scope.toolsFingerprint = '';
        scope.lastListedVersion = undefined;
        scope.lastNotifiedVersion = undefined;
        scope.listeners.clear();
        this.#closeScopeChannels(scope);
        this.#scopes.delete(owner);
    }
    acpRegistration(owner = DEFAULT_SCOPE_OWNER) {
        if (!this.#address) {
            throw new Error(`${AGY_BRIDGE_ERROR.NOT_LISTENING}: MCP 桥尚未监听，无法生成 ACP 注册信息`);
        }
        const scope = this.#getOrCreateScope(owner);
        return [{
                type: 'http',
                name: BRIDGE_MCP_SERVER_NAME,
                url: this.#address,
                headers: [{ name: BRIDGE_AUTH_HEADER, value: `Bearer ${scope.token}` }],
            }];
    }
    hasPending(callId) {
        return this.#callOwners.has(callId);
    }
    async deliverResults(results) {
        if (this.#closed)
            throw new Error(`${AGY_BRIDGE_ERROR.CLOSED}: MCP 桥已关闭，无法回喂工具结果`);
        for (const result of results) {
            const owner = this.#callOwners.get(result.callId);
            const scope = owner === undefined ? undefined : this.#scopes.get(owner);
            const entry = scope?.pending.get(result.callId);
            if (!entry || !scope) {
                throw new Error(`${AGY_BRIDGE_ERROR.UNKNOWN_TOOL}: 未登记的 park 调用 ${result.callId}`);
            }
            scope.pending.delete(result.callId);
            this.#callOwners.delete(result.callId);
            // 真机 1.5.21 实测：`agy` 不维持独立 GET SSE，但在 `tools/call` 响应 SSE 流内推送
            // `notifications/tools/list_changed` 会立刻触发重拉 `tools/list`。
            if (entry.sendNotification
                && scope.lastListedVersion !== undefined
                && scope.toolsVersion > scope.lastListedVersion
                && scope.lastNotifiedVersion !== scope.toolsVersion) {
                scope.lastNotifiedVersion = scope.toolsVersion;
                await entry.sendNotification({ method: 'notifications/tools/list_changed' }).catch(() => undefined);
            }
            entry.settle({
                content: result.content ?? [{ type: 'text', text: result.text }],
                isError: result.isError,
            });
        }
    }
    resetPending(reason, owner) {
        const scopes = owner === undefined
            ? [...this.#scopes.values()]
            : (this.#scopes.has(owner) ? [this.#scopes.get(owner)] : []);
        for (const scope of scopes) {
            for (const [callId, entry] of scope.pending) {
                this.#callOwners.delete(callId);
                entry.settle({ content: [{ type: 'text', text: reason }], isError: true });
            }
            scope.pending.clear();
        }
    }
    async start() {
        if (this.#closed)
            throw new Error(`${AGY_BRIDGE_ERROR.CLOSED}: MCP 桥已关闭`);
        if (this.#bound)
            return;
        if (this.#starting)
            return this.#starting;
        const run = (async () => {
            const http = createServer((req, res) => {
                this.#handleHttp(req, res).catch((error) => {
                    this.#onError?.('HTTP 请求处理异常', error);
                    if (!res.headersSent)
                        res.statusCode = 500;
                    if (!res.writableEnded)
                        res.end();
                });
            });
            http.on('error', () => undefined);
            try {
                await new Promise((resolve, reject) => {
                    http.once('error', reject);
                    http.listen(this.#requestedPort, '127.0.0.1', () => {
                        http.removeListener('error', reject);
                        resolve();
                    });
                });
            }
            catch (error) {
                await new Promise((resolve) => http.close(() => resolve())).catch(() => undefined);
                throw error;
            }
            if (this.#closed) {
                await new Promise((resolve) => {
                    http.close(() => resolve());
                    http.closeIdleConnections?.();
                    http.closeAllConnections?.();
                });
                throw new Error(`${AGY_BRIDGE_ERROR.CLOSED}: MCP 桥在启动期间已关闭`);
            }
            this.#http = http;
            const address = http.address();
            this.#address = `http://127.0.0.1:${address?.port ?? this.#requestedPort}/mcp`;
            this.#bound = true;
        })();
        this.#starting = run;
        try {
            await run;
        }
        finally {
            if (this.#starting === run)
                this.#starting = undefined;
        }
    }
    async close() {
        if (this.#closed)
            return;
        this.#closed = true;
        await this.#starting?.catch(() => undefined);
        this.resetPending(`${AGY_BRIDGE_ERROR.CLOSED}: MCP 桥已关闭，未执行的工具调用作废`);
        const http = this.#http;
        this.#http = undefined;
        if (http) {
            await new Promise((resolve) => {
                http.close(() => resolve());
                http.closeIdleConnections?.();
                http.closeAllConnections?.();
            });
        }
        const channels = [];
        for (const scope of this.#scopes.values()) {
            channels.push(...scope.sessions.values());
            scope.sessions.clear();
            scope.listeners.clear();
            scope.valid = false;
            scope.tools = [];
            scope.exposedPlan = EMPTY_PLAN;
        }
        await Promise.all(channels.map((channel) => this.#closeChannelQuietly(channel)));
        this.#address = undefined;
        this.#bound = false;
    }
    /* ── 内部实现 ────────────────────────────────────────────────────── */
    #getOrCreateScope(owner, initialToken) {
        const existing = this.#scopes.get(owner);
        if (existing) {
            this.#touchScope(existing);
            return existing;
        }
        const created = {
            owner,
            token: initialToken ?? randomBytes(32).toString('hex'),
            generation: 0,
            valid: true,
            tools: [],
            exposedPlan: EMPTY_PLAN,
            toolsFingerprint: '',
            toolsVersion: 0,
            lastListedVersion: undefined,
            lastNotifiedVersion: undefined,
            sessions: new Map(),
            pending: new Map(),
            listeners: new Set(),
        };
        this.#scopes.set(owner, created);
        this.#evictOverflowScopes();
        return created;
    }
    #touchScope(scope) {
        this.#scopes.delete(scope.owner);
        this.#scopes.set(scope.owner, scope);
    }
    #evictOverflowScopes() {
        while (this.#scopes.size > MAX_SCOPES) {
            let victim;
            for (const candidate of this.#scopes.values()) {
                if (candidate.owner === DEFAULT_SCOPE_OWNER)
                    continue;
                if (candidate.pending.size > 0 || candidate.listeners.size > 0)
                    continue;
                victim = candidate;
                break;
            }
            if (!victim)
                break;
            victim.generation += 1;
            victim.valid = false;
            victim.tools = [];
            victim.exposedPlan = EMPTY_PLAN;
            this.#closeScopeChannels(victim);
            this.#scopes.delete(victim.owner);
        }
    }
    #closeChannelQuietly(channel) {
        return Promise.all([
            channel.transport.close().catch(() => undefined),
            channel.server.close().catch(() => undefined),
        ]).then(() => undefined);
    }
    #closeScopeChannels(scope) {
        const channels = [...scope.sessions.values()];
        scope.sessions.clear();
        for (const channel of channels) {
            void this.#closeChannelQuietly(channel);
        }
    }
    #resolveScopeByAuth(header) {
        let matched;
        for (const scope of this.#scopes.values()) {
            if (scope.valid && matchesBridgeToken(header, scope.token))
                matched = scope;
        }
        return matched;
    }
    async #handleHttp(req, res) {
        const scope = this.#resolveScopeByAuth(req.headers[BRIDGE_AUTH_HEADER]);
        if (!scope) {
            res.statusCode = 401;
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message: AGY_BRIDGE_ERROR.UNAUTHORIZED }, id: null }));
            return;
        }
        let channel;
        const sessionId = req.headers[BRIDGE_SESSION_HEADER];
        if (typeof sessionId === 'string' && sessionId.length > 0) {
            channel = scope.sessions.get(sessionId);
            if (!channel) {
                res.statusCode = 404;
                res.setHeader('content-type', 'application/json');
                res.end(JSON.stringify({
                    jsonrpc: '2.0',
                    error: { code: -32001, message: `${AGY_BRIDGE_ERROR.UNKNOWN_SESSION}: 未知的 MCP 会话` },
                    id: null,
                }));
                return;
            }
        }
        else {
            channel = await this.#createHttpChannel(scope);
        }
        try {
            await channel.transport.handleRequest(req, res);
        }
        catch (error) {
            this.#onError?.('MCP transport 处理失败', error);
            if (!res.headersSent) {
                res.statusCode = 500;
                res.end();
            }
        }
        finally {
            if (!channel.transport.sessionId) {
                await channel.transport.close().catch(() => undefined);
            }
        }
    }
    async #createHttpChannel(scope) {
        const server = this.#createServer(scope);
        let channel;
        const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: () => randomUUID(),
            onsessioninitialized: (sessionId) => {
                if (channel)
                    scope.sessions.set(sessionId, channel);
            },
        });
        channel = { owner: scope.owner, server, transport };
        transport.onclose = () => {
            const closedId = transport.sessionId;
            if (closedId && scope.sessions.get(closedId) === channel)
                scope.sessions.delete(closedId);
            void server.close().catch(() => undefined);
        };
        await server.connect(transport);
        return channel;
    }
    #updateScopeTools(scope, tools, notifyStandalone) {
        const nextFp = fingerprintTools(tools);
        scope.tools = [...tools];
        if (nextFp === scope.toolsFingerprint && (tools.length === 0 || scope.exposedPlan.exposed.length > 0))
            return;
        scope.exposedPlan = planExposedTools(scope.tools);
        if (nextFp === scope.toolsFingerprint)
            return;
        scope.toolsFingerprint = nextFp;
        scope.toolsVersion += 1;
        if (notifyStandalone
            && scope.lastListedVersion !== undefined
            && scope.toolsVersion > scope.lastListedVersion
            && scope.pending.size === 0) {
            this.#notifyStandaloneChannels(scope);
        }
    }
    #notifyStandaloneChannels(scope) {
        for (const channel of scope.sessions.values()) {
            void channel.server.server.sendToolListChanged().catch(() => undefined);
        }
    }
    #createServer(scope) {
        const generation = scope.generation;
        const server = new McpServer({ name: BRIDGE_MCP_SERVER_NAME, version: '1.0.0' }, { capabilities: { tools: { listChanged: true } } });
        server.server.setRequestHandler(ListToolsRequestSchema, () => {
            if (!scope.valid || generation !== scope.generation)
                return { tools: [] };
            scope.lastListedVersion = scope.toolsVersion;
            return { tools: this.#mcpTools(scope) };
        });
        server.server.setRequestHandler(CallToolRequestSchema, (request, extra) => this.#parkCall(scope, request.params.name, request.params.arguments, generation, extra?.sendNotification
            ? (notification) => extra.sendNotification(notification)
            : undefined));
        return server;
    }
    #mcpTools(scope) {
        const plan = scope.exposedPlan;
        this.#onToolsListed?.({
            owner: scope.owner,
            totalTools: scope.tools.length,
            exposedTools: plan.exposed.length,
            routedTools: plan.routedNames.length,
            rawBytes: plan.rawBytes,
            exposedBytes: plan.exposedBytes,
            estimatedAgyBytes: plan.estimatedAgyBytes,
            estimatedAgyTokens: plan.estimatedAgyTokens,
            compacted: plan.compacted,
        });
        return plan.exposed.map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.parameters,
            _meta: { ...MCP_TOOL_ALWAYS_LOAD_META },
        }));
    }
    #unwrapRouterCall(scope, rawArgs) {
        const rawName = typeof rawArgs?.name === 'string' ? rawArgs.name.trim() : '';
        if (!rawName) {
            return {
                ok: false,
                message: `${AGY_BRIDGE_ERROR.INVALID_ARGUMENTS}: ${BRIDGE_ROUTER_TOOL_NAME} 缺少必填参数 name（目标 DSH 工具短名）。`,
            };
        }
        const targetName = rawName.replace(ROUTER_PREFIX_RE, '');
        if (!scope.tools.some((tool) => tool.name === targetName)) {
            return {
                ok: false,
                message: `${AGY_BRIDGE_ERROR.UNKNOWN_TOOL}: ${targetName}（请对照 <dsh-tool-signatures> 中的准确工具短名）`,
            };
        }
        const supplied = rawArgs?.arguments;
        if (supplied === undefined || supplied === null) {
            return { ok: true, name: targetName, args: {} };
        }
        if (typeof supplied === 'string') {
            const trimmed = supplied.trim();
            if (!trimmed)
                return { ok: true, name: targetName, args: {} };
            try {
                const parsed = JSON.parse(trimmed);
                if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
                    return { ok: true, name: targetName, args: parsed };
                }
            }
            catch {
                // 下方统一报 INVALID_ARGUMENTS
            }
            return {
                ok: false,
                message: `${AGY_BRIDGE_ERROR.INVALID_ARGUMENTS}: ${BRIDGE_ROUTER_TOOL_NAME}.arguments 必须是合法 JSON 对象。`,
            };
        }
        if (typeof supplied === 'object' && !Array.isArray(supplied)) {
            return { ok: true, name: targetName, args: supplied };
        }
        return {
            ok: false,
            message: `${AGY_BRIDGE_ERROR.INVALID_ARGUMENTS}: ${BRIDGE_ROUTER_TOOL_NAME}.arguments 必须是 JSON 对象。`,
        };
    }
    #describeToolsLocally(scope, rawNames) {
        const cleaned = rawNames
            .map((item) => item.trim().replace(ROUTER_PREFIX_RE, ''))
            .filter((item) => item.length > 0)
            .slice(0, 10);
        if (cleaned.length === 0) {
            return {
                content: [{
                        type: 'text',
                        text: `${AGY_BRIDGE_ERROR.INVALID_ARGUMENTS}: 请至少传入 1 个 DSH 工具短名（见 <dsh-tool-signatures>）。`,
                    }],
                isError: true,
            };
        }
        const found = [];
        const unknown = [];
        for (const targetName of cleaned) {
            const tool = scope.tools.find((item) => item.name === targetName);
            if (tool)
                found.push(formatFullToolSchema(tool));
            else
                unknown.push(targetName);
        }
        if (found.length === 0) {
            return {
                content: [{
                        type: 'text',
                        text: `${AGY_BRIDGE_ERROR.UNKNOWN_TOOL}: ${unknown.join(', ')}（请对照 <dsh-tool-signatures> 中的准确工具短名）`,
                    }],
                isError: true,
            };
        }
        const suffix = unknown.length > 0 ? `\n\n未找到以下工具：${unknown.join(', ')}` : '';
        return {
            content: [{ type: 'text', text: `${found.join('\n\n')}${suffix}` }],
            isError: false,
        };
    }
    #parkCall(scope, name, args, generation, sendNotification) {
        if (this.#closed || !scope.valid || generation !== scope.generation) {
            return Promise.resolve({
                content: [{ type: 'text', text: `${this.#closed ? AGY_BRIDGE_ERROR.CLOSED : AGY_BRIDGE_ERROR.UNKNOWN_TOOL}: ${name}` }],
                isError: true,
            });
        }
        let resolvedName = name;
        let resolvedArgs = args ?? {};
        const isSyntheticRouter = name === BRIDGE_ROUTER_TOOL_NAME
            && !scope.tools.some((tool) => tool.name === BRIDGE_ROUTER_TOOL_NAME);
        if (isSyntheticRouter) {
            if (args?.describe === true) {
                const rawName = typeof args.name === 'string' ? args.name : '';
                return Promise.resolve(this.#describeToolsLocally(scope, rawName ? [rawName] : []));
            }
            const unwrapped = this.#unwrapRouterCall(scope, args);
            if (!unwrapped.ok) {
                return Promise.resolve({
                    content: [{ type: 'text', text: unwrapped.message }],
                    isError: true,
                });
            }
            resolvedName = unwrapped.name;
            resolvedArgs = unwrapped.args;
        }
        const tool = scope.tools.find((item) => item.name === resolvedName);
        if (!tool) {
            return Promise.resolve({
                content: [{ type: 'text', text: `${AGY_BRIDGE_ERROR.UNKNOWN_TOOL}: ${resolvedName}` }],
                isError: true,
            });
        }
        const { missing } = inspectToolArguments(tool, resolvedArgs);
        if (missing.length > 0) {
            const hints = formatMissingParameterHints(tool, missing);
            return Promise.resolve({
                content: [{
                        type: 'text',
                        text: `${AGY_BRIDGE_ERROR.INVALID_ARGUMENTS}: ${resolvedName} 缺少必填参数 ${safeKeyNames(missing).join(', ')}。正确签名：${renderToolSignature(tool)}。${hints}\n请补齐后重新调用。`,
                    }],
                isError: true,
            });
        }
        // 前缀保证跨实例唯一：适配器重载后计数器归零，只靠递增会撞上本会话已用过的调用号，
        // 宿主据此判定整份会话日志损坏（见 newCallIdNamespace 的说明）。
        const callId = `${BRIDGE_MCP_SERVER_NAME}-${this.#callIdNamespace}-${++this.#callSeq}`;
        const call = { callId, name: resolvedName, arguments: JSON.stringify(resolvedArgs) };
        return new Promise((resolve) => {
            scope.pending.set(callId, {
                owner: scope.owner,
                call,
                settle: resolve,
                ...(sendNotification ? { sendNotification } : {}),
            });
            this.#callOwners.set(callId, scope.owner);
            for (const listener of scope.listeners)
                listener(call);
        });
    }
}
//# sourceMappingURL=mcp-bridge.js.map