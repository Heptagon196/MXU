import { lazy, Suspense, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { Swords, BookOpen, Sparkles } from 'lucide-react';
import { GlobalSettingsPage } from './GlobalSettingsPage';
import { ChaldeaSettingsPage } from './ChaldeaSettingsPage';
import { AiSettingsSection } from './ai/AiSettingsSection';
const FrameworkSettings = lazy(async () => ({ default: (await import('@/components/SettingsPage')).SettingsPage }));

export function ProductSettingsPage({ active, onClose }: { active: boolean; onClose(): void }) {
  const { t } = useTranslation('fgaa');
  const sections = useMemo(() => [
    { id:'fgaa-fga', labelKey:'fgaa:globals.fga', icon:Swords, content:<GlobalSettingsPage embedded /> },
    { id:'fgaa-chaldea', labelKey:'fgaa:globals.chaldea', icon:BookOpen, content:<ChaldeaSettingsPage active={active} embedded /> },
    { id:'fgaa-ai', labelKey:'fgaa:globals.ai', icon:Sparkles, content:<AiSettingsSection embedded /> },
  ], [active]);
  return <div className="h-full min-h-0 flex flex-col">
    <Suspense fallback={<p role="status">{t('globals.loading')}</p>}>
      <FrameworkSettings embedded onClose={onClose} extraSections={sections} />
    </Suspense>
  </div>;
}
