/**
 * 持久化 ACP 会话映射表（format v3）。
 *
 * v1.0 核心简化与修复：
 * - 保留 `routeVersion`、`routeBase` 与 `accountId`：避免重启软失效、避免切档位判死对话、
 *   避免跨账号把旧账号的 sessionId 拿去新账号 `session/resume`；
 * - 方案 A 下进程内只有一个共享 `SessionCoordinator`，彻底移除跨 worker 的 `symbol`
 *   所有权/claim/unclaim 复杂度；
 * - 复用 `atomic-json.ts` 统一原子写。
 */
import { mkdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { writeAtomicJson } from '../storage/atomic-json.js';
export const SESSION_MAP_FORMAT = 3;
export const SESSION_MAP_MAX_ENTRIES = 500;
export const SESSION_MAP_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const FILE_NAME = 'sessions.json';
/** 按 updatedAt 降序裁剪会话映射：移除超过 TTL 的陈旧条目，并限制最大保留条数。 */
export function pruneSessionMap(entries, options = {}) {
    const maxEntries = options.maxEntries ?? SESSION_MAP_MAX_ENTRIES;
    const ttlMs = options.ttlMs ?? SESSION_MAP_TTL_MS;
    const now = options.now ?? Date.now();
    const kept = Object.entries(entries)
        .filter(([, entry]) => !(ttlMs > 0 && entry.updatedAt > 0 && now - entry.updatedAt > ttlMs))
        .sort(([, a], [, b]) => b.updatedAt - a.updatedAt);
    const bounded = maxEntries > 0 && kept.length > maxEntries ? kept.slice(0, maxEntries) : kept;
    return Object.fromEntries(bounded);
}
function mergeAndPruneSessionMap(onDisk, entries, deletedKeys, options) {
    const merged = { ...onDisk };
    if (deletedKeys) {
        for (const key of deletedKeys)
            delete merged[key];
    }
    for (const [key, entry] of Object.entries(entries)) {
        const existing = merged[key];
        if (existing === undefined || entry.updatedAt >= existing.updatedAt)
            merged[key] = entry;
    }
    return pruneSessionMap(merged, options);
}
async function readSessionFileSig(cacheDir) {
    try {
        const st = await stat(join(cacheDir, FILE_NAME));
        return `${st.ino}:${st.mtimeMs}:${st.size}`;
    }
    catch (error) {
        if (error.code === 'ENOENT')
            return 'ENOENT';
        return '';
    }
}
function isHash(value) {
    return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}
function isShortDigest(value) {
    return typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
}
function parseDeveloperDigests(value) {
    if (!Array.isArray(value))
        return undefined;
    if (!value.every(isShortDigest))
        return undefined;
    return [...value];
}
export async function readSessionMap(cacheDir) {
    const file = join(cacheDir, FILE_NAME);
    let raw;
    try {
        raw = await readFile(file, 'utf8');
    }
    catch (error) {
        if (error.code === 'ENOENT')
            return {};
        throw error;
    }
    try {
        const parsed = JSON.parse(raw);
        if (parsed.format !== SESSION_MAP_FORMAT || !parsed.entries || typeof parsed.entries !== 'object') {
            return {};
        }
        const entries = {};
        for (const [key, entry] of Object.entries(parsed.entries)) {
            if (key === '__proto__' || key === 'constructor' || key === 'prototype')
                continue;
            if (!entry || typeof entry !== 'object')
                continue;
            const row = entry;
            if (typeof row.sessionId !== 'string' || row.sessionId === '')
                continue;
            if (typeof row.cwd !== 'string' || row.cwd === '')
                continue;
            if (!Number.isSafeInteger(row.sentCount) || row.sentCount === undefined || row.sentCount < 0)
                continue;
            if (!isHash(row.sentHash) || !isHash(row.outputHash) || !isHash(row.route))
                continue;
            if (row.routeBase !== undefined && !isHash(row.routeBase))
                continue;
            if (row.routeSystem !== undefined && !isHash(row.routeSystem))
                continue;
            if (row.accountId !== undefined && (typeof row.accountId !== 'string' || row.accountId.trim() === ''))
                continue;
            const routeVersion = typeof row.routeVersion === 'number' && Number.isSafeInteger(row.routeVersion)
                ? row.routeVersion
                : 0;
            const coreSentCount = typeof row.coreSentCount === 'number'
                && Number.isSafeInteger(row.coreSentCount)
                && row.coreSentCount >= 0
                ? row.coreSentCount
                : undefined;
            const coreSentHash = isHash(row.coreSentHash) ? row.coreSentHash : undefined;
            const sentDeveloperDigests = parseDeveloperDigests(row.sentDeveloperDigests);
            entries[key] = {
                sessionId: row.sessionId,
                cwd: row.cwd,
                sentCount: row.sentCount,
                sentHash: row.sentHash,
                ...(coreSentCount !== undefined && coreSentHash !== undefined
                    ? { coreSentCount, coreSentHash }
                    : {}),
                ...(sentDeveloperDigests !== undefined ? { sentDeveloperDigests } : {}),
                outputHash: row.outputHash,
                route: row.route,
                ...(isHash(row.routeBase) ? { routeBase: row.routeBase } : {}),
                ...(isHash(row.routeSystem) ? { routeSystem: row.routeSystem } : {}),
                routeVersion,
                ...(typeof row.accountId === 'string' && row.accountId.trim() !== '' ? { accountId: row.accountId.trim() } : {}),
                updatedAt: typeof row.updatedAt === 'number' && Number.isFinite(row.updatedAt) ? row.updatedAt : 0,
                ...(row.cancelled === true ? { cancelled: true } : {}),
                ...(row.inFlight === true ? { inFlight: true } : {}),
            };
        }
        return entries;
    }
    catch {
        return {};
    }
}
export class SessionStore {
    backend;
    #entries = {};
    #deleted = new Map();
    #deleteSeq = 0;
    #ready;
    #writes = Promise.resolve();
    #errorReported = false;
    constructor(backend) {
        this.backend = backend;
    }
    async get(key) {
        await this.#ensureLoaded();
        const entry = this.#entries[key];
        return entry ? { ...entry } : undefined;
    }
    set(key, entry) {
        this.#deleted.delete(key);
        this.#entries[key] = { ...entry };
        this.#enqueue();
    }
    delete(key) {
        delete this.#entries[key];
        this.#deleted.set(key, ++this.#deleteSeq);
        this.#enqueue();
    }
    async flush() {
        await this.#writes;
    }
    async close() {
        await this.#ready;
        await this.flush();
    }
    async #ensureLoaded() {
        this.#ready ??= this.backend.load().then((entries) => {
            const merged = { ...entries, ...this.#entries };
            for (const deletedKey of this.#deleted.keys()) {
                delete merged[deletedKey];
            }
            this.#entries = merged;
        }, () => { this.#reportError(); });
        await this.#ready;
    }
    #enqueue() {
        const snapshot = structuredClone(this.#entries);
        const deletedSnapshot = new Map(this.#deleted);
        const deletedKeys = deletedSnapshot.size > 0 ? new Set(deletedSnapshot.keys()) : undefined;
        this.#writes = this.#writes.then(async () => {
            await this.#ensureLoaded();
            await this.backend.save(snapshot, deletedKeys);
            for (const [key, seq] of deletedSnapshot) {
                if (this.#deleted.get(key) === seq)
                    this.#deleted.delete(key);
            }
            this.#errorReported = false;
        }).catch(() => {
            this.#reportError();
        });
    }
    #reportError() {
        if (!this.#errorReported)
            this.backend.onError?.();
        this.#errorReported = true;
    }
}
export function createFileSessionStore(cacheDir, onError, options) {
    let cachedSig;
    let cachedDisk;
    return new SessionStore({
        load: async () => {
            const entries = await readSessionMap(cacheDir);
            cachedSig = await readSessionFileSig(cacheDir);
            cachedDisk = { ...entries };
            return entries;
        },
        save: async (entries, deletedKeys) => {
            const currentSig = await readSessionFileSig(cacheDir);
            const onDisk = currentSig && currentSig === cachedSig && cachedDisk !== undefined
                ? cachedDisk
                : await readSessionMap(cacheDir).catch(() => ({}));
            const ordered = mergeAndPruneSessionMap(onDisk, entries, deletedKeys, options);
            try {
                await mkdir(cacheDir, { recursive: true });
                await writeAtomicJson(join(cacheDir, FILE_NAME), { format: SESSION_MAP_FORMAT, entries: ordered }, 0o600);
            }
            catch {
                cachedSig = undefined;
                cachedDisk = undefined;
                throw new Error('Session map write failed');
            }
            cachedSig = await readSessionFileSig(cacheDir);
            cachedDisk = { ...ordered };
        },
        onError,
    });
}
//# sourceMappingURL=session-store.js.map