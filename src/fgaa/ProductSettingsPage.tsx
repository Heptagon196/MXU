import { lazy, Suspense, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Swords, BookOpen, Sparkles } from 'lucide-react';
import { GlobalSettingsPage, type FgaSubView } from './GlobalSettingsPage';
import { ChaldeaSettingsPage } from './ChaldeaSettingsPage';
import { AiSettingsSection } from './ai/AiSettingsSection';
import { AndroidRuntimeStatusPanel } from './AndroidRuntimeStatusPanel';
const FrameworkSettings = lazy(async () => ({
  default: (await import('@/components/SettingsPage')).SettingsPage,
}));

export function ProductSettingsPage({ active, onClose }: { active: boolean; onClose(): void }) {
  const { t } = useTranslation('fgaa');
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
    ],
    [active, fgaSubView],
  );
  return (
    <div className="h-full min-h-0 flex flex-col">
      <Suspense fallback={<p role="status" className="p-4 text-sm text-text-secondary">{t('globals.loading')}</p>}>
        <FrameworkSettings
          embedded
          active={active}
          onClose={onClose}
          extraSections={sections}
          maintenanceExtra={android ? <AndroidRuntimeStatusPanel mode="maintenance" /> : undefined}
          onJumpFgaSubView={(sub) => setFgaSubView(sub as FgaSubView)}
        />
      </Suspense>
    </div>
  );
}
