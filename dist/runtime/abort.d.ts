export declare const AGY_ABORTED_CODE = "AGY_ABORTED";
export declare function throwIfAborted(signal?: AbortSignal, message?: string): void;
/**
 * 等待一个 promise，但允许调用方通过 signal 提前中止等待；不丢失原 promise 的错误清理。
 */
export declare function withAbort<T>(pending: Promise<T>, signal?: AbortSignal, message?: string): Promise<T>;
