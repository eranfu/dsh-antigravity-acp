/**
 * 统一出网代理：环境变量解析 + undici ProxyAgent fetch。
 *
 * 合并原 proxy-env.ts 与 proxied-fetch.ts，保证 OAuth、Cloud Code Assist HTTP、
 * CLI 安装、ACP server 与 agy CLI 子进程共用同一套代理解析口径。
 */
export interface ProxySettings {
    url?: string | undefined;
    bypass?: string | undefined;
}
export interface ResolvedProxy {
    url: string;
    bypass: string;
}
export declare class ProxyConfigError extends Error {
    constructor(message: string);
}
export declare function normalizeProxyUrl(raw: string | undefined): string | undefined;
export declare function resolveProxyBypass(raw?: string): string;
export declare function resolveProxy(settings: ProxySettings | undefined): ResolvedProxy | undefined;
/** 显式代理优先，留空继承宿主环境中的 HTTPS / ALL / HTTP 代理。 */
export declare function resolveHttpsProxy(settings: ProxySettings | undefined, parent?: Readonly<Record<string, string | undefined>>): ResolvedProxy | undefined;
export declare function buildProxyEnv(settings: ProxySettings | undefined): NodeJS.ProcessEnv | undefined;
export declare function ambientProxyEnv(parent?: Readonly<Record<string, string | undefined>>): NodeJS.ProcessEnv | undefined;
export interface UndiciLike {
    ProxyAgent: new (options: {
        uri: string;
        token?: string;
        username?: string;
        password?: string;
    }) => {
        close?(): Promise<void>;
        destroy?(): Promise<void>;
    };
    fetch: (input: string, init?: Record<string, unknown>) => Promise<Response>;
}
export type ManagedFetch = typeof fetch & {
    close(): Promise<void>;
};
export declare const PROXY_CLOSE_TIMEOUT_MS = 2000;
export interface ProxiedFetchDeps {
    loadUndici?: () => Promise<UndiciLike | undefined>;
    fallback?: typeof fetch;
}
export declare function matchesBypass(hostname: string, bypass: string): boolean;
export declare function createLiveProxiedFetch(readProxy: () => ResolvedProxy | undefined, deps?: ProxiedFetchDeps): ManagedFetch;
export declare function createProxiedFetch(proxy: ResolvedProxy | undefined, deps?: ProxiedFetchDeps): ManagedFetch;
