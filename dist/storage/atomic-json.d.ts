/** 异步原子写文本文件（默认 0600 权限）。 */
export declare function writeAtomicText(filePath: string, content: string, mode?: number): Promise<void>;
/** 异步原子写 JSON 文件（格式化 + 尾换行）。 */
export declare function writeAtomicJson(filePath: string, payload: unknown, mode?: number): Promise<void>;
/** 同步原子写 JSON 文件（写完回读自检再 rename，供 accounts/store 同步持久化使用）。 */
export declare function writeAtomicJsonSync(filePath: string, payload: unknown, mode?: number): void;
