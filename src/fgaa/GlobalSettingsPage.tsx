import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  FolderCog,
  RotateCcw,
  SlidersHorizontal,
  Smartphone,
  Wrench,
} from 'lucide-react';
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
import { StorageSettings } from './StorageSettings';
import { useEditorPreferences } from './editorPreferences';
import { fineTuneSpecs } from './fineTune';
import {
  bounds,
  globalDefaults,
  globalGroups,
  fineTuneGroups,
  validateGlobals,
  type GlobalKey,
  type GlobalSettings,
} from './globalSettings';
import './battlePreferences.css';

export type FgaSubView = 'root' | 'storage' | 'android' | 'advanced' | 'fineTune';

export function GlobalSettingsPage({
  embedded = false,
  requestedSubView,
  onSubViewHandled,
}: {
  embedded?: boolean;
  requestedSubView?: FgaSubView | null;
  onSubViewHandled?: () => void;
}) {
  const { t } = useTranslation('fgaa');
  const { values, blocked, saving, loading, save, retry } = useFgaaSettingsStore();
  const [editorPrefs, updateEditorPrefs] = useEditorPreferences();
  const android = '__FGAA_ANDROID__' in window;
  const [subView, setSubView] = useState<FgaSubView>('root');
  useEffect(() => {
    if (!requestedSubView) return;
    setSubView(requestedSubView);
    onSubViewHandled?.();
  }, [requestedSubView, onSubViewHandled]);
  const [tuningGroup, setTuningGroup] = useState<string>(fineTuneGroups[0] ?? 'support');
  const [resetVersion, setResetVersion] = useState(0);
  const [draft, setDraft] = useState<GlobalSettings | null>(null);
  const [recovery, setRecovery] = useState<GlobalSettings | null>(null);
  const [dirty, setDirty] = useState(false);
  const [status, setStatus] = useState('');

  const displayed = draft ?? values;

  const updateField = (key: GlobalKey, nextValue: boolean | number) => {
    setDraft((prev) => ({ ...(prev ?? values), [key]: nextValue }));
    setDirty(true);
    setStatus('');
  };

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
      const validated = validateGlobals(displayed);
      await save(validated);
      setDraft(null);
      setDirty(false);
      setStatus('saved');
    } catch {
      setStatus('error');
    }
  };

  const renderFieldRow = (key: GlobalKey) => {
    if (fineTuneSpecs[key]) {
      return (
        <div key={key} className="px-4 py-3">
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

    if (typeof values[key] === 'boolean') {
      return (
        <SettingsSwitchRow
          key={key}
          name={key}
          title={t(`globals.fields.${key}`)}
          checked={Boolean(displayed[key])}
          disabled={saving}
          onChange={(checked) => updateField(key, checked)}
        />
      );
    }

    if (key === 'selected_boost_item') {
      return (
        <SettingsControlRow
          key={key}
          title={t(`globals.fields.${key}`)}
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
        key={key}
        title={t(`globals.fields.${key}`)}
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
      <p role="status" className="p-4 text-sm text-text-secondary">
        {t('globals.loading')}
      </p>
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
                setRecovery(displayed);
                setDraft(null);
                await retry();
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
    const defaultsPatch: Partial<GlobalSettings> = {};
    for (const group of fineTuneGroups) {
      for (const k of globalGroups[group] as GlobalKey[]) {
        if (fineTuneSpecs[k]) {
          (defaultsPatch as Record<string, number>)[k] = Number(globalDefaults[k]);
        }
      }
    }
    setDraft((prev) => ({ ...(prev ?? values), ...defaultsPatch }));
    setDirty(true);
    setStatus('');
  };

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
              <RotateCcw className="h-3.5 w-3.5" />
              <span>{t('globals.resetFineTune')}</span>
            </button>
          }
        />

        <div className="flex gap-1.5 overflow-x-auto pb-1">
          {fineTuneGroups.map((group) => (
            <button
              key={group}
              type="button"
              aria-pressed={tuningGroup === group}
              onClick={() => setTuningGroup(group)}
              className={`shrink-0 rounded-full px-3 py-1.5 text-xs font-medium transition-colors ${
                tuningGroup === group
                  ? 'bg-accent text-white'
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
          title="Android 运行时与权限"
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
        <SettingsSectionBlock title="细粒度调节">
          <SettingsNavRow
            icon={SlidersHorizontal}
            iconTone="amber"
            title={t('globals.fineTune')}
            subtitle="助战、战斗、指令卡、点击延迟与刷池等 29 项高级微调参数"
            onClick={() => setSubView('fineTune')}
          />
        </SettingsSectionBlock>
        <SettingsSectionBlock title={android ? '高级开关' : t('globals.groups.advanced')}>
          {advancedKeys.map(renderFieldRow)}
        </SettingsSectionBlock>
      </SettingsPaneLayout>
    );
  }

  // Level 2: FGA Automation Root (Core Battle settings + clean nested sub-categories)
  const battleKeys = (globalGroups.battle ?? []) as GlobalKey[];

  return (
    <SettingsPaneLayout footer={saveBar}>
      <div className={embedded ? 'space-y-4' : 'space-y-4 max-w-3xl'}>
      {recovery && (
        <div className="rounded-2xl border border-amber-500/30 bg-amber-500/10 p-4 text-xs text-text-primary space-y-2">
          <p>{t('settingsRecoveryHint')}</p>
          <button
            type="button"
            className={settingsSecondaryButtonClass}
            disabled={blocked || loading || saving}
            onClick={() => {
              setDraft(recovery);
              setRecovery(null);
              setDirty(true);
              setStatus('');
            }}
          >
            {t('restoreSettingsDraft')}
          </button>
        </div>
      )}

      {/* Highlighted Core Category: Battle & Stop Conditions */}
      <SettingsSectionBlock
        title={t('globals.groups.battle')}
        description={t('globals.detail')}
      >
        {battleKeys.map(renderFieldRow)}
      </SettingsSectionBlock>

      {/* Battle Editor Interface Preferences (stored independently of FGA engine parameters) */}
      <SettingsSectionBlock title={t('skill.editorUiGroup')}>
        <SettingsSwitchRow
          title={t('skill.classicEditorLabel')}
          subtitle={t('skill.classicEditorDesc')}
          checked={editorPrefs.classicSkillEditor}
          onChange={(checked) => updateEditorPrefs({ classicSkillEditor: checked })}
        />
      </SettingsSectionBlock>

      {/* Nested Sub-Categories */}
      <SettingsSectionBlock title="子分类与高级选项">
        {android && (
          <SettingsNavRow
            icon={Smartphone}
            iconTone="emerald"
            title="Android 运行时与权限"
            subtitle="Shizuku 独立屏权限、无障碍输入、截屏与应用内屏保"
            onClick={() => setSubView('android')}
          />
        )}
        <SettingsNavRow
          icon={FolderCog}
          iconTone="accent"
          title={t('globals.groups.storage')}
          subtitle="助战图库、录像与本地存储目录"
          onClick={() => setSubView('storage')}
        />
        <SettingsNavRow
          icon={Wrench}
          iconTone="amber"
          title={t('globals.groups.advanced')}
          subtitle="高级执行开关与 29 项微调参数"
          onClick={() => setSubView('advanced')}
        />
      </SettingsSectionBlock>
      </div>
    </SettingsPaneLayout>
  );
}
