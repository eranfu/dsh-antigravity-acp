/**
 * Cordis 插件入口（v1.0 纯装配根 Composition Root）。
 *
 * 只负责依赖装配、宿主事件接入与生命周期清理闭环：
 * - 单一 `AcpRuntimeManager`（方案 A：按账号共享常驻 ACP 进程，切账号优雅排空）
 * - 单一 `CatalogStore`（全局模型目录与按模型隔离的思考档位元数据）
 * - 单一 `AntigravityAcpAdapter`（多对话并发复用、取消宽限等待、会话恢复、MCP 桥）
 * - 单一 `AntigravityRemoteService`（`remote.antigravity` 统一 RPC 网关）
 */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { LlmError } from '@deepseek-ai/dsh-llm';
import { createAgyAuthDriver } from './accounts/agy-auth-driver.js';
import { AccountsManager } from './accounts/manager.js';
import { resolveAccountsDir } from './accounts/paths.js';
import { AntigravityRemoteService, registerAntigravityRemote } from './remote/service.js';
import { AcpRuntimeManager } from './runtime/acp-runtime.js';
import { installAgyCli } from './runtime/agy-cli-install.js';
import { agyCliCandidates, createEphemeralConversationCleaner, createSubprocessCliRun, fetchAgyModels } from './runtime/agy-cli.js';
import { resolveCacheDir } from './runtime/binary.js';
import { createLiveProxiedFetch, resolveHttpsProxy } from './runtime/proxy.js';
import { redactSensitiveText } from './runtime/redact.js';
import { AntigravityAcpAdapter, AGY_PROVIDER_ID } from './session/adapter.js';
import { CatalogStore } from './session/catalog-store.js';
import { createFileSessionStore } from './session/session-store.js';
import { liveHostConfig } from './settings.js';
export { AGY_PROVIDER_ID } from './session/adapter.js';
export { Config } from './settings.js';
export const name = 'llm-antigravity-acp';
export const inject = ['llm', 'subprocess'];
function openExternalUrl(subprocess, url) {
    const argv = process.platform === 'darwin'
        ? ['open', url]
        : process.platform === 'win32'
            ? ['cmd', '/c', 'start', '', url]
            : ['xdg-open', url];
    return new Promise((resolve) => {
        try {
            const handle = subprocess.spawn({
                argv,
                cwd: homedir(),
                stdio: { stdin: 'ignore', stdout: { maxBytes: 1024 }, stderr: { maxBytes: 1024 } },
                graceMs: 2_000,
                signal: AbortSignal.timeout(5_000),
            });
            void handle.done.then((outcome) => resolve(outcome.exitCode === 0), () => resolve(false));
        }
        catch {
            resolve(false);
        }
    });
}
export function apply(ctx, rawConfig = {}) {
    const config = liveHostConfig(rawConfig);
    const cacheDir = resolveCacheDir();
    const log = {
        info: (message) => ctx.logger?.info?.(message),
        warn: (message, error) => {
            const detail = error ? `: ${error instanceof Error ? error.message : String(error)}` : '';
            ctx.logger?.warn?.(redactSensitiveText(`${message}${detail}`));
        },
    };
    const pluginFetch = createLiveProxiedFetch(() => resolveHttpsProxy(config.proxyUrl ? { url: config.proxyUrl } : undefined));
    const findCli = () => agyCliCandidates(process.env, homedir(), config.agyCliPath).find((candidate) => existsSync(candidate));
    const cliRun = createSubprocessCliRun(ctx.subprocess, () => (config.proxyUrl ? { url: config.proxyUrl } : undefined));
    const ephemeralCleaner = createEphemeralConversationCleaner({
        run: cliRun,
        resolveCliPath: findCli,
    });
    const notifyCatalogChanged = () => {
        ;
        ctx.emit('llm/models-updated', AGY_PROVIDER_ID);
    };
    /**
     * [antigravity-acp team 2026-12-07 -06:00] 宿主上是否已有 `agy-*` 账号 provider。
     *
     * 现象：团队账号插件把每个 Google 账号注册成独立 provider（`agy-<slug>`），并把它们分组
     * 显示为「Antigravity · <email>」；本桥再加一个「Antigravity (ACP)」分组就是同一批模型的
     * 第二个入口。证据：已安装的 `@deepseek-ai/dsh-llm` 运行时确实提供
     * `listProviders(): LlmProviderInfo[]`（`lib/types/index.d.ts` 第 281 行、`lib/index.js` 的
     * `listProviders()`），并会在注册表变化时发送 `llm/adapters-updated`。为什么需要：重复分组
     * 不只是难看，选错入口就会绕过账号调度。选择：真实查询宿主注册表，而不靠配置开关或环境变量；
     * 任何异常都当成「没有账号 provider」，保证选择器不会因为一个探测失败而变空。
     * 验证：`tests/account-routing.test.ts` 的 picker 用例。
     */
    const ACCOUNT_PROVIDER_PATTERN = /^agy-[a-z0-9]+$/;
    const hasAccountProviders = () => {
        try {
            const registry = ctx.get('llm');
            const providers = registry?.listProviders?.();
            if (!Array.isArray(providers))
                return false;
            return providers.some((entry) => typeof entry?.id === 'string'
                && entry.id !== AGY_PROVIDER_ID
                && ACCOUNT_PROVIDER_PATTERN.test(entry.id));
        }
        catch {
            return false;
        }
    };
    let runtimeRef;
    let catalogRef;
    let adapterRef;
    const authDriver = createAgyAuthDriver({
        subprocess: ctx.subprocess,
        resolveCliPath: findCli,
        readProxy: () => (config.proxyUrl ? { url: config.proxyUrl } : undefined),
        log,
    });
    const accounts = new AccountsManager({
        baseDir: resolveAccountsDir(),
        authDriver,
        openBrowser: (url) => openExternalUrl(ctx.subprocess, url),
        onChange: () => {
            catalogRef?.clearCliModels();
            notifyCatalogChanged();
            void runtimeRef?.retireIfAccountChanged().catch(() => undefined);
        },
        log,
    });
    let attachmentStore;
    const catalog = new CatalogStore({
        cacheDir,
        readHiddenModels: () => config.hiddenModels,
        canReadImages: () => attachmentStore !== undefined,
        loadCliModels: async () => {
            const cliPath = findCli();
            if (!cliPath)
                return [];
            const account = accounts.active();
            return fetchAgyModels(cliRun, cliPath, account.dir);
        },
        onCatalogChanged: notifyCatalogChanged,
    });
    catalogRef = catalog;
    const sessionStore = createFileSessionStore(cacheDir, () => {
        log.warn('antigravity-acp: 会话映射读写失败（恢复能力已降级）');
    });
    const runtime = new AcpRuntimeManager({
        subprocess: ctx.subprocess,
        readConfig: () => config,
        resolveAccount: () => accounts.active(),
        isLinkBusy: (link) => adapterRef?.isLinkBusy(link) ?? false,
        log,
    });
    runtimeRef = runtime;
    const accountTierNames = new Map();
    const unsubAccountTiers = accounts.subscribe((event) => {
        if (event.kind === 'remove' || event.kind === 'login') {
            accountTierNames.delete(event.accountId);
        }
    });
    const adapter = new AntigravityAcpAdapter({
        catalog,
        getLink: (handlers, signal, account) => runtime.getLink(handlers, signal, account),
        recycleLink: (link) => runtime.recycle(link),
        resolveAccount: () => accounts.active(),
        onTierObserved: (tierName, acc) => {
            if (acc?.id)
                accountTierNames.set(acc.id, tierName);
        },
        hasAccountProviders,
        isSeededSession: (dshSessionId) => {
            const sessions = ctx.get('sessions');
            return sessions?.get?.(dshSessionId)?.header?.isSeeded === true;
        },
        resolveParentSessionId: (dshSessionId) => {
            const sessions = ctx.get('sessions');
            const header = sessions?.get?.(dshSessionId)?.header;
            if (header?.isSeeded !== true || !header.parentSession)
                return undefined;
            return String(header.parentSession);
        },
        onEphemeralSessionClosed: (ephemeralSessionId, acc) => {
            ephemeralCleaner.enqueue(ephemeralSessionId, acc?.dir);
        },
        onLinkIdle: () => {
            void runtime.drainRetired().catch(() => undefined);
        },
        sessionStore,
        readSettings: () => ({
            resumeSessions: config.resumeSessions,
            cancelGraceMs: config.cancelGraceMs,
            idleRecycleMs: config.idleRecycleMs,
            promptTimeoutMs: config.promptTimeoutMs,
            bridgeParkSettleMs: config.bridgeParkSettleMs,
        }),
        canReadImages: () => attachmentStore !== undefined,
        readImage: (ref, signal) => {
            if (!attachmentStore)
                throw new LlmError('宿主附件服务不可用，无法读取图片', 'AGY_IMAGE_UNAVAILABLE');
            return attachmentStore.readImage(ref, signal);
        },
        log,
    });
    adapterRef = adapter;
    // 弱依赖附件服务：动态感知图像输入能力。
    ctx.inject(['attachments'], (scope) => {
        const store = scope.attachments;
        attachmentStore = store;
        notifyCatalogChanged();
        scope.effect(() => () => {
            if (attachmentStore === store) {
                attachmentStore = undefined;
                notifyCatalogChanged();
            }
        });
    });
    // 响应隐藏模型、CLI 路径、代理地址与空闲回收时长等即时设置变更。
    ctx.on('loader/volatile-update', (paths) => {
        if (paths.some((path) => path[0] === 'hiddenModels')) {
            notifyCatalogChanged();
        }
        if (paths.some((path) => path[0] === 'agyCliPath')) {
            catalog.clearCliModels();
            notifyCatalogChanged();
        }
        if (paths.some((path) => path[0] === 'proxyUrl')) {
            void runtime.retireIfProxyChanged().catch(() => undefined);
        }
        if (paths.some((path) => path[0] === 'idleRecycleMs')) {
            adapter.refreshIdleTimer();
        }
    });
    // [antigravity-acp team 2026-12-07 -06:00] 账号 provider 增删后重新公告本桥模型清单。
    // 现象：本桥的可见模型列表现在取决于宿主上有没有 `agy-*` provider；若不在注册表变化时重新
    // 公告，先开着的选择器会继续显式本桥那一组，直到页面重载。证据：`@deepseek-ai/dsh-llm` 在每次
    // 注册表提交点（含注册撤销）发送 `llm/adapters-updated`，文档建议消费者重读 `listModels()`。
    // 验证：`tests/account-routing.test.ts` 同时覆盖「有账号 provider → 空」与「没有 → 照常」。
    ctx.on('llm/adapters-updated', () => {
        notifyCatalogChanged();
    });
    // 宿主卸载内存活会话（含进程关闭/重启与 live → cold 切换）时仅释放内存句柄、MCP 作用域与
    // ACP 进程侧活跃会话，保留 sessions.json 持久化映射以便重新打开或重启后 session/resume。
    const sessionEvents = ctx;
    sessionEvents.on('session/disposed', (session) => {
        try {
            adapter.releaseConversation(String(session.id));
        }
        catch (error) {
            log.warn('antigravity-acp: 释放已卸载会话失败', error);
        }
    });
    const unregisterAdapter = ctx.llm.registerAdapter([AGY_PROVIDER_ID], adapter);
    // 注册唯一 RPC 网关：`remote.antigravity`。
    registerAntigravityRemote(ctx);
    ctx.plugin(AntigravityRemoteService, {
        accounts,
        readPlanName: (accountId) => accountTierNames.get(accountId),
        resolveCli: () => {
            const cliPath = findCli();
            return cliPath ? { run: cliRun, cliPath } : undefined;
        },
        listModels: async (force) => {
            try {
                if (findCli())
                    await catalog.refreshCliModels(force);
                else if (force)
                    await adapter.discoverModels();
                const models = await catalog.listAllModels(AGY_PROVIDER_ID);
                return {
                    status: 'ok',
                    models: models.map(({ id, name: modelName }) => ({
                        id,
                        name: modelName,
                    })),
                };
            }
            catch (error) {
                return {
                    status: 'error',
                    models: [],
                    message: redactSensitiveText(error instanceof Error ? error.message : String(error)),
                };
            }
        },
        installCli: async () => {
            const existing = findCli();
            if (existing)
                return { installed: false, message: `官方 CLI 已存在：${existing}` };
            const outcome = await installAgyCli({
                targetDir: join(homedir(), '.local', 'bin'),
                fetchImpl: pluginFetch,
            });
            log.info(`antigravity-acp: 已安装官方 CLI ${outcome.version} → ${outcome.path}`);
            return { installed: true, message: `已安装官方 CLI ${outcome.version}（${outcome.path}）` };
        },
        log,
    });
    // [dsh-bundle-antigravity-acp 2026-12-07 -06:00] 保持 auto: false 抑制宿主自动生成 Schema 设置标签页；客户端亦不再注册 settings.section，避免在设置侧栏出现冗余的「Antigravity ACP」标签位（验证：dist/index.js 保留 configure({ auto: false }) 且 dist/client.js 零 settings.section 注册）。
    ctx.inject(['settings'], (settingsCtx) => {
        const settings = settingsCtx.get('settings');
        settingsCtx.effect(() => settings.configure({ auto: false }, ctx.fiber), 'antigravity-acp: custom settings card');
    });
    // 卸载清理闭环（逆序释放）。
    ctx.effect(function* () {
        yield () => {
            ephemeralCleaner.dispose();
            unsubAccountTiers();
            accountTierNames.clear();
            unregisterAdapter();
        };
        yield async () => {
            try {
                await adapter.dispose();
            }
            finally {
                try {
                    await runtime.dispose();
                }
                finally {
                    try {
                        await accounts.dispose();
                    }
                    finally {
                        try {
                            await sessionStore.close();
                        }
                        finally {
                            await pluginFetch.close();
                        }
                    }
                }
            }
        };
    }, 'antigravity-acp: lifecycle teardown');
}
//# sourceMappingURL=index.js.map