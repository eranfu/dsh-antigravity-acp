/**
 * Antigravity ACP 设置页（模型 / 连接与高级 两分页；账号由团队「模型账号」页统一管理，
 * 适配 `dsh-provider-ui@1.1.2` `SettingsPage` + `SettingsTabs` + `DirtyBar`）。
 */

import { DirtyBar, Notice, SettingsPage, SettingsTabs, Stack, UiProvider, useUi } from 'dsh-provider-ui'
import React from 'react'
import { useAntigravitySettings } from '../hooks.js'
import { buildProviderUiMessages, type ClientLocaleServiceLike, useClientTranslator } from '../i18n.js'
import type { AntigravityClientApi, ClientContextLike } from '../remote.js'
import { AdvancedTab } from './AdvancedTab.js'
import { ModelsTab } from './ModelsTab.js'

export function AntigravitySettingsCard({
  remote,
  api,
  locale,
}: {
  remote: ClientContextLike['remote']
  api: AntigravityClientApi
  locale?: ClientLocaleServiceLike
}) {
  const t = useClientTranslator(locale)
  const uiMessages = React.useMemo(() => buildProviderUiMessages(t), [t])
  const ui = useUi()
  // [dsh-bundle-antigravity-acp 2026-12-06 +08:00] 团队「模型账号」页接管 Antigravity 账号调度，
  // 本卡片仅保留 models 与 advanced 两分页，移除独立 account 分页。
  const [tab, setTab] = React.useState<'models' | 'advanced'>('models')
  const {
    models,
    refreshingModels,
    writable,
    settingsLoaded,
    hiddenDraft,
    advDraft,
    setAdvDraft,
    advValid,
    advDirty,
    saving,
    modelsError,
    status,
    loadModels,
    toggleModel,
    batchToggleModels,
    saveAdvanced,
    discardAdvanced,
  } = useAntigravitySettings(remote, api, t)

  const readOnly = settingsLoaded && !writable

  return (
    <UiProvider messages={uiMessages}>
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
                  {modelsError ? <Notice kind="error">{modelsError}</Notice> : null}
                  {readOnly ? <Notice kind="busy">{t('settings.readonly')}</Notice> : null}
                  <ModelsTab
                    models={models}
                    hiddenModels={hiddenDraft}
                    disabled={!writable}
                    refreshing={refreshingModels}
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
                  {status ? <Notice kind={status.kind}>{status.text}</Notice> : null}
                  {readOnly ? <Notice kind="busy">{t('settings.readonly')}</Notice> : null}
                  <AdvancedTab
                    draft={advDraft}
                    disabled={!writable || saving}
                    onChange={setAdvDraft}
                    api={api}
                    active={tab === 'advanced'}
                    t={t}
                  />
                  <DirtyBar
                    dirty={advDirty}
                    saving={saving}
                    disabled={!writable}
                    saveLabel={t('settings.saveAdvanced')}
                    savingLabel={t('settings.saving')}
                    discardLabel={t('settings.discard')}
                    onSave={saveAdvanced}
                    onDiscard={discardAdvanced}
                  >
                    {!advValid ? t('settings.invalidAdvanced') : undefined}
                  </DirtyBar>
                </Stack>
              ),
            },
          ]}
        />
      </SettingsPage>
    </UiProvider>
  )
}
