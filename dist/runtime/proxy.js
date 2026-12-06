/**
 * 统一出网代理：环境变量解析 + undici ProxyAgent fetch。
 *
 * 合并原 proxy-env.ts 与 proxied-fetch.ts，保证 OAuth、Cloud Code Assist HTTP、
 * CLI 安装、ACP server 与 agy CLI 子进程共用同一套代理解析口径。
 */
export class ProxyConfigError extends Error {
    constructor(message) {
        super(message);
        this.name = 'ProxyConfigError';
    }
}
const ALWAYS_BYPASS = ['localhost', '127.0.0.1', '::1'];
const KNOWN_PROTOCOLS = ['http:', 'https:', 'socks5:', 'socks5h:'];
export function normalizeProxyUrl(raw) {
    const trimmed = raw?.trim() ?? '';
    if (trimmed === '')
        return undefined;
    const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
    let parsed;
    try {
        parsed = new URL(candidate);
    }
    catch {
        throw new ProxyConfigError('代理地址无法解析（示例：http://127.0.0.1:7890）；请检查主机名和端口');
    }
    const protocol = parsed.protocol.toLowerCase();
    if (!KNOWN_PROTOCOLS.includes(protocol)) {
        throw new ProxyConfigError(`不支持的代理协议 ${parsed.protocol}（支持 ${KNOWN_PROTOCOLS.map((item) => item.replace(':', '')).join('、')}）`);
    }
    if (!parsed.hostname) {
        throw new ProxyConfigError('代理地址缺少主机名（示例：http://127.0.0.1:7890）');
    }
    const credentials = parsed.username
        ? `${parsed.username}${parsed.password ? `:${parsed.password}` : ''}@`
        : '';
    return `${protocol}//${credentials}${parsed.host}`;
}
export function resolveProxyBypass(raw) {
    const entries = [];
    for (const part of (raw ?? '').split(',')) {
        const entry = part.trim();
        if (entry !== '' && !entries.includes(entry))
            entries.push(entry);
    }
    for (const entry of ALWAYS_BYPASS) {
        if (!entries.includes(entry))
            entries.push(entry);
    }
    return entries.join(',');
}
export function resolveProxy(settings) {
    const url = normalizeProxyUrl(settings?.url);
    if (!url)
        return undefined;
    return { url, bypass: resolveProxyBypass(settings?.bypass) };
}
/** 显式代理优先，留空继承宿主环境中的 HTTPS / ALL / HTTP 代理。 */
export function resolveHttpsProxy(settings, parent = process.env) {
    const ambient = ambientProxyEnv(parent);
    return resolveProxy({
        url: normalizeProxyUrl(settings?.url) ?? ambient?.HTTPS_PROXY ?? ambient?.HTTP_PROXY,
        bypass: settings?.bypass ?? ambient?.NO_PROXY,
    });
}
export function buildProxyEnv(settings) {
    const resolved = resolveProxy(settings);
    if (!resolved)
        return undefined;
    return {
        HTTP_PROXY: resolved.url,
        HTTPS_PROXY: resolved.url,
        ALL_PROXY: resolved.url,
        NO_PROXY: resolved.bypass,
        http_proxy: resolved.url,
        https_proxy: resolved.url,
        all_proxy: resolved.url,
        no_proxy: resolved.bypass,
    };
}
export function ambientProxyEnv(parent = process.env) {
    const pick = (names) => {
        for (const name of names) {
            const value = parent[name];
            if (value && value.trim().length > 0)
                return value.trim();
        }
        return undefined;
    };
    const generic = pick(['all_proxy', 'ALL_PROXY']);
    const httpProxy = pick(['http_proxy', 'HTTP_PROXY']) ?? generic;
    const httpsProxy = pick(['https_proxy', 'HTTPS_PROXY']) ?? generic;
    if (!httpProxy && !httpsProxy)
        return undefined;
    const bypass = resolveProxyBypass(pick(['no_proxy', 'NO_PROXY']));
    const env = { NO_PROXY: bypass, no_proxy: bypass };
    if (httpProxy) {
        env.HTTP_PROXY = httpProxy;
        env.http_proxy = httpProxy;
    }
    if (httpsProxy) {
        env.HTTPS_PROXY = httpsProxy;
        env.https_proxy = httpsProxy;
    }
    if (generic) {
        env.ALL_PROXY = generic;
        env.all_proxy = generic;
    }
    return env;
}
export const PROXY_CLOSE_TIMEOUT_MS = 2_000;
async function defaultLoadUndici() {
    try {
        const mod = (await import('undici'));
        if (typeof mod.ProxyAgent === 'function' && typeof mod.fetch === 'function')
            return mod;
        return undefined;
    }
    catch {
        return undefined;
    }
}
function isSupportedProxy(url) {
    return /^(https?|socks5h?):\/\//i.test(url);
}
export function matchesBypass(hostname, bypass) {
    const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
    for (const raw of bypass.split(',')) {
        let entry = raw.trim().toLowerCase();
        if (!entry)
            continue;
        if (entry === '*')
            return true;
        if (entry.startsWith('['))
            entry = /^\[([^\]]+)\](?::\d+)?$/.exec(entry)?.[1] ?? entry;
        else if (entry.split(':').length === 2)
            entry = entry.replace(/:\d+$/, '');
        if (entry === host)
            return true;
        if (entry.startsWith('*.') && host.endsWith(entry.slice(1)))
            return true;
        if (entry.startsWith('.') && host.endsWith(entry))
            return true;
    }
    return false;
}
export function createLiveProxiedFetch(readProxy, deps = {}) {
    let active;
    const retiring = new Set();
    let closed = false;
    const closeIfDrained = (route) => {
        if (!route.retired || route.inflight > 0)
            return;
        retiring.delete(route);
        void route.fetch.close().catch(() => undefined);
    };
    const request = (input, init) => {
        if (closed)
            return Promise.reject(new ProxyConfigError('代理传输已关闭；请求未发送'));
        let proxy;
        try {
            proxy = readProxy();
        }
        catch (error) {
            return Promise.reject(error);
        }
        const key = JSON.stringify(proxy ?? null);
        if (active && active.key !== key) {
            const previous = active;
            active = undefined;
            previous.retired = true;
            retiring.add(previous);
            closeIfDrained(previous);
        }
        if (!active) {
            active = { key, fetch: createProxiedFetch(proxy, deps), inflight: 0, retired: false };
        }
        const route = active;
        route.inflight += 1;
        return Promise.resolve()
            .then(() => route.fetch(input, init))
            .finally(() => {
            route.inflight -= 1;
            closeIfDrained(route);
        });
    };
    return Object.assign(request, {
        close: async () => {
            closed = true;
            const targets = [...retiring];
            if (active)
                targets.push(active);
            active = undefined;
            retiring.clear();
            const results = await Promise.allSettled(targets.map((route) => route.fetch.close()));
            const failed = results.find((result) => result.status === 'rejected');
            if (failed)
                throw failed.reason;
        },
    });
}
export function createProxiedFetch(proxy, deps = {}) {
    const fallback = deps.fallback ?? ((input, init) => globalThis.fetch(input, init));
    if (!proxy) {
        return Object.assign(((input, init) => fallback(input, init)), { close: async () => undefined });
    }
    if (!isSupportedProxy(proxy.url)) {
        throw new ProxyConfigError('插件请求支持 HTTP、HTTPS、SOCKS5 代理；不支持 SOCKS4');
    }
    const load = deps.loadUndici ?? defaultLoadUndici;
    let closed = false;
    let prepared;
    const prepare = () => {
        prepared ??= load().catch(() => undefined).then((undici) => {
            if (!undici)
                throw new ProxyConfigError('无法加载代理传输依赖 undici；请求未发送，请重新安装插件');
            try {
                const uri = new URL(proxy.url);
                if (uri.protocol === 'socks5h:')
                    uri.protocol = 'socks5:';
                if (uri.protocol === 'socks5:') {
                    return {
                        undici,
                        agent: new undici.ProxyAgent({
                            uri: uri.href,
                            username: decodeURIComponent(uri.username),
                            password: decodeURIComponent(uri.password),
                        }),
                    };
                }
                const token = uri.username || uri.password
                    ? `Basic ${Buffer.from(`${decodeURIComponent(uri.username)}:${decodeURIComponent(uri.password)}`).toString('base64')}`
                    : undefined;
                uri.username = '';
                uri.password = '';
                return { undici, agent: new undici.ProxyAgent({ uri: uri.href, ...(token ? { token } : {}) }) };
            }
            catch {
                throw new ProxyConfigError('无法初始化代理传输；请求未发送，请检查代理设置');
            }
        });
        return prepared;
    };
    const doFetch = async (input, init) => {
        if (closed)
            throw new ProxyConfigError('代理传输已关闭；请求未发送');
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        let hostname = '';
        try {
            hostname = new URL(url).hostname;
        }
        catch {
            throw new ProxyConfigError('请求地址无效；请求未发送');
        }
        if (matchesBypass(hostname, proxy.bypass))
            return fallback(input, init);
        const route = await prepare();
        if (closed)
            throw new ProxyConfigError('代理传输已关闭；请求未发送');
        const requestInit = input instanceof Request
            ? {
                method: input.method, headers: input.headers, body: input.body,
                signal: input.signal, redirect: input.redirect, credentials: input.credentials,
                cache: input.cache, integrity: input.integrity, keepalive: input.keepalive,
                referrer: input.referrer, referrerPolicy: input.referrerPolicy, duplex: 'half',
            }
            : {};
        return route.undici.fetch(url, { ...requestInit, ...init, dispatcher: route.agent });
    };
    let closing;
    return Object.assign(doFetch, {
        close: () => {
            closed = true;
            closing ??= (async () => {
                const stop = (async () => {
                    const route = await prepared?.catch(() => undefined);
                    if (!route)
                        return;
                    await (route.agent.destroy ? route.agent.destroy() : route.agent.close?.());
                })();
                let timer;
                try {
                    await Promise.race([
                        stop,
                        new Promise((_resolve, reject) => {
                            timer = setTimeout(() => reject(new ProxyConfigError('代理连接回收超时')), PROXY_CLOSE_TIMEOUT_MS);
                        }),
                    ]);
                }
                finally {
                    if (timer)
                        clearTimeout(timer);
                }
            })();
            return closing;
        },
    });
}
//# sourceMappingURL=proxy.js.map