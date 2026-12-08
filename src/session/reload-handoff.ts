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

export function currentManagedUpgrade(): ManagedInstallContext | undefined {
  const scope = globals[installKey] as AsyncLocalStorage<ManagedInstallContext> | undefined
  const install = scope?.getStore()
  return install?.active === true && install.target === 'dsh-bundle-antigravity-acp' ? install : undefined
}

export function isManagedUpgrade(): boolean {
  return currentManagedUpgrade() !== undefined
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

export interface ReloadState {
  readonly store: SessionStore
  readonly locks: Map<string, Promise<void>>
  readonly retired: Set<RetiredAdapter>
  readonly accountRevisions: Map<string, number>
  warn: (message: string) => void
  readonly swapping: Promise<void> | undefined
  beginSwap(settled?: Promise<void>, timeoutMs?: number): void
  finishSwap(): void
}

function reloadMap(): WeakMap<object, ReloadState> {
  return (globals[reloadKey] ??= new WeakMap<object, ReloadState>()) as WeakMap<object, ReloadState>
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
  return state
}

export function clearReloadState(root: object, expected?: ReloadState): void {
  const roots = reloadMap()
  const state = roots.get(root)
  if (!state || (expected && state !== expected)) return
  state.finishSwap()
  roots.delete(root)
}
