/**
 * Web Client 插件入口（经 rolldown 打包成单文件 `dist/client.js`）。
 *
 * 硬契约：
 * - 不得导入任何 Node 原生模块（`tsconfig.client.json` 编译期锁定）；
 * - 不注册 `settings.section` / `plugins.bundle.config` 设置标签页，亦不声明未使用的 `remote.settings` 依赖；
 * - 适配 `dsh-provider-ui@1.1.2` `registerComposerQuotaSlot` 与共享 `startConflictRetry` 挂载 `remote.antigravity`。
 */
import {
  type Disposer,
  type DshClientContext,
  type DshComposerSlotProps,
  type DshSlotRegistry,
  registerComposerQuotaSlot,
} from 'dsh-provider-ui'
import { startConflictRetry } from '../shared/retry.js'
import { PACKAGE_NAME } from '../shared/rpc-contract.js'
import { type ClientLocaleServiceLike, registerClientLocales, resolveProviderUiMessages } from './i18n.js'
import { AgYQuotaPill, type ModelDirectoryStoreLike } from './quota-view.js'
import { type ClientContextLike, createAntigravityClientApi, mountAntigravityRemote } from './remote.js'

interface ClientCordisContext extends ClientContextLike, DshClientContext {
  slots: DshSlotRegistry
  modelDirectories?: { directoryFor(sessionId: string): { store: ModelDirectoryStoreLike } }
  effect(fn: () => (() => void | Promise<void>) | void, label?: string): void
  inject(deps: string[], fn: (scope: ClientCordisContext) => Disposer): { dispose: Disposer }
  inject(deps: string[], fn: (scope: ClientCordisContext) => void): { dispose: Disposer }
}

const CLIENT_MOUNT_RETRY_MS = 100
const CLIENT_MOUNT_RETRY_LIMIT = 50

const clientPlugin = {
  name: PACKAGE_NAME,
  inject: ['slots', 'remote', 'theme', 'uiResponsive'],
  apply(ctx: ClientCordisContext): void {
    const getLocale = (): ClientLocaleServiceLike | undefined =>
      ctx.get?.('locale') as ClientLocaleServiceLike | undefined

    ctx.effect(() => registerClientLocales(getLocale()), 'antigravity-acp: locales')

    const api = createAntigravityClientApi(ctx)

    ctx.effect(
      () =>
        startConflictRetry({
          intervalMs: CLIENT_MOUNT_RETRY_MS,
          maxAttempts: CLIENT_MOUNT_RETRY_LIMIT,
          attempt: () => mountAntigravityRemote(ctx),
          release: (unmount) => unmount(),
          onFatal: (error) => {
            console.error(`[${PACKAGE_NAME}] remote 客户端挂载失败:`, error)
          },
        }),
      'antigravity-acp: mount remote',
    )

    ctx.effect(() => api.startEventStream(), 'antigravity-acp: watch host events')

    // [dsh-bundle-antigravity-acp 2026-12-07 -06:00] 不向 settings.section / plugins.bundle.config 注册独立设置标签页。
    // 现象与理由：团队账号登录、多账号路由与额度已由统一「模型账号」页（@local/dsh-codex-accounts）接管，
    // 保留独立设置页入口会误导进入旧手动授权路径；此处省略 registerProviderSettings 及未使用的 remote.settings 注入，
    // 保留 remote.antigravity 挂载、实时事件流与输入框右侧额度药丸（AgYQuotaPill）。

    ctx.inject(['slots', 'modelDirectories'], (scope) => {
      const renderQuotaPill = (props: DshComposerSlotProps) => {
        const sessionId = props.sessionId
        const store = sessionId ? scope.modelDirectories?.directoryFor(sessionId)?.store : undefined
        return <AgYQuotaPill store={store} api={api} remote={ctx.remote} locale={getLocale()} />
      }
      renderQuotaPill.displayName = 'AntigravityBoundQuotaPill'

      scope.effect(
        () =>
          registerComposerQuotaSlot(
            scope,
            {
              id: 'antigravity-quota',
              order: 1002,
              messages: () => resolveProviderUiMessages(getLocale()),
            },
            renderQuotaPill,
          ),
        'antigravity-acp: composer quota slot',
      )
    })
  },
}

export default clientPlugin
