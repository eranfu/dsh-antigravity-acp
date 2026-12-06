/**
 * 多账号领域内部类型（对外视图统一复用 `src/shared/rpc-contract.ts`）。
 */
export type { AccountAuthPhase, AccountAuthView, AccountView } from '../shared/rpc-contract.js';
export declare const SYSTEM_ACCOUNT_ID = "primary";
export declare const SYSTEM_ACCOUNT_ALIAS = "\u4E3B\u8D26\u53F7\uFF08\u7CFB\u7EDF\u767B\u5F55\uFF09";
export interface AccountRecord {
    id: string;
    alias: string;
    email?: string;
    dir?: string;
    createdAt: number;
}
export interface ResolvedAccount {
    id: string;
    alias: string;
    system: boolean;
    home: string;
    dir?: string;
    revision: number;
}
