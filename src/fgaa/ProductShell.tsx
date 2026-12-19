import { useEffect, useState, type ReactNode } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';
import { Home, BookOpen, ListChecks, Swords, Settings, Sparkles } from 'lucide-react';
import './i18n';
import './productShell.css';
import { BattleLibraryPage } from './BattleLibraryPage';
import { ProductSettingsPage } from './ProductSettingsPage';
import { AiAssistantPage } from './ai/AiAssistantPage';
import { useBattleStore } from './battleStore';
import { useAppStore } from '@/stores/appStore';
import { useFgaaSettingsStore } from '@/stores/fgaaSettingsStore';
import { RuntimeStatus } from './RuntimeStatus';
import { ChaldeaPage } from './ChaldeaPage';
import { TitleBar } from '@/components/TitleBar';
import { withBattleChoices, taskOptionKey, refillResources } from './taskInterface';

const allPages = [
  { id: 'home', icon: Home },
  { id: 'automation', icon: ListChecks },
  { id: 'battle', icon: Swords },
  { id: 'chaldea', icon: BookOpen },
  { id: 'assistant', icon: Sparkles },
  { id: 'settings', icon: Settings },
] as const;
type Page = (typeof allPages)[number]['id'];

/** Feature pages are independent of MXU's original per-instance TabBar. */
export function ProductShell({ children }: { children: (automationVisible: boolean, mobileSurface?: 'home' | 'automation') => ReactNode }) {
  useEffect(() => {
    if (!('__FGAA_ANDROID__' in window)) return;
    const sync = () => {
      void invoke('fgaa_android_system_theme', {
        dark: document.documentElement.classList.contains('dark'),
      }).catch((error) => console.warn('Android system theme sync failed', error));
    };
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    window.addEventListener('focus', sync);
    sync();
    return () => {
      observer.disconnect();
      window.removeEventListener('focus', sync);
    };
  }, []);
  const { t } = useTranslation('fgaa');
  const android = '__FGAA_ANDROID__' in window;
  const pages = allPages.filter(item =>
    android ? item.id !== 'assistant' : item.id !== 'home',
  );
  const [page, setPage] = useState<Page>(android ? 'home' : 'automation');
  const currentPage = useAppStore((state) => state.currentPage);
  useEffect(() => {
    if (currentPage !== 'settings') return;
    setPage('settings');
    useAppStore.getState().setCurrentPage('main');
  }, [currentPage]);
  const dirty = useBattleStore((state) => state.dirty);
  const recoveryDraft = useBattleStore((state) => state.recoveryDraft);
  const library = useBattleStore((state) => state.library);
  const hideSQ = useFgaaSettingsStore((state) => state.values.hide_sq_in_ap_resources);
  const pi = useAppStore((state) => state.projectInterface);
  useEffect(() => {
    if (!pi || pi.name !== 'FGAA') return;
    const next = withBattleChoices(pi, library);
    const key = taskOptionKey('Battle', 'refill_resource');
    const refill = next.option?.[key];
    if (refill && (refill.type === 'select' || refill.type === undefined)) {
      next.option = {
        ...next.option,
        [key]: {
          ...refill,
          cases: refillResources
            .filter((name) => !hideSQ || name !== 'SQ')
            .map((name) => ({ name, label: `$tasks.refill.${name}` })),
        },
      };
    }
    if (JSON.stringify(next.option) !== JSON.stringify(pi.option))
      useAppStore.getState().setProjectInterface(next);
  }, [pi, library, hideSQ]);
  useEffect(() => {
    const preventLoss = (event: BeforeUnloadEvent) => {
      if (dirty || recoveryDraft) {
        event.preventDefault();
        event.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', preventLoss);
    return () => window.removeEventListener('beforeunload', preventLoss);
  }, [dirty, recoveryDraft]);
  return (
    <div className={`fgaa-product-shell h-full flex flex-col bg-bg-primary text-text-primary ${'__FGAA_ANDROID__' in window ? 'fgaa-product-shell-mobile' : ''}`}>
      {!('__FGAA_ANDROID__' in window) && <TitleBar />}
      {android && (
        <div className="flex items-center justify-between border-b border-border bg-bg-secondary px-3 py-1.5 text-xs">
          <span className="font-medium text-text-primary">FGAA</span>
          <button
            type="button"
            id="fgaa-android-assistant-entry"
            onClick={() => setPage(page === 'assistant' ? 'home' : 'assistant')}
            className={`inline-flex items-center gap-1 rounded px-2 py-1 ${page === 'assistant' ? 'bg-bg-active text-accent' : 'text-text-secondary hover:bg-bg-hover'}`}
          >
            <Sparkles size={14} />
            <span>{t('aiTab')}</span>
          </button>
        </div>
      )}
      <nav
        role="tablist"
        aria-label={t('navigation')}
        className={`fgaa-product-navigation flex shrink-0 overflow-x-auto gap-1 border-b border-border bg-bg-secondary px-3 py-2 ${'__FGAA_ANDROID__' in window ? 'fgaa-product-navigation-bottom' : ''}`}
      >
        {pages.map(({ id, icon: Icon }, index) => (
          <button
            key={id}
            id={`fgaa-tab-${id}`}
            role="tab"
            aria-label={t(id === 'settings' ? 'globalSettingsTab' : id)}
            aria-selected={page === id}
            aria-controls={`fgaa-page-${id}`}
            tabIndex={page === id ? 0 : -1}
            onClick={() => setPage(id)}
            onKeyDown={(event) => {
              const next =
                event.key === 'ArrowRight'
                  ? (index + 1) % pages.length
                  : event.key === 'ArrowLeft'
                    ? (index + pages.length - 1) % pages.length
                    : event.key === 'Home'
                      ? 0
                      : event.key === 'End'
                        ? pages.length - 1
                        : null;
              if (next === null) return;
              event.preventDefault();
              setPage(pages[next].id);
              document.getElementById(`fgaa-tab-${pages[next].id}`)?.focus();
            }}
            className={`inline-flex shrink-0 whitespace-nowrap items-center gap-2 rounded-md px-4 py-2 text-sm transition-colors ${page === id ? 'bg-bg-active text-accent' : 'text-text-secondary hover:bg-bg-hover'}`}
          >
            <Icon size={16} />
            <span className="fgaa-navigation-label">{t(id === 'settings' ? 'globalSettingsTab' : id === 'assistant' ? 'aiTab' : id)}</span>
            {id === 'battle' && dirty && <span className="fgaa-navigation-dirty" aria-label={t('unsaved')}>•</span>}
          </button>
        ))}
      </nav>
      <div
        id="fgaa-page-settings"
        role="tabpanel"
        aria-labelledby="fgaa-tab-settings"
        hidden={page !== 'settings'}
        className="flex-1 min-h-0 overflow-hidden"
      >
        <ProductSettingsPage
          active={page === 'settings'}
          onClose={() => setPage('automation')}
        />
      </div>
      {/* Keep the original app mounted: running tasks and instance state survive page changes. */}
      <div
        id={page === 'home' ? 'fgaa-page-home' : 'fgaa-page-automation'}
        role="tabpanel"
        aria-labelledby={page === 'home' ? 'fgaa-tab-home' : 'fgaa-tab-automation'}
        hidden={page !== 'automation' && page !== 'home'}
        className="flex-1 min-h-0"
      >
        <div className="h-full flex flex-col">
          <RuntimeStatus />
          <div className="flex-1 min-h-0">{children(page === (android ? 'home' : 'automation'), android ? (page === 'home' ? 'home' : 'automation') : undefined)}</div>
        </div>
      </div>
      <div
        id="fgaa-page-battle"
        role="tabpanel"
        aria-labelledby="fgaa-tab-battle"
        hidden={page !== 'battle'}
        className="flex-1 min-h-0"
      >
        <BattleLibraryPage />
      </div>
      <div
        id="fgaa-page-chaldea"
        role="tabpanel"
        aria-labelledby="fgaa-tab-chaldea"
        hidden={page !== 'chaldea'}
        className="flex-1 min-h-0"
      >
        <ChaldeaPage
          active={page === 'chaldea'}
        />
      </div>
      <div
        id="fgaa-page-assistant"
        role="tabpanel"
        aria-labelledby="fgaa-tab-assistant"
        hidden={page !== 'assistant'}
        className="flex-1 min-h-0"
      >
        <AiAssistantPage />
      </div>
    </div>
  );
}
