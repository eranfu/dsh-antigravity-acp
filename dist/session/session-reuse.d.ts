import type { ContentBlock, GenerateOptions, RequestMessage } from '@deepseek-ai/dsh-llm';
export declare const ROUTE_FINGERPRINT_VERSION = 3;
export declare function messageId(message: RequestMessage): string;
export declare function messageSourceKind(message: RequestMessage): string | undefined;
export declare function messageValue(message: RequestMessage): unknown;
/** 键序无关的稳定 JSON 序列化。 */
export declare function stableJson(value: unknown): string;
export declare function reusableSessionKey(options: Pick<GenerateOptions, 'sessionId' | 'purpose'>): string | undefined;
/**
 * 唯一路由指纹：只覆盖建会话后不可热改的维度（provider / model / effort / system）。
 * 工具目录刻意不参与，由 `toolsDigest` 单独记诊断日志。
 */
export declare function routeFingerprint(options: Pick<GenerateOptions, 'provider' | 'model' | 'reasoningEffort' | 'system'>): string;
/**
 * 去掉思考档位的路由指纹（provider / 模型 / system）。
 *
 * 思考档位是 ACP 的运行时 `config_option`，可在复用或 `session/resume` 时通过
 * `session/set_config_option` 原位切换，无需重开会话或全量重放历史。
 */
export declare function routeBaseFingerprint(options: Pick<GenerateOptions, 'provider' | 'model' | 'system'>): string;
/**
 * 去掉模型与思考档位的路由指纹（仅覆盖 provider / system）。
 *
 * 模型与思考档位均为 ACP 的运行时 `config_option`，只要 provider 与 system 保持一致，
 * 切换模型或档位均可在原 ACP 会话上通过 `session/set_config_option` 原位续聊（免重放）；
 * 只有 system 本身变化才视为不可恢复。
 */
export declare function routeSystemFingerprint(options: Pick<GenerateOptions, 'provider' | 'system'>): string;
export declare function toolsDigest(tools: GenerateOptions['tools'] | undefined): string;
/** 仅用于诊断日志：汇总 `messages` 中所有 `role === 'system'` 消息的内容摘要。 */
export declare function systemMessagesDigest(messages: readonly RequestMessage[]): string;
/** 判断消息序列是否包含宿主上下文压缩产生的 `compact-checkpoint`。 */
export declare function hasCompactionCheckpoint(messages: readonly RequestMessage[]): boolean;
export declare function messageFingerprint(message: RequestMessage): string;
export declare function prefixHash(messages: readonly RequestMessage[], count?: number): string;
export declare function prefixMatches(messages: readonly RequestMessage[], sentCount: number, sentHash: string): boolean;
/** 提取排除 `role === 'developer'` 后的对话主干消息（`system / user / assistant / tool`）。 */
export declare function coreMessages(messages: readonly RequestMessage[]): RequestMessage[];
/** 计算对话主干（排除 `role === 'developer'`）的前缀哈希。 */
export declare function corePrefixHash(messages: readonly RequestMessage[], count?: number): string;
/** 单条 `developer` 消息的稳定短指纹（128 bit hex），用于检测纯退休 vs 原地改写/中插。 */
export declare function developerDigest(message: RequestMessage): string;
/** 按顺序提取已发送消息序列中全部 `role === 'developer'` 消息的指纹。 */
export declare function developerMessageDigests(messages: readonly RequestMessage[]): string[];
/**
 * 尝试在「宿主/插件批量退休历史 `developer` 注入消息（如 `dsh-mnemon` 快照退休）」后原位对齐游标。
 *
 * 只有当以下条件全部满足时才返回对齐后的 `deltaStartIndex`，否则返回 `undefined`：
 * 1. 非 `developer` 主干消息的前 `coreSentCount` 条与 `coreSentHash` 100% 一致；
 * 2. 历史主干区间内的 `developer` 消息是 `sentDeveloperDigests` 的严格有序子序列
 *    （即仅发生了纯退休删除，没有原地改写旧内容，也没有在历史中间插入新内容）；
 * 3. 若历史主干末尾紧邻着上轮已发过且未退休的 `developer` 消息，游标自动越过它们，
 *    精准停在上一轮 assistant 输出（或新增量）之前。
 */
export declare function resolveDeveloperRetirementOffset(messages: readonly RequestMessage[], record: {
    readonly coreSentCount?: number;
    readonly coreSentHash?: string;
    readonly sentDeveloperDigests?: readonly string[];
}): number | undefined;
/**
 * 兜底判断：当消息条数因宿主/插件退休历史注入而 `<= sentCount`（且无 `compact-checkpoint`）时，
 * 验证当前消息尾部是否保留了上一轮已交付的 `outputHash` 连续 assistant 输出，且其后存在合法的新增量输入。
 *
 * 用于区分「历史注入被批量退休 + 新一轮用户输入（应平滑 reset-fresh）」与
 * 「重复发送旧请求 / 历史被截断回退到早期轮次（仍应保持 unrecoverable）」。
 */
export declare function hasMatchingTailOutputWithNewInput(messages: readonly RequestMessage[], expectedOutputHash: string | undefined): boolean;
export declare function outputHash(blocks: readonly ContentBlock[]): string;
export declare function outputMatches(fresh: readonly RequestMessage[], expected: string | undefined): boolean;
export declare function looksLikeInterruptedTurn(fresh: readonly RequestMessage[], expected: string | undefined): boolean;
/** 提取 `fresh` 中已交付 assistant 消息发出的全部 `tool-call` ID。 */
export declare function emittedToolCallIds(fresh: readonly RequestMessage[]): Set<string>;
/**
 * [antigravity-acp team 2026-12-07 -06:00] 判定取消后的会话续接是否需要跳过 `tool` 结果。
 *
 * 现象：编排器在同一 Google 账号上把第 1 步交给规划模型、第 2 步切到执行模型时，第 1 步挂起的 MCP
 * 工具等待因路由指纹中的模型变化被 `PromptTurn.abort` 主动取消并置 `cancelled = true`；紧接着同一回合
 * 的第 2 步进入 `#runNewRound`，旧逻辑对所有 `cancelled === true` 一刀切 `skipToolResults: true`，
 * 把尚未送达 ACP 的工具结果全数滤空，直接报 `AGY_SESSION_UNRECOVERABLE（没有可发送的增量消息）`
 * （若同一步恰好夹带宿主注入消息，则会把工具结果静默吞掉只发注入消息）。
 * 证据：真机编排器回合事件与 `agy acp` 实测（`docs/claims.md` #48：`session/prompt` 在途挂起期间调用
 * `session/set_config_option` 虽返回新模型，但当前 `session/prompt` 仍按启动时模型计费执行；必须先
 * `session/cancel` 结束挂起回合，再原位切换模型并把待回喂的工具结果作为增量 `session/prompt` 发出）。
 * 选择：仅当 `cancelled === true` 且 `fresh` 中存在**无法匹配本记录刚发出的 `tool-call`** 的孤立工具结果时
 * 才跳过 `tool` 消息；若每条 `tool` 结果都精确对应本记录已校验的 `assistant` 工具调用（即该结果正是刚被取消
 * 的挂起调用的真实回包），则保留并随增量消息一并送达同一 ACP 会话。
 * 验证：临时回归用例覆盖「编排器半路切模型保留工具结果（有/无宿主注入）」「孤立取消工具结果仍跳过」及真机双模型续接。
 */
export declare function shouldSkipToolResultsForRecord(messages: readonly RequestMessage[], deltaStartIndex: number, cancelled: boolean | undefined): boolean;
export declare function incrementalMessages(messages: readonly RequestMessage[], sentCount: number, options?: {
    skipToolResults?: boolean;
}): RequestMessage[];
export declare class ContinuationState {
    #private;
    constructor(options: GenerateOptions);
    emitted(block: ContentBlock): void;
    isHostContext(message: RequestMessage): boolean;
    trimTrailingHostContext(messages: readonly RequestMessage[]): readonly RequestMessage[];
    accepts(options: GenerateOptions, resultCount: number): boolean;
    /**
     * 校验续轮并返回本步新到达、需随 MCP 工具回包透传的宿主消息（必须在 `rotateContinuation` 之前调用）。
     */
    collectMidTurnHostMessages(options: GenerateOptions, resultCount: number): RequestMessage[];
}
/** 持有续轮账本的宿主（adapter 里是 `ActiveConversation`）。 */
export interface ContinuationHost {
    continuation: ContinuationState;
}
/**
 * 续轮被接受后立刻换一本新账本，返回新账本。
 *
 * `ContinuationState` 的语义是「**一次** prompt 的历史 + 这次 prompt 产出的块」：
 * `#history` 在构造时冻结，`#emitted` 只增不减。一个 ACP 会话里 agent 可以连着
 * 发起多段工具调用（每段都是同一 prompt 的续轮），若不换账本：
 * - `#history` 停在最早那次请求上；
 * - `#emitted` 把第 2、3… 段的输出全部累加。
 *
 * 于是从第二段工具调用起 `accepts()` 恒为假，adapter 会误判「输入已偏离当前
 * 工具续轮」而 abort 整个回合；abort 又把会话标成 `cancelled`，下一轮
 * `evaluateRecordContinuity` 只在尾部看到未投递的工具结果与旧 assistant 输出，
 * 直接报 `AGY_SESSION_UNRECOVERABLE（没有可发送的增量消息）`，对话报废。
 *
 * 因此「接受续轮」与「换账本」必须是同一个原子动作，见
 * `AntigravityAcpAdapter.#streamSerialized`。
 */
export declare function rotateContinuation(host: ContinuationHost, options: GenerateOptions): ContinuationState;
