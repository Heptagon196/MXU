import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Swords, BookOpen, Sparkles, Cloud, Globe, ShieldCheck, Radio } from 'lucide-react';
import {
  SettingsPage as FrameworkSettings,
  useSettingsNestedSubpage,
} from '@/components/SettingsPage';
import {
  SettingsNavRow,
  SettingsPaneLayout,
  SettingsSectionBlock,
  SettingsSubpageHeader,
} from '@/components/settings/SettingsPrimitives';
import { GlobalSettingsPage, type FgaSubView } from './GlobalSettingsPage';
import { ChaldeaSettingsPage } from './ChaldeaSettingsPage';
import { AiSettingsSection } from './ai/AiSettingsSection';
import { WebDavSyncSettingsPage } from './sync/WebDavSyncSettingsPage';
import { UgcSettingsSection } from './ugc/UgcSettingsSection';
import { AndroidRuntimeStatusPanel } from './AndroidRuntimeStatusPanel';
import { AutomationComponentPanel } from './AutomationComponentPanel';
import { DataPrivacySettingsSection } from './telemetry/DataPrivacySettingsSection';
import { AgentConsoleSettingsPage } from './agentConsole/AgentConsoleSettingsPage';

export type ConnectSubView = 'sync' | 'agent-console' | 'ugc';

function CloudAndCollabSettingsPage({
  requestedSubView,
  onSubViewHandled,
  onJumpRepairStorage,
}: {
  requestedSubView?: ConnectSubView | null;
  onSubViewHandled?: () => void;
  onJumpRepairStorage: () => void;
}) {
  const { t } = useTranslation('fgaa');
  const android = typeof window !== 'undefined' && '__FGAA_ANDROID__' in window;
  const [subView, setSubView] = useState<ConnectSubView | null>(requestedSubView ?? null);
  useSettingsNestedSubpage(subView !== null);

  useEffect(() => {
    if (requestedSubView === undefined) return;
    setSubView(requestedSubView);
    onSubViewHandled?.();
  }, [requestedSubView, onSubViewHandled]);

  if (subView) {
    const title =
      subView === 'sync'
        ? t('globals.sync')
        : subView === 'agent-console'
          ? t('agentConsole.navLabel')
          : t('globals.community');
    return (
      <div className="flex h-full min-h-0 flex-col">
        {android ? (
          <SettingsSubpageHeader
            headerId="settings:connect-sub"
            depth={2}
            title={title}
            backLabel={t('settingsHub.cloudCollabLabel')}
            onBack={() => setSubView(null)}
          />
        ) : (
          <div className="shrink-0 px-4 pt-4">
            <div className="mx-auto w-full max-w-3xl">
              <SettingsSubpageHeader
                headerId="settings:connect-sub"
                depth={2}
                title={title}
                backLabel={t('settingsHub.cloudCollabLabel')}
                onBack={() => setSubView(null)}
              />
            </div>
          </div>
        )}
        <div className="min-h-0 flex-1 overflow-hidden">
          {subView === 'sync' ? (
            <WebDavSyncSettingsPage embedded onJumpRepairStorage={onJumpRepairStorage} />
          ) : subView === 'agent-console' ? (
            <AgentConsoleSettingsPage />
          ) : (
            <UgcSettingsSection embedded />
          )}
        </div>
      </div>
    );
  }

  return (
    <SettingsPaneLayout>
      <SettingsSectionBlock title={t('settingsHub.cloudCollabGroupTitle')}>
        <SettingsNavRow
          id="settings-sub-fgaa-sync"
          icon={Cloud}
          iconTone="accent"
          title={t('globals.sync')}
          subtitle={t('settingsHub.syncSubtitle')}
          onClick={() => setSubView('sync')}
        />
        <SettingsNavRow
          id="settings-sub-fgaa-agent-console"
          icon={Radio}
          iconTone="accent"
          title={t('agentConsole.navLabel')}
          subtitle={t('agentConsole.navSubtitle')}
          onClick={() => setSubView('agent-console')}
        />
        <SettingsNavRow
          id="settings-sub-fgaa-ugc"
          icon={Globe}
          iconTone="emerald"
          title={t('globals.community')}
          subtitle={t('settingsHub.ugcSubtitle')}
          onClick={() => setSubView('ugc')}
        />
      </SettingsSectionBlock>
    </SettingsPaneLayout>
  );
}

export function ProductSettingsPage({ active, onClose }: { active: boolean; onClose(): void }) {
  const { t } = useTranslation('fgaa');
  const android = typeof window !== 'undefined' && '__FGAA_ANDROID__' in window;
  const [fgaSubView, setFgaSubView] = useState<FgaSubView | null>(null);
  const [connectSubView, setConnectSubView] = useState<ConnectSubView | null | undefined>(undefined);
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
        id: 'fgaa-connect',
        labelKey: 'fgaa:settingsHub.cloudCollabLabel',
        subtitle: t('settingsHub.cloudCollabSubtitle'),
        icon: Cloud,
        iconTone: 'accent' as const,
        group: 'system' as const,
        content: (
          <CloudAndCollabSettingsPage
            requestedSubView={connectSubView}
            onSubViewHandled={() => setConnectSubView(undefined)}
            onJumpRepairStorage={() => setFgaSubView('storage')}
          />
        ),
      },
    ],
    [active, connectSubView, fgaSubView, t],
  );
  const maintenanceSubpages = useMemo(
    () => [
      {
        id: 'fgaa-privacy',
        labelKey: 'fgaa:telemetry.privacy.navLabel',
        subtitle: t('telemetry.privacy.navSubtitle'),
        icon: ShieldCheck,
        iconTone: 'rose' as const,
        content: <DataPrivacySettingsSection />,
      },
    ],
    [t],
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
            {android ? <AndroidRuntimeStatusPanel mode="maintenance" /> : null}
          </>
        }
        maintenanceSubpages={maintenanceSubpages}
        onJumpFgaSubView={(sub) => setFgaSubView(sub as FgaSubView)}
        onJumpConnectSubView={(sub) => setConnectSubView(sub as ConnectSubView | null)}
      />
    </div>
  );
}
