import type { AnyRequest, ClientCapabilities, ForkSessionRequest, ForkSessionResponse, Implementation, InitializeRequest, InitializeResponse, NewSessionRequest, NewSessionResponse, PromptRequest, PromptResponse, RequestPermissionRequest, RequestPermissionResponse, ResumeSessionRequest, ResumeSessionResponse, SessionNotification, SetSessionConfigOptionRequest, SetSessionConfigOptionResponse, SetSessionModeRequest, SetSessionModeResponse, Stream } from '@agentclientprotocol/sdk';
import type { SubprocessHandle, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess';
import type { ProxySettings } from '../runtime/proxy.js';
/** 本包原创协议层错误码（AGY_* 前缀命名体系）。 */
export declare const AGY_LINK_ERROR: {
    /** 子进程启动失败或 stdio 形状不符合预期。 */
    readonly LAUNCH_FAILED: "AGY_LAUNCH_FAILED";
    /** initialize 握手超时。 */
    readonly HANDSHAKE_TIMEOUT: "AGY_HANDSHAKE_TIMEOUT";
    /** 普通请求等待响应超时。 */
    readonly REQUEST_TIMEOUT: "AGY_REQUEST_TIMEOUT";
    /** 链接已关闭后再发起请求，或链接对端断开。 */
    readonly LINK_CLOSED: "AGY_LINK_CLOSED";
    /**
     * 收到无法路由/结构非法的消息。
     *
     * 单帧畸形只丢弃并通过 `onProtocolViolation` 留痕，不再以此码关闭链路；
     * 保留该码供诊断与既有调用方识别语义。
     */
    readonly PROTOCOL_VIOLATION: "AGY_PROTOCOL_VIOLATION";
    /** 对端以 JSON-RPC error 显式拒绝。 */
    readonly AGENT_REFUSED: "AGY_AGENT_REFUSED";
    /** 未完成 initialize 就调用会话方法。 */
    readonly NOT_INITIALIZED: "AGY_NOT_INITIALIZED";
    readonly INCOMPATIBLE_PROTOCOL: "AGY_INCOMPATIBLE_PROTOCOL";
    readonly UNSUPPORTED_CAPABILITY: "AGY_UNSUPPORTED_CAPABILITY";
};
/** ACP / JSON-RPC 标准资源不存在错误码（`agy 1.5.20+` 对失效或跨应用会话返回 `-32002`）。 */
export declare const ACP_JSONRPC_RESOURCE_NOT_FOUND = -32002;
export declare function isResourceNotFoundError(error: unknown): boolean;
export declare class AgentLinkError extends Error {
    /** AGY_* 机器错误码。 */
    readonly code: string;
    /** 对端返回的 JSON-RPC 错误细节（AGY_AGENT_REFUSED 时存在）。 */
    readonly jsonRpc?: {
        code: number;
        message: string;
        data?: unknown;
    };
    constructor(code: string, message: string, options?: {
        cause?: unknown;
        jsonRpc?: {
            code: number;
            message: string;
            data?: unknown;
        };
    });
}
export interface AgentLinkHandlers {
    /**
     * `session/update` 通知回调（流式 chunk、工具调用、计划等）。
     * 上层在此挂点上把 ACP 更新映射为 DSH StreamChunk。
     */
    onSessionUpdate?(notification: SessionNotification): void | Promise<void>;
    /**
     * `session/request_permission` 入站请求处理（agent 请用户授权工具调用）。
     * 返回值作为响应发回 agent。
     */
    onRequestPermission?(request: RequestPermissionRequest): Promise<RequestPermissionResponse> | RequestPermissionResponse;
    /**
     * 其余 agent→client 方法（`fs/*`、`terminal/*`、`session/create_elicitation` 等，
     * 即 clientCapabilities 未声明支持的原生能力）的入站观测点。没有注册该回调时按原样回
     * method-not-found；注册后先回调再照旧回错误响应，便于上层在同一次交互里记录
     * 「非预期原生活动」并终止回合。
     */
    onUnexpectedAgentRequest?(method: string, request: AnyRequest): void | Promise<void>;
    /**
     * 收到无法路由的 JSON-RPC 消息（对端 bug 或版本漂移）。
     *
     * 该帧被丢弃，链路与在途请求都不受影响；回调只用于留痕。
     */
    onProtocolViolation?(detail: string): void;
}
export interface AgentLinkOptions {
    /** 已连接的 JSON-RPC 双向流（可来自子进程 stdio 或测试 fake）。 */
    stream: Stream;
    /** initialize 时上报的客户端信息。 */
    clientInfo?: Implementation;
    /** 单请求默认超时（毫秒）。 */
    requestTimeoutMs?: number;
    /** initialize 握手专用超时（毫秒）。 */
    handshakeTimeoutMs?: number;
    handlers?: AgentLinkHandlers;
    /** 关闭仅等待有界时间；进程回收仍由宿主负责。 */
    closeTimeoutMs?: number;
}
/** 在途请求的活跃超时控制器：用于长耗时流式 RPC（如 session/prompt）按进展续期与等待工具期间暂停。 */
export interface RequestTimerControl {
    /** 收到对端进展时重置超时计时（暂停期间无操作）。 */
    touch(): void;
    /** 等待宿主执行工具期间暂停超时计时。 */
    pause(): void;
    /** 工具结果回喂对端后恢复超时计时并从头起算。 */
    resume(): void;
}
export interface AgentLinkRequestOptions {
    timeoutMs?: number;
    signal?: AbortSignal;
    /** 请求登记后立即同步回调，提供活跃续期/暂停控制器。 */
    onTimerControl?: (control: RequestTimerControl) => void;
}
/** 官方 client 实现信息（initialize 上报）。 */
export declare const AGY_CLIENT_INFO: Implementation;
/** 向官方 agent 声明的 client 能力：一律关闭，工具全走私有 MCP 桥回到 DSH。 */
export declare const AGY_CLIENT_CAPABILITIES: ClientCapabilities;
/**
 * ACP v1 客户端链接。生命周期：new AgentLink({ stream }) → start() →
 * initialize() → 会话方法 … → close()。
 */
export declare class AgentLink {
    #private;
    constructor(options: AgentLinkOptions);
    /** 链路是否已关闭（主动 close 或对端断流会置位）；已关闭的链路不可复用。 */
    get closed(): boolean;
    /** 补齐或更新入站回调（共享链路复用时确保 adapter 回调挂载生效）。 */
    setHandlers(handlers: AgentLinkHandlers): void;
    /** 是否已完成 initialize。 */
    get initialized(): boolean;
    /** 最近一次 session/new 保存的会话 id；未创建时为 undefined。 */
    get sessionId(): string | undefined;
    /**
     * worker2 补丁：保存的 initialize 响应。目录/能力观察需要读到协议版本与
     * agentCapabilities，且不得为此重发一次 initialize。
     */
    get initializeResponse(): InitializeResponse | undefined;
    /** 启动入站消息泵。重复调用无副作用。 */
    start(): void;
    /** 发出一次请求并等待关联响应；超时同时发出协作式取消通知。 */
    request<Response = unknown>(method: string, params: unknown, options?: AgentLinkRequestOptions): Promise<Response>;
    /** 发出一条通知（无 id、无响应）。 */
    notify(method: string, params: unknown): Promise<void>;
    /**
     * 握手：initialize。请求携带协议版本与客户端信息；握手专用超时触发
     * AGY_HANDSHAKE_TIMEOUT（区别于普通请求超时码）。
     */
    initialize(params?: Partial<InitializeRequest>): Promise<InitializeResponse>;
    /** 创建会话并保存会话 id。 */
    newSession(request: NewSessionRequest, options?: AgentLinkRequestOptions): Promise<NewSessionResponse>;
    /** 设置会话配置选项（configId/value 形状按 ACP v1 schema）。 */
    setConfigOption(params: SetSessionConfigOptionRequest, options?: AgentLinkRequestOptions): Promise<SetSessionConfigOptionResponse>;
    /**
     * `_meta.antigravity.systemPrompt.append`：agent 愿意把客户端给的 system prompt
     * 追加进它自己的系统提示。声明为 true 时，适配器不再把 system 编成文本块塞进
     * prompt，而是随 `session/new` 的 `_meta` 交过去（实测 1.5.10 生效）。
     */
    supportsSystemPromptAppend(): boolean;
    /**
     * `sessionCapabilities.resume`：支持轻量恢复。与 `session/load` 的区别是
     * resume 不重放历史，客户端不必再屏蔽入站 update。
     */
    supportsResumeSession(): boolean;
    /** 轻量恢复已有会话（仅当 agent 声明 `sessionCapabilities.resume` 时可用）。 */
    resumeSession(request: ResumeSessionRequest, options?: AgentLinkRequestOptions): Promise<ResumeSessionResponse>;
    /**
     * `sessionCapabilities.fork`：`agy 1.5.23+` 支持标准 ACP `session/fork`，
     * 可将已有会话直接分叉成新的活跃会话，无需重放历史。
     */
    supportsForkSession(): boolean;
    /** 分叉已有会话（仅当 agent 声明 `sessionCapabilities.fork` 时可用）。 */
    forkSession(request: ForkSessionRequest, options?: AgentLinkRequestOptions): Promise<ForkSessionResponse>;
    /** 设置会话模式（default / accept-edits / auto / plan 由 agent 声明）。 */
    setMode(request: SetSessionModeRequest, options?: AgentLinkRequestOptions): Promise<SetSessionModeResponse>;
    /** 关闭一个会话，释放 agent 侧状态；失败原样抛给调用方决定是否忽略。 */
    closeSession(sessionId?: string, options?: AgentLinkRequestOptions): Promise<void>;
    /** 发送一轮用户 prompt；响应只含 stopReason，流式内容走 session/update。 */
    prompt(params: PromptRequest, options?: AgentLinkRequestOptions): Promise<PromptResponse>;
    /** 取消会话当前回合（通知，无响应）。 */
    cancel(sessionId?: string): Promise<void>;
    /**
     * 关闭链接：拒绝所有在途请求、关闭出站流、等待入站泵结束。幂等。
     */
    close(): Promise<void>;
}
/**
 * ACP 单帧上限（字节）。
 *
 * 对端若吐出一条永远不换行的超长行（畸形输出、二进制垃圾、被劫持的 stdout），
 * SDK 的行缓冲没有上限，内存会一路涨到宿主被杀。这里设一个远大于任何合法
 * 消息的上限（对齐社区 magpie / agy bridge 的 64 MiB 口径），超限即按协议
 * 违规让链路失败——有界 + 可诊断，而不是静默无界增长。
 */
export declare const ACP_MAX_FRAME_BYTES: number;
/**
 * 按 `\n` 统计当前未完成帧的累计长度，超限时让流报错（调用方据此关闭链路）。
 * `limitBytes` 可注入：生产用 {@link ACP_MAX_FRAME_BYTES}，测试用小上限验证边界。
 */
export declare function boundedFrameStream(source: ReadableStream<Uint8Array>, limitBytes?: number): ReadableStream<Uint8Array>;
/** 把由 ctx.subprocess 启动的子进程 stdio 包装成 ACP JSON-RPC 双向流。 */
export declare function agentStreamFromSubprocess(handle: SubprocessHandle): Stream;
/** 委托统一子进程环境构造（供 ACP server 使用）。 */
export declare function officialAgentEnv(options: {
    binaryDir: string;
    tmpDir: string;
    proxy?: ProxySettings | undefined;
    homeDir?: string;
    forceFileTokenStorage?: boolean;
    disableAutoUpdate?: boolean;
    parent?: NodeJS.ProcessEnv;
}): NodeJS.ProcessEnv;
/** 经 ctx.subprocess 启动官方 ACP server（本文件不触碰 child_process）。 */
export declare function launchAcpAgent(subprocess: SubprocessRuntime, options: {
    executable: string;
    extraArgs?: readonly string[];
    cwd?: string;
    tmpDir: string;
    proxy?: ProxySettings | undefined;
    /** 隔离账号目录；系统账号省略。 */
    homeDir?: string;
    /** 隔离账号开启文件凭据隔离，防止静默退回 OS 钥匙串。 */
    forceFileTokenStorage?: boolean;
    signal?: AbortSignal;
}): SubprocessHandle;
