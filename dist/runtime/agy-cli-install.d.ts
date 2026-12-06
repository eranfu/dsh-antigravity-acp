/**
 * 官方 Antigravity CLI（`agy`）的一键安装。
 *
 * 为什么由插件自己实现，而不是执行官方那条
 * `curl -fsSL https://antigravity.google/cli/install.sh | bash`：
 *
 * 1. **不执行远端脚本**。`curl | bash` 把网络的返回直接交给 shell，等于让远端
 *    决定本机执行什么；插件里出现这种调用之后，任何上游跳转或镜像劫持都能直接
 *    变成代码执行。这里只复制该脚本的**行为**：查 manifest、下载、校验、落盘。
 * 2. **校验是硬性的**。官方 manifest 带 `sha512`，脚本也是先校验再安装；这里
 *    保持同样顺序，且校验失败一律不落盘。
 * 3. **可以只装到用户目录**。安装目标是 `~/.local/bin/agy`（与官方脚本默认一致），
 *    不需要 root，也不碰 DSH home（后者在 Windows 上带低完整性标签）。
 *
 * 与官方脚本的差异（刻意为之）：
 * - 不跑 `agy install` 那一步（它改 shell rc 文件），插件只保证二进制可用；
 * - 解包只取单个可执行文件，不展开整个归档；
 * - 下载限制在 {@link AGY_CLI_DOWNLOAD_HOSTS} 白名单内，且拒绝重定向。
 */
/** 官方 release manifest 的服务端点（与官方 install.sh 的 DOWNLOAD_BASE_URL 一致）。 */
export declare const AGY_CLI_MANIFEST_BASE = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app";
/**
 * 允许下载的域名。
 *
 * manifest 服务给出真实下载地址，落在 Google 的公共存储桶上；两处都必须显式列出，
 * 否则一次被篡改的 manifest 就能把下载引到任意主机。
 */
export declare const AGY_CLI_DOWNLOAD_HOSTS: ReadonlySet<string>;
export declare const AGY_CLI_INSTALL_ERROR: {
    readonly UNSUPPORTED_PLATFORM: "AGY_CLI_UNSUPPORTED_PLATFORM";
    readonly MANIFEST_UNAVAILABLE: "AGY_CLI_MANIFEST_UNAVAILABLE";
    readonly MANIFEST_INVALID: "AGY_CLI_MANIFEST_INVALID";
    readonly DOWNLOAD_REJECTED: "AGY_CLI_DOWNLOAD_REJECTED";
    readonly DOWNLOAD_FAILED: "AGY_CLI_DOWNLOAD_FAILED";
    readonly CHECKSUM_MISMATCH: "AGY_CLI_CHECKSUM_MISMATCH";
    readonly EXTRACT_FAILED: "AGY_CLI_EXTRACT_FAILED";
    readonly INSTALL_FAILED: "AGY_CLI_INSTALL_FAILED";
};
export declare class AgyCliInstallError extends Error {
    readonly code: string;
    constructor(code: string, message: string, options?: {
        cause?: unknown;
    });
}
export interface AgyCliManifest {
    version: string;
    url: string;
    sha512: string;
}
export interface AgyCliTarget {
    /** manifest 里的 platform 段名，例如 `linux_amd64`、`darwin_arm64`、`linux_amd64_musl`。 */
    platform: string;
    /** 安装后的文件名。 */
    executable: string;
}
/**
 * 按 OS / 架构 / libc 决定要下载哪个平台包。
 *
 * 规则逐条对齐官方 install.sh：Termux（`uname -o` 为 Android）用 Bionic 包，
 * musl 系统用 `_musl` 变体，其余用 glibc 包。
 *
 * @param input - 平台事实（默认取本进程）。
 * @returns 目标平台段名与可执行文件名。
 * @throws AgyCliInstallError 平台不受支持时。
 */
export declare function resolveAgyCliTarget(input?: {
    platform?: NodeJS.Platform;
    arch?: string;
    isMusl?: boolean;
    isAndroid?: boolean;
}): AgyCliTarget;
/** 只接受 https 且主机在白名单内的地址。 */
export declare function assertAgyCliUrl(raw: string): URL;
/** 解析 manifest；字段缺失或类型不对一律拒绝，不猜默认值。 */
export declare function parseAgyCliManifest(payload: unknown): AgyCliManifest;
/** 安装结果；`installed: false` 表示已存在、本次未改动。 */
export interface AgyCliInstallResult {
    installed: boolean;
    path: string;
    version: string;
}
export interface AgyCliInstallOptions {
    /** 安装目录；默认 `$HOME/.local/bin`，与官方脚本一致。 */
    targetDir: string;
    /** manifest 抓取；注入便于测试与代理复用。 */
    fetchImpl: typeof fetch;
    /** 平台事实覆盖（测试用）。 */
    target?: AgyCliTarget;
    signal?: AbortSignal;
    /** 进度回调：`stage` 是给用户看的短句。 */
    onStage?: (stage: string) => void;
    /** 已存在的二进制探测（默认读文件存在性）。 */
    exists?: (path: string) => Promise<boolean>;
}
/**
 * 从 `.tar.gz` 里取出唯一需要的可执行文件。
 *
 * 只支持 ustar 的普通文件条目（官方包就是这种），遇到 PAX/GNU 扩展头直接跳过
 * 并按名字匹配；不整包解压，避免压缩炸弹与无关文件落盘。
 *
 * @param archive - 已解压的 tar 字节。
 * @param candidates - 可接受的条目文件名（basename 匹配）。
 * @returns 命中的文件内容。
 * @throws AgyCliInstallError 找不到目标条目时。
 */
export declare function extractExecutableFromTar(archive: Uint8Array, candidates: readonly string[]): Buffer;
/**
 * 安装官方 CLI 到 `targetDir`，返回最终路径。
 *
 * 流程与官方脚本一致：manifest → 下载 → SHA512 校验 → 解包 → 原子替换。
 * 校验在落盘**之前**完成；已存在且版本相同时直接返回，不重复下载。
 *
 * @param options - 目标目录、fetch 实现与平台覆盖。
 * @returns 安装结果。
 */
export declare function installAgyCli(options: AgyCliInstallOptions): Promise<AgyCliInstallResult>;
