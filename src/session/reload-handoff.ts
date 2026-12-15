import type { AsyncLocalStorage } from 'node:async_hooks'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { SessionStore } from './session-store.js'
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
  continueParked(key: string, options: GenerateOptions, images: ImageContentOptions, accountId: string, accountDir?: string, revision?: number): AsyncIterable<StreamChunk> | undefined
  handoffParked?(key: string, options: GenerateOptions, images: ImageContentOptions, accountId: string, accountDir?: string, revision?: number): Promise<RetiredHandoffResult | undefined>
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
  return (globals[reloadKey] ??= new WeakMap<object, ReloadState>()) as WeakMap<object, ReloadCore>
}

export function reloadState(root: object, createStore: (warn: () => void) => SessionStore): ReloadState {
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
        swapPromise = new Promise<void>((resolve) => { swapResolve = resolve })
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
      get warn() { return warnRef.warn },
      set warn(fn: (message: string) => void) { warnRef.warn = fn },
      get swapping() { return swapPromise },
      beginSwap,
      finishSwap,
    }
    roots.set(root, state)
  }
  return upgradeHostState(state)
}

// [dsh-bundle-antigravity-acp 2026-12-15 -06:00] The installed .17 stored a
// v1 object without attachHostEvents, and the successor crashed inside apply.
// Extend that object in place: old holders still need its store, locks,
// retired adapters and live swap promise. Verified with .17 and production apply.
function upgradeHostState(state: ReloadCore): ReloadState {
  if ('attachHostEvents' in state && 'detachHostEvents' in state) return state as ReloadState
  const legacy = state as Omit<ReloadState, 'detachHostEvents'> & { _detachHostEvents?: () => void }
  if (typeof legacy.attachHostEvents === 'function' && typeof legacy._detachHostEvents === 'function') {
    return Object.assign(legacy, { detachHostEvents: legacy._detachHostEvents })
  }
  let hostUpgrade: {
    id?: string
    active: boolean
    done: Promise<void>
    resolve: () => void
    timer?: ReturnType<typeof setTimeout>
  } | undefined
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
        const done = new Promise<void>((res) => { resolve = res })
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
  const currentHostUpgrade = (): ManagedInstallContext | undefined => (
    hostUpgrade?.active === true
      ? { target: 'dsh-bundle-antigravity-acp', active: true, done: hostUpgrade.done }
      : undefined
  )
  const attachHostEvents = (targetRoot: object): void => {
    if (hostEventsAttached) return
    const events = targetRoot as {
      on?: (event: 'plugin-manager/operation', listener: (op: HostPluginManagerOperation) => void, opts?: { global?: boolean }) => () => void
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
