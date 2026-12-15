/**
 * 统一的 AbortSignal 辅助原语与免顶层宿主 peer 强耦合的错误工厂。
 * 合并此前分散在 antigravity-adapter.ts 与 conversation-workers.ts 的重复实现。
 */
import type { LlmError as HostLlmErrorType } from '@deepseek-ai/dsh-llm'

export const AGY_ABORTED_CODE = 'AGY_ABORTED'

type HostLlmErrorConstructor = new (message: string, code: string) => HostLlmErrorType

class StandaloneLlmError extends Error {
  readonly code: string
  constructor(message: string, code: string) {
    super(message)
    this.name = 'LlmError'
    this.code = code
  }
}

let hostLlmErrorCtor: HostLlmErrorConstructor | undefined

// [dsh-bundle-antigravity-acp 2026-12-15 -06:00] 现象：外部独立 Node 直接 import 实装
// `dist/session/transcript.js`（及其传递依赖 `dist/runtime/abort.js`）时，因宿主 peer
// `@deepseek-ai/dsh-llm` 位于 `app.asar` 内而非插件本地 `node_modules`，顶层静态值导入必报
// `ERR_MODULE_NOT_FOUND`。证据与触发条件：实装消费者独立进程验收现场连续触发模块解析失败。
// 为什么需要与方案选择：在 `dsh-bundle-antigravity-acp:src/session/transcript.ts` 与 `abort.ts`
// 解除对 `@deepseek-ai/dsh-llm` 的顶层硬运行时耦合——宿主内由 `adapter.ts` 同步注入真实 `LlmError`
// 构造器（辅以后台异步探测），独立 Node 环境无该 peer 时平滑回退到带同名 `name: 'LlmError'` 与
// `code` 属性的本地错误实例，保持宿主内 `instanceof LlmError` 与 `AGY_UNSUPPORTED_CONTENT` 等错误码行为不变。
// 验证：独立 Node 直接 import 实装 dist/session/transcript.js 验证 buildFullPrompt 不报 @deepseek-ai/dsh-llm ERR_MODULE_NOT_FOUND。
void import('@deepseek-ai/dsh-llm')
  .then((mod) => {
    if (typeof mod?.LlmError === 'function') {
      hostLlmErrorCtor ??= mod.LlmError as unknown as HostLlmErrorConstructor
    }
  })
  .catch(() => undefined)

export function registerHostLlmError(ctor: HostLlmErrorConstructor): void {
  hostLlmErrorCtor = ctor
}

export function createAgyLlmError(message: string, code: string): Error & { readonly code: string } {
  if (hostLlmErrorCtor) {
    return new hostLlmErrorCtor(message, code) as unknown as Error & { readonly code: string }
  }
  return new StandaloneLlmError(message, code)
}

export function throwIfAborted(signal?: AbortSignal, message = 'Antigravity ACP 请求已取消'): void {
  if (signal?.aborted) throw createAgyLlmError(message, AGY_ABORTED_CODE)
}

/**
 * 等待一个 promise，但允许调用方通过 signal 提前中止等待；不丢失原 promise 的错误清理。
 */
export function withAbort<T>(
  pending: Promise<T>,
  signal?: AbortSignal,
  message = 'Antigravity ACP 请求已取消',
): Promise<T> {
  if (!signal) return pending
  return new Promise<T>((resolve, reject) => {
    const cleanup = (): void => signal.removeEventListener('abort', onAbort)
    const onAbort = (): void => {
      cleanup()
      reject(createAgyLlmError(message, AGY_ABORTED_CODE))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    pending.then(
      (value) => { cleanup(); resolve(value) },
      (error) => { cleanup(); reject(error) },
    )
    if (signal.aborted) onAbort()
  })
}
