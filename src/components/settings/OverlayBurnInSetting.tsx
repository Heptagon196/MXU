import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { PanelLeftClose, Shield } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { SwitchButton } from '@/components/FormControls';

export interface OverlayBurnInSettings {
  enabled: boolean;
  edgeTuck: boolean;
}

const DEFAULT_SETTINGS: OverlayBurnInSettings = {
  enabled: true,
  edgeTuck: true,
};

export function OverlayBurnInSetting() {
  const { t } = useTranslation();
  const [settings, setSettings] = useState<OverlayBurnInSettings>(DEFAULT_SETTINGS);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState(false);

  useEffect(() => {
    let active = true;
    invoke<OverlayBurnInSettings>('fgaa_overlay_burn_in_settings')
      .then((value) => {
        if (active && value) {
          setSettings({
            enabled: Boolean(value.enabled),
            edgeTuck: Boolean(value.edgeTuck),
          });
        }
      })
      .catch(() => {
        if (active) setError(true);
      })
      .finally(() => {
        if (active) setBusy(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const update = async (patch: Partial<OverlayBurnInSettings>) => {
    setBusy(true);
    setError(false);
    try {
      const next = await invoke<OverlayBurnInSettings>('fgaa_overlay_burn_in_settings', patch);
      if (next) {
        setSettings({
          enabled: Boolean(next.enabled),
          edgeTuck: Boolean(next.edgeTuck),
        });
      }
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="bg-bg-secondary rounded-xl border border-border divide-y divide-border/70">
      <div className="p-4">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <Shield className="w-5 h-5 text-accent shrink-0" aria-hidden="true" />
            <div className="min-w-0">
              <span className="font-medium text-text-primary">
                {t('settings.overlayBurnInProtection')}
              </span>
              <p className="text-xs text-text-muted mt-0.5">
                {t('settings.overlayBurnInProtectionHint')}
              </p>
            </div>
          </div>
          <SwitchButton
            value={settings.enabled}
            disabled={busy}
            onChange={(value) => update({ enabled: value })}
            aria-label={t('settings.overlayBurnInProtection')}
          />
        </div>
      </div>

      <div className="p-4">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <PanelLeftClose className="w-5 h-5 text-accent shrink-0" aria-hidden="true" />
            <div className="min-w-0">
              <span className="font-medium text-text-primary">
                {t('settings.overlayEdgeTuck')}
              </span>
              <p className="text-xs text-text-muted mt-0.5">
                {t('settings.overlayEdgeTuckHint')}
              </p>
            </div>
          </div>
          <SwitchButton
            value={settings.enabled && settings.edgeTuck}
            disabled={busy || !settings.enabled}
            onChange={(value) => update({ edgeTuck: value })}
            aria-label={t('settings.overlayEdgeTuck')}
          />
        </div>
        {error && (
          <p role="alert" className="text-xs text-error mt-2">
            {t('settings.overlayBurnInError')}
          </p>
        )}
      </div>
    </div>
  );
}
