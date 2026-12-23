/**
 * 统一的 AbortSignal 辅助原语与免顶层宿主 peer 强耦合的错误工厂：
 * 保留 `signal.reason` 作为 `cause`，并对已中止的信号走零监听快速路径
 * （同时吞掉原 promise 的迟到拒绝防 unhandledRejection）。
 */
import type { LlmError as HostLlmErrorType } from '@deepseek-ai/dsh-llm'

/** 对齐 DSH 0.3.0 内置 `ABORTED` 故障码，使 `dsh-llm` 统一按取消态收尾。 */
export const AGY_ABORTED_CODE = 'ABORTED' as const

export type AbortErrorFactory = (signal: AbortSignal, message: string) => Error

type HostLlmErrorClass = {
  fromFailure(failure: { code: string; message: string }, options?: { cause?: unknown }): HostLlmErrorType
}

class StandaloneLlmError extends Error {
  readonly code: string
  readonly failure: { readonly message: string; readonly code: string }
  constructor(message: string, code: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'LlmError'
    this.code = code
    this.failure = Object.freeze({ message, code })
  }
}

let hostLlmErrorClass: HostLlmErrorClass | undefined

// [dsh-bundle-antigravity-acp 2026-12-15 -06:00] 解除对 `@deepseek-ai/dsh-llm` 的顶层硬运行时耦合，
// 允许独立 Node 直接 import 实装 `dist/session/transcript.js`（及其传递依赖 `core/abort.js`）
// 而不触发 `ERR_MODULE_NOT_FOUND`；宿主内由 `adapter.ts` 同步注入真实 `LlmError`。
void import('@deepseek-ai/dsh-llm')
  .then((mod) => {
    if (typeof mod?.LlmError?.fromFailure === 'function') {
      hostLlmErrorClass ??= mod.LlmError as unknown as HostLlmErrorClass
    }
  })
  .catch(() => undefined)

export function registerHostLlmError(ctor: HostLlmErrorClass): void {
  hostLlmErrorClass = ctor
}

export function createAgyLlmError(
  message: string,
  code: string,
  options?: { cause?: unknown },
): HostLlmErrorType {
  if (hostLlmErrorClass) {
    return hostLlmErrorClass.fromFailure({ message, code }, options)
  }
  return new StandaloneLlmError(message, code, options) as unknown as HostLlmErrorType
}

export function createDomAbortError(signal: AbortSignal, message: string): Error {
  const error = new DOMException(message, 'AbortError')
  if (signal.reason !== undefined) {
    try {
      ;(error as Error & { cause?: unknown }).cause = signal.reason
    } catch {
      // 某些宿主环境 DOMException.cause 只读，忽略
    }
  }
  return error
}

export function createLlmAbortError(
  signal: AbortSignal | undefined,
  message = 'Antigravity ACP 请求已取消',
): HostLlmErrorType {
  return createAgyLlmError(
    message,
    AGY_ABORTED_CODE,
    signal?.reason !== undefined ? { cause: signal.reason } : undefined,
  )
}

export function throwIfAborted(
  signal?: AbortSignal,
  message = 'Antigravity ACP 请求已取消',
  createError: AbortErrorFactory = createLlmAbortError,
): void {
  if (signal?.aborted) throw createError(signal, message)
}

/**
 * 等待一个 promise，允许调用方通过 signal 提前中止等待；
 * 预中止时直接拒绝，并挂载空 catch 防止后台原 promise 触发 unhandledRejection。
 */
export function withAbort<T>(
  pending: Promise<T>,
  signal?: AbortSignal,
  message = 'Antigravity ACP 请求已取消',
  createError: AbortErrorFactory = createLlmAbortError,
): Promise<T> {
  if (!signal) return pending
  if (signal.aborted) {
    void pending.catch(() => undefined)
    return Promise.reject(createError(signal, message))
  }
  return new Promise<T>((resolve, reject) => {
    const cleanup = (): void => signal.removeEventListener('abort', onAbort)
    const onAbort = (): void => {
      cleanup()
      reject(createError(signal, message))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    pending.then(
      (value) => {
        cleanup()
        resolve(value)
      },
      (error) => {
        cleanup()
        reject(error)
      },
    )
  })
}
