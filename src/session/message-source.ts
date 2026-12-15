import type { RequestMessage } from '@deepseek-ai/dsh-llm'

// [dsh-bundle-antigravity-acp 2026-12-14 -06:00] 现象：`/goal`、自动恢复与协作建房触发的回合在直接请求判定中被漏判。
// 证据与触发条件：核对 DSH `0.2.2-rc.5` 全部 `createUserMessage` 生产方与团队协作入口（`dsh-goal-round-driver`、
// `session-auto-resume`、`remote-hub-local-accept`、`human`）。为什么需要/选择：对齐 `isUserTaskInput` 的直接触发集合，
// 宿主被动上下文通知仍排除在外。验证：临时回归套件覆盖全部任务触发来源与宿主通知边界。
const DIRECT_REQUEST_SOURCE_KINDS = new Set([
  'user',
  'human',
  'goal',
  'schedule',
  'im',
  'webhook',
  'retry',
  'session-auto-resume',
  'remote-hub-local-accept',
])

const NON_DIRECT_REQUEST_FORMS = new Set([
  'instructions',
  'catalog',
  'snapshot',
  'notice',
  'recall',
  'context',
])

/** 真实请求（含 `/goal` 自动续轮、自动恢复、协作建房与定时/IM/Webhook 请求）开启新轮次；宿主上下文通知不改变当前请求归属。 */
export function isDirectUserRequest(message: RequestMessage): boolean {
  if (message.role !== 'user') return false
  const source = (message as { readonly source?: { readonly kind?: unknown; readonly form?: unknown } }).source
  if (source === undefined) return true
  if (typeof source.form === 'string' && NON_DIRECT_REQUEST_FORMS.has(source.form)) return false
  return typeof source.kind === 'string' && DIRECT_REQUEST_SOURCE_KINDS.has(source.kind)
}
