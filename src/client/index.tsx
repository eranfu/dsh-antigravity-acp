/**
 * Web Client 插件入口（经 rolldown 打包成单文件 `dist/client.js`）。
 *
 * 硬契约：
 * - 不得导入任何 Node 原生模块（`tsconfig.client.json` 编译期锁定）；
 * - 不注册 `settings.section` 设置标签页，亦不声明未使用的 `remote.settings` 依赖；
 * - `remote.antigravity` 绝不写进 `inject`（贡献型 remote 须在 `$mount` 后按需查询）。
 */
import {
  registerComposerQuotaSlot,
  setPortalRequire,
} from 'dsh-provider-ui'
import type { SlotsServiceLike } from 'dsh-provider-ui'
import { PACKAGE_NAME } from '../shared/rpc-contract.js'
import { registerClientLocales } from './i18n.js'
import type { ClientLocaleServiceLike } from './i18n.js'
import { AgYQuotaPill } from './quota-view.js'
import type { ModelDirectoryStoreLike } from './quota-view.js'
import { createAntigravityClientApi, mountAntigravityRemote } from './remote.js'
import type { ClientContextLike } from './remote.js'

interface ClientCordisContext extends ClientContextLike {
  slots: SlotsServiceLike
  modelDirectories?: { directoryFor(sessionId: string): { store: ModelDirectoryStoreLike } }
  effect(fn: () => (() => void | Promise<void>) | void, label?: string): void
  inject(deps: string[], fn: (scope: ClientCordisContext) => void): void
}

const CLIENT_MOUNT_RETRY_MS = 100
const CLIENT_MOUNT_RETRY_LIMIT = 50

function isAlreadyRegisteredError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /already registered/i.test(message)
}

const clientPlugin = {
  name: PACKAGE_NAME,
  inject: ['slots', 'remote'],
  __setOptionalRequire: setPortalRequire,
  apply(ctx: ClientCordisContext): void {
    const getLocale = (): ClientLocaleServiceLike | undefined =>
      ctx.get?.('locale') as ClientLocaleServiceLike | undefined

    ctx.effect(() => registerClientLocales(getLocale()), 'antigravity-acp: locales')

    ctx.effect(() => {
      let disposed = false
      let unmount: (() => void | Promise<void>) | undefined
      let timer: ReturnType<typeof setTimeout> | undefined
      let attempts = 0

      const tryMount = async (): Promise<void> => {
        if (disposed || unmount !== undefined) return
        try {
          const release = await mountAntigravityRemote(ctx)
          if (disposed) {
            await release()
            return
          }
          unmount = release
        } catch (error) {
          if (disposed) return
          if (isAlreadyRegisteredError(error) && attempts < CLIENT_MOUNT_RETRY_LIMIT) {
            attempts += 1
            timer = setTimeout(() => { void tryMount() }, CLIENT_MOUNT_RETRY_MS)
            return
          }
          console.error(`[${PACKAGE_NAME}] remote 客户端挂载失败:`, error)
        }
      }

      void tryMount()

      return () => {
        disposed = true
        if (timer !== undefined) clearTimeout(timer)
        const release = unmount
        unmount = undefined
        return release?.()
      }
    }, 'antigravity-acp: mount remote')

    const api = createAntigravityClientApi(ctx)

    // [dsh-bundle-antigravity-acp 2026-12-07 -06:00] 不再向 settings.section 注册独立的 Antigravity ACP 设置标签页。
    // 现象：DSH 设置页侧栏一直出现独立的「Antigravity ACP」一级标签页（由 registerProviderSettings 注册 settings.section 行产生）。
    // 证据与触发条件：@deepseek-ai/dsh-client-ui-settings 外壳按序渲染全部已注册的 settings.section 贡献；本客户端入口加载时无条件注册 id='antigravity-acp'，而宿主侧 src/index.ts 已调用 settings.configure({ auto: false }) 抑制自动 Schema 表单。
    // 为什么需要：账号登录、多账号路由与额度已由统一「模型账号」页按 agy-* provider 接管（有 agy-* provider 时本桥 listModels() 返回空列表），模型显隐也由统一模型偏好页管理；保留该设置卡片没有实际日常用途，反而占用设置导航标签位并容易误导进入手动复制 oauth-callback 授权码的旧入口。
    // 方案选择：仅在客户端入口移除 registerProviderSettings 调用与未再使用的 remote.settings 强依赖注入，保留宿主侧 settings.configure({ auto: false }) 以防宿主回退生成自动 Schema 设置页，同时保留 dist/client.js 入口、remote.antigravity 挂载、多语言字典与输入框右侧额度药丸（AgYQuotaPill）；不物理删除 src/client/settings/* 源文件以免上游合并产生删改冲突，rolldown 打包自动 tree-shake 未引用的设置页组件。
    // 验证与未验证风险：经 VM 加载真实构建产物 dist/client.js 验证 settings.section 零注册、remote.settings 未注入、antigravity-quota 与 remote.antigravity 正常挂载，且 typecheck 与 test:fast 通过；proxyUrl/agyCliPath 等高级项不再提供独立 GUI 卡片，需覆盖时通过 cordis.yml 或 settings 服务写入。

    ctx.inject(['slots', 'modelDirectories'], (scope) => {
      registerComposerQuotaSlot(
        scope,
        {
          id: 'antigravity-quota',
          order: 1002,
          inject: (sessionId: string) => ({
            store: scope.modelDirectories!.directoryFor(sessionId).store,
            api,
            remote: ctx.remote,
            locale: getLocale(),
          }),
        },
        AgYQuotaPill,
      )
    })
  },
}

export default clientPlugin
