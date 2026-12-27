/**
 * Antigravity ACP 设置卡片只保留模型与高级设置，账号由统一「模型账号」页管理。
 * 沿用 `dsh-provider-ui@1.5.0` 的嵌入式与侧栏布局和只读保护；本插件入口不注册这两个设置槽位。
 */

import { type DshConfigPageForm, Notice, SettingsPage, SettingsTabs, Stack, UiProvider, useUi } from 'dsh-provider-ui'
import React from 'react'
import { errorMessage } from '../../shared/guards.js'
import { useAntigravitySettings } from '../hooks.js'
import {
  buildProviderUiMessages,
  type ClientLocaleServiceLike,
  useClientLocaleTag,
  useClientTranslator,
} from '../i18n.js'
import type { AntigravityClientApi, ClientContextLike } from '../remote.js'
import { AdvancedTab } from './AdvancedTab.js'
import { ModelsTab } from './ModelsTab.js'

export function AntigravitySettingsCard({
  remote,
  form,
  api,
  locale,
}: {
  remote: ClientContextLike['remote']
  form?: DshConfigPageForm<Record<string, unknown>>
  api: AntigravityClientApi
  locale?: ClientLocaleServiceLike
}) {
  const t = useClientTranslator(locale)
  const localeTag = useClientLocaleTag(locale)
  const uiMessages = React.useMemo(() => buildProviderUiMessages(t), [t])
  const ui = useUi()
  // [dsh-bundle-antigravity-acp 2026-12-06 +08:00] 团队「模型账号」页接管 Antigravity 账号调度，
  // 本卡片仅保留 models 与 advanced 两分页，移除独立 account 分页。
  const [tab, setTab] = React.useState<'models' | 'advanced'>('models')
  const {
    models,
    noAccount,
    loadingModels,
    refreshingModels,
    writable,
    settingsLoaded,
    settings,
    modelsError,
    settingsError,
    clearModelsError,
    loadModels,
    toggleModel,
    batchToggleModels,
  } = useAntigravitySettings(remote, api, t, form)

  const readOnly = settingsLoaded && !writable
  const hiddenSaveError = settings.errorOf('hiddenModels') ? errorMessage(settings.errorOf('hiddenModels')) : null

  return (
    <UiProvider locale={localeTag} messages={uiMessages}>
      <SettingsPage
        className="antigravity-settings-card"
        variant={ui.embedded ? 'embedded' : 'section'}
        title={ui.embedded ? undefined : t('settings.pageTitle')}
      >
        <SettingsTabs
          value={tab}
          onChange={setTab}
          ariaLabel={t('settings.tablist')}
          tabs={[
            {
              id: 'models',
              label: t('settings.tab.models'),
              keepMounted: true,
              content: (
                <Stack gap="10px">
                  {settingsError ? <Notice kind="error">{settingsError}</Notice> : null}
                  {modelsError ? (
                    <Notice kind="error" dismissible onDismiss={clearModelsError}>
                      {modelsError}
                    </Notice>
                  ) : null}
                  {readOnly ? <Notice kind="busy">{t('settings.readonly')}</Notice> : null}
                  <ModelsTab
                    models={models}
                    hiddenModels={settings.value.hiddenModels}
                    disabled={!writable}
                    noAccount={noAccount}
                    loading={loadingModels}
                    refreshing={refreshingModels}
                    saveError={hiddenSaveError}
                    onRetrySave={() => {
                      void settings.retry('hiddenModels')
                    }}
                    onDismissSaveError={() => {
                      settings.clearError('hiddenModels')
                    }}
                    onToggle={toggleModel}
                    onBatchToggle={batchToggleModels}
                    onRefresh={() => {
                      void loadModels(true)
                    }}
                    t={t}
                  />
                </Stack>
              ),
            },
            {
              id: 'advanced',
              label: t('settings.tab.advanced'),
              keepMounted: true,
              content: (
                <Stack gap="12px">
                  {settingsError ? <Notice kind="error">{settingsError}</Notice> : null}
                  {readOnly ? <Notice kind="busy">{t('settings.readonly')}</Notice> : null}
                  <AdvancedTab settings={settings} disabled={!writable} api={api} active={tab === 'advanced'} t={t} />
                </Stack>
              ),
            },
          ]}
        />
      </SettingsPage>
    </UiProvider>
  )
}
