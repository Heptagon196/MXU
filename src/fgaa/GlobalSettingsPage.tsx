import { AndroidInputSettings } from './AndroidInputSettings';
import { AndroidPrivilegeSettings } from './AndroidPrivilegeSettings';
import { AndroidCaptureSettings } from './AndroidCaptureSettings';
import { AndroidRuntimeStatusPanel } from './AndroidRuntimeStatusPanel';
import { primaryButtonClass, SwitchInput, formInputClass } from '@/components/FormControls';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useFgaaSettingsStore } from '@/stores/fgaaSettingsStore';
import { formButtonClass } from '@/components/FormControls';
import './battlePreferences.css';
import { FineTuneField } from './FineTuneField';
import { StorageSettings } from './StorageSettings';
import { fineTuneSpecs } from './fineTune';
import { ArrowLeft, SlidersHorizontal, RotateCcw } from 'lucide-react';
import {
  bounds,
  globalKeys,
  globalGroups,
  fineTuneGroups,
  validateGlobals,
  type GlobalSettings,
} from './globalSettings';
export function GlobalSettingsPage({ embedded = false }: { embedded?: boolean }) {
  const { t } = useTranslation('fgaa');
  const { values, blocked, saving, loading, save, retry } = useFgaaSettingsStore();
  const [status, setStatus] = useState('');
  const [section, setSection] = useState<'battle' | 'advanced' | 'storage'>('battle');
  const [fineTune, setFineTune] = useState(false);
  const [resetVersion, setResetVersion] = useState(0);
  const [tuningGroup, setTuningGroup] = useState<string>('support');
  const root = useRef<HTMLElement>(null);
  const advancedEntry = useRef<HTMLButtonElement>(null);
  const closeFineTune = () => {
    setFineTune(false);
    requestAnimationFrame(() => advancedEntry.current?.focus());
  };
  useEffect(() => {
    if (!fineTune) return;
    const back = (event: KeyboardEvent) => {
      if (
        event.key === 'Escape' &&
        !event.defaultPrevented &&
        root.current?.getClientRects().length &&
        ![...document.querySelectorAll('[aria-modal="true"]')].some(
          (el) => el.getClientRects().length,
        )
      ) {
        event.preventDefault();
        closeFineTune();
      }
    };
    document.addEventListener('keydown', back);
    return () => document.removeEventListener('keydown', back);
  }, [fineTune]);
  const [dirty, setDirty] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const [draft, setDraft] = useState<GlobalSettings | null>(null);
  const [recovery, setRecovery] = useState<GlobalSettings | null>(null);
  const displayed = draft ?? values;
  const readForm = () => {
    const data = new FormData(form.current!);
    return validateGlobals(
      Object.fromEntries(
        globalKeys.map((key) => [
          key,
          typeof values[key] === 'boolean' ? data.has(key) : Number(data.get(key)),
        ]),
      ),
    );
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
  return (
    <section
      ref={root}
      className={`fga-config-surface fga-global-settings ${embedded ? 'fga-settings-embedded' : ''}`}
      onContextMenu={(event) => {
        if (fineTune && !event.defaultPrevented) {
          event.preventDefault();
          closeFineTune();
        }
      }}
    >
      {recovery && (
        <div className="my-4 rounded-xl border border-border bg-bg-secondary p-4 text-sm">
          <p>{t('settingsRecoveryHint')}</p>
          <button
            className={`${formButtonClass} mt-2`}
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
      {loading ? (
        <p role="status">{t('globals.loading')}</p>
      ) : blocked ? (
        <div role="alert">
          {t('globals.blocked')}{' '}
          <button className={formButtonClass} onClick={retry}>
            {t('globals.retry')}
          </button>
        </div>
      ) : (
        <form
          ref={form}
          onInvalid={(event) => {
            const input = event.target as HTMLInputElement;
            const group = Object.entries(globalGroups).find(([, keys]) =>
              keys.some((key) => key === input.name),
            )?.[0];
            if (group) {
              const tuning = group !== 'battle' && group !== 'advanced';
              setFineTune(tuning);
              if (tuning) setTuningGroup(group);
              else setSection(group as 'battle' | 'advanced' | 'storage');
              requestAnimationFrame(() => input.focus());
            }
          }}
          key={JSON.stringify(displayed)}
          onChange={() => {
            setDirty(true);
            setStatus('');
          }}
          onSubmit={async (event) => {
            event.preventDefault();
            try {
              await save(readForm());
              setDraft(null);
              setDirty(false);
              setStatus('saved');
            } catch {
              setStatus('error');
            }
          }}
          className="fga-settings-layout"
        >
          {!embedded && <nav className="fga-global-tabs" aria-label={t('globals.categories')}>
            {(fineTune ? fineTuneGroups : ['battle', 'storage', 'advanced']).map((group) => (
              <button
                type="button"
                key={group}
                aria-pressed={(fineTune ? tuningGroup : section) === group}
                onClick={() => {
                  fineTune
                    ? setTuningGroup(group)
                    : setSection(group as 'battle' | 'advanced' | 'storage');
                  root.current
                    ?.querySelector(`#fga-settings-${group}`)
                    ?.scrollIntoView({ block: 'start', behavior: 'smooth' });
                }}
              >
                {t(`globals.groups.${group}`)}
              </button>
            ))}
          </nav>}
          <div className="fga-settings-content space-y-6">
            {fineTune && (
              <button
                type="button"
                className={formButtonClass}
                aria-label={t('skill.back')}
                onClick={closeFineTune}
              >
                <ArrowLeft size={18} />
                {t('globals.fineTune')}
              </button>
            )}
            <p className="text-sm text-text-secondary">{t('globals.detail')}</p>
            {/* Keep every field mounted: changing pages must not discard unsaved form values. */}
            {['battle', 'storage', 'advanced', ...fineTuneGroups].map((group) =>
              group === 'storage' ? (
                <div
                  key={group}
                  id="fga-settings-storage"
                  hidden={fineTune}
                  className="scroll-mt-6"
                >
                  <h2 className="mb-4 text-lg font-semibold">{t('globals.groups.storage')}</h2>
                  <StorageSettings />
                </div>
              ) : (
                <fieldset
                  key={group}
                  id={`fga-settings-${group}`}
                  disabled={saving}
                  hidden={
                    fineTune
                      ? !fineTuneGroups.some((value) => value === group)
                      : group !== 'battle' && group !== 'advanced'
                  }
                  aria-label={t(`globals.groups.${group}`)}
                  className={fineTune ? 'fga-global-tuning' : 'fga-config-card'}
                >
                  <legend className="mb-4 text-lg font-semibold">
                    {t(`globals.groups.${group}`)}
                  </legend>
                  {group === 'advanced' && '__FGAA_ANDROID__' in window && (
                    <>
                      <AndroidInputSettings />
                      <AndroidCaptureSettings />
                      <AndroidPrivilegeSettings />
                      <AndroidRuntimeStatusPanel />
                    </>
                  )}
                  {group === 'advanced' && (
                    <button
                      ref={advancedEntry}
                      type="button"
                      className="fga-global-tune-entry"
                      onClick={() => setFineTune(true)}
                    >
                      <SlidersHorizontal />
                      <span>{t('globals.fineTune')}</span>
                    </button>
                  )}
                  {globalGroups[group].map((key) =>
                    fineTuneSpecs[key] ? (
                      <FineTuneField
                        key={key}
                        name={key}
                        initialValue={displayed[key] as number}
                        resetVersion={resetVersion}
                        onEdited={() => {
                          setDirty(true);
                          setStatus('');
                        }}
                      />
                    ) : (
                      <label
                        key={key}
                        className={
                          typeof values[key] === 'boolean'
                            ? 'fga-support-switch'
                            : 'fga-global-number'
                        }
                      >
                        <span>{t(`globals.fields.${key}`)}</span>
                        {typeof values[key] === 'boolean' ? (
                          <SwitchInput name={key} defaultChecked={displayed[key] as boolean} />
                        ) : key === 'selected_boost_item' ? (
                          <select
                            className={formInputClass}
                            name={key}
                            defaultValue={displayed[key] as number}
                          >
                            {[-1, 0, 1, 2, 3].map((value) => (
                              <option key={value} value={value}>
                                {value < 1
                                  ? t(`globals.boost.${value === -1 ? 'disabled' : 'skip'}`)
                                  : value}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <input
                            className={formInputClass}
                            name={key}
                            type="number"
                            required
                            step="1"
                            min={bounds(key)[0]}
                            max={bounds(key)[1]}
                            defaultValue={displayed[key] as number}
                          />
                        )}
                      </label>
                    ),
                  )}
                </fieldset>
              ),
            )}
            {fineTune && (
              <button
                type="button"
                className="fga-tune-reset-all"
                disabled={saving}
                onClick={() => {
                  setResetVersion((version) => version + 1);
                  setDirty(true);
                  setStatus('');
                }}
              >
                <RotateCcw size={20} />
                {t('globals.resetFineTune')}
              </button>
            )}
            <button className={primaryButtonClass} type="submit" disabled={saving}>
              {t('globals.save')}
            </button>
            <p role="status">
              {status === 'error'
                ? t('globals.error')
                : dirty
                  ? t('unsaved')
                  : status && t(`globals.${status}`)}
            </p>
            {status === 'error' && (
              <button
                className={formButtonClass}
                type="button"
                disabled={saving || loading}
                onClick={async () => {
                  try {
                    setRecovery(readForm());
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
            )}
          </div>
        </form>
      )}
    </section>
  );
}
