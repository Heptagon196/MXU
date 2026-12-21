import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formButtonClass, formInputClass } from '@/components/FormControls';
import { simulationRequest } from './chaldeaSimulation';
import type { ChaldeaRegion } from './chaldeaConfig';

/** Remount on region/id/phase changes so an old response cannot edit a new target. */
export function QuestVariantSettings({ region, questId, phase, value, onChange }: {
  region: ChaldeaRegion; questId: number; phase: number; value?: string; onChange(value: string): void;
}) {
  const { t } = useTranslation('fgaa');
  const [hashes, setHashes] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  const load = async () => {
    const control = new AbortController(); controller.current = control;
    setBusy(true); setError('');
    try {
      const result = await simulationRequest('questVariants', { region, questId, phase }, control.signal);
      if (control.signal.aborted) return;
      const data = result as { region?: unknown; questId?: unknown; phase?: unknown; enemyHashes?: unknown };
      if (!data || data.region !== region || data.questId !== questId || data.phase !== phase ||
        !Array.isArray(data.enemyHashes) || !data.enemyHashes.every(hash => typeof hash === 'string' && hash.length > 0))
        throw Error('invalid_quest_variants');
      setHashes([...new Set(data.enemyHashes)]);
    } catch (reason) {
      if (!control.signal.aborted) setError(reason instanceof Error ? reason.message : 'quest_data_unavailable');
    } finally { if (controller.current === control) setBusy(false); }
  };
  return <div className="space-y-2">
    <label className="flex items-center justify-between gap-3">{t('catalog.enemyVariant')}
      <select aria-label={t('catalog.enemyVariant')} className={formInputClass} value={value ?? ''} disabled={busy} onChange={e => onChange(e.target.value)}>
        <option value="">{t('catalog.chooseEnemyVariant')}</option>
        {[...new Set([...(value ? [value] : []), ...(hashes ?? [])])].map(hash => <option key={hash} value={hash}>{hash}</option>)}
      </select>
    </label>
    <p className="text-sm text-text-secondary">{t('catalog.enemyVariantHint')}</p>
    <button type="button" className={formButtonClass} disabled={busy} onClick={() => void load()}>{t('catalog.loadEnemyVariants')}</button>
    {busy && <button type="button" className={formButtonClass} onClick={() => { controller.current?.abort(); setBusy(false); }}>{t('simulation.cancel')}</button>}
    {hashes?.length === 0 && <p>{t('catalog.noEnemyVariants')}</p>}
    {error && <p role="alert">{t('simulation.otherError', { code: error })}</p>}
  </div>;
}
