import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { FgaConfig } from './battleLibrary';
import { hasLegacyConfiguration } from './legacyConfig';

export function LegacySettings({ data, children }: { data: FgaConfig; children: ReactNode }) {
  const { t } = useTranslation('fgaa');
  const configured = hasLegacyConfiguration(data);
  const [expanded, setExpanded] = useState(configured);
  useEffect(() => { if (configured) setExpanded(true); }, [configured]);
  return (
    <details
      className="fga-config-card"
      open={expanded}
      onToggle={event => setExpanded(event.currentTarget.open)}
    >
      <summary className="cursor-pointer px-5 py-4 font-medium text-text-primary">
        {t('legacy.title')}
        {configured && <span className="ml-2 text-sm text-text-secondary">{t('legacy.configured')}</span>}
      </summary>
      {expanded && <div className="space-y-4 px-4 pb-4">
        <p className="text-sm text-text-secondary">{t('legacy.description')}</p>
        {children}
      </div>}
    </details>
  );
}
