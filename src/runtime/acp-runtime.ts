/**
 * 方案 A：按 `(accountId, revision)` 维度的共享 ACP 进程管理器。
 *
 * 核心保障：
 * - 同一账号下所有并发对话共享一条长生命周期官方 ACP 进程；
 * - 并发首轮启动通过按 `(accountId, revision)` 键控的 `#inflight` 去重，绝不双 spawn / 双弹授权；
 * - 并发等待者各自独立取消（引用计数）：单个调用方 abort 不会误杀其他正在等待同一启动的对话；
 * - 切换账号或重新登录后：若旧链路上仍有在途对话，将其转入 `#retired` 优雅排空（不中断在途回合），
 *   旧链路空闲后自动回收；同时为新账号立即冷启动独立进程；
 * - 负责 Windows Low 完整性诊断、凭据自动导入、进程异常回收与卸载清理闭环。
 */
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { SubprocessHandle, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { hasVerifiedIsolatedSignIn, isolationArgsForAccount } from '../accounts/isolation.js'
import type { OtelBridgeConfig } from '../bridge/otel-receiver.js'
import {
  AgentLink,
  agentStreamFromSubprocess,
  AGY_CLIENT_CAPABILITIES,
  AGY_CLIENT_INFO,
  AGY_LINK_ERROR,
  launchAcpAgent,
} from '../protocol/agent-link.js'
import type { AgentLinkHandlers } from '../protocol/agent-link.js'
import { AGY_ABORTED_CODE, withAbort } from './abort.js'
import {
  AGY_BINARY_ERROR,
  createRuntimeDirectory,
  ensureAgentBinary,
  releaseRuntimeDirectory,
  resolveAgentArgs,
} from './binary.js'
import type { RuntimeDirectory } from './binary.js'
import { ensureManagedCustomAgent } from './custom-agent.js'
import { describeLowIntegrity, isLowIntegrityTarget } from './integrity.js'
import { ensureIsolatedCliSettings, readCliDirOverrides } from './isolated-cli-settings.js'
import { ProxyConfigError, resolveProxy } from './proxy.js'
import { redactSensitiveText } from './redact.js'
import type { AntigravityHostConfig } from '../settings.js'
import type { ResolvedAccount } from '../accounts/types.js'

export { AGY_CLIENT_CAPABILITIES }

export interface AcpRuntimeLog {
  info(message: string): void
  warn?(message: string, error?: unknown): void
}

export interface AcpRuntimeManagerOptions {
  subprocess: SubprocessRuntime
  readConfig: () => AntigravityHostConfig
  resolveAccount: () => ResolvedAccount
  /** 插件缓存根目录（用于存放托管最小 CustomAgent 配置，绝不写入用户工作区）。 */
  cacheDir?: string
  /** 仅测试或显式关闭托管 CustomAgent 时设为 true。 */
  disableManagedAgent?: boolean
  /** 仅测试或显式关闭 CLI 设置隔离（`--cli_dir_name`）时设为 true。 */
  disableIsolatedCliSettings?: boolean
  /** 判断指定链路是否仍有在途对话；切换账号时用于保护旧链路优雅排空。 */
  isLinkBusy?: (link: AgentLink) => boolean
  /** 启动受管 ACP 进程前准备本地 loopback OTel `/v1/traces` 接收端点（失败时降级省略，不阻塞启动）。 */
  resolveOtelConfig?: () => Promise<OtelBridgeConfig | undefined>
  log?: AcpRuntimeLog
  /** 仅测试覆写：检查 Windows Low 完整性。 */
  checkLowIntegrity?: (executable: string) => Promise<boolean>
}

/**
 * [antigravity-acp team 2026-12-07 -06:00] `origin` 记录这条链路是为哪一类请求启动的。
 *
 * 现象：所有 DSH 会话曾共用一条活动账号链路，`retireIfAccountChanged()` 也只判断「当前那一条」。
 * 为什么需要：团队账号插件按请求点名 Google 账号，这些账号 id 来自它自己，从不等于本插件
 * `AccountsManager` 的 id；若仍按「活动账号」回收全部链路，一次登录/切换就会连带杀掉别的账号
 * 正在跑的对话。选择：账号变更只回收 `default` 链路，显式链路交给空闲回收与卸载闭环。
 * [antigravity-acp team 2026-12-09 -06:00] 1.3.14-team.1 快照式整合退回单槽 `#current`（第二个账号的请求
 * 会把第一个账号的进程当成旧账号排空）；1.3.15-team.1 按 80c79f9 恢复，并保留上游 1.3.14 的托管
 * `dsh-bridge` CustomAgent。临时探针：两个显式账号并存两条链路、同账号共享一条、账号切换只回收默认链路。
 */
type LinkOrigin = 'default' | 'explicit'

interface ManagedRuntime {
  readonly link: AgentLink
  readonly handle: SubprocessHandle
  readonly directory: RuntimeDirectory
  readonly accountId: string
  readonly accountRevision: number
  readonly proxyKey: string
  readonly origin: LinkOrigin
  readonly key: string
}

interface InflightLaunch {
  readonly accountId: string
  readonly accountRevision: number
  readonly proxyKey: string
  readonly origin: LinkOrigin
  readonly abort: AbortController
  readonly promise: Promise<ManagedRuntime>
  waiters: number
  settled: boolean
}

/** 链路键：同一账号同一次登录状态、同一代理配置才允许共享同一条进程。 */
function linkKey(accountId: string, accountRevision: number, proxyKey: string): string {
  return `${accountId}\u0000${accountRevision}\u0000${proxyKey}`
}

export class AcpRuntimeManager {
  /** 按 `(accountId, revision, proxyKey)` 索引的常驻链路：不同账号各自一条，同账号共享一条。 */
  readonly #links = new Map<string, ManagedRuntime>()
  readonly #retired = new Map<AgentLink, ManagedRuntime>()
  readonly #recycling = new Map<AgentLink, { readonly accountId: string; readonly promise: Promise<void> }>()
  readonly #inflights = new Set<InflightLaunch>()
  #disposed = false
  readonly #options: AcpRuntimeManagerOptions

  constructor(options: AcpRuntimeManagerOptions) {
    this.#options = options
  }

  get retiredCount(): number {
    return this.#retired.size
  }

  /** 当前常驻链路数量（诊断使用）。 */
  get heldCount(): number {
    return this.#links.size
  }

  /** 获取指定账号（省略时取当前活动账号）对应的可用 `AgentLink`（同账号并发调用汇聚到同一次启动）。 */
  async getLink(handlers: AgentLinkHandlers, signal?: AbortSignal, explicit?: ResolvedAccount): Promise<AgentLink> {
    if (this.#disposed) throw new LlmError('Antigravity ACP 插件已卸载', AGY_LINK_ERROR.LINK_CLOSED)
    signal?.throwIfAborted()

    const account = explicit ?? this.#options.resolveAccount()
    const origin: LinkOrigin = explicit ? 'explicit' : 'default'
    const proxyKey = this.#currentProxyKey()
    const key = linkKey(account.id, account.revision, proxyKey)

    // 1. 该账号已有存活链路：直接复用并补齐调用方回调。
    const held = this.#links.get(key)
    if (held) {
      if (!held.link.closed) {
        held.link.setHandlers(handlers)
        return held.link
      }
      this.#links.delete(key)
      this.#retire(held)
    }

    // 2. 已有同一 `(accountId, revision, proxyKey)` 的在途启动：共享等待，单方取消不误伤他人。
    const existingInflight = this.#findInflight(account.id, account.revision, proxyKey)
    if (existingInflight) {
      const managed = await this.#awaitInflight(existingInflight, signal)
      managed.link.setHandlers(handlers)
      return managed.link
    }

    // 3. 同步登记新的 `#inflights` 条目（在任何 await 之前完成，杜绝并发双 spawn）。
    const abort = new AbortController()
    const inflight: InflightLaunch = {
      accountId: account.id,
      accountRevision: account.revision,
      proxyKey,
      origin,
      abort,
      waiters: 0,
      settled: false,
      promise: Promise.resolve(undefined as unknown as ManagedRuntime),
    }
    const promise = this.#launch(handlers, account, proxyKey, origin, abort.signal).then(
      async (managed) => {
        inflight.settled = true
        if (this.#disposed || abort.signal.aborted) {
          await this.#recycleManaged(managed).catch(() => undefined)
          if (this.#disposed) {
            throw new LlmError('Antigravity ACP 插件已卸载', AGY_LINK_ERROR.LINK_CLOSED)
          }
          throw new LlmError('启动共享 Antigravity ACP 进程时被取消', AGY_ABORTED_CODE)
        }
        if (managed.origin === 'explicit' || this.#isDefaultTargetCurrent(managed)) {
          const previous = this.#links.get(managed.key)
          this.#links.set(managed.key, managed)
          if (previous && previous !== managed) this.#retire(previous)
        } else {
          // 启动期间活动账号或代理又切换了：先登记为 retired，让本次调用方用完后自然排空回收。
          this.#retired.set(managed.link, managed)
          if (inflight.waiters === 0) void this.drainRetired()
        }
        return managed
      },
      (error) => {
        inflight.settled = true
        throw error
      },
    )
    ;(inflight as { promise: Promise<ManagedRuntime> }).promise = promise
    this.#inflights.add(inflight)
    // 避免所有等待者提前取消后底层 promise 变成 unhandledRejection，并在结算后从集合移除。
    promise.finally(() => {
      inflight.settled = true
      this.#inflights.delete(inflight)
    }).catch(() => undefined)

    const managed = await this.#awaitInflight(inflight, signal)
    return managed.link
  }

  /** 账号变更或重新登录后调用：只把按活动账号解析出来的旧链路转入排空队列；每请求显式账号链路不受影响。 */
  async retireIfAccountChanged(): Promise<void> {
    const account = this.#options.resolveAccount()
    const stale: ManagedRuntime[] = []
    for (const [key, managed] of this.#links) {
      if (managed.origin !== 'default') continue
      if (managed.accountId === account.id && managed.accountRevision === account.revision) continue
      this.#links.delete(key)
      stale.push(managed)
    }
    if (stale.length === 0) return
    // 上游 1.3.20 同类修复：先只登记退位、不自动排空，再由下方单次 await 真正等到回收结束，
    // 避免 fire-and-forget 排空先摘走目标、导致这里的 await 提前返回。
    for (const managed of stale) this.#retire(managed, false)
    await this.drainRetired()
  }

  /**
   * 替换或删除隔离账号目录前调用（Windows 句柄释放，上游 P1 #12）：
   * 退位属于 `accountId` 的全部常驻链路（默认与每请求显式账号链路）与在途启动，
   * 并真正等待全部空闲及正在回收中的该账号进程退出。
   */
  async retireForAccount(accountId: string): Promise<void> {
    const inflights = [...this.#inflights].filter((entry) => entry.accountId === accountId && !entry.settled)
    for (const entry of inflights) {
      entry.abort.abort(new Error('目标账号正在重登或删除，中止旧账号启动'))
    }
    this.#retireLinksForAccount(accountId)
    if (inflights.length > 0) {
      await Promise.allSettled(inflights.map((entry) => entry.promise))
      this.#retireLinksForAccount(accountId)
    }
    await this.drainRetired()
    const inFlightRecycles = [...this.#recycling.values()]
      .filter((item) => item.accountId === accountId)
      .map((item) => item.promise)
    if (inFlightRecycles.length > 0) {
      await Promise.allSettled(inFlightRecycles)
    }
  }

  /** 热修改 `proxyUrl` 后调用：把携带旧代理环境变量的全部常驻进程优雅排空，新回合按新代理冷启动。 */
  async retireIfProxyChanged(): Promise<void> {
    const proxyKey = this.#currentProxyKey()
    const stale: ManagedRuntime[] = []
    for (const [key, managed] of this.#links) {
      if (managed.proxyKey === proxyKey) continue
      this.#links.delete(key)
      stale.push(managed)
    }
    if (stale.length === 0) return
    for (const managed of stale) this.#retire(managed, false)
    await this.drainRetired()
  }

  /**
   * 优雅退位指定链路（如检测到常驻 ACP 进程模型目录残缺时）：
   * - 仅当 `link` 仍是活动表或排空队列中的链路时将其转入 `#retired`，不中断其它在途并发对话，也不碰其它账号链路；
   * - 对同一污染链路的并发调用天然幂等，后续 `getLink()` 共享单飞冷启新进程；
   * - 空闲时立即经 `drainRetired()` 回收，繁忙时待其它回合结束由 `onLinkIdle` 回收。
   */
  async retireLink(link: AgentLink): Promise<boolean> {
    for (const [key, held] of this.#links) {
      if (held.link !== link) continue
      this.#links.delete(key)
      this.#retired.set(link, held)
      await this.drainRetired()
      return true
    }
    if (!this.#retired.has(link)) return false
    await this.drainRetired()
    return true
  }

  /** 排空已退位且不再繁忙的旧账号链路（在回合结束或切账号时触发）。 */
  async drainRetired(): Promise<void> {
    const targets: ManagedRuntime[] = []
    for (const [link, managed] of this.#retired) {
      if (link.closed || !this.#options.isLinkBusy?.(link)) {
        this.#retired.delete(link)
        targets.push(managed)
      }
    }
    if (targets.length === 0) return
    await Promise.allSettled(targets.map((managed) => this.#recycleManaged(managed)))
  }

  /** 回收指定链路及其受管进程；旧链接调用不能误伤后来者。 */
  async recycle(link: AgentLink): Promise<void> {
    let managed: ManagedRuntime | undefined
    for (const [key, held] of this.#links) {
      if (held.link !== link) continue
      managed = held
      this.#links.delete(key)
      break
    }
    if (!managed && this.#retired.has(link)) {
      managed = this.#retired.get(link)
      this.#retired.delete(link)
    }
    if (managed) {
      await this.#recycleManaged(managed)
    } else {
      await link.close().catch(() => undefined)
    }
  }

  /** 插件卸载清理闭环：先切断链路/进程，再等待全部在途启动收尾，最后释放全部临时目录。 */
  async dispose(): Promise<void> {
    this.#disposed = true
    const inflights = [...this.#inflights]
    this.#inflights.clear()
    for (const inflight of inflights) {
      inflight.abort.abort(new Error('插件已卸载'))
    }

    const toRecycle: ManagedRuntime[] = [...this.#links.values()]
    this.#links.clear()
    for (const managed of this.#retired.values()) toRecycle.push(managed)
    this.#retired.clear()

    await Promise.allSettled([
      ...toRecycle.map((managed) => this.#recycleManaged(managed)),
      ...[...this.#recycling.values()].map((item) => item.promise),
      ...inflights.map((inflight) => inflight.promise.then((managed) => this.#recycleManaged(managed), () => undefined)),
    ])
  }

  /* ── 内部方法 ────────────────────────────────────────────────────── */

  #findInflight(accountId: string, accountRevision: number, proxyKey: string): InflightLaunch | undefined {
    for (const entry of this.#inflights) {
      if (
        !entry.settled
        && !entry.abort.signal.aborted
        && entry.accountId === accountId
        && entry.accountRevision === accountRevision
        && entry.proxyKey === proxyKey
      ) {
        return entry
      }
    }
    return undefined
  }

  /** 启动结算时判断这条默认链路是否仍对应当前活动账号与代理。 */
  #isDefaultTargetCurrent(managed: ManagedRuntime): boolean {
    const latest = this.#options.resolveAccount()
    return latest.id === managed.accountId
      && latest.revision === managed.accountRevision
      && this.#currentProxyKey() === managed.proxyKey
  }

  /** 从活动表摘下属于 `accountId` 的全部链路并转入排空队列（不自动排空，由调用方单次 await）。 */
  #retireLinksForAccount(accountId: string): void {
    for (const [key, managed] of this.#links) {
      if (managed.accountId !== accountId) continue
      this.#links.delete(key)
      this.#retire(managed, false)
    }
  }

  /**
   * 把链路转入排空队列：`autoDrain` 时空闲立即回收，在途则等回合结束后由 `drainRetired()` 回收。
   * 调用方随后自己 `await this.drainRetired()` 时传 `autoDrain=false`（上游 1.3.20 `#retireCurrent(false)` 同类修复）。
   */
  #retire(managed: ManagedRuntime, autoDrain = true): void {
    this.#retired.set(managed.link, managed)
    if (autoDrain && (managed.link.closed || !this.#options.isLinkBusy?.(managed.link))) {
      void this.drainRetired()
    }
  }

  async #awaitInflight(inflight: InflightLaunch, signal?: AbortSignal): Promise<ManagedRuntime> {
    signal?.throwIfAborted()
    inflight.waiters += 1
    try {
      return await withAbort(inflight.promise, signal, '等待共享 Antigravity ACP 进程启动时被取消')
    } finally {
      inflight.waiters -= 1
      // 仅当尚未结算且所有等待者都取消时才中止底层启动，绝不因单方取消或已上线后的晚到取消误杀共享进程。
      if (!inflight.settled && inflight.waiters === 0 && signal?.aborted) {
        inflight.abort.abort(signal.reason ?? new Error('所有等待方已取消'))
      }
    }
  }

  #recycleManaged(managed: ManagedRuntime): Promise<void> {
    const existing = this.#recycling.get(managed.link)
    if (existing) return existing.promise
    const promise = (async () => {
      managed.handle.terminate()
      await managed.link.close().catch(() => undefined)
      const exited = await managed.handle.waitForExit(AbortSignal.timeout(10_000)).catch(() => false)
      if (!exited) {
        throw new LlmError('Antigravity ACP 受管进程未能在回收期限内退出', AGY_LINK_ERROR.LINK_CLOSED)
      }
      await releaseRuntimeDirectory(managed.directory).catch(() => undefined)
    })().finally(() => {
      if (this.#recycling.get(managed.link)?.promise === promise) {
        this.#recycling.delete(managed.link)
      }
    })
    this.#recycling.set(managed.link, { accountId: managed.accountId, promise })
    return promise
  }

  async #launch(
    handlers: AgentLinkHandlers,
    account: ResolvedAccount,
    proxyKey: string,
    origin: LinkOrigin,
    launchSignal: AbortSignal,
  ): Promise<ManagedRuntime> {
    const config = this.#options.readConfig()

    let directory: RuntimeDirectory | undefined
    let handle: SubprocessHandle | undefined
    let link: AgentLink | undefined
    let launchAbortBound = false
    const onLaunchAbort = (): void => {
      handle?.terminate()
      void link?.close().catch(() => undefined)
    }

    try {
      const proxy = this.#resolveProxyOrThrow(config)
      const binary = await ensureAgentBinary({
        cliPath: config.agyCliPath,
      })
      launchSignal.throwIfAborted()

      const lowIntegrity = this.#options.checkLowIntegrity
        ? await this.#options.checkLowIntegrity(binary.executablePath)
        : await isLowIntegrityTarget(binary.executablePath, (target) => this.#runIcacls(target))
      if (lowIntegrity) {
        throw new LlmError(describeLowIntegrity(binary.executablePath), AGY_BINARY_ERROR.LOW_INTEGRITY)
      }
      launchSignal.throwIfAborted()

      if (account.dir && !hasVerifiedIsolatedSignIn(account.dir)) {
        throw new LlmError(
          `隔离账号「${account.alias}」尚未完成有效登录或隔离校验未通过，请先在设置页重新登录`,
          AGY_LINK_ERROR.LAUNCH_FAILED,
        )
      }

      launchSignal.throwIfAborted()
      const otel = await this.#options.resolveOtelConfig?.().catch(() => undefined)
      launchSignal.throwIfAborted()
      let managedAgent: { readonly rootDir: string; readonly agentName: string } | undefined
      if (!this.#options.disableManagedAgent) {
        try {
          managedAgent = await ensureManagedCustomAgent(this.#options.cacheDir)
        } catch (error) {
          const detail = redactSensitiveText(error instanceof Error ? error.message : String(error))
          throw new LlmError(
            `托管 CustomAgent 初始化失败（缓存目录不可写或无权限，已阻断启动以避免回退默认 Agent 暴露原生工具）：${detail}`,
            AGY_LINK_ERROR.LAUNCH_FAILED,
          )
        }
      }
      launchSignal.throwIfAborted()
      directory = await createRuntimeDirectory()
      launchSignal.throwIfAborted()

      // 屏蔽用户 settings.json 的 permissions / toolPermission 权限旁路（docs/claims.md #64）。
      // 写失败即阻断启动：否则 agy 可能读到缺失的隔离设置并静默回落到用户原设置。
      const isolationArgs = isolationArgsForAccount(account.dir)
      let isolatedCliDir: { readonly dirName: string } | undefined
      if (!this.#options.disableIsolatedCliSettings) {
        try {
          // 隔离账号的 `--gemini-dir` / `--app-data-dir` 追加在用户 extraArgs 之后，
          // Go flag 包后者胜出，故优先采用它来定位隔离副本的落盘目录。
          const overrides = readCliDirOverrides([...(config.extraArgs ?? []), ...isolationArgs])
          const isolated = await ensureIsolatedCliSettings({
            accountHome: account.home,
            ...(overrides.geminiDir ? { geminiDir: overrides.geminiDir } : {}),
            ...(overrides.appDataDir ? { appDataDir: overrides.appDataDir } : {}),
          })
          isolatedCliDir = { dirName: isolated.cliDirName }
          if (isolated.strippedKeys.length > 0) {
            this.#options.log?.info(
              `antigravity-acp: 已隔离 CLI 设置并剔除权限字段 ${isolated.strippedKeys.join('/')}（账号=${account.id}）`,
            )
          }
        } catch (error) {
          const detail = redactSensitiveText(error instanceof Error ? error.message : String(error))
          throw new LlmError(
            `隔离 CLI 设置失败（无法写入插件托管设置目录，已阻断启动以避免用户 permissions 规则绕过桥工具权限闸门）：${detail}`,
            AGY_LINK_ERROR.LAUNCH_FAILED,
          )
        }
      }
      launchSignal.throwIfAborted()

      const extraArgs = [
        ...resolveAgentArgs(config.extraArgs, {
          ...(managedAgent ? { managedAgent } : {}),
          ...(isolatedCliDir ? { isolatedCliDir } : {}),
        }),
        ...isolationArgs,
      ]
      // 不将一次性启动 launchSignal 直接传给常驻 launchAcpAgent，避免启动结算后的晚到 abort 反向击杀共享进程。
      handle = launchAcpAgent(this.#options.subprocess, {
        executable: binary.executablePath,
        extraArgs,
        tmpDir: directory.tmpDir,
        proxy,
        ...(otel ? { otel } : {}),
        ...(account.dir ? { homeDir: account.dir, forceFileTokenStorage: true } : {}),
      })

      link = new AgentLink({
        stream: agentStreamFromSubprocess(handle),
        clientInfo: AGY_CLIENT_INFO,
        requestTimeoutMs: config.requestTimeoutMs ?? 30_000,
        handshakeTimeoutMs: config.handshakeTimeoutMs ?? 120_000,
        handlers,
        // [antigravity-acp team 2026-12-09 -06:00] 把实际生效的托管 agent 名交给链路，供会话映射记录并在恢复
        // 升级前的旧默认 agent 会话时改走 `session/fork` 迁移（claims #55：旧会话 `session/resume` 会沿用
        // 默认 agent，工作区内 `read_file` 免审执行）。上游 1.3.14 改用托管 `dsh-bridge` 后快照式整合漏传了
        // 这个字段，迁移条件永远不成立；临时探针覆盖旧映射恢复走 fork、新映射走 resume。
        ...(managedAgent ? { bridgeAgent: managedAgent.agentName } : {}),
      })
      launchSignal.addEventListener('abort', onLaunchAbort, { once: true })
      launchAbortBound = true
      if (launchSignal.aborted) {
        onLaunchAbort()
        throw new LlmError('等待共享 Antigravity ACP 进程启动时被取消', AGY_ABORTED_CODE)
      }
      link.start()

      await link.initialize({ clientCapabilities: AGY_CLIENT_CAPABILITIES })
      launchSignal.removeEventListener('abort', onLaunchAbort)
      launchAbortBound = false

      if (launchSignal.aborted) {
        throw new LlmError('等待共享 Antigravity ACP 进程启动时被取消', AGY_ABORTED_CODE)
      }
      if (this.#disposed) throw new LlmError('Antigravity ACP 插件已卸载', AGY_LINK_ERROR.LINK_CLOSED)

      this.#options.log?.info(
        `antigravity-acp: 共享 ACP 进程就绪（账号=${account.id}，来源=${binary.source}，${origin === 'explicit' ? '按请求指定' : '活动账号'}）`,
      )
      return {
        link,
        handle,
        directory,
        accountId: account.id,
        accountRevision: account.revision,
        proxyKey,
        origin,
        key: linkKey(account.id, account.revision, proxyKey),
      }
    } catch (error) {
      if (launchAbortBound) {
        launchSignal.removeEventListener('abort', onLaunchAbort)
        launchAbortBound = false
      }
      handle?.terminate()
      await link?.close().catch(() => undefined)
      if (directory) {
        if (!handle || await handle.waitForExit(AbortSignal.timeout(5_000)).catch(() => false)) {
          await releaseRuntimeDirectory(directory).catch(() => undefined)
        }
      }
      if (error instanceof LlmError) throw error
      if (launchSignal.aborted) {
        throw new LlmError('等待共享 Antigravity ACP 进程启动时被取消', AGY_ABORTED_CODE)
      }
      const stderr = handle?.collected.stderr?.readFrom(0).text ?? ''
      const detail = redactSensitiveText(error instanceof Error ? error.message : String(error))
      const tail = stderr.trim() ? `（stderr: ${redactSensitiveText(stderr.trim()).slice(-240)}）` : ''
      throw new LlmError(`启动 Antigravity ACP 失败：${detail}${tail}`, AGY_LINK_ERROR.LAUNCH_FAILED)
    }
  }

  #currentProxyKey(): string {
    return (this.#options.readConfig().proxyUrl ?? '').trim()
  }

  #resolveProxyOrThrow(config: AntigravityHostConfig) {
    try {
      return resolveProxy(config.proxyUrl ? { url: config.proxyUrl } : undefined)
    } catch (error) {
      if (error instanceof ProxyConfigError) throw new LlmError(error.message, 'AGY_PROXY_INVALID')
      throw error
    }
  }

  async #runIcacls(target: string): Promise<string | undefined> {
    try {
      const handle = this.#options.subprocess.spawn({
        argv: ['icacls', target],
        cwd: process.cwd(),
        stdio: { stdin: 'ignore', stdout: { maxBytes: 32 * 1024 }, stderr: { maxBytes: 8 * 1024 } },
        graceMs: 3_000,
        signal: AbortSignal.timeout(5_000),
      })
      const outcome = await handle.done
      if (outcome.exitCode !== 0) return undefined
      return handle.collected.stdout?.readFrom(0).text
    } catch {
      return undefined
    }
  }
}
