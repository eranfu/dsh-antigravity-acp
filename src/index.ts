/**
 * Cordis 插件入口（v1.0 纯装配根 Composition Root）。
 *
 * 只负责依赖装配、宿主事件接入与生命周期清理闭环：
 * - 单一 `AcpRuntimeManager`（方案 A：按账号共享常驻 ACP 进程，切账号优雅排空）
 * - 单一 `CatalogStore`（全局模型目录与按模型隔离的思考档位元数据）
 * - 单一 `AntigravityAcpAdapter`（多对话并发复用、取消宽限等待、会话恢复、MCP 桥）
 * - 单一 `AntigravityRemoteService`（`remote:antigravity` 统一 RPC 网关）
 */
import { existsSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { Context } from '@deepseek-ai/cordis'
import type { AttachmentStore, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-llm'
import { HarnessError, isAgentLoopRequest, LlmError } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subprocess'
import { createAgyAuthDriver } from './accounts/agy-auth-driver.js'
import { AccountsManager } from './accounts/manager.js'
import { resolveAccountsDir } from './accounts/paths.js'
import { AntigravityRemoteService, registerAntigravityRemote, withStorageDirLock } from './remote/service.js'
import { AcpRuntimeManager } from './runtime/acp-runtime.js'
import {
  agyCliCandidates,
  createEphemeralConversationCleaner,
  createSubprocessCliRun,
  fetchAgyModels,
} from './runtime/agy-cli.js'
import { installAgyCli, resolveDefaultAgyCliInstallDir } from './runtime/agy-cli-install.js'
import { probeQuotaAllowance } from './runtime/agy-usage.js'
import { resolveCacheDir } from './runtime/binary.js'
import type { ProxySettings } from './runtime/proxy.js'
import { createLiveProxiedFetch, resolveHttpsProxy } from './runtime/proxy.js'
import { redactSensitiveText } from './runtime/redact.js'
import { AGY_PROVIDER_ID, AntigravityAcpAdapter } from './session/adapter.js'
import { CatalogStore } from './session/catalog-store.js'
import type { RetiredAdapter } from './session/reload-handoff.js'
import { clearReloadState, currentUpgrade, reloadState } from './session/reload-handoff.js'
import { bindImageStep, type LiveSession, localHostFailure, sessionImageCaption } from './session/replay-access.js'
import { createFileSessionStore, readSessionMap } from './session/session-store.js'
import type { AllowedImageMediaType, SessionPersistenceStatLike, ValidatedImageTuple } from './session/transcript.js'
import {
  ALLOWED_IMAGE_MEDIA_TYPES,
  collectAdmittedSessionImageTuples,
  createColdReplaySpillCache,
  formatImageTupleKey,
  isCanonicalAttachmentId,
  READ_SESSION_IMAGE_TOOL_NAME,
  resolveSpillImageLocators,
  validateImageTuple,
  verifySessionArchiveLineage,
} from './session/transcript.js'
import type { AntigravityPluginConfig } from './settings.js'
import { liveHostConfig } from './settings.js'
import type { InstallCliResult } from './shared/rpc-contract.js'

export { AGY_PROVIDER_ID } from './session/adapter.js'
export type { AntigravityHostConfig } from './settings.js'
export { Config } from './settings.js'

declare module '@deepseek-ai/cordis' {
  interface Events {
    'loader/volatile-update'(paths: string[][]): void
  }
}

export const name = 'llm-antigravity-acp'
export const inject = ['llm', 'subprocess']

export function apply(ctx: Context, rawConfig: AntigravityPluginConfig = {}): void {
  const config = liveHostConfig(rawConfig)
  const cacheDir = resolveCacheDir()

  let attachmentStore: AttachmentStore | undefined
  let spillStore: HostSpillStore | undefined
  // [antigravity-acp 2026-12-24 +08:00] A late save failure can outlive a
  // mount with spaces. Retain its redaction root, not its store or files;
  // exercise the logger with unmount immediately before rejection.
  const redactionRoots = new Set<string>()
  function rememberRoot(store: unknown) {
    if (!store || typeof store !== 'object') return
    const root = Reflect.get(store, 'root')
    if (typeof root === 'string' && root.length >= 2) redactionRoots.add(root)
  }

  function escapeRegExp(literal: string): string {
    return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }

  function scrubHostPathText(message: string): string {
    let safeHome = ''
    let safeTmp = ''
    try {
      safeHome = homedir()
    } catch {
      /* ignore */
    }
    try {
      safeTmp = tmpdir()
    } catch {
      /* ignore */
    }
    const rawRoots = [
      ...redactionRoots,
      spillStore?.root,
      (attachmentStore as { root?: string } | undefined)?.root,
      process.env.DSH_HOME,
      process.env.HOME,
      process.env.USERPROFILE,
      process.env.TMPDIR,
      process.env.TEMP,
      process.env.TMP,
      safeHome,
      safeTmp,
    ]
    const rootVariants = new Set<string>()
    for (const candidate of rawRoots) {
      if (typeof candidate !== 'string') continue
      const trimmed = candidate.trim().replace(/[\\/]+$/, '')
      if (trimmed.length < 2) continue
      rootVariants.add(trimmed)
      rootVariants.add(trimmed.replace(/\\/g, '/'))
      rootVariants.add(trimmed.replace(/\//g, '\\'))
    }
    const sortedRoots = [...rootVariants].sort((a, b) => b.length - a.length)

    // Remove quoted paths before replacing a known prefix: a service can
    // report its parent or a child with spaces, not just its configured root.
    let scrubbed = message.replace(/(['"`])(?:file:\/\/\/|\/|[a-z]:[\\/]|\\\\)(?:(?!\1)[^\r\n])*\1/gi, '$1<path>$1')
    for (const root of sortedRoots) {
      const flags = /^(?:[a-z]:|[\\/]{2})/i.test(root) ? 'gi' : 'g'
      const re = new RegExp(`${escapeRegExp(root)}(?:[\\\\/][^\\s'"\`:;, )\\]}]*)?`, flags)
      scrubbed = scrubbed.replace(re, '<path>')
    }
    scrubbed = scrubbed
      .replace(/file:\/\/\/[^\s'"`:;,)\]}]+/gi, '<path>')
      .replace(/\\\\[A-Za-z0-9._$-]+\\[A-Za-z0-9._$-]+(?:\\[^\s'"`;,)\]}]*)?/g, '<path>')
      .replace(/\b[A-Za-z]:[\\/][^\s'"`;,)\]}]*/g, '<path>')
      .replace(
        /(?<![A-Za-z0-9._~:/-])\/(?:Users|home|var|private|tmp|opt|etc|Volumes|Applications|System|Library|mnt|srv|root|proc|dev|run)(?:\/[^\s'"`:;,)\]}]*)?/g,
        '<path>',
      )
      .replace(/(?<![A-Za-z0-9._~:/-])\/[A-Za-z0-9._~-]+(?:\/[^\s'"`:;,)\]}]+)+/g, '<path>')

    return scrubbed
  }

  const log = {
    info: (message: string) => ctx.logger?.info?.(message),
    warn: (message: string, error?: unknown) => {
      const detail = error ? `: ${error instanceof Error ? error.message : String(error)}` : ''
      ctx.logger?.warn?.(redactSensitiveText(scrubHostPathText(`${message}${detail}`)))
    },
  }

  const readProxySettings = (): ProxySettings | undefined => {
    const url = config.proxyUrl?.trim()
    return url ? { url } : undefined
  }

  const pluginFetch = createLiveProxiedFetch(() => resolveHttpsProxy(readProxySettings()))

  const findCli = (): string | undefined =>
    agyCliCandidates(process.env, homedir(), config.agyCliPath).find((candidate) => existsSync(candidate))

  const cliRun = createSubprocessCliRun(ctx.subprocess, readProxySettings)
  const ephemeralCleaner = createEphemeralConversationCleaner({
    run: (req) => withStorageDirLock(req.homeDir, () => cliRun(req)),
    resolveCliPath: findCli,
  })

  const notifyCatalogChanged = (): void => {
    ctx.emit('llm/models-updated', AGY_PROVIDER_ID)
  }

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
  const ACCOUNT_PROVIDER_PATTERN = /^agy-[a-z0-9]+$/
  const hasAccountProviders = (): boolean => {
    try {
      const registry = ctx.get('llm') as { listProviders?(): Array<{ id?: unknown }> } | undefined
      const providers = registry?.listProviders?.()
      if (!Array.isArray(providers)) return false
      return providers.some(
        (entry) =>
          typeof entry?.id === 'string' && entry.id !== AGY_PROVIDER_ID && ACCOUNT_PROVIDER_PATTERN.test(entry.id),
      )
    } catch {
      return false
    }
  }

  let runtimeRef: AcpRuntimeManager | undefined
  let catalogRef: CatalogStore | undefined
  let adapterRef: AntigravityAcpAdapter | undefined

  const authDriver = createAgyAuthDriver({
    subprocess: ctx.subprocess,
    resolveCliPath: findCli,
    readProxy: readProxySettings,
    log,
  })

  const reloadRoot = ctx[Context.root] ?? ctx
  const reload = reloadState(
    reloadRoot,
    (warn) => createFileSessionStore(cacheDir, warn),
    () => readSessionMap(cacheDir),
  )
  reload.attachHostEvents(reloadRoot)
  const warnStore = (message: string) => log.warn(message)
  reload.warn = warnStore
  const sessionStore = reload.store

  const accounts = new AccountsManager({
    baseDir: resolveAccountsDir(),
    authDriver,
    accountRevisions: reload.accountRevisions,
    beforeReplaceOrRemoveAccountDir: async (accountId) => {
      await runtimeRef?.retireForAccount(accountId).catch(() => undefined)
    },
    onChange: () => {
      catalogRef?.selectAccount(accounts.active())
      notifyCatalogChanged()
      void runtimeRef?.retireIfAccountChanged().catch(() => undefined)
    },
    log,
  })

  interface HostSpillStore {
    root?: string
    saveText(input: {
      owner: { sessionId: string }
      source:
        | { kind: 'session-reference'; sessionId: string; label: string }
        | { kind: 'tool'; toolName: string; callId: string; label: string }
      suggestedName: string
      content: string
    }): Promise<{ locator: string; bytes?: number; retrievalHint?: string }>
  }

  let retiredForDrain = false
  let unloaded = false
  let ownSessionImageToolDef: unknown
  const issuedSessionImages = new Map<string, Map<string, { session: LiveSession; definition: unknown }>>()

  // [dsh-bundle-antigravity-acp 2026-12-15 -06:00] 现象：长回合跨在线热更新继续在 `reload.retired` 退休实例上
  // 续轮时，首次读取图片（如 PTC `read_image` 产出的步间图像块或工具结果图像）抛出 `AGY_IMAGE_UNAVAILABLE`，
  // 而新回合切入新实例后立即恢复正常。证据与触发条件：Cordis 卸载旧插件 fiber 时会先执行子作用域
  // `ctx.inject(['attachments'])` 的清理回调，将旧实例闭包 `attachmentStore` 置为 `undefined`，即便宿主的
  // `attachments` 服务在 `ctx.root` 上始终存活。为什么需要与方案选择：在保留 `ctx.inject(['attachments'])`
  // 目录变更通知的同时，经 `resolveAttachmentStore()` 读取 `attachmentStore ?? ctx.get?.('attachments')`，
  // 且仅当旧实例处于 `retiredForDrain` 排空期时回退查询存活的 `reloadRoot.get?.('attachments')`（若宿主确实未挂载
  // 附件服务仍返回 `undefined`，保持 fail-closed）。验证：`.local` 跨热更新退休续轮读图回归探针与 `npm run check`。
  const resolveHostService = <T>(serviceName: string): T | undefined =>
    (ctx as unknown as { get?(name: string): T | undefined }).get?.(serviceName) ??
    (retiredForDrain ? (reloadRoot as unknown as { get?(name: string): T | undefined }).get?.(serviceName) : undefined)

  const resolveAttachmentStore = (): AttachmentStore | undefined =>
    attachmentStore ?? resolveHostService<AttachmentStore>('attachments')

  // [dsh-bundle-antigravity-acp 2026-12-15 -06:00] 现象：冷重放 150 KB 裁剪时被裁早期对话与中等工具输出
  // 无处按需回查，而直接暴露宿主 `.jsonl` 会绕过归档隔离且撞上超大原始负载，放宽 `agy` 原生 `read_file` hook 又会破坏沙箱与审计。
  // 证据与触发条件：宿主 `@deepseek-ai/dsh-spill-local` 提供 `ctx.spillStore.saveText()`，在系统临时根下按会话创建
  // `0700` 私有目录与 `0600` 独占文件，且在 `workspace-write` 默认沙箱下可直接通过 DSH `read(offset, limit)` 免提权读取。
  // 为什么需要与方案选择：弱依赖注入 `spillStore`（不阻塞无该服务的轻量宿主启动），通过 `(sessionId, sha256)` 幂等缓存
  // 向 `adapter` 提供写入 `cold-replay-history.txt` 的 `spillText`，并在 `releaseConversation` / `spillStore` 卸载时清理缓存。
  // 验证：`.local` 临时回归验证 `workspace-write` 下 `LocalSpillStore` 单次 DSH `read` 读取、幂等命中与 `releaseConversation` 清理。
  const hostSpillCache = createColdReplaySpillCache(async ({ sessionId, content, suggestedName }) => {
    const store = spillStore ?? (ctx.get?.('spillStore') as HostSpillStore | undefined)
    if (!store || !sessionId || unloaded) return undefined
    rememberRoot(store)
    return store.saveText({
      owner: { sessionId },
      source: {
        kind: 'session-reference',
        sessionId,
        label: 'antigravity-cold-replay',
      },
      suggestedName: suggestedName ?? 'cold-replay-history.txt',
      content,
    })
  })
  const getSession = (id: string) =>
    resolveHostService<{ get(id: string): LiveSession | undefined }>('sessions')?.get(id)
  const local = (session: unknown) => localHostFailure(resolveHostService('workingDirectory'), session)
  const requireLocal = (session: unknown, exec?: { host?: unknown; parent?: { host?: unknown } }) => {
    const code = exec?.host !== undefined || exec?.parent?.host !== undefined ? 'HOST_UNSUPPORTED' : local(session)
    if (code) throw new HarnessError('Local execution host required', code)
  }
  const guardRead = async (sessionId: string, session: LiveSession | undefined, signal?: AbortSignal) => {
    if (
      !session ||
      !sessionId ||
      /^\s|\s$/.test(sessionId) ||
      session.header?.id !== sessionId ||
      getSession(sessionId) !== session
    ) {
      throw new HarnessError('Live calling session required', 'TOOL_CONTEXT_UNAVAILABLE')
    }
    requireLocal(session)
    const lineage = await verifySessionArchiveLineage({
      sessionId,
      liveSession: session,
      sessionsService: { get: getSession },
      signal,
      getWorkspaceRegistry: () => resolveHostService('workspaceRegistry'),
      getSessionPersistence: () => resolveHostService<SessionPersistenceStatLike>('sessionPersistence'),
    })
    return () => {
      signal?.throwIfAborted()
      if (unloaded || adapterRef?.disposed) throw new HarnessError('Adapter unavailable', 'TOOL_CONTEXT_UNAVAILABLE')
      if (lineage.archived || lineage.recheck()) throw new HarnessError('Session unavailable', 'SESSION_ARCHIVED')
      requireLocal(session)
    }
  }
  const declared = bindImageStep(ctx, getSession, AGY_PROVIDER_ID, scrubHostPathText, isAgentLoopRequest)

  const catalog = new CatalogStore({
    cacheDir,
    readHiddenModels: () => config.hiddenModels,
    canReadImages: () => resolveAttachmentStore() !== undefined,
    loadCliModels: async (_force, signal) => {
      const cliPath = findCli()
      if (!cliPath) return []
      const account = accounts.active()
      if (!account) return []
      return fetchAgyModels(cliRun, cliPath, account.dir, signal)
    },
    onCatalogChanged: notifyCatalogChanged,
    log,
  })
  catalogRef = catalog
  catalog.selectAccount(accounts.active())
  const beforeResolveAccount = async (): Promise<void> => {
    await accounts.syncHostGatewayIfNeeded()
    catalog.selectAccount(accounts.active())
  }

  const runtime = new AcpRuntimeManager({
    subprocess: ctx.subprocess,
    readConfig: () => config,
    resolveAccount: () => accounts.active(),
    cacheDir,
    isLinkBusy: (link) => adapterRef?.isLinkBusy(link) ?? false,
    resolveOtelConfig: () => adapterRef?.ensureOtelConfig() ?? Promise.resolve(undefined),
    log,
  })
  runtimeRef = runtime

  const accountTierNames = new Map<string, string>()
  const unsubAccountTiers = accounts.subscribe((event) => {
    if (event.kind === 'remove' || event.kind === 'login') {
      accountTierNames.delete(event.accountId)
    }
  })

  const adapter = new AntigravityAcpAdapter({
    catalog,
    getLink: (handlers, signal, account) => runtime.getLink(handlers, signal, account),
    recycleLink: (link) => runtime.recycle(link),
    retireLink: (link) => runtime.retireLink(link),
    resolveAccount: () => accounts.active(),
    beforeResolveAccount,
    onTierObserved: (tierName, acc) => {
      if (acc?.id) accountTierNames.set(acc.id, tierName)
    },
    hasAccountProviders,
    // 429 / 额度耗尽通告的交叉校验：绕开 Host 侧 2 分钟额度缓存，现场强制读一次 `agy usage --json`。
    probeQuotaAllowance: (model, account, signal, probeOptions) => {
      if (account?.authKind === 'gateway') return Promise.resolve('unknown')
      const cliPath = findCli()
      if (!cliPath) return Promise.resolve('unknown')
      return probeQuotaAllowance(cliRun, cliPath, model, account?.dir, signal, probeOptions)
    },
    isSeededSession: (dshSessionId) => {
      const sessions = ctx.get('sessions') as
        | { get?(id: string): { header?: { isSeeded?: boolean } } | undefined }
        | undefined
      return sessions?.get?.(dshSessionId)?.header?.isSeeded === true
    },
    resolveParentSessionId: (dshSessionId) => {
      // DSH 0.3.0 中普通 fork 省略 parentSession（仍保留 isSeeded: true 以走平滑 reset-fresh），
      // subagent / 侧边会话保留 parentSession，可触发 ACP session/fork 免冷重放。
      const sessions = ctx.get('sessions') as
        | { get?(id: string): { header?: { isSeeded?: boolean; parentSession?: string } } | undefined }
        | undefined
      const header = sessions?.get?.(dshSessionId)?.header
      if (header?.isSeeded !== true || !header.parentSession) return undefined
      return String(header.parentSession)
    },
    resolveSessionCwd: (dshSessionId) => {
      // 优先读取 DSH 工作目录服务（涵盖 session.header.cwd 初始值及 enter_worktree 等 workspace-root/change 动态切换），
      // 其次降级读取 session.header.cwd，最后回退 defaultDirectory；不依赖宿主进程 process.cwd()（Issue #29）。
      try {
        const sessions = ctx.get('sessions') as
          | { get?(id: string): { header?: { cwd?: string } } | undefined }
          | undefined
        const workingDirectory = ctx.get('workingDirectory') as
          | { get?(session: unknown): string | undefined; defaultDirectory?: string }
          | undefined
        const session = dshSessionId ? sessions?.get?.(dshSessionId) : undefined
        if (session) {
          const current = workingDirectory?.get?.(session)
          if (typeof current === 'string' && current.trim().length > 0) return current.trim()
          const headerCwd = session.header?.cwd
          if (typeof headerCwd === 'string' && headerCwd.trim().length > 0) return headerCwd.trim()
        }
        const fallback = workingDirectory?.defaultDirectory
        return typeof fallback === 'string' && fallback.trim().length > 0 ? fallback.trim() : undefined
      } catch {
        return undefined
      }
    },
    onEphemeralSessionClosed: (ephemeralSessionId, acc) => {
      ephemeralCleaner.enqueue(ephemeralSessionId, acc?.dir)
    },
    onLinkIdle: () => {
      void runtime.drainRetired().catch(() => undefined)
    },
    sessionStore,
    reload,
    readSettings: () => ({
      resumeSessions: config.resumeSessions,
      cancelGraceMs: config.cancelGraceMs,
      idleRecycleMs: config.idleRecycleMs,
      promptTimeoutMs: config.promptTimeoutMs,
      bridgeParkSettleMs: config.bridgeParkSettleMs,
      enableNativeImageGeneration: config.enableNativeImageGeneration,
    }),
    canReadImages: () => resolveAttachmentStore() !== undefined,
    // [antigravity-acp 2026-12-24 +08:00] Ordinary images must still drain via
    // the live root during reload. Tool pixels require the original session
    // and issuing definition through encoding and handoff, not just at execution.
    // Probed retired readers and revocation during the second attachment read.
    readImage: async (ref, signal, meta) => {
      const fromTool = meta?.fromSessionImageTool === true
      const available = () => !(unloaded && (fromTool || !retiredForDrain)) && !adapterRef?.disposed
      if (!available()) throw new HarnessError('Adapter unavailable', 'TOOL_CONTEXT_UNAVAILABLE')
      const store = resolveAttachmentStore()
      if (!store)
        throw LlmError.fromFailure({ message: '宿主附件服务不可用，无法读取图片', code: 'AGY_IMAGE_UNAVAILABLE' })
      const id = meta?.sessionId
      const session = fromTool && id ? getSession(id) : undefined
      const definition = ownSessionImageToolDef
      const tuple = fromTool ? validateImageTuple(ref) : undefined
      const key = tuple && formatImageTupleKey(tuple)
      const gate = fromTool ? await guardRead(id ?? '', session, signal) : undefined
      const check = () => {
        signal?.throwIfAborted()
        if (!available() || (fromTool && resolveAttachmentStore() !== store))
          throw new HarnessError('Attachment service unavailable', 'TOOL_CONTEXT_UNAVAILABLE')
        if (!fromTool) return
        gate?.()
        const issued = id && key && issuedSessionImages.get(id)?.get(key)
        if (
          !definition ||
          definition !== ownSessionImageToolDef ||
          !session ||
          !issued ||
          issued.session !== session ||
          issued.definition !== definition
        )
          throw new HarnessError('Session image unavailable', 'TOOL_CONTEXT_UNAVAILABLE')
        if (!key || !collectAdmittedSessionImageTuples(session).has(key))
          throw new HarnessError('Session image no longer available', 'ATTACHMENT_NOT_IN_SESSION')
      }
      check()
      const image = await store.readImage(ref, signal)
      check()
      if (fromTool) {
        const actual = validateImageTuple(image.ref)
        if (!actual || formatImageTupleKey(actual) !== key || image.data.byteLength !== ref.bytes)
          throw new HarnessError('Session image changed', 'ATTACHMENT_CORRUPT')
        meta?.checks?.add(check)
      }
      return image
    },
    spillText: hostSpillCache.spillText,
    resolveImageLocators: (input) =>
      resolveSpillImageLocators(
        {
          getSessions: () => resolveHostService<{ get?(id: string): unknown }>('sessions'),
          getWorkspaceRegistry: () => resolveHostService<unknown>('workspaceRegistry'),
          getSessionPersistence: () => resolveHostService<SessionPersistenceStatLike>('sessionPersistence'),
          getAttachments: () => resolveAttachmentStore(),
          getWorkingDirectory: () => resolveHostService<{ host?(session: unknown): unknown }>('workingDirectory'),
        },
        input,
      ),
    canInvokeSessionImageTool: ({ tools, sessionId, signal }) =>
      Boolean(
        sessionId &&
          !unloaded &&
          tools.some((t) => t.name === READ_SESSION_IMAGE_TOOL_NAME) &&
          declared(sessionId, signal, ownSessionImageToolDef),
      ),
    isIssuedSessionImage: (id, ref) => {
      const tuple = validateImageTuple(ref)
      return !!tuple && issuedSessionImages.get(id)?.has(formatImageTupleKey(tuple)) === true
    },
    scrubImageError: scrubHostPathText,
    onReleaseSpillCache: (id) => {
      if (id !== undefined) {
        hostSpillCache.deleteSession(id)
        issuedSessionImages.delete(id)
      } else {
        hostSpillCache.clear()
        issuedSessionImages.clear()
      }
    },
    log,
  })
  adapterRef = adapter

  // 弱依赖附件服务：动态感知图像输入能力。
  ctx.inject(['attachments'], (scope) => {
    const store = scope.attachments
    rememberRoot(store)
    attachmentStore = store
    notifyCatalogChanged()
    scope.effect(() => () => {
      if (attachmentStore === store) {
        attachmentStore = undefined
        notifyCatalogChanged()
      }
    })
  })

  // 弱依赖私有落盘服务：用于冷重放被裁历史与中等工具输出的 `0700` 会话私有落盘。
  ctx.inject(['spillStore'], (scope) => {
    const store =
      (scope as unknown as { spillStore?: HostSpillStore }).spillStore ??
      (scope.get?.('spillStore') as HostSpillStore | undefined)
    rememberRoot(store)
    spillStore = store
    scope.effect(() => () => {
      if (spillStore === store) {
        spillStore = undefined
        hostSpillCache.clear()
      }
    })
  })

  // 响应隐藏模型、CLI 路径、代理地址与空闲回收时长等即时设置变更。
  ctx.on('loader/volatile-update', (paths) => {
    if (paths.some((path) => path[0] === 'hiddenModels')) {
      notifyCatalogChanged()
    }
    if (paths.some((path) => path[0] === 'agyCliPath')) {
      catalog.clearCliModels()
      notifyCatalogChanged()
    }
    if (paths.some((path) => path[0] === 'proxyUrl' || path[0] === 'enableNativeImageGeneration')) {
      void runtime.retireIfRuntimeConfigChanged().catch(() => undefined)
    }
    if (paths.some((path) => path[0] === 'idleRecycleMs')) {
      adapter.refreshIdleTimer()
    }
  })

  // [antigravity-acp team 2026-12-07 -06:00] 账号 provider 增删后重新公告本桥模型清单。
  // 现象：本桥的可见模型列表现在取决于宿主上有没有 `agy-*` provider；若不在注册表变化时重新
  // 公告，先开着的选择器会继续显式本桥那一组，直到页面重载。证据：`@deepseek-ai/dsh-llm` 在每次
  // 注册表提交点（含注册撤销）发送 `llm/adapters-updated`，文档建议消费者重读 `listModels()`。
  // 验证：`tests/account-routing.test.ts` 同时覆盖「有账号 provider → 空」与「没有 → 照常」。
  ctx.on('llm/adapters-updated', () => {
    notifyCatalogChanged()
  })

  // 宿主卸载内存活会话（含进程关闭/重启与 live → cold 切换）时仅释放内存句柄、MCP 作用域与
  // ACP 进程侧活跃会话，保留 sessions.json 持久化映射以便重新打开或重启后 session/resume。
  ctx.on('session/disposed', (session) => {
    issuedSessionImages.delete(String(session.id))
    try {
      adapter.releaseConversation(String(session.id))
    } catch (error) {
      log.warn('antigravity-acp: 释放已卸载会话失败', error)
    }
  })

  const unregisterAdapter = ctx.llm.registerAdapter([AGY_PROVIDER_ID], adapter)
  reload.finishSwap()

  // 注册唯一 RPC 网关：`remote:antigravity`。
  registerAntigravityRemote(ctx)
  ctx.plugin(AntigravityRemoteService, {
    accounts,
    cacheDir,
    readPlanName: (accountId) => accountTierNames.get(accountId),
    resolveCli: () => {
      const cliPath = findCli()
      return cliPath ? { run: cliRun, cliPath } : undefined
    },
    listModels: async (force) => {
      try {
        await beforeResolveAccount()
        const activeAccount = accounts.active()
        if (!activeAccount) {
          return {
            status: 'ok',
            models: [],
            reason: 'no-account',
            message: '尚未配置 Antigravity 账号，请前往「账号」页登录、导入 RT 或导入网关配置',
            messageKey: 'rpc.models.noAccount',
          }
        }
        if (findCli()) await catalog.refreshCliModels(force)
        else if (force) await adapter.discoverModels()
        const models = await catalog.listAllModels(AGY_PROVIDER_ID)
        return {
          status: 'ok',
          models: models.map(({ id, name: modelName }) => ({
            id,
            name: modelName,
          })),
        }
      } catch (error) {
        return {
          status: 'error',
          models: [],
          message: redactSensitiveText(error instanceof Error ? error.message : String(error)),
        }
      }
    },
    installCli: async (onProgress): Promise<InstallCliResult> => {
      const existing = findCli()
      if (existing) {
        return {
          installed: false,
          message: `官方 CLI 已存在：${existing}`,
          messageKey: 'rpc.cli.alreadyInstalled',
          messageParams: { path: existing },
        }
      }
      const outcome = await installAgyCli({
        targetDir: resolveDefaultAgyCliInstallDir(),
        fetchImpl: pluginFetch as unknown as typeof fetch,
        onProgress,
      })
      catalogRef?.clearCliModels()
      notifyCatalogChanged()
      log.info(`antigravity-acp: 已安装官方 CLI ${outcome.version} → ${outcome.path}`)
      return {
        installed: true,
        message: `已安装官方 CLI ${outcome.version}（${outcome.path}）`,
        messageKey: 'rpc.cli.installed',
        messageParams: { version: outcome.version, path: outcome.path },
      }
    },
    log,
  })

  // [dsh-bundle-antigravity-acp 2026-12-07 -06:00] 保持 auto: false 抑制宿主自动生成 Schema 设置标签页；客户端亦不再注册 settings.section，避免在设置侧栏出现冗余的「Antigravity ACP」标签位（验证：dist/index.js 保留 configure({ auto: false }) 且 dist/client.js 零 settings.section 注册）。
  ctx.inject(['settings'], (settingsCtx) => {
    const settings = settingsCtx.get('settings') as {
      configure: (opts: { auto: boolean }, fiber: unknown) => () => void
    }
    settingsCtx.effect(
      () => settings.configure({ auto: false }, ctx.fiber),
      'antigravity-acp: disable automatic settings card',
    )
  })

  // [dsh-bundle-antigravity-acp 2026-12-23 +08:00] 现象：宿主 `read_image(file_path)` 始终在 `<path>`、`PtcImage.path`
  // 与 `presentationMeta.path` 回显本机真实绝对路径，且非默认 `DSH_HOME`（位于 `HOME` 外）无 `~/` 映射；冷重放被裁历史中的图片不能暴露或拷贝私有对象路径。
  // 证据与方案：统一收敛到单一 `inject: ['tools']` 响应式子插件注册的非预授权、同会话单对象 Cordis/PTC 工具 `read_session_image`，
  // 零 `peerDependencies` 变更、零 `tools/pre-execute` 旁路、零文件系统 `<path>` 输入输出；同时随插件卸载自动注销防热更新冲突。
  const SESSION_IMAGE_REQUIRED_KEYS = ['attachment_id', 'media_type', 'bytes', 'width', 'height'] as const

  const parseStrictSessionImageArgs = (args: unknown): ValidatedImageTuple | undefined => {
    if (typeof args !== 'object' || args === null || Array.isArray(args)) return undefined
    const proto: unknown = Object.getPrototypeOf(args)
    if (proto !== null && proto !== Object.prototype) return undefined
    const keys = Reflect.ownKeys(args)
    if (keys.length !== SESSION_IMAGE_REQUIRED_KEYS.length) return undefined
    const values: Record<string, unknown> = {}
    for (const key of SESSION_IMAGE_REQUIRED_KEYS) {
      const desc = Object.getOwnPropertyDescriptor(args, key)
      if (desc?.enumerable !== true || !('value' in desc)) {
        return undefined
      }
      values[key] = desc.value
    }
    return validateImageTuple({
      attachmentId: values.attachment_id,
      mediaType: values.media_type,
      bytes: values.bytes,
      width: values.width,
      height: values.height,
    })
  }

  ctx.plugin({
    name: 'llm-antigravity-acp:session-image-tool',
    inject: ['tools'],
    apply(toolCtx) {
      const toolsSvc = (toolCtx as unknown as { tools: { register(def: unknown): () => void } }).tools
      const getOptionalService = <T>(serviceName: string): T | undefined =>
        (toolCtx as unknown as { get?(name: string): T | undefined }).get?.(serviceName)

      const definition = {
        name: READ_SESSION_IMAGE_TOOL_NAME,
        description: 'Read an image attachment already committed in the calling session and return the image.',
        parameters: {
          type: 'object',
          required: [...SESSION_IMAGE_REQUIRED_KEYS],
          additionalProperties: false,
          properties: {
            attachment_id: {
              type: 'string',
              description: 'Exact sha256:<64 lowercase hex> attachment ID from the calling session.',
            },
            media_type: {
              type: 'string',
              enum: [...ALLOWED_IMAGE_MEDIA_TYPES],
              description: 'Exact image MIME type recorded on the session attachment.',
            },
            bytes: {
              type: 'integer',
              minimum: 1,
              description: 'Exact positive integer byte length recorded on the session attachment.',
            },
            width: {
              type: 'integer',
              minimum: 1,
              description: 'Exact positive integer pixel width recorded on the session attachment.',
            },
            height: {
              type: 'integer',
              minimum: 1,
              description: 'Exact positive integer pixel height recorded on the session attachment.',
            },
          },
        },
        isConcurrencySafe: () => true,
        presentCall: (args: unknown) => {
          let rawId: unknown
          try {
            if (typeof args === 'object' && args !== null && !Array.isArray(args)) {
              const desc = Object.getOwnPropertyDescriptor(args, 'attachment_id')
              rawId = desc && 'value' in desc ? desc.value : undefined
            }
          } catch {
            rawId = undefined
          }
          const shortId = isCanonicalAttachmentId(rawId) ? rawId.slice(0, 15) : ''
          return {
            card: 'generic' as const,
            title: shortId ? `Read session image ${shortId}` : 'Read session image',
            kind: 'read' as const,
          }
        },
        output: {
          schema: {
            type: 'object',
            required: ['image'],
            additionalProperties: false,
            properties: {
              image: {
                type: 'object',
                required: ['attachmentId', 'mediaType', 'bytes', 'width', 'height'],
                additionalProperties: false,
                properties: {
                  attachmentId: { type: 'string' },
                  mediaType: { type: 'string', enum: [...ALLOWED_IMAGE_MEDIA_TYPES] },
                  bytes: { type: 'integer' },
                  width: { type: 'integer' },
                  height: { type: 'integer' },
                },
              },
            },
          },
          render: (
            _args: unknown,
            value: {
              image: {
                attachmentId: string
                mediaType: AllowedImageMediaType
                bytes: number
                width: number
                height: number
              }
            },
          ) => [
            {
              type: 'text' as const,
              text: sessionImageCaption(value.image),
            },
            {
              type: 'image' as const,
              attachment: { ...value.image },
            },
          ],
        },
        async execute(
          args: unknown,
          exec?: {
            signal?: AbortSignal
            host?: unknown
            parent?: { host?: unknown }
            agent?: {
              session?: {
                header?: { id?: string; parentSession?: string }
                deriveMessages?(): unknown
                requestHeader?(): { config?: { provider?: string; model?: string } } | undefined
              }
              options?: { provider?: string; model?: string }
            }
          },
        ) {
          exec?.signal?.throwIfAborted()
          if (exec?.host !== undefined || exec?.parent?.host !== undefined) {
            throw new HarnessError('cannot read session image on a non-local execution host', 'HOST_UNSUPPORTED')
          }
          const requestedTuple = parseStrictSessionImageArgs(args)
          if (!requestedTuple) {
            throw new HarnessError(
              'read_session_image requires a plain object with exact 5-tuple { attachment_id, media_type, bytes, width, height }',
              'INVALID_TOOL_ARGUMENTS',
            )
          }

          const session = exec?.agent?.session
          const sessionId = session?.header?.id
          const sessionsService = getOptionalService<{ get?(id: string): unknown }>('sessions')
          if (
            !session ||
            typeof sessionId !== 'string' ||
            sessionId.length === 0 ||
            /^\s|\s$/.test(sessionId) ||
            typeof sessionsService?.get !== 'function' ||
            sessionsService.get(sessionId) !== session
          ) {
            throw new HarnessError(
              'cannot read session image: live calling session could not be verified',
              'TOOL_CONTEXT_UNAVAILABLE',
            )
          }

          const assertLocalSessionHost = (): void => {
            if (
              ownSessionImageToolDef !== definition ||
              unloaded ||
              adapterRef?.disposed ||
              getSession(sessionId) !== session
            ) {
              throw new HarnessError('Session image tool unavailable', 'TOOL_CONTEXT_UNAVAILABLE')
            }
            requireLocal(session, exec)
          }
          assertLocalSessionHost()

          const throwSessionArchived = (): never => {
            throw new HarnessError(
              'cannot read session image: calling session is archived or archive state is unavailable',
              'SESSION_ARCHIVED',
            )
          }
          const archiveLineage = await verifySessionArchiveLineage({
            sessionId,
            liveSession: session,
            sessionsService,
            getWorkspaceRegistry: () => getOptionalService<unknown>('workspaceRegistry'),
            getSessionPersistence: () => getOptionalService<SessionPersistenceStatLike>('sessionPersistence'),
            ...(exec?.signal ? { signal: exec.signal } : {}),
          })
          if (archiveLineage.archived) {
            throwSessionArchived()
          }

          const admittedMap = collectAdmittedSessionImageTuples(session)
          const requestedKey = formatImageTupleKey(requestedTuple)
          const admittedRef = admittedMap.get(requestedKey)
          if (!admittedRef) {
            throw new HarnessError(
              `cannot read session image: attachment "${requestedTuple.attachmentId}" with matching 5-tuple is not admitted in the calling session`,
              'ATTACHMENT_NOT_IN_SESSION',
            )
          }

          const routed = session.requestHeader?.()?.config
          const provider = routed?.provider ?? exec?.agent?.options?.provider
          const model = routed?.model ?? exec?.agent?.options?.model
          const llm = getOptionalService<{
            resolveModelInfo?(
              provider: string,
              model: string,
              signal?: AbortSignal,
            ): Promise<{ inputModalities?: readonly unknown[] } | undefined>
          }>('llm')
          if (
            typeof provider !== 'string' ||
            provider.length === 0 ||
            typeof model !== 'string' ||
            model.length === 0 ||
            typeof llm?.resolveModelInfo !== 'function'
          ) {
            throw new HarnessError(
              'cannot read session image: current model route could not be resolved',
              'TOOL_CONTEXT_UNAVAILABLE',
            )
          }
          const info = await llm.resolveModelInfo(provider, model, exec?.signal)
          exec?.signal?.throwIfAborted()
          if (archiveLineage.recheck()) {
            throwSessionArchived()
          }
          assertLocalSessionHost()
          if (!Array.isArray(info?.inputModalities) || !info.inputModalities.includes('image')) {
            throw new HarnessError(
              `cannot read session image: model "${model}" does not declare image input`,
              'MODEL_DOES_NOT_SUPPORT_IMAGES',
            )
          }

          const attachments = resolveAttachmentStore()
          if (!attachments || typeof attachments.readImage !== 'function') {
            throw new HarnessError(
              'cannot read session image: no attachment service is mounted',
              'TOOL_CONTEXT_UNAVAILABLE',
            )
          }

          if (archiveLineage.recheck()) {
            throwSessionArchived()
          }
          assertLocalSessionHost()
          if (
            !Array.isArray(attachments.imageLimits?.mediaTypes) ||
            !attachments.imageLimits.mediaTypes.includes(admittedRef.mediaType)
          ) {
            throw new HarnessError(
              `cannot read session image: ${admittedRef.mediaType} images are not accepted by this deployment`,
              'IMAGE_UNSUPPORTED_FORMAT',
            )
          }

          const stored = await attachments.readImage(admittedRef as unknown as ImageAttachmentRef, exec?.signal)
          exec?.signal?.throwIfAborted()
          if (archiveLineage.recheck()) {
            throwSessionArchived()
          }
          assertLocalSessionHost()

          const verifiedCandidate = stored?.ref ?? (stored as unknown as { attachment?: unknown })?.attachment
          const verifiedTuple = validateImageTuple(verifiedCandidate)
          if (
            !verifiedTuple ||
            formatImageTupleKey(verifiedTuple) !== requestedKey ||
            !(stored?.data instanceof Uint8Array) ||
            stored.data.byteLength !== admittedRef.bytes
          ) {
            throw new HarnessError(
              'cannot read session image: stored attachment failed 5-tuple verification',
              'ATTACHMENT_CORRUPT',
            )
          }
          if (
            resolveAttachmentStore() !== attachments ||
            !collectAdmittedSessionImageTuples(session).has(requestedKey)
          ) {
            throw new HarnessError('Session image no longer available', 'ATTACHMENT_NOT_IN_SESSION')
          }
          const issued = issuedSessionImages.get(sessionId) ?? new Map()
          issued.set(requestedKey, { session, definition })
          issuedSessionImages.set(sessionId, issued)
          return {
            image: {
              attachmentId: verifiedTuple.attachmentId,
              mediaType: verifiedTuple.mediaType,
              bytes: verifiedTuple.bytes,
              width: verifiedTuple.width,
              height: verifiedTuple.height,
            },
          }
        },
      }

      toolCtx.effect(() => {
        const disposeRegistration = toolsSvc.register(definition)
        ownSessionImageToolDef = definition
        return () => {
          if (ownSessionImageToolDef === definition) {
            ownSessionImageToolDef = undefined
          }
          disposeRegistration()
        }
      }, 'antigravity-acp: register read_session_image')
    },
  })

  const dispose = async () => {
    retiredForDrain = false
    ephemeralCleaner.dispose()
    unsubAccountTiers()
    accountTierNames.clear()
    try {
      await adapter.dispose()
    } finally {
      try {
        await runtime.dispose()
      } finally {
        try {
          await accounts.dispose()
        } finally {
          try {
            await sessionStore.close()
          } finally {
            await pluginFetch.close()
          }
        }
      }
    }
  }
  // Release the registration immediately. Cordis awaits the disposer before mounting
  // its replacement, so waiting here for a parked tool round would deadlock HMR.
  ctx.effect(
    () => () => {
      unloaded = true
      issuedSessionImages.clear()
      const upgrade = currentUpgrade(reload)
      if (upgrade) reload.beginSwap(upgrade.done)
      unregisterAdapter()
      const clearWarnIfCurrent = () => {
        if (reload.warn === warnStore) reload.warn = () => {}
      }
      const disposeNow = (closeRetired: boolean) => {
        if (closeRetired) clearReloadState(reloadRoot, reload)
        return Promise.allSettled([dispose(), ...(closeRetired ? [...reload.retired].map((old) => old.close()) : [])])
          .then((results) => {
            for (const result of results)
              if (result.status === 'rejected') log.warn('antigravity-acp: 清理失败', result.reason)
          })
          .finally(() => {
            if (closeRetired) clearWarnIfCurrent()
          })
      }
      const root = ctx[Context.root]
      if (!upgrade || !adapter.busy || !root) {
        return disposeNow(!upgrade)
      }
      let offEnd: (() => void) | undefined
      let offDisposed: (() => void) | undefined
      let offRoot: (() => Promise<void> | void) | undefined
      let deadline: ReturnType<typeof setTimeout> | undefined
      let closing: Promise<void> | undefined
      let inFlightHandoffs = 0
      // [dsh-bundle-antigravity-acp 2026-12-15 -06:00] 现象：热更新后退休实例启动了一颗固定 30 分钟
      // 死线且永不随活跃续轮刷新，排空后也从不主动回收；多步长回合（Turn 155 Step 466，09:12:36Z+30m=09:42:36Z）
      // 在途请求期间撞上死线被 `old.close() → adapter.dispose()` 硬切。选择：按活跃续轮刷新空闲死线，
      // 在途流期间（`hasActiveStreams`）绝不强切而是延后重排，并在 `!adapter.busy` 时立即回收释放旧 fiber 与子进程。
      // 验证：`.local/agy-hotreload-regression-261215.mjs`。
      const idleTimeoutMs = () => config.promptTimeoutMs ?? 1_800_000
      const drainIfIdle = () => {
        if (!closing && inFlightHandoffs === 0 && !adapter.busy) {
          void old.close()
        }
      }
      const touchDeadline = () => {
        if (closing) return
        if (deadline !== undefined) clearTimeout(deadline)
        deadline = setTimeout(() => {
          deadline = undefined
          if (closing) return
          if (adapter.hasActiveStreams || inFlightHandoffs > 0) {
            touchDeadline()
            return
          }
          void old.close()
        }, idleTimeoutMs())
        deadline.unref?.()
      }
      const old: RetiredAdapter = {
        continueParked: (...args) => {
          touchDeadline()
          return adapter.continueParked(...args)
        },
        handoffParked: async (...args) => {
          inFlightHandoffs += 1
          touchDeadline()
          try {
            return await adapter.handoffParked(...args)
          } finally {
            inFlightHandoffs -= 1
            touchDeadline()
            drainIfIdle()
          }
        },
        finishConversation: (sessionId) => {
          void adapter.drainRetiredConversation(sessionId).finally(drainIfIdle)
        },
        close: (fromRoot = false) => {
          closing ??= Promise.resolve()
            .then(async () => {
              adapter.setRetiredHooks(undefined)
              reload.retired.delete(old)
              if (deadline !== undefined) {
                clearTimeout(deadline)
                deadline = undefined
              }
              offEnd?.()
              offDisposed?.()
              await dispose()
              clearWarnIfCurrent()
              if (!fromRoot) await offRoot?.()
            })
            .catch((error) => log.warn('antigravity-acp: 退休实例清理失败', error))
          return closing
        },
      }
      try {
        const events = root as unknown as {
          on(
            event: 'session/event',
            listener: (session: { id: string }, event: { type: string }) => void,
            opts?: { global?: boolean },
          ): () => void
          on(
            event: 'session/disposed',
            listener: (session: { id: string }) => void,
            opts?: { global?: boolean },
          ): () => void
        }
        offEnd = events.on(
          'session/event',
          (session, event) => {
            if (event.type === 'turn/end')
              void adapter.drainRetiredConversation(String(session.id)).finally(drainIfIdle)
          },
          { global: true },
        )
        offDisposed = events.on(
          'session/disposed',
          (session) => {
            void adapter.drainRetiredConversation(String(session.id)).finally(drainIfIdle)
          },
          { global: true },
        )
        // Manual retirement already owns closing; unregistering this effect must not await itself.
        offRoot = root.effect(() => () => (closing ? undefined : old.close(true)), 'antigravity-acp: retired drain')
      } catch (error) {
        offEnd?.()
        offDisposed?.()
        log.warn('antigravity-acp: 根作用域不可用，退回立即清理', error)
        return disposeNow(true)
      }
      adapter.setRetiredHooks({ onActivity: touchDeadline, onIdle: drainIfIdle })
      touchDeadline()
      retiredForDrain = true
      reload.retired.add(old)
      adapter.retire('插件受管升级，旧实例进入挂起回合移交')
      drainIfIdle()
    },
    'antigravity-acp: lifecycle teardown',
  )
}
