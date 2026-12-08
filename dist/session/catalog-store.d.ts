import type { LlmModelInfo, LlmResolvedModelInfo } from '@deepseek-ai/dsh-llm';
import type { SessionConfigOption } from '@agentclientprotocol/sdk';
import type { CliModelEntry } from '../runtime/agy-cli.js';
export interface CatalogModelEntry {
    id: string;
    name: string;
    description?: string;
    contextWindow?: number;
}
export interface CachedThoughtLevel {
    configId: string;
    options: Array<{
        value: string;
        name: string;
        description?: string;
    }>;
    currentValue?: string;
}
export interface SessionAvailableModel {
    readonly modelId: string;
    readonly name?: string;
    readonly description?: string;
}
export interface SessionModelsContainer {
    readonly models?: {
        readonly availableModels?: readonly SessionAvailableModel[] | null;
    } | null;
    readonly availableModels?: readonly SessionAvailableModel[] | null;
}
export interface CatalogStoreOptions {
    cacheDir?: string;
    readHiddenModels?: () => readonly string[] | undefined;
    canReadImages?: () => boolean;
    loadCliModels?: (force?: boolean) => Promise<readonly CliModelEntry[]>;
    onCatalogChanged?: () => void;
}
/**
 * 尚未拿到真实会话 `usage_update.size` 前的保守默认上下文窗口，避免已有会话首次切入
 * Antigravity 模型时被 DSH `compaction-basic` 的 `no context capacity` 检查直接阻断。
 * 仅作内存兜底，绝不写入 `catalog.json`；一旦收到上游实测值即被精确覆盖。
 */
export declare function defaultContextWindowFor(modelId: string): number;
export declare class CatalogStore {
    #private;
    constructor(options?: CatalogStoreOptions);
    get imageSupported(): boolean | undefined;
    setImageSupported(supported: boolean): void;
    clearCliModels(): void;
    noteContextWindow(modelId: string, size: number): void;
    /**
     * 吸收一次 agent `session/new` / `set_config_option` / `config_option_update` 返回的 configOptions。
     *
     * - `currentValue`（思考档位）会成为模型元数据的 `defaultEffort`，**只有聊天会话有权写它**
     *   （标题 / 压缩 / 探针等 `authoritative: false` 观测只学选项表、保留已有 `currentValue`）。
     * - 同时按 `modelSelector.currentValue` 分模型记录 `#modelThoughtLevels`，彻底避免
     *   Hydrogen/Neon 的 `xhigh` 串台到 Carbon/Claude 或被低档位模型覆盖。
     */
    observeConfigOptions(configOptions: readonly SessionConfigOption[] | null | undefined, options?: {
        readonly authoritative?: boolean;
        readonly modelId?: string;
    }): boolean;
    /**
     * 吸收 ACP `session/new` 或 `session/resume` 响应里附带的 `models.availableModels`
     *（含带 `-low/-medium/-high/-xhigh` 后缀的完整模型组合），直接折叠得到各家族精确的
     * `thought_level` 档位清单，无需额外部署或调用 `agy models` CLI 子进程。
     */
    observeAvailableModels(source: SessionModelsContainer | unknown): boolean;
    /** 等待所有排队的目录缓存落盘完成。 */
    flush(): Promise<void>;
    /**
     * 刷新 CLI 只读清单（用于补齐 ACP 尚未观测到的模型以及每个家族的实际思考档位）。
     *
     * 单飞：DSH 构建模型目录时会对每个模型并发调用 `resolveModel`，而首次刷新期间
     * `#cliModels` 仍为空，若不共享在途 Promise，每个调用方都会各自拉起一个
     * `agy models` 子进程（数百 MiB 级的原生二进制），在启动瞬间并发几十个。
     *
     * 世代守卫：`clearCliModels()`（切账号 / 改 `agyCliPath`）会递增 `#cliEpoch` 并分离
     * 在途指针，确保旧刷新返回时既不脏写回状态，也不误清掉新刷新的在途句柄。
     */
    refreshCliModels(force?: boolean): Promise<void>;
    /** 给 DSH 模型选择器的列表（已过滤 `hiddenModels`）。 */
    listVisibleModels(provider?: string): Promise<LlmModelInfo[]>;
    /** 给设置页展示的完整模型列表（不含隐藏过滤，以便重新启用）。 */
    listAllModels(provider?: string): Promise<LlmModelInfo[]>;
    resolveModel(provider: string, modelId: string): Promise<LlmResolvedModelInfo>;
}
