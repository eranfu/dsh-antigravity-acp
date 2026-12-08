import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
import { ANTIGRAVITY_REMOTE_INVOCATIONS, PACKAGE_NAME, REMOTE_SERVICE_NAME, parseAccountIdRequest, parseImportRefreshTokenRequest, parseListModelsRequest, parseMaintainStorageRequest, parseReadQuotaRequest, parseStartLoginRequest, parseSubmitCallbackRequest, } from '../shared/rpc-contract.js';
import { fetchAgyConversationsSummary, fetchAgyUsage, maintainAgyConversations, QUOTA_CACHE_MS, } from '../runtime/agy-cli.js';
import { redactSensitiveText } from '../runtime/redact.js';
function isRegistrar(value) {
    return typeof value === 'object' && value !== null && typeof value.register === 'function';
}
/**
 * 注册 `remote.antigravity` Host 贡献。
 *
 * 若重载过程中短暂撞上上一实例尚未释放的 package face / endpoint 占用冲突
 * （`already registered`），做有界重试等待释放后补注册；对于其他真实错误
 * （例如契约校验失败、fiber 失活等），直接抛出避免插件处于“假活”状态。
 */
const REGISTER_RETRY_MS = 100;
const REGISTER_RETRY_LIMIT = 300;
function isAlreadyRegisteredError(error) {
    const message = error instanceof Error ? error.message : String(error);
    return /already registered/i.test(message);
}
export function registerAntigravityRemote(ctx) {
    ctx.inject(['typert'], (scope) => {
        scope.effect(() => {
            const candidate = scope.get('typert');
            if (!isRegistrar(candidate)) {
                ctx.logger?.warn?.('antigravity-acp: typert 服务不可用，remote.antigravity 未注册');
                return () => undefined;
            }
            const registrar = candidate;
            let disposed = false;
            let registered;
            let timer;
            let attempts = 0;
            const tryRegister = () => {
                if (disposed || registered !== undefined)
                    return;
                try {
                    registered = registrar.register({
                        package: PACKAGE_NAME,
                        face: 'host',
                        schemas: [],
                        model: { services: [], events: [], objects: [] },
                        invocations: [...ANTIGRAVITY_REMOTE_INVOCATIONS],
                    });
                    ctx.logger?.info?.(`antigravity-acp: 已注册 remote.${REMOTE_SERVICE_NAME}（${ANTIGRAVITY_REMOTE_INVOCATIONS.length} 个方法）`);
                }
                catch (error) {
                    if (!isAlreadyRegisteredError(error)) {
                        ctx.logger?.warn?.('antigravity-acp: remote.antigravity 注册失败', error);
                        throw error;
                    }
                    attempts += 1;
                    if (attempts === 1) {
                        ctx.logger?.info?.('antigravity-acp: remote.antigravity 暂被上一实例占用（HMR 重载中），等待其释放后补注册');
                    }
                    if (attempts >= REGISTER_RETRY_LIMIT) {
                        ctx.logger?.warn?.('antigravity-acp: remote.antigravity 注册失败（重试次数已耗尽）', error);
                        return;
                    }
                    timer = setTimeout(tryRegister, REGISTER_RETRY_MS);
                    timer.unref?.();
                }
            };
            tryRegister();
            return () => {
                disposed = true;
                if (timer !== undefined)
                    clearTimeout(timer);
                const dispose = registered;
                registered = undefined;
                return dispose?.();
            };
        }, 'antigravity-acp: remote registration');
    });
}
export class AntigravityRemoteService extends TypertRemoteService {
    _entries = new Map();
    _storageLocks = new Map();
    _installInflight;
    _options;
    constructor(ctx, options) {
        super(ctx, REMOTE_SERVICE_NAME);
        this._options = options;
        const unsub = options.accounts.subscribe((event) => {
            if (event.kind === 'remove' || event.kind === 'login') {
                this.invalidateQuotaCache(event.accountId);
            }
        });
        ctx.effect(() => unsub);
    }
    /** 清理指定账号（或全部）额度缓存，防止重登后返回旧快照或已删账号常驻内存。 */
    invalidateQuotaCache(accountId) {
        if (accountId === undefined) {
            this._entries.clear();
            return;
        }
        this._entries.delete(accountId);
    }
    /* ── 账号管理 RPC ────────────────────────────────────────────────── */
    async listAccounts() {
        await this._options.accounts.refreshSystemReady();
        return this.buildAccountsResult();
    }
    async startAccountLogin(request) {
        const parsed = parseStartLoginRequest(request);
        const outcome = await this._options.accounts.startLogin(parsed);
        return { ...outcome.snapshot, cliInstalled: this.hasCli(), message: outcome.message };
    }
    async importAccountRefreshToken(request) {
        const parsed = parseImportRefreshTokenRequest(request);
        const outcome = await this._options.accounts.importRefreshToken(parsed);
        return { ...outcome.snapshot, cliInstalled: this.hasCli(), message: outcome.message };
    }
    async submitAccountCallback(request) {
        const parsed = parseSubmitCallbackRequest(request);
        const outcome = this._options.accounts.submitCallback(parsed.callbackUrl);
        return { ...outcome.snapshot, cliInstalled: this.hasCli(), message: outcome.message };
    }
    async cancelAccountLogin() {
        const outcome = await this._options.accounts.cancelLogin();
        return { ...outcome.snapshot, cliInstalled: this.hasCli(), message: outcome.message };
    }
    async activateAccount(request) {
        const parsed = parseAccountIdRequest(request);
        const outcome = this._options.accounts.activate(parsed.id);
        return { ...outcome.snapshot, cliInstalled: this.hasCli(), message: outcome.message };
    }
    async removeAccount(request) {
        const parsed = parseAccountIdRequest(request);
        const outcome = await this._options.accounts.remove(parsed.id);
        this.invalidateQuotaCache(parsed.id);
        return { ...outcome.snapshot, cliInstalled: this.hasCli(), message: outcome.message };
    }
    /* ── 模型与 CLI 安装 RPC ─────────────────────────────────────────── */
    async listModels(request) {
        const parsed = parseListModelsRequest(request);
        return this._options.listModels(parsed?.force === true);
    }
    async installCli() {
        if (this._installInflight)
            return this._installInflight;
        const run = this._options.installCli();
        this._installInflight = run;
        try {
            return await run;
        }
        finally {
            if (this._installInflight === run)
                this._installInflight = undefined;
        }
    }
    /* ── CLI 会话磁盘存储统计与维护 RPC ──────────────────────────────── */
    async getStorageStats() {
        const cli = this._options.resolveCli?.();
        if (!cli) {
            return { status: 'error', count: 0, totalSize: '0 B', message: '未找到官方 agy CLI' };
        }
        let account;
        try {
            account = this.resolveAccount();
        }
        catch (error) {
            return {
                status: 'error',
                count: 0,
                totalSize: '0 B',
                message: redactSensitiveText(error instanceof Error ? error.message : String(error)),
            };
        }
        let lock = this.storageLockFor(account.id);
        // 若同账号正在执行维护写操作，先等维护完成再读，避免与 compact/clean 争抢 SQLite 会话库。
        while (lock.maintenanceCount > 0) {
            await lock.maintenanceTail;
            lock = this.storageLockFor(account.id);
        }
        if (lock.statsInflight)
            return lock.statsInflight;
        const run = (async () => {
            try {
                const cliHome = account.system ? undefined : account.home;
                const summary = await fetchAgyConversationsSummary(cli.run, cli.cliPath, cliHome);
                return {
                    status: 'ok',
                    count: summary.count,
                    totalSize: summary.totalSize,
                    ...(summary.backupsSize ? { backupsSize: summary.backupsSize } : {}),
                };
            }
            catch (error) {
                return {
                    status: 'error',
                    count: 0,
                    totalSize: '0 B',
                    message: redactSensitiveText(error instanceof Error ? error.message : String(error)),
                };
            }
        })();
        lock.statsInflight = run;
        try {
            return await run;
        }
        finally {
            if (lock.statsInflight === run)
                lock.statsInflight = undefined;
            this.pruneStorageLock(account.id, lock);
        }
    }
    async maintainStorage(request) {
        const parsed = parseMaintainStorageRequest(request);
        const cli = this._options.resolveCli?.();
        if (!cli) {
            return { status: 'error', count: 0, totalSize: '0 B', message: '未找到官方 agy CLI' };
        }
        let account;
        try {
            account = this.resolveAccount();
        }
        catch (error) {
            return {
                status: 'error',
                count: 0,
                totalSize: '0 B',
                message: redactSensitiveText(error instanceof Error ? error.message : String(error)),
            };
        }
        const lock = this.storageLockFor(account.id);
        const previous = lock.maintenanceTail;
        let release;
        const current = new Promise((resolve) => { release = resolve; });
        const nextTail = previous.then(() => current);
        lock.maintenanceTail = nextTail;
        lock.maintenanceCount += 1;
        try {
            await previous;
            if (lock.statsInflight)
                await lock.statsInflight.catch(() => undefined);
            const cliHome = account.system ? undefined : account.home;
            const outcome = await maintainAgyConversations(cli.run, cli.cliPath, parsed.action, cliHome);
            this._options.log?.info(`antigravity-acp: 会话存储维护完成（action=${parsed.action}，账号=${account.id}，剩余=${outcome.summary.count}/${outcome.summary.totalSize}）`);
            return {
                status: 'ok',
                count: outcome.summary.count,
                totalSize: outcome.summary.totalSize,
                ...(outcome.summary.backupsSize ? { backupsSize: outcome.summary.backupsSize } : {}),
                message: outcome.detail,
            };
        }
        catch (error) {
            return {
                status: 'error',
                count: 0,
                totalSize: '0 B',
                message: redactSensitiveText(error instanceof Error ? error.message : String(error)),
            };
        }
        finally {
            lock.maintenanceCount -= 1;
            release();
            this.pruneStorageLock(account.id, lock);
        }
    }
    /* ── 套餐额度 RPC ────────────────────────────────────────────────── */
    async readQuota(request) {
        const parsed = parseReadQuotaRequest(request);
        const requestedId = parsed?.accountId;
        const account = this.resolveAccount(requestedId);
        const force = parsed?.force === true;
        const entry = this.entryFor(account.id);
        while (entry.inflight) {
            const existing = entry.inflight;
            if (!force || entry.inflightForced) {
                const result = await existing;
                return this.finalizeQuota(result, parsed, requestedId, account.id);
            }
            await existing.catch(() => undefined);
        }
        const run = this.fetchQuotaForAccount(account, entry, force);
        entry.inflight = run;
        entry.inflightForced = force;
        try {
            const result = await run;
            return await this.finalizeQuota(result, parsed, requestedId, account.id);
        }
        finally {
            if (entry.inflight === run) {
                entry.inflight = undefined;
                entry.inflightForced = false;
            }
        }
    }
    /* ── 内部方法 ────────────────────────────────────────────────────── */
    buildAccountsResult(message) {
        const snap = this._options.accounts.snapshot();
        return { ...snap, cliInstalled: this.hasCli(), ...(message ? { message } : {}) };
    }
    hasCli() {
        return this._options.resolveCli?.() !== undefined;
    }
    resolveAccount(id) {
        const found = id ? this._options.accounts.resolve(id) : this._options.accounts.active();
        if (!found)
            throw new Error('账号不存在或已删除');
        return { id: found.id, home: found.home, system: found.system, revision: found.revision };
    }
    entryFor(key) {
        let entry = this._entries.get(key);
        if (!entry) {
            entry = {};
            this._entries.set(key, entry);
        }
        return entry;
    }
    storageLockFor(accountId) {
        let lock = this._storageLocks.get(accountId);
        if (!lock) {
            lock = { maintenanceTail: Promise.resolve(), maintenanceCount: 0 };
            this._storageLocks.set(accountId, lock);
        }
        return lock;
    }
    pruneStorageLock(accountId, lock) {
        if (lock.maintenanceCount === 0 && !lock.statsInflight && this._storageLocks.get(accountId) === lock) {
            this._storageLocks.delete(accountId);
        }
    }
    async finalizeQuota(result, request, requestedId, accountId) {
        if (requestedId === undefined && this._options.accounts.active().id !== accountId) {
            return this.readQuota(request);
        }
        const plan = result.status === 'ok' && !result.plan
            ? this._options.readPlanName?.(accountId)
            : undefined;
        const withPlan = plan ? { ...result, plan } : result;
        return request?.model ? { ...withPlan, requestedModel: request.model } : withPlan;
    }
    async fetchQuotaForAccount(account, entry, force) {
        const cli = this._options.resolveCli?.();
        this._options.log?.info(`antigravity-acp: 额度取数（账号=${account.id}，force=${force}，cli=${cli ? 'ready' : 'missing'}）`);
        try {
            if (!cli) {
                return {
                    status: 'error',
                    updatedAt: new Date().toISOString(),
                    groups: [],
                    error: {
                        code: 'cli-missing',
                        message: '未找到官方 agy CLI：请先安装 agy CLI 或在「连接与高级」中配置 agyCliPath',
                    },
                };
            }
            const now = Date.now();
            const sameRevision = entry.revision === account.revision;
            const quotaCached = !force && sameRevision && entry.quota !== undefined && entry.quotaAt !== undefined
                && now - entry.quotaAt < QUOTA_CACHE_MS && entry.quota.status === 'ok';
            if (quotaCached) {
                return entry.quota;
            }
            const cliHome = account.system ? undefined : account.home;
            const freshQuota = await fetchAgyUsage(cli.run, cli.cliPath, cliHome);
            entry.revision = account.revision;
            if (freshQuota.status === 'ok') {
                entry.quota = freshQuota;
                entry.quotaAt = now;
            }
            else if (!sameRevision || !entry.quota || entry.quota.status !== 'ok') {
                entry.quota = freshQuota;
                delete entry.quotaAt;
            }
            return freshQuota;
        }
        catch (error) {
            const message = redactSensitiveText(error instanceof Error ? error.message : String(error));
            this._options.log?.warn(`antigravity-acp: 额度取数失败（账号=${account.id}）：${message}`);
            return {
                status: 'error',
                updatedAt: new Date().toISOString(),
                groups: [],
                error: { code: 'request-failed', message },
            };
        }
    }
}
//# sourceMappingURL=service.js.map