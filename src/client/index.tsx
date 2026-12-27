/**
 * Web Client 插件入口（经 rolldown 打包成单文件 `dist/client.js`）。
 *
 * 不导入 Node 原生模块，不注册 `settings.section` / `plugins.bundle.config` 或依赖 `remote.settings`。
 * - 通过 `dsh-provider-ui@1.5.0` 注册输入框额度药丸和模型菜单选项及子面板，
 *   可选对接 DSH 0.4.0 `pluginNavigation` 与 `pluginChanges`（bundle 重载期间暂停轮询）；
 * - `remote:antigravity` / `remote.antigravity` 不写进 `inject`，采用共享 `startConflictRetry` 挂载并启动 `watchEvents` 实时流。
 */
import {
  type Disposer,
  type DshClientContext,
  type DshComposerSlotProps,
  type DshModelMenuOptionsSlotProps,
  type DshModelMenuPaneSlotProps,
  type DshPluginChangesService,
  type DshPluginNavigationService,
  type DshSlotRegistry,
  registerComposerQuotaSlot,
  registerModelMenuOptionSlot,
  registerModelMenuPaneSlot,
} from 'dsh-provider-ui'
import React from 'react'
import { startConflictRetry } from '../shared/retry.js'
import { PACKAGE_NAME } from '../shared/rpc-contract.js'
import { useBundleChanging } from './hooks.js'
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
  on?(event: string, listener: (...args: unknown[]) => void): () => void
  effect(fn: () => (() => void | Promise<void>) | void, label?: string): void
  inject(deps: string[], fn: (scope: ClientCordisContext) => Disposer): { dispose: Disposer }
  inject(deps: string[], fn: (scope: ClientCordisContext) => void): { dispose: Disposer }
}

interface OptionalServiceStore<T> {
  getSnapshot(): T | undefined
  subscribe(listener: () => void): () => void
  bind(ctx: ClientCordisContext): () => void
}

function createOptionalServiceStore<T>(
  ctx: ClientCordisContext,
  serviceName: string,
  validate: (candidate: unknown) => T | undefined,
): OptionalServiceStore<T> {
  const listeners = new Set<() => void>()
  let current: T | undefined = validate(ctx.get?.(serviceName))

  const refresh = (): void => {
    const next = validate(ctx.get?.(serviceName))
    if (Object.is(next, current)) return
    current = next
    for (const listener of listeners) {
      try {
        listener()
      } catch {
        // 隔离单个订阅者异常
      }
    }
  }

  return {
    getSnapshot: () => current,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    bind(targetCtx) {
      const off =
        typeof targetCtx.on === 'function'
          ? targetCtx.on('internal/service', (name) => {
              if (name === serviceName) refresh()
            })
          : undefined
      refresh()
      return () => {
        off?.()
      }
    },
  }
}

function useOptionalService<T>(store: OptionalServiceStore<T>): T | undefined {
  return React.useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
}

const CLIENT_MOUNT_RETRY_MS = 100
const CLIENT_MOUNT_RETRY_LIMIT = 50

function ConnectedQuotaPill({
  store,
  api,
  remote,
  locale,
  pluginChangesStore,
  navigationStore,
}: {
  store?: ModelDirectoryStoreLike
  api: ReturnType<typeof createAntigravityClientApi>
  remote: ClientContextLike['remote']
  locale?: ClientLocaleServiceLike
  pluginChangesStore: OptionalServiceStore<DshPluginChangesService>
  navigationStore: OptionalServiceStore<DshPluginNavigationService>
}) {
  const pluginChanges = useOptionalService(pluginChangesStore)
  const navigation = useOptionalService(navigationStore)
  const paused = useBundleChanging(pluginChanges, PACKAGE_NAME)
  const onOpenSettings = React.useMemo(
    () =>
      navigation
        ? () => {
            navigation.openBundle(PACKAGE_NAME)
          }
        : undefined,
    [navigation],
  )
  return (
    <AgYQuotaPill
      store={store}
      api={api}
      remote={remote}
      locale={locale}
      paused={paused}
      onOpenSettings={onOpenSettings}
    />
  )
}

function ConnectedModelMenuPane({
  locked,
  reportFailure,
  api,
  locale,
  navigationStore,
}: Pick<DshModelMenuPaneSlotProps, 'locked' | 'reportFailure'> & {
  api: ReturnType<typeof createAntigravityClientApi>
  locale?: ClientLocaleServiceLike
  navigationStore: OptionalServiceStore<DshPluginNavigationService>
}) {
  const navigation = useOptionalService(navigationStore)
  const onOpenSettings = React.useMemo(
    () =>
      navigation
        ? () => {
            navigation.openBundle(PACKAGE_NAME)
          }
        : undefined,
    [navigation],
  )
  return (
    <AgYModelMenuPane
      locked={locked}
      reportFailure={reportFailure}
      api={api}
      locale={locale}
      onOpenSettings={onOpenSettings}
    />
  )
}

const clientPlugin = {
  name: PACKAGE_NAME,
  // 仅声明顶层稳定服务键；`remote:settings` / `remote.settings` 由 `createSettingsRemoteFacade`
  // 经 `ctx.get()` 动态解析，`pluginNavigation` / `pluginChanges` 经 Cordis `internal/service` 响应式跟踪，同时兼容 DSH 0.3.x 与 0.4.x。
  inject: ['slots', 'remote', 'theme', 'uiResponsive'],
  apply(ctx: ClientCordisContext): void {
    const getLocale = (): ClientLocaleServiceLike | undefined =>
      ctx.get?.('locale') as ClientLocaleServiceLike | undefined
    const navigationStore = createOptionalServiceStore<DshPluginNavigationService>(ctx, 'pluginNavigation', (raw) => {
      const candidate = raw as Partial<DshPluginNavigationService> | undefined
      return candidate && typeof candidate.openBundle === 'function'
        ? (candidate as DshPluginNavigationService)
        : undefined
    })
    const pluginChangesStore = createOptionalServiceStore<DshPluginChangesService>(ctx, 'pluginChanges', (raw) => {
      const candidate = raw as Partial<DshPluginChangesService> | undefined
      return candidate && typeof candidate.bundle === 'function' ? (candidate as DshPluginChangesService) : undefined
    })

    ctx.effect(() => registerClientLocales(getLocale()), 'antigravity-acp: locales')
    ctx.effect(() => navigationStore.bind(ctx), 'antigravity-acp: watch pluginNavigation')
    ctx.effect(() => pluginChangesStore.bind(ctx), 'antigravity-acp: watch pluginChanges')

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

    // [dsh-bundle-antigravity-acp 2026-12-20 -06:00] 上游的 registerProviderSettings 会重新注册
    // settings.section 和 plugins.bundle.config；6df6cc7 移除了这两个重复入口，避免绕回旧手动授权。
    // 此处保留独立的额度药丸、模型菜单与 remote 事件流；设置页仍由宿主 auto: false 抑制，不依赖 remote.settings。

    ctx.inject(['slots', 'modelDirectories'], (scope) => {
      const renderQuotaPill = (props: DshComposerSlotProps) => {
        const sessionId = props.sessionId
        const store = sessionId ? scope.modelDirectories?.directoryFor(sessionId)?.store : undefined
        return (
          <ConnectedQuotaPill
            store={store}
            api={api}
            remote={settingsRemote}
            locale={getLocale()}
            pluginChangesStore={pluginChangesStore}
            navigationStore={navigationStore}
          />
        )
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
        <ConnectedModelMenuPane
          locked={props.locked}
          reportFailure={props.reportFailure}
          api={api}
          locale={getLocale()}
          navigationStore={navigationStore}
        />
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
