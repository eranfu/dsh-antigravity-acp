export const PACKAGE_NAME = 'dsh-bundle-antigravity-acp';
export const REMOTE_SERVICE_NAME = 'antigravity';
export const PROVIDER_ID = 'antigravity-acp';
export const SETTINGS_ENTRY_ID = 'llm-antigravity-acp';
/** 兼容精确 `llm-antigravity-acp`、带前缀 `include:llm-antigravity-acp` 及元信息匹配。 */
export function matchSettingsNamespace(namespaces) {
    if (!namespaces?.length)
        return undefined;
    return (namespaces.find((item) => item?.ns === SETTINGS_ENTRY_ID)
        ?? namespaces.find((item) => typeof item?.ns === 'string' && item.ns.endsWith(`:${SETTINGS_ENTRY_ID}`))
        ?? namespaces.find((item) => item?.patchId === SETTINGS_ENTRY_ID || item?.plugin === PACKAGE_NAME || item?.name === PACKAGE_NAME));
}
/* ── 运行时严格校验（Host 与 Client 共用，杜绝漂移） ──────────────── */
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function strictCodec(typeSymbol, parse) {
    const schema = { parse };
    return { mode: 'strict', typeSymbol, create: () => schema };
}
export function parseReadQuotaRequest(value) {
    if (value === undefined || value === null)
        return undefined;
    if (!isRecord(value))
        throw new TypeError('Invalid ReadQuotaRequest');
    const { force, model, accountId } = value;
    if (force !== undefined && typeof force !== 'boolean')
        throw new TypeError('Invalid ReadQuotaRequest.force');
    if (model !== undefined && (typeof model !== 'string' || !model.trim()))
        throw new TypeError('Invalid ReadQuotaRequest.model');
    if (accountId !== undefined && (typeof accountId !== 'string' || !accountId.trim()))
        throw new TypeError('Invalid ReadQuotaRequest.accountId');
    return {
        ...(force === undefined ? {} : { force }),
        ...(model === undefined ? {} : { model: model.trim() }),
        ...(accountId === undefined ? {} : { accountId: accountId.trim() }),
    };
}
export function parseQuotaSnapshot(value) {
    if (!isRecord(value))
        throw new TypeError('Invalid QuotaSnapshot');
    if (value.status !== 'ok' && value.status !== 'error')
        throw new TypeError('Invalid QuotaSnapshot.status');
    if (typeof value.updatedAt !== 'string')
        throw new TypeError('Invalid QuotaSnapshot.updatedAt');
    if (!Array.isArray(value.groups))
        throw new TypeError('Invalid QuotaSnapshot.groups');
    return value;
}
export function parseListModelsRequest(value) {
    if (value === undefined || value === null)
        return undefined;
    if (!isRecord(value))
        throw new TypeError('Invalid ListModelsRequest');
    if (value.force !== undefined && typeof value.force !== 'boolean')
        throw new TypeError('Invalid ListModelsRequest.force');
    return value.force === undefined ? {} : { force: value.force };
}
export function parseModelsResult(value) {
    if (!isRecord(value))
        throw new TypeError('Invalid ModelsResult');
    if (value.status !== 'ok' && value.status !== 'error')
        throw new TypeError('Invalid ModelsResult.status');
    if (!Array.isArray(value.models))
        throw new TypeError('Invalid ModelsResult.models');
    return value;
}
export function parseStartLoginRequest(value) {
    if (!isRecord(value))
        throw new TypeError('Invalid StartLoginRequest');
    if (value.mode !== 'add' && value.mode !== 'relogin')
        throw new TypeError('Invalid StartLoginRequest.mode');
    const { id, alias } = value;
    if (id !== undefined && (typeof id !== 'string' || !id.trim()))
        throw new TypeError('Invalid StartLoginRequest.id');
    if (alias !== undefined && typeof alias !== 'string')
        throw new TypeError('Invalid StartLoginRequest.alias');
    if (value.mode === 'relogin' && !id)
        throw new TypeError('StartLoginRequest.id is required for relogin');
    return {
        mode: value.mode,
        ...(id === undefined ? {} : { id: id.trim() }),
        ...(alias === undefined ? {} : { alias: alias.slice(0, 80) }),
    };
}
export function parseImportRefreshTokenRequest(value) {
    if (!isRecord(value))
        throw new TypeError('Invalid ImportRefreshTokenRequest');
    const mode = value.mode === undefined ? 'add' : value.mode;
    if (mode !== 'add' && mode !== 'relogin')
        throw new TypeError('Invalid ImportRefreshTokenRequest.mode');
    const { id, alias, refreshToken } = value;
    if (id !== undefined && (typeof id !== 'string' || !id.trim()))
        throw new TypeError('Invalid ImportRefreshTokenRequest.id');
    if (alias !== undefined && typeof alias !== 'string')
        throw new TypeError('Invalid ImportRefreshTokenRequest.alias');
    if (mode === 'relogin' && !id)
        throw new TypeError('ImportRefreshTokenRequest.id is required for relogin');
    if (typeof refreshToken !== 'string' || !refreshToken.trim()) {
        throw new TypeError('Invalid ImportRefreshTokenRequest.refreshToken');
    }
    return {
        mode,
        ...(id === undefined ? {} : { id: id.trim() }),
        ...(alias === undefined ? {} : { alias: alias.slice(0, 80) }),
        refreshToken: refreshToken.slice(0, 8192),
    };
}
export function parseSubmitCallbackRequest(value) {
    if (!isRecord(value) || typeof value.callbackUrl !== 'string')
        throw new TypeError('Invalid SubmitCallbackRequest');
    return { callbackUrl: value.callbackUrl.slice(0, 4096) };
}
export function parseAccountIdRequest(value) {
    if (!isRecord(value) || typeof value.id !== 'string' || !value.id.trim())
        throw new TypeError('Invalid AccountIdRequest');
    return { id: value.id.trim() };
}
export function parseAccountsResult(value) {
    if (!isRecord(value))
        throw new TypeError('Invalid AccountsResult');
    if (!Array.isArray(value.accounts))
        throw new TypeError('Invalid AccountsResult.accounts');
    if (typeof value.activeAccountId !== 'string')
        throw new TypeError('Invalid AccountsResult.activeAccountId');
    if (!isRecord(value.auth) || typeof value.auth.phase !== 'string')
        throw new TypeError('Invalid AccountsResult.auth');
    if (typeof value.cliInstalled !== 'boolean')
        throw new TypeError('Invalid AccountsResult.cliInstalled');
    return value;
}
export function parseInstallCliResult(value) {
    if (!isRecord(value) || typeof value.installed !== 'boolean' || typeof value.message !== 'string') {
        throw new TypeError('Invalid InstallCliResult');
    }
    return value;
}
export function parseMaintainStorageRequest(value) {
    if (!isRecord(value) || (value.action !== 'compact' && value.action !== 'clean-old')) {
        throw new TypeError('Invalid MaintainStorageRequest');
    }
    return { action: value.action };
}
export function parseStorageStatsResult(value) {
    if (!isRecord(value))
        throw new TypeError('Invalid StorageStatsResult');
    if (value.status !== 'ok' && value.status !== 'error')
        throw new TypeError('Invalid StorageStatsResult.status');
    if (typeof value.count !== 'number' || !Number.isFinite(value.count))
        throw new TypeError('Invalid StorageStatsResult.count');
    if (typeof value.totalSize !== 'string')
        throw new TypeError('Invalid StorageStatsResult.totalSize');
    return value;
}
/* ── 共享 Typert Invocation 描述符 ──────────────────────────────────── */
const accountsResultCodec = strictCodec(`${PACKAGE_NAME}#AccountsResult`, parseAccountsResult);
/**
 * 构造直接 RPC 描述符。
 *
 * 注意：DSH `dsh-api-gateway` 客户端严格按 `values.length === descriptor.parameters.length`
 * 校验入参个数（`acceptsUndefined: true` 只允许显式传 `undefined`，不放行少传参数）。
 * 因此无参方法（`listAccounts` / `cancelAccountLogin` / `installCli`）必须声明 `parameters: []`。
 */
function directMethod(method, reqCodec, resCodec, acceptsUndefined = false) {
    return {
        id: `${PACKAGE_NAME}#${REMOTE_SERVICE_NAME}/${method}`,
        service: REMOTE_SERVICE_NAME,
        namespace: REMOTE_SERVICE_NAME,
        method,
        invocation: { kind: 'direct' },
        parameters: reqCodec
            ? [{ name: 'request', wire: 'request', source: 'json', ...(acceptsUndefined ? { acceptsUndefined: true } : {}), codec: reqCodec }]
            : [],
        result: resCodec,
    };
}
export const ANTIGRAVITY_REMOTE_INVOCATIONS = [
    directMethod('readQuota', strictCodec(`${PACKAGE_NAME}#ReadQuotaRequest`, parseReadQuotaRequest), strictCodec(`${PACKAGE_NAME}#QuotaSnapshot`, parseQuotaSnapshot), true),
    directMethod('listModels', strictCodec(`${PACKAGE_NAME}#ListModelsRequest`, parseListModelsRequest), strictCodec(`${PACKAGE_NAME}#ModelsResult`, parseModelsResult), true),
    directMethod('listAccounts', undefined, accountsResultCodec),
    directMethod('startAccountLogin', strictCodec(`${PACKAGE_NAME}#StartLoginRequest`, parseStartLoginRequest), accountsResultCodec),
    directMethod('importAccountRefreshToken', strictCodec(`${PACKAGE_NAME}#ImportRefreshTokenRequest`, parseImportRefreshTokenRequest), accountsResultCodec),
    directMethod('submitAccountCallback', strictCodec(`${PACKAGE_NAME}#SubmitCallbackRequest`, parseSubmitCallbackRequest), accountsResultCodec),
    directMethod('cancelAccountLogin', undefined, accountsResultCodec),
    directMethod('activateAccount', strictCodec(`${PACKAGE_NAME}#AccountIdRequest`, parseAccountIdRequest), accountsResultCodec),
    directMethod('removeAccount', strictCodec(`${PACKAGE_NAME}#AccountIdRequest`, parseAccountIdRequest), accountsResultCodec),
    directMethod('installCli', undefined, strictCodec(`${PACKAGE_NAME}#InstallCliResult`, parseInstallCliResult)),
    directMethod('getStorageStats', undefined, strictCodec(`${PACKAGE_NAME}#StorageStatsResult`, parseStorageStatsResult)),
    directMethod('maintainStorage', strictCodec(`${PACKAGE_NAME}#MaintainStorageRequest`, parseMaintainStorageRequest), strictCodec(`${PACKAGE_NAME}#StorageStatsResult`, parseStorageStatsResult)),
];
//# sourceMappingURL=rpc-contract.js.map