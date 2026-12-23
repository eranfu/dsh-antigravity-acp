/**
 * Web Client 插件入口（经 rolldown 打包成单文件 `dist/client.js`）。
 *
 * 不导入 Node 原生模块，不注册 `settings.section` / `plugins.bundle.config` 或依赖 `remote.settings`。
 * - 通过 `dsh-provider-ui@1.2.3` 注册输入框额度药丸和模型菜单选项及子面板；
 * - `remote:antigravity` / `remote.antigravity` 不写进 `inject`，采用共享 `startConflictRetry` 挂载并启动 `watchEvents` 实时流。
 */
import {
  type Disposer,
  type DshClientContext,
  type DshComposerSlotProps,
  type DshModelMenuOptionsSlotProps,
  type DshModelMenuPaneSlotProps,
  type DshSlotRegistry,
  registerComposerQuotaSlot,
  registerModelMenuOptionSlot,
  registerModelMenuPaneSlot,
} from 'dsh-provider-ui'
import { startConflictRetry } from '../shared/retry.js'
import { PACKAGE_NAME } from '../shared/rpc-contract.js'
import { type ClientLocaleServiceLike, registerClientLocales, resolveProviderUiMessages } from './i18n.js'
import { AgYModelMenuOption, AgYModelMenuPane, MODEL_MENU_PANE_KEY } from './model-menu.js'
import { AgYQuotaPill, type ModelDirectoryStoreLike } from './quota-view.js'
import {
  type ClientContextLike,
  createAntigravityClientApi,
  createSettingsRemoteFacade,
  mountAntigravityRemote,
} from './remote.js'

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
    const settingsRemote = createSettingsRemoteFacade(ctx)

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

    // [dsh-bundle-antigravity-acp 2026-12-20 -06:00] 上游 2.4.6 的 registerProviderSettings 会重新注册
    // settings.section 和 plugins.bundle.config；6df6cc7 移除了这两个重复入口，避免绕回旧手动授权。
    // 此处保留独立的额度药丸、模型菜单与 remote 事件流；设置页仍由宿主 auto: false 抑制，不依赖 remote.settings。
    // 临时 Vitest 探针核对实际注册和挂载；不覆盖已安装客户端或实际账号登录、切换。

    ctx.inject(['slots', 'modelDirectories'], (scope) => {
      const renderQuotaPill = (props: DshComposerSlotProps) => {
        const sessionId = props.sessionId
        const store = sessionId ? scope.modelDirectories?.directoryFor(sessionId)?.store : undefined
        return <AgYQuotaPill store={store} api={api} remote={settingsRemote} locale={getLocale()} />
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

      const renderModelMenuOption = (props: DshModelMenuOptionsSlotProps) => {
        const sessionId = props.sessionId
        const store = sessionId ? scope.modelDirectories?.directoryFor(sessionId)?.store : undefined
        return <AgYModelMenuOption openPane={props.openPane} store={store} api={api} locale={getLocale()} />
      }
      renderModelMenuOption.displayName = 'AntigravityBoundModelMenuOption'

      scope.effect(
        () =>
          registerModelMenuOptionSlot(
            scope,
            {
              id: 'antigravity-account-quota',
              order: 100,
              messages: () => resolveProviderUiMessages(getLocale()),
            },
            renderModelMenuOption,
          ),
        'antigravity-acp: model menu option slot',
      )

      const renderModelMenuPane = (props: DshModelMenuPaneSlotProps) => (
        <AgYModelMenuPane locked={props.locked} reportFailure={props.reportFailure} api={api} locale={getLocale()} />
      )
      renderModelMenuPane.displayName = 'AntigravityBoundModelMenuPane'

      scope.effect(
        () =>
          registerModelMenuPaneSlot(
            scope,
            {
              key: MODEL_MENU_PANE_KEY,
              messages: () => resolveProviderUiMessages(getLocale()),
            },
            renderModelMenuPane,
          ),
        'antigravity-acp: model menu pane slot',
      )
    })
  },
}

export default clientPlugin
