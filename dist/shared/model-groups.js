const TIER_SUFFIX_RE = /-(low|medium|high|xhigh|max)$/i;
/** 拆词时忽略的泛化修饰词（避免 `pro` / `preview` 等词误匹配无关额度组）。 */
const GENERIC_MODEL_TOKENS = new Set([
    'pro',
    'preview',
    'latest',
    'exp',
    'experimental',
    'beta',
    'alpha',
    'chat',
    'thinking',
    'model',
    'models',
    'oss',
]);
const DISPLAY_GROUP_PRIORITY = ['gemini', 'claude', 'gpt'];
const CANONICAL_DISPLAY_NAMES = {
    gemini: 'Gemini',
    claude: 'Claude',
    gpt: 'GPT',
};
/** 去掉模型 ID 末尾的思考档位后缀（如 `-xhigh`）。 */
export function stripModelTierSuffix(modelId) {
    return modelId.trim().replace(TIER_SUFFIX_RE, '');
}
/**
 * 为设置页模型列表推导展示分组（与额度池解耦，按主前缀动态归类）。
 */
export function modelDisplayGroup(id, fallbackName = '其它') {
    const trimmed = id?.trim();
    if (!trimmed)
        return { key: 'other', name: fallbackName };
    const lower = trimmed.toLowerCase();
    if (/gemini/i.test(lower))
        return { key: 'gemini', name: 'Gemini' };
    if (/claude/i.test(lower))
        return { key: 'claude', name: 'Claude' };
    if (/(?:^|[^a-z0-9])gpt(?:[^a-z0-9]|$)/i.test(lower))
        return { key: 'gpt', name: 'GPT' };
    const firstToken = lower.split(/[^a-z0-9]+/).find((token) => /[a-z]/.test(token));
    if (!firstToken)
        return { key: 'other', name: fallbackName };
    const canonical = CANONICAL_DISPLAY_NAMES[firstToken];
    if (canonical)
        return { key: firstToken, name: canonical };
    return {
        key: firstToken,
        name: firstToken.charAt(0).toUpperCase() + firstToken.slice(1),
    };
}
/** 设置页模型分组排序权重（常见厂商靠前，未知动态分组按字典序，other 垫底）。 */
export function compareModelDisplayGroups(a, b) {
    if (a.key === b.key)
        return 0;
    if (a.key === 'other')
        return 1;
    if (b.key === 'other')
        return -1;
    const ai = DISPLAY_GROUP_PRIORITY.indexOf(a.key);
    const bi = DISPLAY_GROUP_PRIORITY.indexOf(b.key);
    if (ai !== -1 && bi !== -1)
        return ai - bi;
    if (ai !== -1)
        return -1;
    if (bi !== -1)
        return 1;
    return a.name.localeCompare(b.name);
}
/** 规范化隐藏模型列表：去空白、去重、字典序排序，确保脏值比较与序列化稳定。 */
export function canonicalHiddenModels(input) {
    if (!Array.isArray(input))
        return [];
    const unique = new Set();
    for (const item of input) {
        if (typeof item !== 'string')
            continue;
        const trimmed = item.trim();
        if (trimmed)
            unique.add(trimmed);
    }
    return [...unique].sort();
}
export function sameHiddenModels(a, b) {
    const left = canonicalHiddenModels(a);
    const right = canonicalHiddenModels(b);
    if (left.length !== right.length)
        return false;
    return left.every((value, index) => value === right[index]);
}
/**
 * 以上游返回的 `groups` 为准构建额度分组视图（按 id/名称合并同类项，保留空 buckets 组便于排障）。
 */
export function groupedQuotas(data, fallbackOtherName = '其他额度') {
    const entries = new Map();
    for (const group of data?.groups ?? []) {
        const id = group.id?.trim() || undefined;
        const name = group.name?.trim() || fallbackOtherName;
        const key = (id ?? name).toLowerCase();
        const buckets = Array.isArray(group.buckets) ? group.buckets : [];
        const models = Array.isArray(group.models)
            ? group.models.map((m) => m.trim()).filter(Boolean)
            : [];
        const existing = entries.get(key);
        if (existing) {
            existing.buckets.push(...buckets);
            if (!existing.description && group.description?.trim()) {
                existing.description = group.description.trim();
            }
            if (models.length > 0) {
                const seen = new Set(existing.models);
                for (const m of models) {
                    if (!seen.has(m)) {
                        seen.add(m);
                        existing.models.push(m);
                    }
                }
            }
        }
        else {
            entries.set(key, {
                key,
                ...(id ? { id } : {}),
                name,
                ...(group.description?.trim() ? { description: group.description.trim() } : {}),
                models: [...new Set(models)],
                buckets: [...buckets],
            });
        }
    }
    return [...entries.values()];
}
function extractModelTokens(modelId) {
    const tokens = stripModelTierSuffix(modelId)
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((token) => token.length >= 2 && /[a-z]/.test(token) && !GENERIC_MODEL_TOKENS.has(token));
    if (tokens.length === 0)
        return { specifics: [] };
    const [primary, ...rest] = tokens;
    return {
        primary,
        specifics: [...new Set(rest)],
    };
}
function groupHaystack(group) {
    return [group.id, group.name, group.description].filter(Boolean).join(' ').toLowerCase();
}
function escapeRegExp(input) {
    return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
function hasWholeToken(haystack, token) {
    const re = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(token)}(?:[^a-z0-9]|$)`, 'i');
    return re.test(haystack);
}
function pickBestCandidate(candidates) {
    if (candidates.length === 0)
        return undefined;
    const sorted = [...candidates].sort((a, b) => {
        const aHasBuckets = a.group.buckets.length > 0 ? 1 : 0;
        const bHasBuckets = b.group.buckets.length > 0 ? 1 : 0;
        if (aHasBuckets !== bHasBuckets)
            return bHasBuckets - aHasBuckets;
        return b.score - a.score;
    });
    return sorted[0]?.group;
}
/**
 * 为给定模型匹配最相关的上游额度组，并返回命中层级（`exact` / `specific` / `family-fallback`）。
 */
export function resolveQuotaGroupForModel(groups, model) {
    if (!model?.trim() || groups.length === 0)
        return undefined;
    const normModel = model.trim().toLowerCase();
    const baseModel = stripModelTierSuffix(normModel);
    // L1：上游显式声明的模型归属列表
    const exactCandidates = groups
        .filter((group) => group.models.some((declared) => {
        const normDeclared = declared.trim().toLowerCase();
        return normDeclared === normModel || normDeclared === baseModel;
    }))
        .map((group) => ({ group, score: 1 }));
    const exactHit = pickBestCandidate(exactCandidates);
    if (exactHit)
        return { group: exactHit, matchKind: 'exact' };
    const { primary, specifics } = extractModelTokens(model);
    // L2：高特异性子系列词元匹配（如上游存在独立 Argon 组时优先命中）
    if (specifics.length > 0) {
        const specificCandidates = [];
        for (const group of groups) {
            const haystack = groupHaystack(group);
            let hits = 0;
            for (const token of specifics) {
                if (hasWholeToken(haystack, token))
                    hits += 1;
            }
            if (hits > 0)
                specificCandidates.push({ group, score: hits });
        }
        const specificHit = pickBestCandidate(specificCandidates);
        if (specificHit)
            return { group: specificHit, matchKind: 'specific' };
    }
    // L3：主家族词元匹配（无独立子系列组时，回退至所属主家族额度组）
    if (primary) {
        const familyCandidates = [];
        for (const group of groups) {
            const haystack = groupHaystack(group);
            if (hasWholeToken(haystack, primary)) {
                familyCandidates.push({ group, score: 1 });
            }
        }
        const familyHit = pickBestCandidate(familyCandidates);
        if (familyHit)
            return { group: familyHit, matchKind: 'family-fallback' };
    }
    return undefined;
}
/** 为给定模型匹配最相关的额度组（薄包装，需要区分命中层级时请用 `resolveQuotaGroupForModel`）。 */
export function matchQuotaGroupForModel(groups, model) {
    return resolveQuotaGroupForModel(groups, model)?.group;
}
//# sourceMappingURL=model-groups.js.map