import { useTranslation } from 'react-i18next';
import catalog from '@/i18n/locales/fgaa-materials.json';
import { pickLocalizedLookup, type LocalizedLookupEntry } from './supportNames';

const materials = catalog as Record<string, LocalizedLookupEntry>;
const numeric = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

export function BattleRunStatistics({ value }: { value: unknown }) {
  const { t, i18n } = useTranslation('fgaa');
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const battle = value as Record<string, unknown>;
  const number = new Intl.NumberFormat(i18n.language, { maximumFractionDigits: 2 });
  const unavailable = t('runtime.statistics.unavailable');
  const count = (value: unknown) => (numeric(value) ? number.format(value) : unavailable);
  const duration = (value: unknown) => {
    if (!numeric(value)) return unavailable;
    const seconds = Math.floor(value / 1000);
    return `${Math.floor(seconds / 3600)}:${String(Math.floor(seconds / 60) % 60).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
  };
  // Also tolerate older hosts that sent upstream's initial sentinel for zero runs.
  const sampled = numeric(battle.runs) && battle.runs > 0;
  const rows = [
    ['runs', count(battle.runs)],
    ['refills', count(battle.refills)],
    ['ceDrops', count(battle.ceDrops)],
    ['withdraws', count(battle.withdraws)],
    ['totalTime', duration(battle.totalTimeMs)],
    ['averageTime', sampled ? duration(battle.averageTimeMs) : unavailable],
    ['minTurns', sampled && battle.minTurns !== 2147483647 ? count(battle.minTurns) : unavailable],
    ['maxTurns', sampled ? count(battle.maxTurns) : unavailable],
    ['averageTurns', sampled ? count(battle.averageTurns) : unavailable],
  ];
  const drops =
    battle.materials && typeof battle.materials === 'object' && !Array.isArray(battle.materials)
      ? Object.entries(battle.materials).filter(([, value]) => numeric(value))
      : [];
  return (
    <details className="mt-1">
      <summary className="cursor-pointer text-text-secondary">
        {t('runtime.statistics.title')}
      </summary>
      <div className="mt-2 max-h-56 overflow-auto rounded-lg border border-border bg-bg-primary p-3">
        <dl className="grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-3 lg:grid-cols-5">
          {rows.map(([key, value]) => (
            <div key={key} className="min-w-0">
              <dt className="text-xs text-text-secondary">{t(`runtime.statistics.${key}`)}</dt>
              <dd className="break-words tabular-nums text-text-primary">{value}</dd>
            </div>
          ))}
        </dl>
        <h3 className="mt-3 text-xs text-text-secondary">{t('runtime.statistics.materials')}</h3>
        {drops.length ? (
          <dl className="mt-1 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
            {drops.map(([id, amount]) => (
              <div key={id} className="flex min-w-0 justify-between gap-2">
                <dt className="break-words">
                  {pickLocalizedLookup(materials[id], i18n.language, id)}
                </dt>
                <dd className="shrink-0 tabular-nums">{count(amount)}</dd>
              </div>
            ))}
          </dl>
        ) : (
          <p className="mt-1 text-text-secondary">{t('runtime.statistics.noMaterials')}</p>
        )}
      </div>
    </details>
  );
}
