/**
 * 官方 `agy` CLI 定位、启动参数构造与临时运行目录管理。
 *
 * 解析顺序：`config.agyCliPath` → 环境变量 `AGY_CLI_BIN` → `PATH` → 平台默认安装目录。
 * 不执行自动下载，找不到直接报 `AGY_BINARY_MISSING`。
 */
import { access, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir as osHomedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { agyCliCandidates } from './agy-cli.js'

/**
 * [antigravity-acp team 2026-12-08 -06:00]
 * 现象：模型在默认 agent 下偶发与 MCP 工具并行调用原生 `read_file`；工作区外被 ACP `reject_once`
 * 拒绝后，`agy 1.5.26` 直接以空 `end_turn` 结束 `session/prompt`，导致整个 DSH 回合报
 * `AGY_NATIVE_ACTIVITY_REFUSED` 失败；工作区内 `read_file` 更会在不经 `request_permission`
 * 的情况下直接由原生工具执行。
 * 证据：DSH 会话 `sb-580ede98` seq 2944/2946、Antigravity `transcript_full.jsonl` steps 51–53、
 * `agy 1.5.26` 日志 `session_handlers.go:589: Session asked to disable built-in tools; not supported
 * by the default agent yet, keeping them`，以及 `agy 1.5.26` 真机探针（见 `docs/claims.md` #51）。
 * 选择：使用官方支持的自定义 agent（`excludeDefaultComponents: true` + `--agent`）将 17 个内置
 * 文件/终端/搜索/子代理工具移出模型工具声明，同时保持 `antigravity/alwaysLoad` 的 `dsh-tools`
 * MCP 入口、`systemPrompt.append`、`configOptions` 与新老会话 `session/resume` 完整可用；
 * 若用户已在 `extraArgs` 显式传 `--agent` 或写文件失败则保留原行为不中断启动。
 * 验证：Windows x64 真机 `agy 1.5.26` A/B、MCP 调用与跨进程恢复实测通过，离线单测覆盖参数与落盘；
 * macOS 未在本机实跑（仅用标准 Node 路径与 `--gemini-dir` 约定），历史会话 resume 按 `agy` 行为
 * 继续沿用旧 agent 并仍由 `permission.ts` 硬拒绝拦截。
 */
export const BRIDGE_AGENT_NAME = 'dsh-antigravity-acp-bridge'

export const BRIDGE_AGENT_DEFINITION = [
  '---',
  `name: ${BRIDGE_AGENT_NAME}`,
  'description: Bridge agent for DeepSeek Harness using only the session MCP bridge tools',
  'excludeDefaultComponents: true',
  '---',
  'Use only the session\'s `dsh-tools` MCP bridge tools (`dsh_discover_tools` and `dsh_call_tool`). Do not call built-in resource or task tools.',
  '',
].join('\n')

export const CACHE_SUBPATH = ['cache', 'antigravity-acp'] as const

export const AGY_BINARY_ERROR = {
  BINARY_MISSING: 'AGY_BINARY_MISSING',
  LOW_INTEGRITY: 'AGY_BINARY_LOW_INTEGRITY',
} as const

export class AgyBinaryError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options)
    this.name = 'AgyBinaryError'
  }
}

const DEFAULT_ACP_FLAGS = [
  '--disable-telemetry',
  '--include-default-customizations=false',
] as const

function hasFlag(args: readonly string[], names: readonly string[]): boolean {
  return args.some((arg) => names.some((name) => arg === name || arg.startsWith(`${name}=`)))
}

export function hasAgentFlag(args?: readonly string[]): boolean {
  return hasFlag(args ?? [], ['--agent'])
}

function readFlagValue(args: readonly string[], names: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? ''
    for (const name of names) {
      if (arg === name) {
        const next = args[i + 1]
        if (next && !next.startsWith('-')) return next
      } else if (arg.startsWith(`${name}=`)) {
        const value = arg.slice(name.length + 1)
        if (value.length > 0) return value
      }
    }
  }
  return undefined
}

/**
 * 解析当前 `agy acp` 进程读取 `config/agents/<name>.md` 所对应的 `.gemini` 根目录。
 * 隔离账号固定落在 `<accountDir>/.gemini`，系统账号尊重显式 `--gemini-dir` 否则取 `<home>/.gemini`。
 */
export function resolveGeminiDirForAgent(
  accountDir: string | undefined,
  extraArgs?: readonly string[],
  home: string = osHomedir(),
): string {
  if (accountDir) return join(accountDir, '.gemini')
  const explicit = readFlagValue(extraArgs ?? [], ['--gemini-dir', '--gemini_dir'])
  if (explicit) return isAbsolute(explicit) ? explicit : join(home, explicit)
  return join(home, '.gemini')
}

/**
 * 幂等写入 `<geminiDir>/config/agents/dsh-antigravity-acp-bridge.md`（内容一致时跳过写盘）。
 * 并发启动使用同目录临时文件 + rename，避免半截文件被 `agy` 读到。
 */
export async function ensureBridgeAgentDefinition(geminiDir: string): Promise<string> {
  const target = join(geminiDir, 'config', 'agents', `${BRIDGE_AGENT_NAME}.md`)
  try {
    const existing = await readFile(target, 'utf8')
    if (existing === BRIDGE_AGENT_DEFINITION) return target
  } catch {
    // 尚不存在或不可读时继续尝试写入
  }
  await mkdir(dirname(target), { recursive: true, mode: 0o700 })
  const temp = `${target}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  try {
    await writeFile(temp, BRIDGE_AGENT_DEFINITION, { encoding: 'utf8', mode: 0o600 })
    await rename(temp, target)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined)
    throw error
  }
  return target
}

/**
 * 构造 `agy acp` 启动参数：
 * - 若 `extraArgs` 首位已是 `acp` 则不重复拼接；
 * - 默认追加 `--disable-telemetry` 与 `--include-default-customizations=false`
 *   （关闭后台遥测与 Antigravity 内置 skill/定制注入，释放 customization 预算并避免提示词冲突）；
 * - 传入 `bridgeAgent` 且用户未在 `extraArgs` 中显式指定 `--agent` 时，追加 `--agent <bridgeAgent>`；
 * - 若用户在 `extraArgs` 中已显式指定同名 flag，则尊重用户配置不覆盖。
 */
export function resolveAgentArgs(extraArgs?: readonly string[], bridgeAgent?: string): string[] {
  const extra = extraArgs ?? []
  const base = extra[0] === 'acp' ? [...extra] : ['acp', ...extra]
  const out = [...base]
  if (!hasFlag(base, ['--disable-telemetry', '--disable_telemetry'])) {
    out.push(DEFAULT_ACP_FLAGS[0])
  }
  if (!hasFlag(base, ['--include-default-customizations'])) {
    out.push(DEFAULT_ACP_FLAGS[1])
  }
  if (bridgeAgent && !hasAgentFlag(base)) {
    out.push('--agent', bridgeAgent)
  }
  return out
}

/** 数据缓存目录（模型目录缓存、会话映射等非可执行文件）。 */
export function resolveCacheDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = osHomedir(),
): string {
  const dshHome = env.DSH_HOME?.trim() || join(home, '.dsh')
  return join(dshHome, ...CACHE_SUBPATH)
}

export interface RuntimeDirectory {
  root: string
  tmpDir: string
}

export async function createRuntimeDirectory(baseDir = tmpdir()): Promise<RuntimeDirectory> {
  const root = join(baseDir, `agy-acp-run-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  const tmpDir = join(root, 'tmp')
  await mkdir(tmpDir, { recursive: true, mode: 0o700 })
  return { root, tmpDir }
}

export async function releaseRuntimeDirectory(directory: RuntimeDirectory): Promise<void> {
  await rm(directory.root, { recursive: true, force: true })
}

export interface AgentBinaryResolution {
  executablePath: string
  source: 'config' | 'cli'
}

export interface AgentBinaryOptions {
  cliPath?: string
  env?: Readonly<Record<string, string | undefined>>
  home?: string
  platform?: NodeJS.Platform
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

export async function ensureAgentBinary(options: AgentBinaryOptions = {}): Promise<AgentBinaryResolution> {
  const env = options.env ?? process.env
  const home = options.home ?? osHomedir()
  const platform = options.platform ?? process.platform

  if (options.cliPath && options.cliPath.trim().length > 0) {
    const candidate = options.cliPath.trim()
    if (!(await fileExists(candidate))) {
      throw new AgyBinaryError(AGY_BINARY_ERROR.BINARY_MISSING, `config.agyCliPath 不存在: ${candidate}`)
    }
    return { executablePath: resolve(candidate), source: 'config' }
  }

  for (const candidate of agyCliCandidates(env, home, undefined, platform)) {
    if (await fileExists(candidate)) {
      return { executablePath: resolve(candidate), source: 'cli' }
    }
  }

  throw new AgyBinaryError(
    AGY_BINARY_ERROR.BINARY_MISSING,
    '未找到官方 agy CLI（未配置 agyCliPath / AGY_CLI_BIN，且未在 PATH 或默认目录找到 agy；可在设置页点击「安装官方 CLI」）。',
  )
}
