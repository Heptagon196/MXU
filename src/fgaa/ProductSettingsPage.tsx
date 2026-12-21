import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Swords, BookOpen, Sparkles, Cloud, Globe } from 'lucide-react';
import { SettingsPage as FrameworkSettings } from '@/components/SettingsPage';
import { GlobalSettingsPage, type FgaSubView } from './GlobalSettingsPage';
import { ChaldeaSettingsPage } from './ChaldeaSettingsPage';
import { AiSettingsSection } from './ai/AiSettingsSection';
import { WebDavSyncSettingsPage } from './sync/WebDavSyncSettingsPage';
import { UgcSettingsSection } from './ugc/UgcSettingsSection';
import { AndroidRuntimeStatusPanel } from './AndroidRuntimeStatusPanel';
import { AutomationComponentPanel } from './AutomationComponentPanel';

export function ProductSettingsPage({ active, onClose }: { active: boolean; onClose(): void }) {
  useTranslation('fgaa');
  const android = '__FGAA_ANDROID__' in window;
  const [fgaSubView, setFgaSubView] = useState<FgaSubView | null>(null);
  const sections = useMemo(
    () => [
      {
        id: 'fgaa-fga',
        labelKey: 'fgaa:globals.fga',
        subtitle: '战斗偏好、停止条件、微调与运行时',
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
        subtitle: 'API 服务商、密钥凭据、双模型与压缩',
        icon: Sparkles,
        iconTone: 'emerald' as const,
        group: 'core' as const,
        content: <AiSettingsSection embedded />,
      },
      {
        id: 'fgaa-chaldea',
        labelKey: 'fgaa:globals.chaldea',
        subtitle: '数据更新策略、镜像加速与图鉴交互',
        icon: BookOpen,
        iconTone: 'amber' as const,
        group: 'core' as const,
        content: <ChaldeaSettingsPage active={active} embedded />,
      },
      {
        id: 'fgaa-sync',
        labelKey: 'fgaa:globals.sync',
        subtitle: 'WebDAV 跨端同步、客户端加密、冲突处理与本地恢复点',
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
        subtitle: 'GitHub Discussions 社区源、个人令牌（PAT）与网络代理',
        icon: Globe,
        iconTone: 'emerald' as const,
        group: 'system' as const,
        content: <UgcSettingsSection embedded />,
      },
    ],
    [active, fgaSubView],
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
        onJumpFgaSubView={(sub) => setFgaSubView(sub as FgaSubView)}
      />
    </div>
  );
}
