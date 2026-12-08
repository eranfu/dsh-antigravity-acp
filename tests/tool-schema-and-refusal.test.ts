/** 账号拒绝分类、权限与运行时契约。 */
import { describe, expect, it } from 'vitest'
import {
  classifyAgyAccountRefusal,
  cleanAgyConversationIds,
  extractVerificationUrl,
  fetchAgyUsage,
  maintainAgyConversations,
  parseAgyConversationsList,
} from '../src/runtime/agy-cli.js'
import { extractAntigravityTierName } from '../src/session/adapter.js'
import { extractAutoReviewMeta } from '../src/session/permission.js'
import { buildToolResultContent } from '../src/session/transcript.js'
import { PromptTurn, describeUpstreamErrorNotice, isModelNotFoundErrorText } from '../src/session/turn-runner.js'

describe('agy verification URL unescaping & refusal classification', () => {
  const validUrl = 'https://accounts.google.com/v3/signin/continue?continue=https%3A%2F%2Fdevelopers.google.com%2Fgemini-code-assist%2Fauth%2Fauth_success_gemini&flowName=GlifWebSignIn'

  it('unescapes \\u0026 and &amp; before whitelist validation and rejects non-whitelisted URLs', () => {
    const jsonEscaped = `VALIDATION_REQUIRED: please verify your account: https://accounts.google.com/v3/signin/continue?hl=en\\u0026continue=https%3A%2F%2Fdevelopers.google.com%2Fgemini-code-assist%2Fauth%2Fauth_success_gemini\\u0026flow=1`
    const extracted = extractVerificationUrl(jsonEscaped)
    expect(extracted).toContain('continue=https%3A%2F%2Fdevelopers.google.com%2Fgemini-code-assist%2Fauth%2Fauth_success_gemini')
    expect(extracted).toContain('hl=en&continue=')

    const htmlEscaped = `Please verify your account in your browser to continue: https://accounts.google.com/v3/signin/continue?hl=en&amp;continue=https%3A%2F%2Fdevelopers.google.com%2Fgemini-code-assist%2Fauth%2Fauth_success_gemini`
    expect(extractVerificationUrl(htmlEscaped)).toContain('hl=en&continue=')

    const evilUrl = `VALIDATION_REQUIRED: https://accounts.google.com/v3/signin/continue?continue=https%3A%2F%2Fevil.example.com%2Fphish`
    expect(extractVerificationUrl(evilUrl)).toBeUndefined()
  })

  it('classifies verification-required (with/without link), license 403 #3501, and disabled accounts', async () => {
    expect(classifyAgyAccountRefusal(`Please verify your account in your browser to continue:\n${validUrl}`)).toMatchObject({
      kind: 'verification-required',
      code: 'verification-required',
      verificationUrl: validUrl,
    })

    expect(classifyAgyAccountRefusal('Verification required. Please complete verification in your browser to continue.')).toMatchObject({
      kind: 'verification-required',
      code: 'verification-required',
    })

    expect(classifyAgyAccountRefusal('⚠ Verification Required')).toMatchObject({
      kind: 'verification-required',
      code: 'verification-required',
    })

    expect(classifyAgyAccountRefusal('Eligibility check failed: PERMISSION_DENIED (code 403): You do not have a valid license of this product (#3501).')).toMatchObject({
      kind: 'license-refused',
      code: 'request-failed',
    })

    expect(classifyAgyAccountRefusal('Your account has been disabled for a violation of Terms of Service.')).toMatchObject({
      kind: 'account-disabled',
      code: 'request-failed',
    })

    const usageRes = await fetchAgyUsage(async () => ({
      exitCode: 1,
      stdout: '',
      stderr: 'Eligibility check failed: PERMISSION_DENIED (code 403): You do not have a valid license of this product (#3501).',
    }), '/usr/bin/agy')
    expect(usageRes.status).toBe('error')
    expect(usageRes.error?.message).toContain('403 #3501')
  })

  it('detects bare Verification Required and agent executor error banners in turn-runner when no tool call happened in the current step', () => {
    expect(describeUpstreamErrorNotice('⚠ Verification Required', false)).toContain('Verification Required')
    expect(describeUpstreamErrorNotice('⚠ Verification Required', true)).toBeUndefined()

    const modelErr = '\n⚠ agent executor error: generating and executing: unknown model key MODEL_PLACEHOLDER_M532: model not found\n'
    expect(describeUpstreamErrorNotice(modelErr, false)).toContain('MODEL_PLACEHOLDER_M532')
    expect(describeUpstreamErrorNotice(modelErr, false)).toContain('模型目录缓存')
    expect(describeUpstreamErrorNotice(modelErr, true)).toBeUndefined()
    expect(isModelNotFoundErrorText(modelErr)).toBe(true)
    expect(isModelNotFoundErrorText('ACP 请求被拒绝 (session/set_config_option): Unknown model ID: gemini-4-neon')).toBe(true)

    expect(describeUpstreamErrorNotice('⚠ agent executor error: context deadline exceeded', false)).toContain('context deadline exceeded')
    // 含多行正常回复时不得误杀
    expect(describeUpstreamErrorNotice('⚠ agent executor error: foo\n这是正文解释', false)).toBeUndefined()
  })

  it('strictly refuses native read_file even after image tool results and returns raw image blocks without extra hint', async () => {
    const sid = 'sess-img-strict'
    const pending = new Set<string>(['call-img'])
    const turn = new PromptTurn(sid, {
      link: { prompt: () => new Promise(() => undefined), cancel: async () => undefined } as never,
      bridge: {
        hasPending: (id: string) => pending.has(id),
        deliverResults: async () => { pending.clear() },
      } as never,
      bridgeOwner: 'owner-img',
      promptTimeoutMs: 60_000,
      parkSettleMs: 5,
      onTerminate: () => undefined,
    })

    await turn.deliverToolResults([{
      callId: 'call-img',
      text: 'image returned',
      content: [{ type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' }],
      isError: false,
    }])

    expect(turn.handleRequestPermission({
      sessionId: sid,
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
      toolCall: {
        toolCallId: 'tc-native-read',
        name: 'read_file',
        kind: 'read',
        rawInput: { Path: `/tmp/.gemini/antigravity-cli/brain/${sid}/.system_generated/steps/1/media_0.png` },
      },
    })).toEqual({
      outcome: { outcome: 'selected', optionId: 'deny' },
    })
    turn.dispose()

    const pngBytes = new Uint8Array([137, 80, 78, 71])
    const ref = { attachmentId: 'att-1', mediaType: 'image/png' as const, bytes: pngBytes.byteLength, width: 1, height: 1 }
    const withImg = await buildToolResultContent(
      [{ type: 'image', attachment: ref } as never],
      {
        supported: true,
        readImage: async () => ({ ref, data: pngBytes }) as never,
      },
    )
    expect(withImg).toEqual([{ type: 'image', data: Buffer.from(pngBytes).toString('base64'), mimeType: 'image/png' }])
  })

  it('reports sanitized refused tool names in AGY_NATIVE_ACTIVITY_REFUSED across resume boundaries', async () => {
    const sid = 'sess-refuse-name'
    let resolvePrompt!: (value: { stopReason: 'end_turn' }) => void
    const promptPromise = new Promise<{ stopReason: 'end_turn' }>((resolve) => { resolvePrompt = resolve })
    const turn = new PromptTurn(sid, {
      link: { prompt: () => promptPromise, cancel: async () => undefined } as never,
      bridge: {
        hasScope: () => true,
        hasPending: () => false,
        deliverResults: async () => undefined,
      } as never,
      bridgeOwner: 'owner-refuse',
      promptTimeoutMs: 60_000,
      parkSettleMs: 5,
      onTerminate: () => undefined,
    })

    turn.startPrompt([{ type: 'text', text: 'hi' }])
    // 模拟上一步已因 MCP 工具挂起结束，随后在步间收到并行原生 read_file 与带路径脏名的权限请求
    turn.finishRound()
    while (await turn.nextChunk()) { /* drain step 1 */ }
    turn.handleRequestPermission({
      sessionId: sid,
      options: [{ optionId: 'deny', name: 'Deny', kind: 'reject_once' }],
      toolCall: { toolCallId: 'tc-1', name: 'read_file', kind: 'read', rawInput: { Path: 'C:/secret/a.txt' } },
    })
    turn.handleRequestPermission({
      sessionId: sid,
      options: [{ optionId: 'deny', name: 'Deny', kind: 'reject_once' }],
      toolCall: { toolCallId: 'tc-2', name: 'read C:/secret/a.txt', kind: 'read' },
    })

    turn.resume()
    resolvePrompt({ stopReason: 'end_turn' })
    const chunks = []
    for (;;) {
      const next = await turn.nextChunk()
      if (!next) break
      chunks.push(next)
    }
    const finish = chunks.find((c) => c.type === 'finish')
    expect(finish).toMatchObject({
      type: 'finish',
      reason: {
        kind: 'error',
        failure: {
          code: 'AGY_NATIVE_ACTIVITY_REFUSED',
        },
      },
    })
    const message = finish && finish.type === 'finish' && finish.reason.kind === 'error' ? finish.reason.failure.message : ''
    expect(message).toContain('2 次')
    expect(message).toContain('（read_file）')
    expect(message).not.toContain('secret')
  })

  it('fetchAgyUsage invokes `agy usage --json` directly without legacy fallback and classifies stdout sign-in errors', async () => {
    const calls: string[][] = []
    const okPayload = JSON.stringify({
      conversation_id: '',
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [{ name: 'Weekly Limit', remaining_fraction: 0.5 }],
            },
          ],
        },
      },
    })

    // 1. 直接走 `agy usage --json`
    const ok = await fetchAgyUsage(async ({ argv }) => {
      calls.push([...argv])
      return { exitCode: 0, stdout: okPayload, stderr: '' }
    }, '/usr/local/bin/agy')
    expect(ok.status).toBe('ok')
    expect(calls).toEqual([['/usr/local/bin/agy', 'usage', '--json']])

    // 2. 不再静默回退旧版 `--print /usage`：命令失败时直接透出错误
    const errCalls: string[][] = []
    const failed = await fetchAgyUsage(async ({ argv }) => {
      errCalls.push([...argv])
      return { exitCode: 2, stdout: '', stderr: 'unknown command "usage" for "agy"' }
    }, '/usr/local/bin/agy')
    expect(failed.status).toBe('error')
    expect(failed.error?.code).toBe('request-failed')
    expect(errCalls).toEqual([['/usr/local/bin/agy', 'usage', '--json']])

    // 3. `agy usage --json` 未登录在 stdout 打印 `Please sign in to view account usage.` 时准确判为 token-missing
    const unauthCalls: string[][] = []
    const unauth = await fetchAgyUsage(async ({ argv }) => {
      unauthCalls.push([...argv])
      return {
        exitCode: 1,
        stdout: 'Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.\n',
        stderr: '',
      }
    }, '/usr/local/bin/agy')
    expect(unauth.status).toBe('error')
    expect(unauth.error?.code).toBe('token-missing')
    expect(unauthCalls).toHaveLength(1)
  })

  it('parses agy conversations list, validates clean IDs, and runs compact/clean-old', async () => {
    expect(parseAgyConversationsList('No saved conversations found.\n')).toEqual({ count: 0, totalSize: '0 B' })
    expect(parseAgyConversationsList('Saved conversations: 1107 (total 1.06 GB)\nBackups: 12.5 MB\n')).toEqual({
      count: 1107,
      totalSize: '1.06 GB',
      backupsSize: '12.5 MB',
    })

    // 拒绝非法/选项注入 ID，仅执行白名单 ID
    const cleanCalls: string[][] = []
    expect(await cleanAgyConversationIds(async ({ argv }) => {
      cleanCalls.push([...argv])
      return { exitCode: 0, stdout: '', stderr: '' }
    }, '/usr/local/bin/agy', ['--all', 'bad id', 'da8701b1-d2ab-44e4-b26b-847f6d31a411'])).toBe(true)
    expect(cleanCalls).toEqual([['/usr/local/bin/agy', 'conversations', 'clean', '--yes', 'da8701b1-d2ab-44e4-b26b-847f6d31a411']])

    // maintainAgyConversations compact 会压缩并清理预压缩备份后刷新统计
    const maintCalls: string[][] = []
    const maint = await maintainAgyConversations(async ({ argv }) => {
      maintCalls.push([...argv])
      if (argv[2] === 'list') return { exitCode: 0, stdout: 'Saved conversations: 10 (total 20.0 MB)\n', stderr: '' }
      return { exitCode: 0, stdout: 'Compacted 3 conversation(s)\n', stderr: '' }
    }, '/usr/local/bin/agy', 'compact')
    expect(maint.summary).toEqual({ count: 10, totalSize: '20.0 MB' })
    expect(maintCalls).toEqual([
      ['/usr/local/bin/agy', 'conversations', 'compact', '--yes'],
      ['/usr/local/bin/agy', 'conversations', 'compact', '--delete-backups', '--yes'],
      ['/usr/local/bin/agy', 'conversations', 'list', '--limit', '1'],
    ])
  })

  it('extracts autoReview & tier metadata and recognizes Vertex 404 & HTTP 403 account/billing notices', () => {
    expect(extractAutoReviewMeta({
      antigravity: { autoReview: { decision: 'auto_approved', trigger: 'workspace_read', escalated: false } },
    })).toEqual({ decision: 'auto_approved', trigger: 'workspace_read', escalated: false })
    expect(extractAntigravityTierName({
      antigravity: { tier: { name: 'Google AI Pro', id: 'g1-pro-tier' } },
    })).toBe('Google AI Pro')
    expect(extractAntigravityTierName({ antigravity: { tier: { name: '   ' } } })).toBeUndefined()
    expect(extractAntigravityTierName(undefined)).toBeUndefined()

    expect(
      describeUpstreamErrorNotice('The requested model was not found, or your project does not have access to it.', false),
    ).toContain('模型不可用')
    expect(
      describeUpstreamErrorNotice('⚠ Your account has been suspended due to billing action. Appeal at https://example.com', false),
    ).toContain('HTTP 403')
  })
})
