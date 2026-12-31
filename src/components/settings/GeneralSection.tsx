import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertCircle, Check, ChevronDown, Settings2 } from 'lucide-react';

import { useAppStore } from '@/stores/appStore';
import type { ProjectInterface } from '@/types/interface';
import { isTelemetryBlockedByBuild } from '@/services/telemetryService';
import { defaultAddTaskPanelHeight, defaultWindowSize } from '@/types/config';
import { isDesktopTauri, isTauri } from '@/utils/paths';
import { DesktopOnlyWrapper } from '@/components/ui/DesktopOnlyWrapper';
import {
  SettingsCollapsibleCard,
  SettingsControlRow,
  SettingsSectionBlock,
  SettingsSwitchRow,
  settingsSecondaryButtonClass,
} from '@/components/settings/SettingsPrimitives';
import { FrameRateSelector } from '../FrameRateSelector';
import { DisplayCutoutSetting } from './DisplayCutoutSetting';
import { OverlayBurnInSetting } from './OverlayBurnInSetting';

export function GeneralSection({
  defaultAdvancedOpen = false,
  projectInterfaceOverrideForTest,
  autoStartInstanceIdOverrideForTest,
}: {
  defaultAdvancedOpen?: boolean;
  projectInterfaceOverrideForTest?: ProjectInterface | null;
  autoStartInstanceIdOverrideForTest?: string;
} = {}) {
  const { t } = useTranslation();
  const {
    showOptionPreview,
    setShowOptionPreview,
    confirmBeforeDelete,
    setConfirmBeforeDelete,
    minimizeToTray,
    setMinimizeToTray,
    singleInstance,
    setSingleInstance,
    backendOS,
    setRightPanelWidth,
    setRightPanelCollapsed,
    setAddTaskPanelHeight,
    instances,
    autoStartInstanceId: storeAutoStartInstanceId,
    setAutoStartInstanceId,
    autoRunOnLaunch,
    setAutoRunOnLaunch,
    autoStartRemovedInstanceName,
    autoClearLogsOnLaunch,
    setAutoClearLogsOnLaunch,
    helpImproveSoftware,
    setHelpImproveSoftware,
    projectInterface: storeProjectInterface,
  } = useAppStore();

  const projectInterface =
    projectInterfaceOverrideForTest !== undefined
      ? projectInterfaceOverrideForTest
      : storeProjectInterface;
  const autoStartInstanceId =
    autoStartInstanceIdOverrideForTest !== undefined
      ? autoStartInstanceIdOverrideForTest
      : storeAutoStartInstanceId;

  // 仅当 interface.json 配置了有效 Sentry DSN 时才展示遥测开关；避免 FGAA 无 DSN 时呈现永久灰置项
  const hasSentryDsn = Boolean(projectInterface?.telemetry?.sentry?.dsn?.trim());
  // 调试 / 开发版本禁用遥测开关（不可开启）
  const telemetryBlocked = isTelemetryBlockedByBuild(projectInterface);

  // 开机自启动状态（直接从 Tauri 插件查询，不走 store）
  const [autoStartEnabled, setAutoStartEnabled] = useState(false);
  const [autoStartLoading, setAutoStartLoading] = useState(false);
  const isWindowsRef = useRef(false);

  // 自定义下拉框状态
  const [instanceDropdownOpen, setInstanceDropdownOpen] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!isDesktopTauri()) return;
    import('@tauri-apps/api/core').then(({ invoke: tauriInvoke }) => {
      tauriInvoke<string>('get_os')
        .then((os) => {
          isWindowsRef.current = os === 'windows';
          if (isWindowsRef.current) {
            tauriInvoke<boolean>('autostart_is_enabled')
              .then(setAutoStartEnabled)
              .catch(() => {});
          } else {
            import('@tauri-apps/plugin-autostart').then(({ isEnabled }) => {
              isEnabled()
                .then(setAutoStartEnabled)
                .catch(() => {});
            });
          }
        })
        .catch(() => {});
    });
  }, []);

  // 点击外部关闭下拉框
  useEffect(() => {
    if (!instanceDropdownOpen) return;
    const handleClickOutside = (e: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setInstanceDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [instanceDropdownOpen]);

  const handleAutoStartToggle = useCallback(async (enabled: boolean) => {
    if (!isDesktopTauri()) return;
    setAutoStartLoading(true);
    try {
      if (isWindowsRef.current) {
        const { invoke } = await import('@tauri-apps/api/core');
        await invoke(enabled ? 'autostart_enable' : 'autostart_disable');
      } else {
        const { enable, disable } = await import('@tauri-apps/plugin-autostart');
        if (enabled) {
          await enable();
        } else {
          await disable();
        }
      }
      setAutoStartEnabled(enabled);
    } catch {
      // 恢复原状
    } finally {
      setAutoStartLoading(false);
    }
  }, []);

  const handleResetWindowLayout = useCallback(async () => {
    if (!isDesktopTauri()) return;

    try {
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      const { LogicalSize } = await import('@tauri-apps/api/dpi');
      const currentWindow = getCurrentWindow();

      await currentWindow.setSize(
        new LogicalSize(defaultWindowSize.width, defaultWindowSize.height),
      );

      await currentWindow.center();
      useAppStore.getState().setWindowPosition(undefined);

      setRightPanelWidth(320);
      setRightPanelCollapsed(false);
      setAddTaskPanelHeight(defaultAddTaskPanelHeight);
    } catch {
      // ignore
    }
  }, [setRightPanelWidth, setRightPanelCollapsed, setAddTaskPanelHeight]);

  // 构建下拉选项列表
  const dropdownOptions = [
    { id: '', name: t('settings.autoStartInstanceNone') },
    ...instances.map((inst) => ({ id: inst.id, name: inst.name })),
  ];
  const selectedOption = dropdownOptions.find((opt) => opt.id === (autoStartInstanceId ?? ''));

  const isAndroid = typeof window !== 'undefined' && '__FGAA_ANDROID__' in window;
  const desktopTauri = isDesktopTauri();
  const isWindowsTauri = isTauri() && backendOS === 'windows';

  return (
    <section id="section-general" className="space-y-4 scroll-mt-4">
      {!isAndroid && (
        <h2 className="flex items-center gap-2 text-sm font-semibold uppercase tracking-wider text-text-primary">
          <Settings2 className="h-4 w-4" />
          {t('settings.general')}
        </h2>
      )}

      {/* 1. 启动与托盘（Android 端不适用桌面开机自启与托盘，隐藏） */}
      {!isAndroid && (
        <DesktopOnlyWrapper>
          <SettingsSectionBlock title={t('settings.generalStartupGroup')}>
            {desktopTauri && (
              <SettingsSwitchRow
                title={t('settings.autoStart')}
                subtitle={t('settings.autoStartHint')}
                checked={autoStartEnabled}
                disabled={autoStartLoading}
                onChange={handleAutoStartToggle}
              />
            )}

            <SettingsControlRow
              stacked
              title={t('settings.autoStartInstance')}
              subtitle={t('settings.autoStartInstanceHint')}
              control={
                <div className="space-y-2">
                  <div className="relative" ref={dropdownRef}>
                    <button
                      type="button"
                      onClick={() => setInstanceDropdownOpen((prev) => !prev)}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape') setInstanceDropdownOpen(false);
                      }}
                      className="flex min-h-[40px] w-full items-center justify-between gap-2 rounded-xl border border-border bg-bg-primary px-3 py-2 text-sm text-text-primary transition-colors hover:bg-bg-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                      aria-haspopup="listbox"
                      aria-expanded={instanceDropdownOpen}
                    >
                      <span className="truncate">
                        {selectedOption?.name ?? t('settings.autoStartInstanceNone')}
                      </span>
                      <ChevronDown
                        className={`h-4 w-4 shrink-0 text-text-muted transition-transform ${
                          instanceDropdownOpen ? 'rotate-180' : ''
                        }`}
                      />
                    </button>

                    {instanceDropdownOpen && (
                      <div
                        className="mxu-overlay-surface absolute right-0 z-20 mt-1 max-h-60 w-full min-w-[160px] overflow-y-auto rounded-xl border border-border bg-bg-primary shadow-lg"
                        role="listbox"
                      >
                        {dropdownOptions.map((opt) => {
                          const isSelected = opt.id === (autoStartInstanceId ?? '');
                          return (
                            <button
                              key={opt.id}
                              type="button"
                              role="option"
                              aria-selected={isSelected}
                              className={`flex w-full items-center gap-2 px-3 py-2 text-left text-sm transition-colors ${
                                isSelected
                                  ? 'bg-accent/10 font-medium text-accent'
                                  : 'text-text-primary hover:bg-bg-hover'
                              }`}
                              onClick={() => {
                                setAutoStartInstanceId(opt.id || undefined);
                                setInstanceDropdownOpen(false);
                              }}
                            >
                              <Check
                                className={`h-4 w-4 shrink-0 ${isSelected ? 'opacity-100' : 'opacity-0'}`}
                              />
                              <span className="truncate">{opt.name}</span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  {autoStartRemovedInstanceName && (
                    <div
                      role="alert"
                      className="flex items-center gap-2 rounded-xl bg-error/10 px-3 py-2 text-xs text-error"
                    >
                      <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                      <span>
                        {t('settings.autoStartInstanceRemoved', {
                          name: autoStartRemovedInstanceName,
                        })}
                      </span>
                    </div>
                  )}
                </div>
              }
            />

            {Boolean(autoStartInstanceId) && (
              <SettingsSwitchRow
                title={t('settings.autoRunOnLaunch')}
                subtitle={t('settings.autoRunOnLaunchHint')}
                checked={autoRunOnLaunch}
                onChange={(v) => setAutoRunOnLaunch(v)}
              />
            )}

            <SettingsSwitchRow
              title={t('settings.minimizeToTray')}
              subtitle={t('settings.minimizeToTrayHint')}
              checked={minimizeToTray}
              onChange={(v) => setMinimizeToTray(v)}
            />
          </SettingsSectionBlock>
        </DesktopOnlyWrapper>
      )}

      {/* Android 屏幕避让与悬浮防烧屏 */}
      {isAndroid && <DisplayCutoutSetting />}
      {isAndroid && <OverlayBurnInSetting />}

      {/* 2. 日常行为与安全 */}
      <SettingsSectionBlock title={t('settings.generalBehaviorGroup')}>
        <SettingsSwitchRow
          title={t('settings.autoClearLogsOnLaunch')}
          subtitle={t('settings.autoClearLogsOnLaunchHint')}
          checked={autoClearLogsOnLaunch}
          onChange={(v) => setAutoClearLogsOnLaunch(v)}
        />
        <SettingsSwitchRow
          title={t('settings.confirmBeforeDelete')}
          subtitle={t('settings.confirmBeforeDeleteHint')}
          checked={confirmBeforeDelete}
          onChange={(v) => setConfirmBeforeDelete(v)}
        />
        {hasSentryDsn && (
          <SettingsSwitchRow
            title={t('settings.helpImproveSoftware')}
            subtitle={
              telemetryBlocked
                ? t('settings.helpImproveSoftwareDisabledHint')
                : t('settings.helpImproveSoftwareHint')
            }
            checked={telemetryBlocked ? false : helpImproveSoftware}
            disabled={telemetryBlocked}
            onChange={(v) => setHelpImproveSoftware(v)}
          />
        )}
      </SettingsSectionBlock>

      {/* 3. 次级折叠区：界面预览、实时帧率、多开检测与窗口布局 */}
      <div data-testid="general-advanced-card">
        <SettingsCollapsibleCard
          title={t('settings.generalAdvancedTitle')}
          subtitle={t('settings.generalAdvancedSubtitle')}
          defaultOpen={defaultAdvancedOpen}
        >
          <SettingsSwitchRow
            title={t('settings.showOptionPreview')}
            subtitle={t('settings.showOptionPreviewHint')}
            checked={showOptionPreview}
            onChange={(v) => setShowOptionPreview(v)}
          />

          <FrameRateSelector className="!rounded-none !border-0 !bg-transparent !px-4 !py-3" />

          {isWindowsTauri && (
            <SettingsSwitchRow
              title={t('settings.singleInstance')}
              subtitle={t('settings.singleInstanceHint')}
              checked={singleInstance}
              onChange={(v) => setSingleInstance(v)}
            />
          )}

          {desktopTauri && (
            <SettingsControlRow
              title={t('settings.resetWindowLayout')}
              subtitle={t('settings.resetWindowLayoutHint')}
              control={
                <button
                  type="button"
                  onClick={handleResetWindowLayout}
                  className={settingsSecondaryButtonClass}
                >
                  {t('common.reset')}
                </button>
              }
            />
          )}
        </SettingsCollapsibleCard>
      </div>
    </section>
  );
}
