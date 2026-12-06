export interface SessionMapEntry {
    sessionId: string;
    cwd: string;
    sentCount: number;
    sentHash: string;
    /** 非 developer 对话主干的已发送条数（用于在历史 developer 快照退休后仍原位复用/resume）。 */
    coreSentCount?: number;
    /** 非 developer 对话主干的前缀哈希。 */
    coreSentHash?: string;
    /** 已发送的 developer 消息短指纹序列（按发送顺序，用于识别纯退休与原地改写/中插）。 */
    sentDeveloperDigests?: readonly string[];
    outputHash: string;
    /** 完整路由指纹（provider / 模型 / 思考档位 / system）。 */
    route: string;
    /** 去掉思考档位的路由指纹：档位是可运行时调整的旋钮，只变它不该判定会话报废。 */
    routeBase?: string;
    /** 去掉模型与思考档位的路由指纹（仅 provider / system）：用于区分同 provider 切模型与系统提示变化。 */
    routeSystem?: string;
    routeVersion: number;
    /** 建立该 ACP 会话时所属的账号 ID；切账号时走 `reset-fresh` 而非跨账号 resume。 */
    accountId?: string;
    updatedAt: number;
    cancelled?: boolean;
    /** prompt 已发出但尚未正常收尾（用于崩溃/重启或取消超时后安全 `reset-fresh`，避免复用脏会话也避免误报无映射）。 */
    inFlight?: boolean;
}
export declare const SESSION_MAP_FORMAT = 3;
export declare const SESSION_MAP_MAX_ENTRIES = 500;
export declare const SESSION_MAP_TTL_MS: number;
export interface SessionMapPruneOptions {
    maxEntries?: number;
    ttlMs?: number;
    now?: number;
}
/** 按 updatedAt 降序裁剪会话映射：移除超过 TTL 的陈旧条目，并限制最大保留条数。 */
export declare function pruneSessionMap(entries: Record<string, SessionMapEntry>, options?: SessionMapPruneOptions): Record<string, SessionMapEntry>;
export declare function readSessionMap(cacheDir: string): Promise<Record<string, SessionMapEntry>>;
export interface SessionStoreBackend {
    load(): Promise<Record<string, SessionMapEntry>>;
    save(entries: Record<string, SessionMapEntry>, deletedKeys?: ReadonlySet<string>): Promise<void> | void;
    onError?(): void;
}
export declare class SessionStore {
    #private;
    private readonly backend;
    constructor(backend: SessionStoreBackend);
    get(key: string): Promise<SessionMapEntry | undefined>;
    set(key: string, entry: SessionMapEntry): void;
    delete(key: string): void;
    flush(): Promise<void>;
    close(): Promise<void>;
}
export declare function createFileSessionStore(cacheDir: string, onError?: () => void, options?: SessionMapPruneOptions): SessionStore;
