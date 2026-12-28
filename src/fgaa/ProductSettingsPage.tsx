import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Swords, BookOpen, Sparkles, Cloud, Globe, ShieldCheck, Radio, Compass } from 'lucide-react';
import { SettingsPage as FrameworkSettings } from '@/components/SettingsPage';
import { GlobalSettingsPage, type FgaSubView } from './GlobalSettingsPage';
import { ChaldeaSettingsPage } from './ChaldeaSettingsPage';
import { AiSettingsSection } from './ai/AiSettingsSection';
import { WebDavSyncSettingsPage } from './sync/WebDavSyncSettingsPage';
import { UgcSettingsSection } from './ugc/UgcSettingsSection';
import { AndroidRuntimeStatusPanel } from './AndroidRuntimeStatusPanel';
import { AutomationComponentPanel } from './AutomationComponentPanel';
import {
  NavigationOtaSettingsSection,
  NavigationPacksSettingsPage,
} from './NavigationOtaSettingsSection';
import { DataPrivacySettingsSection } from './telemetry/DataPrivacySettingsSection';
import { AgentConsoleSettingsPage } from './agentConsole/AgentConsoleSettingsPage';

export function ProductSettingsPage({ active, onClose }: { active: boolean; onClose(): void }) {
  const { t } = useTranslation('fgaa');
  const android = '__FGAA_ANDROID__' in window;
  const [fgaSubView, setFgaSubView] = useState<FgaSubView | null>(null);
  const sections = useMemo(
    () => [
      {
        id: 'fgaa-fga',
        labelKey: 'fgaa:globals.fga',
        subtitle: t('settingsHub.fgaSubtitle'),
        icon: Swords,
        iconTone: 'accent' as const,
        group: 'core' as const,
        content: (
          <GlobalSettingsPage
            embedded
            requestedSubView={fgaSubView}
            onSubViewHandled={() => setFgaSubView(null)}
          />
        ),
      },
      {
        id: 'fgaa-ai',
        labelKey: 'fgaa:globals.ai',
        subtitle: t('settingsHub.aiSubtitle'),
        icon: Sparkles,
        iconTone: 'emerald' as const,
        group: 'core' as const,
        content: <AiSettingsSection embedded />,
      },
      {
        id: 'fgaa-chaldea',
        labelKey: 'fgaa:globals.chaldea',
        subtitle: t('settingsHub.chaldeaSubtitle'),
        icon: BookOpen,
        iconTone: 'amber' as const,
        group: 'core' as const,
        content: <ChaldeaSettingsPage active={active} embedded />,
      },
      {
        id: 'fgaa-sync',
        labelKey: 'fgaa:globals.sync',
        subtitle: t('settingsHub.syncSubtitle'),
        icon: Cloud,
        iconTone: 'accent' as const,
        group: 'system' as const,
        content: (
          <WebDavSyncSettingsPage
            embedded
            onJumpRepairStorage={() => setFgaSubView('storage')}
          />
        ),
      },
      {
        id: 'fgaa-ugc',
        labelKey: 'fgaa:globals.community',
        subtitle: t('settingsHub.ugcSubtitle'),
        icon: Globe,
        iconTone: 'emerald' as const,
        group: 'system' as const,
        content: <UgcSettingsSection embedded />,
      },
      {
        id: 'fgaa-navigation',
        labelKey: 'fgaa:nav.settings.navLabel',
        subtitle: t('nav.settings.navSubtitle'),
        icon: Compass,
        iconTone: 'accent' as const,
        group: 'system' as const,
        content: <NavigationPacksSettingsPage />,
      },
      {
        id: 'fgaa-agent-console',
        labelKey: 'fgaa:agentConsole.navLabel',
        subtitle: t('agentConsole.navSubtitle'),
        icon: Radio,
        iconTone: 'accent' as const,
        group: 'system' as const,
        content: <AgentConsoleSettingsPage />,
      },
      {
        id: 'fgaa-privacy',
        labelKey: 'fgaa:telemetry.privacy.navLabel',
        subtitle: t('telemetry.privacy.navSubtitle'),
        icon: ShieldCheck,
        iconTone: 'rose' as const,
        group: 'system' as const,
        content: <DataPrivacySettingsSection />,
      },
    ],
    [active, fgaSubView, t],
  );
  return (
    <div className="h-full min-h-0 flex flex-col">
      <FrameworkSettings
        embedded
        active={active}
        onClose={onClose}
        extraSections={sections}
        maintenanceExtra={
          <>
            <AutomationComponentPanel />
            <NavigationOtaSettingsSection />
            {android ? <AndroidRuntimeStatusPanel mode="maintenance" /> : null}
          </>
        }
        onJumpFgaSubView={(sub) => setFgaSubView(sub as FgaSubView)}
      />
    </div>
  );
}
