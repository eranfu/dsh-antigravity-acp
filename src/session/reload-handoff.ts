import type { AsyncLocalStorage } from 'node:async_hooks'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { SessionMapEntry, SessionStore } from './session-store.js'
import type { ImageContentOptions } from './transcript.js'

/**
 * [dsh-bundle-antigravity-acp 2026-12-08 -06:00] Plugin Manager's online AGY upgrade
 * aborted streams with AGY_ABORTED / adapter 已卸载 and left inFlight mappings, forcing
 * a truncated cold replay. Keep the old ACP/MCP owner for matching parked tool results;
 * new work uses the new adapter. Share one store, per-conversation lock, account revision
 * map, and brief HMR swap barrier across generations, not copies of the cursor or a replay
 * of the interrupted prompt. Actual desktop HMR is separate from protocol fixture verification.
 */
const globals = globalThis as Record<symbol, unknown>
const installKey = Symbol.for('team-bootstrap.plugin-install-context.v1')
const reloadKey = Symbol.for('dsh-bundle-antigravity-acp.reload-state.v1')
const DEFAULT_SWAP_TIMEOUT_MS = 30_000

export interface ManagedInstallContext {
  readonly target: string
  readonly active: boolean
  readonly done?: Promise<void>
}

export interface HostPluginManagerOperation {
  readonly id?: string
  readonly phase?: string
  readonly reason?: string
  readonly stage?: string
  readonly target?: string
  readonly enabled?: boolean
}

export function currentManagedUpgrade(): ManagedInstallContext | undefined {
  const scope = globals[installKey] as AsyncLocalStorage<ManagedInstallContext> | undefined
  const install = scope?.getStore()
  return install?.active === true && install.target === 'dsh-bundle-antigravity-acp' ? install : undefined
}

export function isManagedUpgrade(): boolean {
  return currentManagedUpgrade() !== undefined
}

export function currentUpgrade(state?: ReloadState): ManagedInstallContext | undefined {
  return currentManagedUpgrade() ?? state?.currentHostUpgrade()
}

export type RetiredHandoffResult =
  | { readonly kind: 'continue'; readonly stream: AsyncIterable<StreamChunk> }
  | { readonly kind: 'handoff'; readonly resetFresh: boolean; readonly reason?: string }

export interface RetiredAdapter {
  continueParked(
    key: string,
    options: GenerateOptions,
    images: ImageContentOptions,
    accountId: string,
    accountDir?: string,
    revision?: number,
  ): AsyncIterable<StreamChunk> | undefined
  handoffParked?(
    key: string,
    options: GenerateOptions,
    images: ImageContentOptions,
    accountId: string,
    accountDir?: string,
    revision?: number,
  ): Promise<RetiredHandoffResult | undefined>
  finishConversation(sessionId: string): void
  close(fromRoot?: boolean): Promise<void>
}

interface ReloadCore {
  readonly store: SessionStore
  readonly locks: Map<string, Promise<void>>
  readonly retired: Set<RetiredAdapter>
  readonly accountRevisions: Map<string, number>
  warn: (message: string) => void
  readonly swapping: Promise<void> | undefined
  beginSwap(settled?: Promise<void>, timeoutMs?: number): void
  finishSwap(): void
}

export interface ReloadState extends ReloadCore {
  detachHostEvents(): void
  noteHostOperation(op: HostPluginManagerOperation | undefined): void
  currentHostUpgrade(): ManagedInstallContext | undefined
  attachHostEvents(root: object): void
}

function reloadMap(): WeakMap<object, ReloadCore> {
  globals[reloadKey] ??= new WeakMap<object, ReloadState>()
  return globals[reloadKey] as WeakMap<object, ReloadCore>
}

export function reloadState(
  root: object,
  createStore: (warn: () => void) => SessionStore,
  warmLegacyEntries?: () => Promise<Record<string, SessionMapEntry>>,
): ReloadState {
  const roots = reloadMap()
  let state = roots.get(root)
  if (!state) {
    let swapPromise: Promise<void> | undefined
    let swapResolve: (() => void) | undefined
    let swapTimer: ReturnType<typeof setTimeout> | undefined
    const finishSwap = (): void => {
      if (swapTimer !== undefined) {
        clearTimeout(swapTimer)
        swapTimer = undefined
      }
      const resolve = swapResolve
      swapResolve = undefined
      swapPromise = undefined
      resolve?.()
    }
    const beginSwap = (settled?: Promise<void>, timeoutMs = DEFAULT_SWAP_TIMEOUT_MS): void => {
      if (!swapPromise) {
        swapPromise = new Promise<void>((resolve) => {
          swapResolve = resolve
        })
      }
      if (swapTimer !== undefined) clearTimeout(swapTimer)
      swapTimer = setTimeout(finishSwap, timeoutMs)
      swapTimer.unref?.()
      if (settled && typeof settled.then === 'function') {
        void settled.then(finishSwap, finishSwap)
      }
    }
    const warnRef: { warn: (message: string) => void } = { warn: () => {} }
    state = {
      store: createStore(() => warnRef.warn('antigravity-acp: 会话映射读写失败（恢复能力已降级）')),
      locks: new Map(),
      retired: new Set(),
      accountRevisions: new Map(),
      get warn() {
        return warnRef.warn
      },
      set warn(fn: (message: string) => void) {
        warnRef.warn = fn
      },
      get swapping() {
        return swapPromise
      },
      beginSwap,
      finishSwap,
    }
    roots.set(root, state)
  }
  return upgradeHostState(state, warmLegacyEntries)
}

// [dsh-bundle-antigravity-acp 2026-12-15 -06:00] 现象：从 1.3.20-team.17 在线热升级到 1.3.23-team.2
// 后，live 会话因系统提示变化或 -32002 进入 `markResetPending` 抛出 `this[#store].peek is not a function`。
// 证据与触发条件：跨热更新复用的 `reload-state.v1.store` 仍是 .17 旧代 `SessionStore` 实例（仅含 get/set/delete/flush/close，
// 无 `peek`），且 .2 已在 `state` 上补齐 `attachHostEvents`/`detachHostEvents` 导致早退。
// 为什么需要与选择：在 `upgradeHostState` 入口无条件检查并原地升级缺失 `peek` 的 `state.store`，保留同一对象引用以维持
// 退休适配器与新适配器的共享写队列与锁一致，通过包装 `get`/`set`/`delete` 维护内存镜像并可选只读预热磁盘映射，不直接调用
// `store.backend.load()` 避免扰动文件签名缓存。验证：`.local/agy-store-peek-probe-261215.mjs` 与 `npm run check`。
function upgradeLegacyStore(
  store: SessionStore | undefined,
  warmLegacyEntries?: () => Promise<Record<string, SessionMapEntry>>,
): void {
  if (!store || typeof (store as { peek?: unknown }).peek === 'function') return
  const mutable = store as SessionStore & {
    get(key: string): Promise<SessionMapEntry | undefined>
    set(key: string, entry: SessionMapEntry): void
    delete(key: string): void
    peek(key: string): SessionMapEntry | undefined
  }
  const mirrored = new Map<string, SessionMapEntry>()
  const deletedKeys = new Set<string>()
  const origGet = mutable.get.bind(mutable)
  const origSet = mutable.set.bind(mutable)
  const origDelete = mutable.delete.bind(mutable)
  mutable.get = async (key: string): Promise<SessionMapEntry | undefined> => {
    const entry = await origGet(key)
    if (entry) {
      deletedKeys.delete(key)
      mirrored.set(key, { ...entry })
      return { ...entry }
    }
    mirrored.delete(key)
    return undefined
  }
  mutable.set = (key: string, entry: SessionMapEntry): void => {
    deletedKeys.delete(key)
    mirrored.set(key, { ...entry })
    origSet(key, entry)
  }
  mutable.delete = (key: string): void => {
    deletedKeys.add(key)
    mirrored.delete(key)
    origDelete(key)
  }
  mutable.peek = (key: string): SessionMapEntry | undefined => {
    const entry = mirrored.get(key)
    return entry ? { ...entry } : undefined
  }
  if (warmLegacyEntries) {
    void warmLegacyEntries()
      .then((entries) => {
        for (const [key, entry] of Object.entries(entries)) {
          if (!mirrored.has(key) && !deletedKeys.has(key)) {
            mirrored.set(key, { ...entry })
          }
        }
      })
      .catch(() => undefined)
  }
}

// [dsh-bundle-antigravity-acp 2026-12-15 -06:00] The installed .17 stored a
// v1 object without attachHostEvents, and the successor crashed inside apply.
// Extend that object in place: old holders still need its store, locks,
// retired adapters and live swap promise. Verified with .17 and production apply.
function upgradeHostState(
  state: ReloadCore,
  warmLegacyEntries?: () => Promise<Record<string, SessionMapEntry>>,
): ReloadState {
  upgradeLegacyStore(state.store, warmLegacyEntries)
  if ('attachHostEvents' in state && 'detachHostEvents' in state) return state as ReloadState
  const legacy = state as Omit<ReloadState, 'detachHostEvents'> & { _detachHostEvents?: () => void }
  if (typeof legacy.attachHostEvents === 'function' && typeof legacy._detachHostEvents === 'function') {
    return Object.assign(legacy, { detachHostEvents: legacy._detachHostEvents })
  }
  let hostUpgrade:
    | {
        id?: string
        active: boolean
        done: Promise<void>
        resolve: () => void
        timer?: ReturnType<typeof setTimeout>
      }
    | undefined
  let offHostOp: (() => void) | undefined
  let hostEventsAttached = false
  const finishHostUpgrade = (): void => {
    if (!hostUpgrade) return
    const current = hostUpgrade
    hostUpgrade = undefined
    current.active = false
    if (current.timer !== undefined) {
      clearTimeout(current.timer)
      current.timer = undefined
    }
    current.resolve()
  }
  // [dsh-bundle-antigravity-acp 2026-12-15 -06:00] Symptom: direct Plugin Manager reloads
  // or HMR fiber teardowns running outside team-bootstrap's AsyncLocalStorage saw
  // `currentManagedUpgrade() === undefined` and immediately disposed active/parked turns.
  // Choice: also observe `plugin-manager/operation` on the Cordis root for non-removal
  // `dsh-bundle-antigravity-acp` operations; intentional disable/remove clears it so
  // teardown still disposes immediately. Verified by `.local/agy-hotreload-regression-261215.mjs`.
  const noteHostOperation = (op: HostPluginManagerOperation | undefined): void => {
    if (!op || op.target !== 'dsh-bundle-antigravity-acp') return
    if (op.phase === 'started') {
      if (op.stage === 'remove' || op.enabled === false) {
        finishHostUpgrade()
        return
      }
      if (op.reason === 'install' || op.enabled === true) {
        finishHostUpgrade()
        let resolve!: () => void
        const done = new Promise<void>((res) => {
          resolve = res
        })
        const timer = setTimeout(finishHostUpgrade, DEFAULT_SWAP_TIMEOUT_MS)
        timer.unref?.()
        hostUpgrade = { id: op.id, active: true, done, resolve, timer }
      }
      return
    }
    if (op.phase === 'settled' || op.phase === 'unknown') {
      if (hostUpgrade && (!op.id || !hostUpgrade.id || hostUpgrade.id === op.id)) {
        finishHostUpgrade()
      }
    }
  }
  const currentHostUpgrade = (): ManagedInstallContext | undefined =>
    hostUpgrade?.active === true
      ? { target: 'dsh-bundle-antigravity-acp', active: true, done: hostUpgrade.done }
      : undefined
  const attachHostEvents = (targetRoot: object): void => {
    if (hostEventsAttached) return
    const events = targetRoot as {
      on?: (
        event: 'plugin-manager/operation',
        listener: (op: HostPluginManagerOperation) => void,
        opts?: { global?: boolean },
      ) => () => void
    }
    if (typeof events.on !== 'function') return
    hostEventsAttached = true
    try {
      offHostOp = events.on('plugin-manager/operation', (op) => noteHostOperation(op), { global: true })
    } catch {
      hostEventsAttached = false
    }
  }
  const detachHostEvents = () => {
    finishHostUpgrade()
    offHostOp?.()
    offHostOp = undefined
    hostEventsAttached = false
  }
  return Object.assign(state, { noteHostOperation, currentHostUpgrade, attachHostEvents, detachHostEvents })
}

export function clearReloadState(root: object, expected?: ReloadState): void {
  const roots = reloadMap()
  const state = roots.get(root)
  if (!state || (expected && state !== expected)) return
  state.finishSwap()
  if ('detachHostEvents' in state) (state as ReloadState).detachHostEvents()
  else if ('_detachHostEvents' in state && typeof state._detachHostEvents === 'function') state._detachHostEvents()
  roots.delete(root)
}
