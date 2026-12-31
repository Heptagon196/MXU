import { formInputClass, SwitchInput } from '@/components/FormControls';
import clsx from 'clsx';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useBattleStore } from './battleStore';
import { queryChaldeaCatalog, type CatalogEntry } from './chaldeaCatalog';
import { chaldeaRegionForFga, readChaldeaConfig, type ChaldeaRegion } from './chaldeaConfig';
import type { Formation } from './formation';
import {
  decodeSpam,
  updateSpam,
  spamModes,
  spamTargets,
  type SpamAction,
  type SpamSlot,
} from './spamPolicy';

export function countEnabledSpamActions(slot: SpamSlot): number {
  let count = slot.np.spam !== 'None' ? 1 : 0;
  for (const sk of slot.skills) {
    if (sk.spam !== 'None') count += 1;
  }
  return count;
}

export function detectUniformSpamPreset(slots: readonly SpamSlot[]): string | null {
  for (const mode of spamModes) {
    const allMatch = slots.every(
      (s) => s.np.spam === mode && s.skills.every((sk) => sk.spam === mode),
    );
    if (allMatch) return mode;
  }
  return null;
}

function ActionSettings({
  title,
  value,
  skill,
  onChanged,
}: {
  title: string;
  value: SpamAction;
  skill: boolean;
  onChanged(changes: Partial<SpamAction>): void;
}) {
  const { t } = useTranslation('fgaa');
  const [newWave, setNewWave] = useState('4');
  const number = Number(newWave);
  const waves = [...new Set([1, 2, 3, ...value.waves])].sort((a, b) => a - b);
  const choice = (
    field: 'spam' | 'target',
    label: string,
    options: readonly string[],
    prefix: string,
  ) => (
    <label className="fga-config-select-row">
      <span>{label}</span>
      <span className="fga-config-selected-value" aria-hidden="true">
        {t(`${prefix}.${value[field] ?? 'None'}`)}
        <span>▾</span>
      </span>
      <select
        aria-label={label}
        value={value[field] ?? 'None'}
        onChange={(event) => onChanged({ [field]: event.target.value })}
      >
        {options.map((option) => (
          <option key={option} value={option}>
            {t(`${prefix}.${option}`)}
          </option>
        ))}
      </select>
    </label>
  );
  return (
    <div className="fga-spam-action" role="group" aria-label={title}>
      <div className="fga-spam-action-row">
        <span>{title}</span>
        {choice('spam', t('spam.mode'), spamModes, 'spam.modes')}
        {skill &&
          value.spam !== 'None' &&
          choice('target', t('spam.target'), spamTargets, 'spam.targets')}
      </div>
      {value.spam !== 'None' && (
        <>
          <div className="fga-spam-waves">
            <span>{t('spam.waves')}</span>
            {waves.map((wave) => (
              <label key={wave}>
                <input
                  type="checkbox"
                  aria-label={t('skill.wave', { number: wave })}
                  checked={value.waves.includes(wave)}
                  onChange={(event) =>
                    onChanged({
                      waves: event.target.checked
                        ? [...new Set([...value.waves, wave])].sort((a, b) => a - b)
                        : value.waves.filter((item) => item !== wave),
                    })
                  }
                />
                <span>{wave}</span>
              </label>
            ))}
          </div>
          <details className="fga-spam-extra">
            <summary>{t('spam.extraWaves')}</summary>
            <div>
              <input
                type="number"
                className={formInputClass}
                min={1}
                max={2147483647}
                step={1}
                aria-label={t('spam.waveNumber')}
                value={newWave}
                onChange={(event) => setNewWave(event.target.value)}
              />
              <button
                type="button"
                disabled={
                  !Number.isInteger(number) ||
                  number < 1 ||
                  number > 2147483647 ||
                  value.waves.includes(number)
                }
                onClick={() => onChanged({ waves: [...value.waves, number].sort((a, b) => a - b) })}
              >
                {t('spam.addWave')}
              </button>
            </div>
          </details>
        </>
      )}
    </div>
  );
}

export function SpamSettings({
  source,
  onChanged,
  autoChooseTarget,
  onTargetChanged,
  formation: formationProp,
  entries: entriesProp,
  region: regionProp,
}: {
  source?: string;
  onChanged(value: string): void;
  autoChooseTarget: boolean;
  onTargetChanged(value: boolean): void;
  formation?: Formation | null;
  entries?: Record<string, CatalogEntry>;
  region?: ChaldeaRegion;
}) {
  const { t } = useTranslation('fgaa');
  const [slot, setSlot] = useState(0);
  const selectedEntryData = useBattleStore((s) =>
    s.selectedId ? (s.library.entries.find((e) => e.id === s.selectedId)?.data ?? null) : null,
  );
  const storeChaldea = useMemo(
    () => (selectedEntryData ? readChaldeaConfig(selectedEntryData) : null),
    [selectedEntryData],
  );
  const effectiveFormation =
    formationProp !== undefined
      ? formationProp
      : storeChaldea?.kind === 'ready'
        ? (storeChaldea.value.formation ?? null)
        : null;
  const effectiveRegion: ChaldeaRegion =
    regionProp ??
    (storeChaldea?.kind === 'ready' ? storeChaldea.value.region : null) ??
    chaldeaRegionForFga(String(selectedEntryData?.battle_config_server ?? '')) ??
    'cn';

  const [fetchedEntries, setFetchedEntries] = useState<Record<string, CatalogEntry>>({});
  const svtSignature = useMemo(() => {
    if (!effectiveFormation) return '';
    return [
      ...new Set(
        effectiveFormation.slots
          .map((s) => s.svtId)
          .filter((id): id is number => typeof id === 'number' && id > 0),
      ),
    ].join(',');
  }, [effectiveFormation]);

  useEffect(() => {
    if (!svtSignature || !effectiveFormation) return;
    const ids = svtSignature.split(',').map(Number);
    const missing = ids.filter(
      (id) => !(entriesProp && `servant:${id}` in entriesProp) && !(`servant:${id}` in fetchedEntries),
    );
    if (missing.length === 0) return;
    const controller = new AbortController();
    void queryChaldeaCatalog({ kind: 'servant', region: effectiveRegion, ids: missing, limit: 20 }, controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return;
        setFetchedEntries((prev) => ({
          ...prev,
          ...Object.fromEntries(res.entries.map((entry) => [`servant:${entry.id}`, entry])),
        }));
      })
      .catch(() => {
        // Offline fallback keeps slot numbers readable.
      });
    return () => controller.abort();
  }, [svtSignature, effectiveFormation, effectiveRegion, entriesProp, fetchedEntries]);

  const effectiveEntries = useMemo<Record<string, CatalogEntry>>(
    () => ({ ...fetchedEntries, ...(entriesProp ?? {}) }),
    [fetchedEntries, entriesProp],
  );

  let values: SpamSlot[] | null = null;
  try {
    values = decodeSpam(source);
  } catch {
    /* Preserve unsupported imports until explicit reset. */
  }
  const current = values;
  const activePreset = current ? detectUniformSpamPreset(current) : null;

  const applyPreset = (mode: string) => {
    if (!current) return;
    onChanged(
      JSON.stringify(
        current.map((servant) => ({
          ...servant,
          np: { ...servant.np, spam: mode, waves: [1, 2, 3] },
          skills: servant.skills.map((skill) => ({
            ...skill,
            spam: mode,
            target: 'Self',
            waves: [1, 2, 3],
          })),
        })),
      ),
    );
  };

  return (
    <section className="fga-spam-page space-y-3">
      <label className="fga-support-switch fga-config-card" data-testid="spam-auto-choose-target">
        <span className="min-w-0 flex-1">
          <span className="block font-medium text-text-primary">
            {t('settings.auto_choose_target')}
          </span>
          <small className="mt-1 block text-xs text-text-secondary">
            {t('spam.autoChooseTargetHint')}
          </small>
        </span>
        <SwitchInput
          aria-label={t('settings.auto_choose_target')}
          checked={autoChooseTarget}
          onChange={(event) => onTargetChanged(event.target.checked)}
        />
      </label>

      {!current ? (
        <div className="fga-config-card p-4 space-y-2">
          <p role="alert" className="text-xs text-error">
            {t('spam.unsupported')}
          </p>
          <button
            type="button"
            className="rounded-lg border border-border bg-bg-primary px-3 py-1.5 text-xs font-medium text-text-primary hover:bg-bg-hover"
            onClick={() => onChanged(JSON.stringify(decodeSpam()))}
          >
            {t('spam.reset')}
          </button>
        </div>
      ) : (
        <>
          {/* Spam section hint & top-level quick presets */}
          <div
            className="rounded-2xl border border-border bg-bg-secondary p-3.5 space-y-2.5"
            data-testid="spam-presets-section"
          >
            <p className="text-xs text-text-secondary" data-testid="spam-section-hint">
              {t('spam.hint')}
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-semibold text-text-secondary">{t('spam.presets')}</span>
              {spamModes.map((mode) => {
                const pressed = activePreset === mode;
                return (
                  <button
                    type="button"
                    key={mode}
                    data-testid={`spam-preset-${mode}`}
                    aria-pressed={pressed}
                    onClick={() => applyPreset(mode)}
                    className={clsx(
                      'inline-flex min-h-[34px] items-center rounded-full px-3 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
                      pressed
                        ? 'accent-action'
                        : 'border border-border bg-bg-primary text-text-secondary hover:border-accent/40 hover:bg-bg-hover hover:text-text-primary',
                    )}
                  >
                    {t(`spam.preset.${mode}`)}
                  </button>
                );
              })}
            </div>
          </div>

          {/* 1~6 Slot Selector with active badge & servant name */}
          <div className="fga-spam-slots !border-0 !p-0 flex-wrap" data-testid="spam-slots-bar">
            <span className="text-xs font-semibold text-text-secondary">{t('spam.servant')}</span>
            {current.map((slotData, i) => {
              const enabledCount = countEnabledSpamActions(slotData);
              const svtId = effectiveFormation?.slots[i]?.svtId;
              const svtName =
                typeof svtId === 'number' && svtId > 0
                  ? effectiveEntries[`servant:${svtId}`]?.name
                  : undefined;
              const isSelected = slot === i;
              const ariaParts = [
                t('cards.slot', { number: i + 1 }),
                ...(svtName ? [svtName] : []),
                ...(enabledCount > 0 ? [t('spam.slotEnabledCount', { count: enabledCount })] : []),
              ];
              return (
                <button
                  type="button"
                  key={i}
                  data-testid={`spam-slot-btn-${i + 1}`}
                  aria-label={ariaParts.join(' · ')}
                  aria-pressed={isSelected}
                  onClick={() => setSlot(i)}
                  className={clsx(
                    'relative inline-flex min-h-[42px] flex-col items-start justify-center gap-0.5 rounded-xl border px-3 py-1.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
                    isSelected
                      ? 'accent-action border-transparent'
                      : 'border-border bg-bg-secondary text-text-primary hover:border-accent/40 hover:bg-bg-hover',
                  )}
                >
                  <span className="flex items-center gap-1.5 text-xs font-semibold">
                    <span>#{i + 1}</span>
                    {enabledCount > 0 && (
                      <span
                        data-testid={`spam-slot-active-${i + 1}`}
                        className={clsx(
                          'inline-flex items-center gap-1 rounded-full px-1.5 py-0.2 text-[10px] font-bold',
                          isSelected
                            ? 'bg-on-accent/20 text-on-accent'
                            : 'bg-accent/12 text-accent',
                        )}
                      >
                        <span
                          aria-hidden="true"
                          className={clsx(
                            'h-1.5 w-1.5 rounded-full',
                            isSelected ? 'bg-on-accent' : 'bg-accent',
                          )}
                        />
                        <span>{enabledCount}</span>
                      </span>
                    )}
                  </span>
                  {svtName && (
                    <span
                      className={clsx(
                        'max-w-[88px] truncate text-[11px] font-normal',
                        isSelected ? 'text-on-accent/90' : 'text-text-secondary',
                      )}
                    >
                      {svtName}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          <section className="fga-config-card">
            <ActionSettings
              key={`${slot}:np`}
              title={t('spam.np')}
              value={current[slot].np}
              skill={false}
              onChanged={(changes) => onChanged(updateSpam(current, slot, null, changes))}
            />
          </section>
          <section className="fga-config-card">
            {current[slot].skills.map((value, i) => (
              <ActionSettings
                key={`${slot}:${i}`}
                title={t('spam.skill', { number: i + 1 })}
                value={value}
                skill
                onChanged={(changes) => onChanged(updateSpam(current, slot, i, changes))}
              />
            ))}
          </section>
        </>
      )}
    </section>
  );
}
