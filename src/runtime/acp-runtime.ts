/**
 * 方案 A：按 `(accountId, revision, proxyKey)` 维度的共享 ACP 进程管理器。
 *
 * 核心保障：
 * - 同一账号下所有并发对话共享一条长生命周期官方 ACP 进程；不同账号各自一条，可同时存在；
 * - 并发首轮启动通过按 `(accountId, revision, proxyKey)` 键控的 `#inflights` 去重，绝不双 spawn / 双弹授权；
 * - 并发等待者各自独立取消（引用计数）：单个调用方 abort 不会误杀其他正在等待同一启动的对话；
 * - 显式指定账号的请求（每请求账号）与「当前活动账号」互不影响：前者只按自己那条链路复用；
 * - 账号变更或重新登录后：仅把「按活动账号解析出来的」旧链路转入 `#retired` 优雅排空（不中断在途回合），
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
import { withAbort } from './abort.js'
import {
  AGY_BINARY_ERROR,
  BRIDGE_AGENT_NAME,
  createRuntimeDirectory,
  ensureAgentBinary,
  ensureBridgeAgentDefinition,
  hasAgentFlag,
  releaseRuntimeDirectory,
  resolveAgentArgs,
  resolveGeminiDirForAgent,
} from './binary.js'
import type { RuntimeDirectory } from './binary.js'
import { describeLowIntegrity, isLowIntegrityTarget } from './integrity.js'
import { ProxyConfigError, resolveProxy } from './proxy.js'
import { redactSensitiveText } from './redact.js'
import type { AntigravityHostConfig } from '../settings.js'
import type { ResolvedAccount } from '../accounts/types.js'

export { AGY_CLIENT_CAPABILITIES }

export interface AcpRuntimeLog {
  info(message: string): void
}

export interface AcpRuntimeManagerOptions {
  subprocess: SubprocessRuntime
  readConfig: () => AntigravityHostConfig
  resolveAccount: () => ResolvedAccount
  /** 判断指定链路是否仍有在途对话；切账号时用于保护旧链路优雅排空。 */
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
 * 现象：`1.3.9-team.1` 之前所有 DSH 会话共用一条活动账号链路，`retireIfAccountChanged()`
 * 也只判断「当前那一条」。证据：旧实现的 `#current` 单槽 + `retireIfAccountChanged()` 仅比对
 * `#current.accountId`。为什么需要：团队账号插件开始按请求点名 Google 账号，而这些账号 id 来自
 * 它自己（`cxa-<slug>`），从来不会等于本插件 `AccountsManager` 的 id；若仍按「活动账号」回收全部
 * 链路，一次设置页里的登录/切换就会连带杀掉别的账号正在跑的对话。选择：把「活动账号解析出来的
 * 默认链路」与「每请求显式指定的链路」分开标记，账号变更只回收 `default` 那条，显式链路交给
 * 空闲回收与卸载闭环。验证：`tests/account-routing.test.ts` 的「账号切换只回收默认链路」用例。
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
}

/** 链路键：同一账号同一次登录状态、同一代理配置才允许共享同一条进程。 */
function linkKey(accountId: string, accountRevision: number, proxyKey: string): string {
  return `${accountId}\u0000${accountRevision}\u0000${proxyKey}`
}

export class AcpRuntimeManager {
  /**
   * [antigravity-acp team 2026-12-07 -06:00] 单槽 `#current` 换成按链路键索引的映射。
   *
   * 现象：两个 DSH 会话无法同时使用两个 Google 账号——第二个请求会把第一个的进程当成「旧账号」
   * 排空掉。证据：旧实现只有 `#current: ManagedRuntime | undefined`。为什么需要：账号插件要求
   * 同一时刻不同账号各自一条常驻进程，且同账号仍要共享一条、并发首轮不双 spawn。选择：键为
   * `(accountId, revision, proxyKey)` 的 `Map`，`#inflights` 去重与 `#retired` 排空机制原样复用。
   * 验证：`tests/account-routing.test.ts` 的并发两账号得到两条链路、同账号共享一条两个用例。
   */
  readonly #links = new Map<string, ManagedRuntime>()
  readonly #retired = new Map<AgentLink, ManagedRuntime>()
  readonly #inflights = new Set<InflightLaunch>()
  #disposed = false
  readonly #options: AcpRuntimeManagerOptions

  constructor(options: AcpRuntimeManagerOptions) {
    this.#options = options
  }

  get retiredCount(): number {
    return this.#retired.size
  }

  /** 当前常驻链路数量（诊断与用例使用）。 */
  get heldCount(): number {
    return this.#links.size
  }

  /**
   * 获取指定账号（省略时取当前活动账号）对应的可用 `AgentLink`。
   *
   * 按需冷启动；同一 `(accountId, revision, proxyKey)` 的并发调用汇聚到同一次启动，
   * 不同账号各自独立链路。
   */
  async getLink(
    handlers: AgentLinkHandlers,
    signal?: AbortSignal,
    account?: ResolvedAccount,
  ): Promise<AgentLink> {
    if (this.#disposed) throw new LlmError('Antigravity ACP 插件已卸载', AGY_LINK_ERROR.LINK_CLOSED)
    signal?.throwIfAborted()

    const origin: LinkOrigin = account === undefined ? 'default' : 'explicit'
    const target = account ?? this.#options.resolveAccount()
    const proxyKey = this.#currentProxyKey()
    const key = linkKey(target.id, target.revision, proxyKey)

    // 1. 该账号已有存活链路：直接复用并补齐调用方回调（同账号共享一条进程）。
    const held = this.#links.get(key)
    if (held) {
      if (!held.link.closed) {
        held.link.setHandlers(handlers)
        return held.link
      }
      // 已断连：移出活动表并转入排空队列（空闲即回收，不泄漏受管进程与临时目录）。
      this.#links.delete(key)
      this.#retire(held)
    }

    // 2. 已有同一 `(accountId, revision, proxyKey)` 的在途启动：共享等待，单方取消不误伤他人。
    const existingInflight = this.#findInflight(target.id, target.revision, proxyKey)
    if (existingInflight) {
      const managed = await this.#awaitInflight(existingInflight, signal)
      managed.link.setHandlers(handlers)
      return managed.link
    }

    // 3. 同步登记新的 `#inflights` 条目（在任何 await 之前完成，杜绝并发双 spawn）。
    const abort = new AbortController()
    const inflight: InflightLaunch = {
      accountId: target.id,
      accountRevision: target.revision,
      proxyKey,
      origin,
      abort,
      waiters: 0,
      promise: Promise.resolve(undefined as unknown as ManagedRuntime),
    }
    const promise = this.#launch(handlers, target, proxyKey, origin, abort.signal).then(
      (managed) => {
        if (this.#disposed) {
          void this.#recycleManaged(managed).catch(() => undefined)
          throw new LlmError('Antigravity ACP 插件已卸载', AGY_LINK_ERROR.LINK_CLOSED)
        }
        if (managed.origin === 'explicit' || this.#isDefaultTargetCurrent(managed)) {
          const previous = this.#links.get(managed.key)
          this.#links.set(managed.key, managed)
          // 同一键上的旧链路（例如断连后重建期间又被复用）：转入排空，不立刻杀在途回合。
          if (previous && previous !== managed) this.#retire(previous)
        } else {
          // 启动期间活动账号或代理又切换了：先登记为 retired，让本次调用方用完后自然排空回收。
          this.#retired.set(managed.link, managed)
          if (inflight.waiters === 0) void this.drainRetired()
        }
        return managed
      },
    )
    ;(inflight as { promise: Promise<ManagedRuntime> }).promise = promise
    this.#inflights.add(inflight)
    // 避免所有等待者提前取消后底层 promise 变成 unhandledRejection，并在结算后从集合移除。
    promise.finally(() => {
      this.#inflights.delete(inflight)
    }).catch(() => undefined)

    const managed = await this.#awaitInflight(inflight, signal)
    return managed.link
  }

  /**
   * 账号变更或重新登录后调用：将按活动账号解析出来的旧链路转入排空队列，空闲即回收。
   *
   * 每请求显式指定的账号链路不在此列——它们的账号 id 来自调用方，不受本插件账号表变化影响。
   */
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
    for (const managed of stale) this.#retire(managed)
    await this.drainRetired()
  }

  /**
   * 热修改 `proxyUrl` 后调用：把携带旧代理环境变量的常驻进程优雅排空，新回合按新代理冷启动。
   *
   * 代理是全局设置，所有链路（含每请求账号链路）都必须换到新代理；在途回合不中断，
   * 用完转入空闲后由 `drainRetired()` 回收。
   */
  async retireIfProxyChanged(): Promise<void> {
    const proxyKey = this.#currentProxyKey()
    const stale: ManagedRuntime[] = []
    for (const [key, managed] of this.#links) {
      if (managed.proxyKey === proxyKey) continue
      this.#links.delete(key)
      stale.push(managed)
    }
    if (stale.length === 0) return
    for (const managed of stale) this.#retire(managed)
    await this.drainRetired()
  }

  /**
   * 优雅退位指定链路（如检测到常驻 ACP 进程模型目录残缺时）：
   * - 仅当 `link` 仍是当前 `#links` 中的活跃链路时将其移出活动表并转入 `#retired`，
   *   不中断同一进程上其它在途并发对话，也不触碰其它账号的独立链路；
   * - 对同一污染链路的并发调用天然幂等，后续 `getLink()` 共享单飞冷启新进程；
   * - 空闲时立即经 `drainRetired()` 回收，繁忙时待其它回合结束由 `onLinkIdle` 回收。
   */
  async retireLink(link: AgentLink): Promise<boolean> {
    let matchedKey: string | undefined
    let matched: ManagedRuntime | undefined
    for (const [key, held] of this.#links) {
      if (held.link !== link) continue
      matchedKey = key
      matched = held
      break
    }
    if (!matched || matchedKey === undefined) return false
    this.#links.delete(matchedKey)
    this.#retire(matched)
    await this.drainRetired()
    return true
  }

  /** 排空已退位且不再繁忙的旧链路（在回合结束或切账号时触发）。 */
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

    const toRecycle: ManagedRuntime[] = []
    for (const managed of this.#links.values()) toRecycle.push(managed)
    this.#links.clear()
    for (const managed of this.#retired.values()) toRecycle.push(managed)
    this.#retired.clear()

    await Promise.allSettled([
      ...toRecycle.map((managed) => this.#recycleManaged(managed)),
      ...inflights.map((inflight) => inflight.promise.then((managed) => this.#recycleManaged(managed), () => undefined)),
    ])
  }

  /* ── 内部方法 ────────────────────────────────────────────────────── */

  /** 启动结算时判断「这条链路是否仍是按活动账号解析出来的当前链路」。 */
  #isDefaultTargetCurrent(managed: ManagedRuntime): boolean {
    const latest = this.#options.resolveAccount()
    return latest.id === managed.accountId
      && latest.revision === managed.accountRevision
      && this.#currentProxyKey() === managed.proxyKey
  }

  #findInflight(accountId: string, accountRevision: number, proxyKey: string): InflightLaunch | undefined {
    for (const entry of this.#inflights) {
      if (entry.accountId === accountId && entry.accountRevision === accountRevision && entry.proxyKey === proxyKey) {
        return entry
      }
    }
    return undefined
  }

  /** 把链路转入排空队列：空闲立即回收，在途则等回合结束后由 `drainRetired()` 回收。 */
  #retire(managed: ManagedRuntime): void {
    this.#retired.set(managed.link, managed)
    if (managed.link.closed || !this.#options.isLinkBusy?.(managed.link)) {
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
      // 仅当所有等待者都取消（或插件卸载）时才中止底层启动，绝不因单方取消误杀同行者。
      if (inflight.waiters === 0 && signal?.aborted) {
        inflight.abort.abort(signal.reason ?? new Error('所有等待方已取消'))
      }
    }
  }

  async #recycleManaged(managed: ManagedRuntime): Promise<void> {
    managed.handle.terminate()
    await managed.link.close().catch(() => undefined)
    const exited = await managed.handle.waitForExit(AbortSignal.timeout(10_000)).catch(() => false)
    if (!exited) {
      throw new LlmError('Antigravity ACP 受管进程未能在回收期限内退出', AGY_LINK_ERROR.LINK_CLOSED)
    }
    await releaseRuntimeDirectory(managed.directory).catch(() => undefined)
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

    try {
      const proxy = this.#resolveProxyOrThrow(config)
      const binary = await ensureAgentBinary({
        cliPath: config.agyCliPath,
      })

      const lowIntegrity = this.#options.checkLowIntegrity
        ? await this.#options.checkLowIntegrity(binary.executablePath)
        : await isLowIntegrityTarget(binary.executablePath, (target) => this.#runIcacls(target))
      if (lowIntegrity) {
        throw new LlmError(describeLowIntegrity(binary.executablePath), AGY_BINARY_ERROR.LOW_INTEGRITY)
      }

      if (account.dir && !hasVerifiedIsolatedSignIn(account.dir)) {
        throw new LlmError(
          `隔离账号「${account.alias}」尚未完成有效登录或隔离校验未通过，请先在设置页重新登录`,
          AGY_LINK_ERROR.LAUNCH_FAILED,
        )
      }

      launchSignal.throwIfAborted()
      const otel = await this.#options.resolveOtelConfig?.().catch(() => undefined)
      launchSignal.throwIfAborted()
      directory = await createRuntimeDirectory()
      let bridgeAgent: string | undefined
      if (!hasAgentFlag(config.extraArgs)) {
        try {
          await ensureBridgeAgentDefinition(resolveGeminiDirForAgent(account.dir, config.extraArgs))
          bridgeAgent = BRIDGE_AGENT_NAME
        } catch (error) {
          this.#options.log?.info(
            `antigravity-acp: 写入自定义 bridge agent 定义失败，回退默认 agent：${redactSensitiveText(error instanceof Error ? error.message : String(error))}`,
          )
        }
      }
      const extraArgs = [...resolveAgentArgs(config.extraArgs, bridgeAgent), ...isolationArgsForAccount(account.dir)]
      handle = launchAcpAgent(this.#options.subprocess, {
        executable: binary.executablePath,
        extraArgs,
        tmpDir: directory.tmpDir,
        proxy,
        ...(otel ? { otel } : {}),
        ...(account.dir ? { homeDir: account.dir, forceFileTokenStorage: true } : {}),
        signal: launchSignal,
      })

      link = new AgentLink({
        stream: agentStreamFromSubprocess(handle),
        clientInfo: AGY_CLIENT_INFO,
        requestTimeoutMs: config.requestTimeoutMs ?? 30_000,
        handshakeTimeoutMs: config.handshakeTimeoutMs ?? 120_000,
        handlers,
        ...(bridgeAgent ? { bridgeAgent } : {}),
      })
      link.start()

      await link.initialize({ clientCapabilities: AGY_CLIENT_CAPABILITIES })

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
      handle?.terminate()
      await link?.close().catch(() => undefined)
      if (directory) {
        if (!handle || await handle.waitForExit(AbortSignal.timeout(5_000)).catch(() => false)) {
          await releaseRuntimeDirectory(directory).catch(() => undefined)
        }
      }
      if (error instanceof LlmError) throw error
      const stderr = handle?.collected.stderr?.readFrom(0).text ?? ''
      const detail = redactSensitiveText(error instanceof Error ? error.message : String(error))
      const tail = stderr.trim() ? `（stderr: ${redactSensitiveText(stderr.trim().slice(-240))}）` : ''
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
