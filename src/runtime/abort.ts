/**
 * 兼容导出：AbortSignal 原语与免顶层 peer 耦合错误工厂已统一迁至 `../core/abort.js`。
 */
export {
  type AbortErrorFactory,
  AGY_ABORTED_CODE,
  createAgyLlmError,
  createDomAbortError,
  createLlmAbortError,
  registerHostLlmError,
  throwIfAborted,
  withAbort,
} from '../core/abort.js'
