import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { settingsSelectClass } from '@/components/settings/SettingsPrimitives';
import {
  fetchQuestBattlePreview,
  simulationRequest,
  type QuestBattlePreview,
} from './chaldeaSimulation';
import type { ChaldeaRegion } from './chaldeaConfig';

export function summarizeQuestVariantPreview(
  preview: QuestBattlePreview,
  t: TFunction<'fgaa'>,
): string {
  if (!preview.stages || preview.stages.length === 0) return '';
  const totalWaves = preview.stages.length;
  return preview.stages
    .map((stage, stageIdx) => {
      const grouped = new Map<string, { count: number; maxHp: number }>();
      for (const enemy of stage.enemies) {
        const label = enemy.name.trim();
        if (!label) continue;
        const prev = grouped.get(label);
        if (prev) {
          prev.count += 1;
          prev.maxHp = Math.max(prev.maxHp, enemy.hp);
        } else {
          grouped.set(label, { count: 1, maxHp: enemy.hp });
        }
      }
      const isFinalWave = stageIdx === totalWaves - 1;
      const parts = Array.from(grouped.entries())
        .slice(0, 2)
        .map(([name, info]) => {
          const countPart = info.count > 1 ? `×${info.count}` : '';
          const hpPart =
            isFinalWave && info.count === 1 && info.maxHp > 0
              ? ` (${info.maxHp.toLocaleString()})`
              : '';
          return `${name}${countPart}${hpPart}`;
        });
      if (grouped.size > 2) parts.push('…');
      const enemiesText = parts.join('、') || String(stage.enemies.length);
      return t('battleDetail.variantWaveEnemies', {
        wave: stage.wave,
        enemies: enemiesText,
      });
    })
    .join(' / ');
}

export function shouldShowQuestVariantSelector(
  hashes: string[] | null,
  selectedValue?: string,
): boolean {
  if (hashes !== null) {
    if (hashes.length >= 2) return true;
    // Keep selector visible if a legacy/mismatched value is already persisted so user can clear or fix it.
    if (selectedValue && hashes.length > 0 && !hashes.includes(selectedValue)) return true;
    if (selectedValue && hashes.length === 0) return true;
    return false;
  }
  return Boolean(selectedValue);
}

/** Remount on region/id/phase changes so an old response cannot edit a new target. */
export function QuestVariantSettings({
  region,
  questId,
  phase,
  value,
  onChange,
}: {
  region: ChaldeaRegion;
  questId: number;
  phase: number;
  value?: string;
  onChange(value: string): void;
}) {
  const { t } = useTranslation('fgaa');
  const [hashes, setHashes] = useState<string[] | null>(null);
  const [summaries, setSummaries] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const controllerRef = useRef<AbortController | null>(null);

  useEffect(() => {
    const control = new AbortController();
    controllerRef.current = control;
    setBusy(true);
    setHashes(null);
    setSummaries({});

    const probe = async () => {
      try {
        const result = await simulationRequest(
          'questVariants',
          { region, questId, phase },
          control.signal,
        );
        if (control.signal.aborted) return;
        const data = result as {
          region?: unknown;
          questId?: unknown;
          phase?: unknown;
          enemyHashes?: unknown;
        };
        if (
          !data ||
          data.region !== region ||
          data.questId !== questId ||
          data.phase !== phase ||
          !Array.isArray(data.enemyHashes) ||
          !data.enemyHashes.every((hash) => typeof hash === 'string' && hash.length > 0)
        ) {
          setHashes([]);
          return;
        }
        const uniqueHashes = [...new Set(data.enemyHashes)];
        setHashes(uniqueHashes);

        if (uniqueHashes.length >= 2) {
          const previewResults = await Promise.allSettled(
            uniqueHashes.map(async (hash) => {
              const preview = await fetchQuestBattlePreview(
                { region, questId, phase, enemyHash: hash },
                control.signal,
              );
              return [hash, summarizeQuestVariantPreview(preview, t)] as const;
            }),
          );
          if (control.signal.aborted) return;
          const nextSummaries: Record<string, string> = {};
          for (const item of previewResults) {
            if (item.status === 'fulfilled' && item.value[1]) {
              nextSummaries[item.value[0]] = item.value[1];
            }
          }
          setSummaries(nextSummaries);
        }
      } catch {
        // Silent background fallback when offline/data unavailable; default selection stays intact.
        if (!control.signal.aborted) {
          setHashes(null);
        }
      } finally {
        if (controllerRef.current === control) {
          setBusy(false);
        }
      }
    };

    void probe();
    return () => {
      control.abort();
    };
  }, [region, questId, phase, t]);

  if (!shouldShowQuestVariantSelector(hashes, value)) {
    return null;
  }

  const options = hashes ?? [];
  const hasUnknownValue = Boolean(value && !options.includes(value));

  return (
    <div className="space-y-1.5" data-testid="quest-variant-settings">
      <label className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:justify-between sm:gap-3 text-xs font-medium text-text-secondary">
        <span className="shrink-0">{t('catalog.enemyVariant')}</span>
        <select
          aria-label={t('catalog.enemyVariant')}
          className={`${settingsSelectClass} min-h-[36px] py-1 text-xs sm:max-w-[70%]`}
          value={value ?? ''}
          disabled={busy}
          onChange={(e) => onChange(e.target.value)}
        >
          <option value="">{t('catalog.chooseEnemyVariant')}</option>
          {hasUnknownValue && value && (
            <option value={value}>{t('formation.unresolvedVersion')}</option>
          )}
          {options.map((hash, index) => {
            const summary = summaries[hash];
            const label = summary
              ? t('battleDetail.variantSummary', { index: index + 1, summary })
              : t('battleDetail.variantIndex', { index: index + 1 });
            return (
              <option key={hash} value={hash} title={label}>
                {label}
              </option>
            );
          })}
        </select>
      </label>
      {options.length >= 2 && (
        <p className="text-xs text-text-muted">
          {t('battleDetail.variantMultiHint', { count: options.length })}
        </p>
      )}
    </div>
  );
}
