import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  FolderCog,
  Loader2,
  RotateCcw,
  SlidersHorizontal,
  Smartphone,
  Wrench,
} from 'lucide-react';
import { useSettingsNestedSubpage } from '@/components/SettingsPage';
import { useFgaaSettingsStore } from '@/stores/fgaaSettingsStore';
import {
  SettingsControlRow,
  SettingsNavRow,
  SettingsPaneLayout,
  SettingsSectionBlock,
  SettingsStickySaveBar,
  SettingsSubpageHeader,
  SettingsSwitchRow,
  settingsInputClass,
  settingsSecondaryButtonClass,
  settingsSelectClass,
} from '@/components/settings/SettingsPrimitives';
import { AndroidInputSettings } from './AndroidInputSettings';
import { AndroidCaptureSettings } from './AndroidCaptureSettings';
import { AndroidPrivilegeSettings } from './AndroidPrivilegeSettings';
import { AndroidRuntimeStatusPanel } from './AndroidRuntimeStatusPanel';
import { FineTuneField } from './FineTuneField';
import { BattleTraceLogControl } from './BattleTraceLogControl';
import { StorageSettings } from './StorageSettings';
import { useEditorPreferences } from './editorPreferences';
import { setWebViewReclaimBlockToken } from '@/utils/memoryTrim';
import { fineTuneSpecs } from './fineTune';
import {
  bounds,
  globalDefaults,
  globalGroups,
  fineTuneGroups,
  globalSettingServers,
  hiddenGlobalKeys,
  inventoryFullActions,
  resolveGlobalsForServer,
  validateGlobals,
  type GlobalKey,
  type GlobalServerOverrides,
  type GlobalSettingServer,
  type GlobalSettings,
  type GlobalSettingsOverride,
} from './globalSettings';
import './battlePreferences.css';

export type FgaSubView = 'root' | 'storage' | 'android' | 'advanced' | 'fineTune';
type SettingsScope = 'shared' | GlobalSettingServer;

const SCOPE_REGION_KEYS: Record<GlobalSettingServer, string> = {
  Cn: 'catalog.regions.cn',
  Jp: 'catalog.regions.jp',
  En: 'catalog.regions.na',
  Tw: 'catalog.regions.tw',
  Kr: 'catalog.regions.kr',
};

export function GlobalSettingsPage({
  embedded: _embedded = false,
  requestedSubView,
  onSubViewHandled,
}: {
  embedded?: boolean;
  requestedSubView?: FgaSubView | null;
  onSubViewHandled?: () => void;
}) {
  void _embedded;
  const { t } = useTranslation('fgaa');
  const { values, serverOverrides, blocked, saving, loading, save, retry } = useFgaaSettingsStore();
  const [editorPrefs, updateEditorPrefs] = useEditorPreferences();
  const android = '__FGAA_ANDROID__' in window;
  const [subView, setSubView] = useState<FgaSubView>('root');
  useSettingsNestedSubpage(subView !== 'root');
  useEffect(() => {
    if (!requestedSubView) return;
    setSubView(requestedSubView);
    onSubViewHandled?.();
  }, [requestedSubView, onSubViewHandled]);
  const [tuningGroup, setTuningGroup] = useState<string>(fineTuneGroups[0] ?? 'support');
  const [scope, setScope] = useState<SettingsScope>('shared');
  const [resetVersion, setResetVersion] = useState(0);
  const [draftBase, setDraftBase] = useState<GlobalSettings | null>(null);
  const [draftOverrides, setDraftOverrides] = useState<GlobalServerOverrides | null>(null);
  const [recovery, setRecovery] = useState<{
    base: GlobalSettings;
    overrides: GlobalServerOverrides;
  } | null>(null);
  const [dirty, setDirty] = useState(false);
  const [status, setStatus] = useState('');
  const [debugEnableNonce, setDebugEnableNonce] = useState(0);

  const effectiveBase = draftBase ?? values;
  const effectiveOverrides = draftOverrides ?? serverOverrides;
  const activeServerOverride: GlobalSettingsOverride =
    scope === 'shared' ? {} : (effectiveOverrides[scope] ?? {});
  const displayed: GlobalSettings =
    scope === 'shared'
      ? effectiveBase
      : resolveGlobalsForServer(effectiveBase, scope, effectiveOverrides);

  const updateField = (key: GlobalKey, nextValue: boolean | number | string) => {
    if (scope === 'shared') {
      setDraftBase((prev) => ({ ...(prev ?? values), [key]: nextValue }));
    } else {
      setDraftOverrides((prev) => {
        const current = structuredClone(prev ?? serverOverrides);
        const nextServer = { ...(current[scope] ?? {}) } as Record<string, boolean | number | string>;
        if (nextValue === effectiveBase[key]) {
          delete nextServer[key];
        } else {
          nextServer[key] = nextValue;
        }
        if (Object.keys(nextServer).length === 0) {
          delete current[scope];
        } else {
          current[scope] = nextServer as GlobalSettingsOverride;
        }
        return current;
      });
    }
    setDirty(true);
    setStatus('');
  };

  const handleResetServerScope = () => {
    if (scope === 'shared') return;
    setDraftOverrides((prev) => {
      const next = structuredClone(prev ?? serverOverrides);
      delete next[scope];
      return next;
    });
    setResetVersion((v) => v + 1);
    setDirty(true);
    setStatus('');
  };

  const hasUnsavedGlobalSettings = dirty || Boolean(recovery);
  useEffect(() => {
    setWebViewReclaimBlockToken(
      'global-settings',
      hasUnsavedGlobalSettings,
      'global_settings_dirty',
    );
    return () => setWebViewReclaimBlockToken('global-settings', false);
  }, [hasUnsavedGlobalSettings]);

  useEffect(() => {
    const preventLoss = (event: BeforeUnloadEvent) => {
      if (dirty || recovery) {
        event.preventDefault();
        event.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', preventLoss);
    return () => window.removeEventListener('beforeunload', preventLoss);
  }, [dirty, recovery]);

  useEffect(() => {
    if (status !== 'saved' || dirty) return;
    const timer = window.setTimeout(() => setStatus(''), 2500);
    return () => window.clearTimeout(timer);
  }, [status, dirty]);

  const handleSave = async () => {
    try {
      const validated = validateGlobals(effectiveBase);
      await save(validated, effectiveOverrides);
      setDraftBase(null);
      setDraftOverrides(null);
      setDirty(false);
      setStatus('saved');
    } catch {
      setStatus('error');
    }
  };

  const serverScopeBar = (
    <div
      className="rounded-2xl border border-border bg-bg-secondary p-3 space-y-2"
      data-testid="global-settings-server-scope"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-xs font-medium text-text-primary">
          {t('globals.serverScopeTitle')}
        </div>
        {scope !== 'shared' && Object.keys(activeServerOverride).length > 0 && (
          <button
            type="button"
            disabled={saving}
            onClick={handleResetServerScope}
            className="inline-flex min-h-[40px] items-center rounded-lg px-2 text-xs font-medium text-accent hover:bg-bg-hover hover:underline disabled:opacity-50"
          >
            {t('globals.resetServerOverride')}
          </button>
        )}
      </div>
      <div
        role="tablist"
        aria-label={t('globals.serverScopeTitle')}
        className="flex flex-wrap gap-1.5"
      >
        <button
          type="button"
          role="tab"
          aria-selected={scope === 'shared'}
          onClick={() => {
            setScope('shared');
            setResetVersion((v) => v + 1);
          }}
          className={`inline-flex min-h-[40px] items-center rounded-full px-3.5 py-1.5 text-xs font-medium transition-colors ${
            scope === 'shared'
              ? 'accent-action'
              : 'border border-border bg-bg-primary text-text-secondary hover:bg-bg-hover'
          }`}
        >
          {t('globals.scopeShared')}
        </button>
        {globalSettingServers.map((srv) => {
          const overrideCount = Object.keys(effectiveOverrides[srv] ?? {}).length;
          const active = scope === srv;
          return (
            <button
              key={srv}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => {
                setScope(srv);
                setResetVersion((v) => v + 1);
              }}
              className={`inline-flex min-h-[40px] items-center gap-1 rounded-full px-3.5 py-1.5 text-xs font-medium transition-colors ${
                active
                  ? 'accent-action'
                  : 'border border-border bg-bg-primary text-text-secondary hover:bg-bg-hover'
              }`}
            >
              <span>{t(SCOPE_REGION_KEYS[srv])}</span>
              {overrideCount > 0 && (
                <span
                  className={`rounded-full px-1.5 text-[10px] ${
                    active ? 'bg-on-accent/15 text-on-accent' : 'bg-accent/15 text-accent'
                  }`}
                >
                  {overrideCount}
                </span>
              )}
            </button>
          );
        })}
      </div>
      <p className="text-[11px] text-text-muted">
        {scope === 'shared'
          ? t('globals.scopeSharedHint')
          : t('globals.scopeServerHint', {
              server: t(SCOPE_REGION_KEYS[scope]),
              count: Object.keys(activeServerOverride).length,
            })}
      </p>
    </div>
  );

  const renderFieldRow = (key: GlobalKey) => {
    const isOverridden =
      scope !== 'shared' && Object.prototype.hasOwnProperty.call(activeServerOverride, key);
    const titleLabel = isOverridden
      ? `${t(`globals.fields.${key}`)} · ${t('globals.overriddenBadge')}`
      : t(`globals.fields.${key}`);

    if (fineTuneSpecs[key]) {
      return (
        <div key={`${scope}:${key}`} className="px-4 py-3">
          <FineTuneField
            name={key}
            initialValue={displayed[key] as number}
            resetVersion={resetVersion}
            onEdited={(nextVal?: number) => {
              if (typeof nextVal === 'number') {
                updateField(key, nextVal);
              } else {
                setDirty(true);
                setStatus('');
              }
            }}
          />
        </div>
      );
    }

    if (key === 'inventory_full_servant_action' || key === 'inventory_full_ce_action') {
      const hintKey =
        key === 'inventory_full_servant_action'
          ? 'globals.inventoryHints.servant'
          : 'globals.inventoryHints.ce';
      return (
        <SettingsControlRow
          key={`${scope}:${key}`}
          stacked
          title={titleLabel}
          subtitle={t(hintKey)}
          control={
            <select
              className={`${settingsSelectClass} w-full`}
              name={key}
              aria-label={titleLabel}
              disabled={saving}
              value={String(displayed[key])}
              onChange={(e) => updateField(key, e.target.value)}
            >
              {inventoryFullActions.map((action) => (
                <option key={action} value={action}>
                  {t(`globals.inventoryActions.${action}`)}
                </option>
              ))}
            </select>
          }
        />
      );
    }

    if (key === 'inventory_full_ember_max_rarity') {
      return (
        <SettingsControlRow
          key={`${scope}:${key}`}
          stacked
          title={titleLabel}
          subtitle={t('globals.inventoryHints.emberMaxRarity')}
          control={
            <select
              className={`${settingsSelectClass} w-full`}
              name={key}
              aria-label={titleLabel}
              disabled={saving}
              value={Number(displayed[key])}
              onChange={(e) => updateField(key, Number(e.target.value))}
            >
              {[1, 2, 3, 4, 5].map((star) => (
                <option key={star} value={star}>
                  {t(`globals.inventoryEmberRarity.${star}`)}
                </option>
              ))}
            </select>
          }
        />
      );
    }

    if (key === 'inventory_full_max_clear_count') {
      const [min, max] = bounds(key);
      return (
        <SettingsControlRow
          key={`${scope}:${key}`}
          title={titleLabel}
          subtitle={t('globals.inventoryHints.maxClearCount')}
          control={
            <input
              type="number"
              name={key}
              aria-label={titleLabel}
              min={min}
              max={max}
              step={1}
              disabled={saving}
              defaultValue={Number(displayed[key])}
              key={`${scope}:${key}:${resetVersion}`}
              onBlur={(e) => {
                const parsed = Number.parseInt(e.target.value, 10);
                const clamped = Number.isNaN(parsed)
                  ? Number(displayed[key])
                  : Math.min(max, Math.max(min, parsed));
                e.target.value = String(clamped);
                if (clamped !== Number(displayed[key])) {
                  updateField(key, clamped);
                }
              }}
              onChange={(e) => {
                const raw = e.target.value.trim();
                if (!raw) return;
                const parsed = Number.parseInt(raw, 10);
                if (!Number.isNaN(parsed) && parsed >= min && parsed <= max) {
                  updateField(key, parsed);
                }
              }}
              className={`${settingsInputClass} w-28 text-right font-mono tabular-nums`}
            />
          }
        />
      );
    }

    if (typeof values[key] === 'boolean') {
      const subtitle =
        key === 'inventory_full_archive_bond_ce'
          ? t('globals.inventoryHints.archiveBondCe')
          : key === 'debug_mode'
            ? t('globals.battleTrace.debugModeHint')
            : undefined;
      return (
        <SettingsSwitchRow
          key={`${scope}:${key}`}
          name={key}
          title={titleLabel}
          subtitle={subtitle}
          checked={Boolean(displayed[key])}
          disabled={saving}
          onChange={(checked) => {
            const prev = Boolean(displayed[key]);
            updateField(key, checked);
            if (key === 'debug_mode' && checked && !prev) {
              setDebugEnableNonce((n) => n + 1);
            }
          }}
        />
      );
    }

    if (key === 'selected_boost_item') {
      return (
        <SettingsControlRow
          key={`${scope}:${key}`}
          title={titleLabel}
          control={
            <select
              className={settingsSelectClass}
              name={key}
              disabled={saving}
              value={displayed[key] as number}
              onChange={(e) => updateField(key, Number(e.target.value))}
            >
              {[-1, 0, 1, 2, 3].map((value) => (
                <option key={value} value={value}>
                  {value < 1 ? t(`globals.boost.${value === -1 ? 'disabled' : 'skip'}`) : value}
                </option>
              ))}
            </select>
          }
        />
      );
    }

    const [min, max] = bounds(key);
    return (
      <SettingsControlRow
        key={`${scope}:${key}`}
        title={titleLabel}
        control={
          <input
            className={`${settingsInputClass} !w-28 text-right`}
            name={key}
            type="number"
            required
            step="1"
            min={min}
            max={max}
            disabled={saving}
            value={displayed[key] as number}
            onChange={(e) => {
              const num = Number(e.target.value);
              if (!Number.isNaN(num)) updateField(key, num);
            }}
          />
        }
      />
    );
  };

  if (loading) {
    return (
      <div role="status" className="flex items-center gap-2 p-4 text-sm text-text-secondary">
        <Loader2 className="h-4 w-4 shrink-0 animate-spin text-accent" />
        <span>{t('globals.loading')}</span>
      </div>
    );
  }

  if (blocked) {
    return (
      <div role="alert" className="rounded-2xl border border-error/30 bg-error/10 p-4 text-sm text-error space-y-2">
        <p>{t('globals.blocked')}</p>
        <button type="button" className={settingsSecondaryButtonClass} onClick={retry}>
          {t('globals.retry')}
        </button>
      </div>
    );
  }

  const saveBar = (
    <SettingsStickySaveBar
      dirty={dirty}
      saving={saving}
      isError={status === 'error'}
      statusText={
        status === 'error'
          ? t('globals.error')
          : dirty
            ? t('unsaved')
            : status
              ? t(`globals.${status}`)
              : undefined
      }
      saveLabel={t('globals.save')}
      onSave={() => void handleSave()}
      extraAction={
        status === 'error' ? (
          <button
            type="button"
            className={settingsSecondaryButtonClass}
            disabled={saving || loading}
            onClick={async () => {
              try {
                setRecovery({ base: effectiveBase, overrides: effectiveOverrides });
                setDraftBase(null);
                setDraftOverrides(null);
                await retry();
                setResetVersion((v) => v + 1);
                if (!useFgaaSettingsStore.getState().blocked) {
                  setDirty(false);
                  setStatus('');
                }
              } catch {
                setStatus('error');
              }
            }}
          >
            {t('retry')}
          </button>
        ) : undefined
      }
    />
  );

  const handleResetFineTune = () => {
    setResetVersion((v) => v + 1);
    const fineTuneResetKeys: GlobalKey[] = [
      ...fineTuneGroups.flatMap((group) =>
        (globalGroups[group] as GlobalKey[]).filter((k) => Boolean(fineTuneSpecs[k])),
      ),
      ...hiddenGlobalKeys,
    ];
    if (scope === 'shared') {
      const defaultsPatch: Partial<Record<GlobalKey, boolean | number | string>> = {};
      for (const k of fineTuneResetKeys) {
        defaultsPatch[k] = globalDefaults[k];
      }
      setDraftBase((prev) => ({
        ...(prev ?? values),
        ...(defaultsPatch as Partial<GlobalSettings>),
      }));
    } else {
      setDraftOverrides((prev) => {
        const next = structuredClone(prev ?? serverOverrides);
        const srvObj = { ...(next[scope] ?? {}) } as Record<string, boolean | number | string>;
        for (const k of fineTuneResetKeys) {
          delete srvObj[k];
        }
        if (Object.keys(srvObj).length === 0) delete next[scope];
        else next[scope] = srvObj as GlobalSettingsOverride;
        return next;
      });
    }
    setDirty(true);
    setStatus('');
  };

  const recoveryBanner = recovery ? (
    <div className="rounded-2xl border border-amber-500/30 bg-amber-500/10 p-4 text-xs text-text-primary space-y-2">
      <p>{t('settingsRecoveryHint')}</p>
      <button
        type="button"
        className={settingsSecondaryButtonClass}
        disabled={blocked || loading || saving}
        onClick={() => {
          setDraftBase(recovery.base);
          setDraftOverrides(recovery.overrides);
          setRecovery(null);
          setResetVersion((v) => v + 1);
          setDirty(true);
          setStatus('');
        }}
      >
        {t('restoreSettingsDraft')}
      </button>
    </div>
  ) : null;

  // Level 4: Fine-tune parameters (29 items grouped by clean pills)
  if (subView === 'fineTune') {
    const activeKeys = (globalGroups[tuningGroup] ?? []) as GlobalKey[];
    return (
      <SettingsPaneLayout footer={saveBar}>
        <SettingsSubpageHeader
          headerId="settings:fga-finetune"
          depth={3}
          title={t('globals.fineTune')}
          backLabel={t('globals.groups.advanced')}
          onBack={() => setSubView('advanced')}
          mobileRightAction={{
            label: t('globals.resetFineTune'),
            disabled: saving,
            onClick: handleResetFineTune,
          }}
          right={
            <button
              type="button"
              className={settingsSecondaryButtonClass}
              disabled={saving}
              onClick={handleResetFineTune}
            >
              <RotateCcw className="h-4 w-4" />
              <span>{t('globals.resetFineTune')}</span>
            </button>
          }
        />

        {recoveryBanner}
        {serverScopeBar}

        <div className="fgaa-no-scrollbar flex gap-1.5 overflow-x-auto pb-1">
          {fineTuneGroups.map((group) => (
            <button
              key={group}
              type="button"
              aria-pressed={tuningGroup === group}
              onClick={() => setTuningGroup(group)}
              className={`inline-flex min-h-[40px] shrink-0 items-center rounded-full px-3.5 py-1.5 text-xs font-medium transition-colors ${
                tuningGroup === group
                  ? 'accent-action'
                  : 'border border-border bg-bg-secondary text-text-secondary hover:bg-bg-hover'
              }`}
            >
              {t(`globals.groups.${group}`)}
            </button>
          ))}
        </div>

        <SettingsSectionBlock title={t(`globals.groups.${tuningGroup}`)}>
          {activeKeys.map(renderFieldRow)}
        </SettingsSectionBlock>
      </SettingsPaneLayout>
    );
  }

  // Level 3: Storage Directory
  if (subView === 'storage') {
    return (
      <SettingsPaneLayout>
        <SettingsSubpageHeader
          headerId="settings:fga-sub"
          depth={2}
          title={t('globals.groups.storage')}
          backLabel={t('globals.fga')}
          onBack={() => setSubView('root')}
        />
        <StorageSettings />
      </SettingsPaneLayout>
    );
  }

  // Level 3: Android Runtime, Permissions, Input, Capture, Screensaver
  if (subView === 'android') {
    return (
      <SettingsPaneLayout>
        <SettingsSubpageHeader
          headerId="settings:fga-sub"
          depth={2}
          title={t('globals.androidRuntimeTitle')}
          backLabel={t('globals.fga')}
          onBack={() => setSubView('root')}
        />
        <AndroidPrivilegeSettings />
        <AndroidInputSettings />
        <AndroidCaptureSettings />
        <AndroidRuntimeStatusPanel mode="runtime" />
      </SettingsPaneLayout>
    );
  }

  // Level 3: Advanced Settings + entry to Level 4 Fine-tune
  if (subView === 'advanced') {
    const advancedKeys = (globalGroups.advanced ?? []) as GlobalKey[];
    return (
      <SettingsPaneLayout footer={saveBar}>
        <SettingsSubpageHeader
          headerId="settings:fga-sub"
          depth={2}
          title={t('globals.groups.advanced')}
          backLabel={t('globals.fga')}
          onBack={() => setSubView('root')}
        />
        {recoveryBanner}
        {serverScopeBar}
        <SettingsSectionBlock title={t('globals.fineTuneSectionTitle')}>
          <SettingsNavRow
            icon={SlidersHorizontal}
            iconTone="amber"
            title={t('globals.fineTune')}
            subtitle={t('globals.fineTuneSubtitle')}
            onClick={() => setSubView('fineTune')}
          />
        </SettingsSectionBlock>
        <SettingsSectionBlock
          title={android ? t('globals.advancedSwitches') : t('globals.groups.advanced')}
        >
          {advancedKeys.map((key) =>
            key === 'debug_mode' ? (
              <div key={`${scope}:${key}:debug-group`} className="divide-y divide-border/70">
                {renderFieldRow(key)}
                <BattleTraceLogControl android={android} debugEnableNonce={debugEnableNonce} />
              </div>
            ) : (
              renderFieldRow(key)
            ),
          )}
        </SettingsSectionBlock>
      </SettingsPaneLayout>
    );
  }

  // Level 2: FGA Automation Root (Core Battle settings + clean nested sub-categories)
  const battleKeys = (globalGroups.battle ?? []) as GlobalKey[];
  const inventoryKeys = (globalGroups.inventory ?? []) as GlobalKey[];

  return (
    <SettingsPaneLayout footer={saveBar}>
      {recoveryBanner}

      {serverScopeBar}

      {/* Highlighted Core Category: Battle & Stop Conditions */}
      <SettingsSectionBlock
        title={t('globals.groups.battle')}
        description={t('globals.detail')}
      >
        {battleKeys.map(renderFieldRow)}
      </SettingsSectionBlock>

      {/* Inventory Full Auto-Handling (Servant Embers / Craft Essences / 4★ Bond CEs) */}
      <SettingsSectionBlock
        title={t('globals.groups.inventory')}
        description={t('globals.inventoryDetail')}
      >
        {inventoryKeys.map(renderFieldRow)}
      </SettingsSectionBlock>

      {/* Battle Editor Interface Preferences (stored independently of FGA engine parameters) */}
      <SettingsSectionBlock title={t('skill.editorUiGroup')}>
        <SettingsControlRow
          title={t('skill.stageThemeLabel')}
          subtitle={t('skill.stageThemeDesc')}
          control={
            <select
              data-testid="stage-theme-select"
              aria-label={t('skill.stageThemeLabel')}
              value={editorPrefs.stageTheme}
              onChange={(e) =>
                updateEditorPrefs({
                  stageTheme: e.target.value === 'classic' ? 'classic' : 'default',
                })
              }
              className={settingsSelectClass}
            >
              <option value="default">{t('skill.stageThemeDefault')}</option>
              <option value="classic">{t('skill.stageThemeClassic')}</option>
            </select>
          }
        />
      </SettingsSectionBlock>

      {/* Nested Sub-Categories */}
      <SettingsSectionBlock title={t('globals.subCategoriesTitle')}>
        {android && (
          <SettingsNavRow
            icon={Smartphone}
            iconTone="emerald"
            title={t('globals.androidRuntimeTitle')}
            subtitle={t('globals.androidRuntimeSubtitle')}
            onClick={() => setSubView('android')}
          />
        )}
        <SettingsNavRow
          icon={FolderCog}
          iconTone="accent"
          title={t('globals.groups.storage')}
          subtitle={t('globals.storageSubtitle')}
          onClick={() => setSubView('storage')}
        />
        <SettingsNavRow
          icon={Wrench}
          iconTone="amber"
          title={t('globals.groups.advanced')}
          subtitle={t('globals.advancedSubtitle')}
          onClick={() => setSubView('advanced')}
        />
      </SettingsSectionBlock>
    </SettingsPaneLayout>
  );
}
