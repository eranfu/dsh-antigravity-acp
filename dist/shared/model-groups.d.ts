/**
 * Host 与 Web Client 共享的模型展示分组、上游驱动额度分组与隐藏列表规范化（纯函数，无 Node 依赖）。
 *
 * 设计边界：
 * - 模型列表展示分组（`modelDisplayGroup`）仅负责 UI 归类，按厂商/主前缀动态推导，不写死特定子系列；
 * - 额度分组（`groupedQuotas`）完全以上游返回的 `QuotaGroup` 为准，保留原始组名、描述与模型归属列表；
 * - 模型到额度组的匹配（`resolveQuotaGroupForModel`）采用 4 级匹配：
 *   1. 上游 `models` 显式声明（`exact`）
 *   2. 模型高特异性子词元匹配组名/描述（`specific`，如上游有独立 Argon 组时优先命中）
 *   3. 主家族词元匹配组名/描述（`family-fallback`，无独立组时透明回退至所属主家族组）
 *   4. 未命中返回 `undefined`。
 */
import type { QuotaBucket, QuotaSnapshot } from './rpc-contract.js';
export interface ModelDisplayGroup {
    key: string;
    name: string;
}
/** 去掉模型 ID 末尾的思考档位后缀（如 `-xhigh`）。 */
export declare function stripModelTierSuffix(modelId: string): string;
/**
 * 为设置页模型列表推导展示分组（与额度池解耦，按主前缀动态归类）。
 */
export declare function modelDisplayGroup(id: string | undefined | null, fallbackName?: string): ModelDisplayGroup;
/** 设置页模型分组排序权重（常见厂商靠前，未知动态分组按字典序，other 垫底）。 */
export declare function compareModelDisplayGroups(a: ModelDisplayGroup, b: ModelDisplayGroup): number;
/** 规范化隐藏模型列表：去空白、去重、字典序排序，确保脏值比较与序列化稳定。 */
export declare function canonicalHiddenModels(input: unknown): string[];
export declare function sameHiddenModels(a: unknown, b: unknown): boolean;
export interface GroupedQuotaEntry {
    key: string;
    id?: string;
    name: string;
    description?: string;
    models: string[];
    buckets: QuotaBucket[];
}
/**
 * 以上游返回的 `groups` 为准构建额度分组视图（按 id/名称合并同类项，保留空 buckets 组便于排障）。
 */
export declare function groupedQuotas(data: QuotaSnapshot | null | undefined, fallbackOtherName?: string): GroupedQuotaEntry[];
export type QuotaMatchKind = 'exact' | 'specific' | 'family-fallback';
export interface QuotaGroupMatch {
    group: GroupedQuotaEntry;
    matchKind: QuotaMatchKind;
}
/**
 * 为给定模型匹配最相关的上游额度组，并返回命中层级（`exact` / `specific` / `family-fallback`）。
 */
export declare function resolveQuotaGroupForModel(groups: readonly GroupedQuotaEntry[], model: string | undefined): QuotaGroupMatch | undefined;
/** 为给定模型匹配最相关的额度组（薄包装，需要区分命中层级时请用 `resolveQuotaGroupForModel`）。 */
export declare function matchQuotaGroupForModel(groups: readonly GroupedQuotaEntry[], model: string | undefined): GroupedQuotaEntry | undefined;
