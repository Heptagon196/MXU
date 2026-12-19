import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown } from 'lucide-react';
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
      <summary className="flex list-none cursor-pointer items-center justify-between gap-3 px-4 py-3.5 text-sm font-medium text-text-primary hover:bg-bg-hover/60 transition-colors [&::-webkit-details-marker]:hidden">
        <span className="flex items-center gap-2 min-w-0">
          <span>{t('legacy.title')}</span>
          {configured && (
            <span className="rounded-full bg-accent/12 px-2 py-0.5 text-[11px] font-medium text-accent">
              {t('legacy.configured')}
            </span>
          )}
        </span>
        <ChevronDown
          size={16}
          className={`shrink-0 text-text-muted transition-transform duration-150 ${expanded ? 'rotate-180' : ''}`}
          aria-hidden="true"
        />
      </summary>
      {expanded && (
        <div className="space-y-4 border-t border-border/70 px-4 py-4">
          <p className="text-xs text-text-secondary">{t('legacy.description')}</p>
          {children}
        </div>
      )}
    </details>
  );
}
