import { type AccountRecord } from './types.js';
export interface AccountsFile {
    version: number;
    accounts: AccountRecord[];
    activeAccountId?: string;
}
export declare function isValidAccountId(id: unknown): id is string;
export declare function isContainedDir(baseDir: string, dir: unknown): dir is string;
export declare function normalizeAccounts(baseDir: string, raw: unknown): AccountRecord[];
export declare function loadAccountsFile(baseDir: string): AccountsFile;
export declare function saveAccountsFile(baseDir: string, data: AccountsFile, knownIds?: ReadonlySet<string>): void;
export declare function accountDirFor(baseDir: string, id: string): string;
