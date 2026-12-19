import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';
import { SwitchButton } from '@/components/FormControls';

export function DisplayCutoutSetting() {
  const { t } = useTranslation();
  const [avoid, setAvoid] = useState(false);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState(false);
  useEffect(() => {
    let active = true;
    invoke<boolean>('fgaa_display_cutout').then(value => {
      if (active) setAvoid(value);
    }).catch(() => { if (active) setError(true); })
      .finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, []);
  const change = async (value: boolean) => {
    setBusy(true); setError(false);
    try { setAvoid(await invoke<boolean>('fgaa_display_cutout', { avoid: value })); }
    catch { setError(true); }
    finally { setBusy(false); }
  };
  return <div className="bg-bg-secondary rounded-xl p-4 border border-border">
    <div className="flex items-center justify-between gap-3">
      <div>
        <span className="font-medium text-text-primary">{t('settings.avoidDisplayCutout')}</span>
        <p className="text-xs text-text-muted mt-0.5">{t('settings.avoidDisplayCutoutHint')}</p>
      </div>
      <SwitchButton value={avoid} disabled={busy} onChange={change} aria-label={t('settings.avoidDisplayCutout')} />
    </div>
    {error && <p role="alert" className="text-xs text-error mt-2">{t('settings.displayCutoutError')}</p>}
  </div>;
}
