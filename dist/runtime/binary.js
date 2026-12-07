/**
 * 官方 `agy` CLI 定位、启动参数构造与临时运行目录管理。
 *
 * 解析顺序：`config.agyCliPath` → 环境变量 `AGY_CLI_BIN` → `PATH` → 平台默认安装目录。
 * 不执行自动下载，找不到直接报 `AGY_BINARY_MISSING`。
 */
import { access, mkdir, rm } from 'node:fs/promises';
import { homedir as osHomedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { agyCliCandidates } from './agy-cli.js';
export const CACHE_SUBPATH = ['cache', 'antigravity-acp'];
export const AGY_BINARY_ERROR = {
    BINARY_MISSING: 'AGY_BINARY_MISSING',
    LOW_INTEGRITY: 'AGY_BINARY_LOW_INTEGRITY',
};
export class AgyBinaryError extends Error {
    code;
    constructor(code, message, options) {
        super(message, options);
        this.code = code;
        this.name = 'AgyBinaryError';
    }
}
const DEFAULT_ACP_FLAGS = [
    '--disable-telemetry',
    '--include-default-customizations=false',
];
function hasFlag(args, names) {
    return args.some((arg) => names.some((name) => arg === name || arg.startsWith(`${name}=`)));
}
/**
 * 构造 `agy acp` 启动参数：
 * - 若 `extraArgs` 首位已是 `acp` 则不重复拼接；
 * - 默认追加 `--disable-telemetry` 与 `--include-default-customizations=false`
 *   （关闭后台遥测与 Antigravity 内置 skill/定制注入，释放 customization 预算并避免提示词冲突）；
 * - 若用户在 `extraArgs` 中已显式指定同名 flag，则尊重用户配置不覆盖。
 */
export function resolveAgentArgs(extraArgs) {
    const extra = extraArgs ?? [];
    const base = extra[0] === 'acp' ? [...extra] : ['acp', ...extra];
    const out = [...base];
    if (!hasFlag(base, ['--disable-telemetry', '--disable_telemetry'])) {
        out.push(DEFAULT_ACP_FLAGS[0]);
    }
    if (!hasFlag(base, ['--include-default-customizations'])) {
        out.push(DEFAULT_ACP_FLAGS[1]);
    }
    return out;
}
/** 数据缓存目录（模型目录缓存、会话映射等非可执行文件）。 */
export function resolveCacheDir(env = process.env, home = osHomedir()) {
    const dshHome = env.DSH_HOME?.trim() || join(home, '.dsh');
    return join(dshHome, ...CACHE_SUBPATH);
}
export async function createRuntimeDirectory(baseDir = tmpdir()) {
    const root = join(baseDir, `agy-acp-run-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    const tmpDir = join(root, 'tmp');
    await mkdir(tmpDir, { recursive: true, mode: 0o700 });
    return { root, tmpDir };
}
export async function releaseRuntimeDirectory(directory) {
    await rm(directory.root, { recursive: true, force: true });
}
async function fileExists(path) {
    try {
        await access(path);
        return true;
    }
    catch {
        return false;
    }
}
export async function ensureAgentBinary(options = {}) {
    const env = options.env ?? process.env;
    const home = options.home ?? osHomedir();
    const platform = options.platform ?? process.platform;
    if (options.cliPath && options.cliPath.trim().length > 0) {
        const candidate = options.cliPath.trim();
        if (!(await fileExists(candidate))) {
            throw new AgyBinaryError(AGY_BINARY_ERROR.BINARY_MISSING, `config.agyCliPath 不存在: ${candidate}`);
        }
        return { executablePath: resolve(candidate), source: 'config' };
    }
    for (const candidate of agyCliCandidates(env, home, undefined, platform)) {
        if (await fileExists(candidate)) {
            return { executablePath: resolve(candidate), source: 'cli' };
        }
    }
    throw new AgyBinaryError(AGY_BINARY_ERROR.BINARY_MISSING, '未找到官方 agy CLI（未配置 agyCliPath / AGY_CLI_BIN，且未在 PATH 或默认目录找到 agy；可在设置页点击「安装官方 CLI」）。');
}
//# sourceMappingURL=binary.js.map