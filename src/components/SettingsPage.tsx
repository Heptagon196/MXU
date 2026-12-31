import { NavigationDrawer } from '@/fgaa/NavigationDrawer';
import { useShellNavigationStore } from '@/fgaa/shellNavigationStore';
import { globalGroups, fineTuneGroups } from '@/fgaa/globalSettings';
import { chaldeaGroups } from '@/fgaa/chaldeaSettings';
import { PiDescription } from './PiContent';
import {
  createContext,
  useContext,
  useState,
  useEffect,
  useRef,
  useCallback,
  useMemo,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { useIsMobile } from '@/hooks/useIsMobile';
import { useTranslation } from 'react-i18next';
import {
  Paintbrush,
  Settings2,
  Info,
  Menu,
  LayoutGrid,
  ChevronRight,
  Globe,
  ArrowLeft,
  X,
  Search,
  Activity,
  type LucideIcon,
} from 'lucide-react';
import clsx from 'clsx';
import { ModalPortal } from './ui/Modal';
import {
  SettingsCollapsibleCard,
  SettingsNavRow,
  SettingsPaneLayout,
  SettingsSectionBlock,
  SettingsSubpageHeader,
  settingsInputClass,
  settingsSecondaryButtonClass,
} from './settings/SettingsPrimitives';

import { useAppStore } from '@/stores/appStore';
import { getInterfaceLangKey } from '@/i18n';
import type { CustomAccent } from '@/themes';
import type { InterfaceSettingSection, ProjectInterface } from '@/types/interface';
import { loadIconAsDataUrl } from '@/services/contentResolver';
import { ConfirmDialog } from './ConfirmDialog';
import { OptionEditor } from './OptionEditor';
import {
  AppearanceSection,
  HotkeySection,
  GeneralSection,
  UpdateSection,
  DebugSection,
  AboutSection,
  CustomAccentModal,
  WebServerSection,
} from './settings';
import { QuickExportLogsSection } from './settings/DebugSection';

export interface ExtraSection {
  id: string;
  labelKey: string;
  subtitle?: string;
  icon: LucideIcon;
  iconTone?: 'accent' | 'emerald' | 'amber' | 'slate' | 'rose';
  group?: 'core' | 'app' | 'system';
  content: ReactNode;
}

interface SettingsPageProps {
  embedded?: boolean;
  active?: boolean;
  onClose?: () => void;
  extraSections?: ExtraSection[];
  maintenanceExtra?: ReactNode;
  maintenanceSubpages?: ExtraSection[];
  onJumpFgaSubView?: (subView: string) => void;
  onJumpConnectSubView?: (subView: string | null) => void;
  mobileNavSlot?: HTMLElement | null;
}

const NO_EXTRA_SECTIONS: ExtraSection[] = [];

const SettingsNestedSubpageContext = createContext<(() => () => void) | null>(null);

/**
 * Registers that a child settings view (depth >= 2) is currently rendering its own
 * SettingsSubpageHeader so SettingsPage can suppress its outer depth=1 inline header
 * on non-Android narrow viewports (<768px) and avoid stacked back bars.
 * Android is unaffected because ProductShell manages the single mobile top bar by depth.
 */
export function useSettingsNestedSubpage(active: boolean) {
  const register = useContext(SettingsNestedSubpageContext);
  useEffect(() => {
    if (!active || !register) return;
    return register();
  }, [active, register]);
}

interface RenderSettingsSection extends InterfaceSettingSection {
  resolvedLabel: string;
  resolvedDescription?: string;
  resolvedIcon?: string;
}

interface CategoryItem {
  id: string;
  group: 'core' | 'app' | 'system';
  icon: LucideIcon;
  iconTone: 'accent' | 'emerald' | 'amber' | 'slate' | 'rose';
  label: string;
  subtitle: string;
  keywords: string[];
}

interface SearchHit {
  key: string;
  title: string;
  path: string;
  categoryId: string;
  fgaSubView?: string;
  connectSubView?: string;
  maintenanceSubView?: string;
  icon: LucideIcon;
  iconTone: 'accent' | 'emerald' | 'amber' | 'slate' | 'rose';
}

function resolveSettingsText(
  text: string | undefined,
  fallback: string | undefined,
  translations: Record<string, string>,
): string {
  if (!text) return fallback || '';
  if (!text.startsWith('$')) return text;
  const key = text.slice(1);
  return translations[key] || key;
}

function useResolvedIcon(basePath: string, icon?: string): string | undefined {
  const [iconUrl, setIconUrl] = useState<string | undefined>();

  useEffect(() => {
    let mounted = true;
    if (!icon) {
      setIconUrl(undefined);
      return;
    }
    loadIconAsDataUrl(icon, basePath).then((url) => {
      if (mounted) setIconUrl(url);
    });
    return () => {
      mounted = false;
    };
  }, [icon, basePath]);

  return iconUrl;
}

function TaskOptionCard({ optionKey }: { optionKey: string }) {
  return (
    <div className="rounded-xl border border-border/60 bg-bg-primary/60 p-3">
      <OptionEditor optionKey={optionKey} globalScope />
    </div>
  );
}

function TaskSettingsSection({
  section,
  projectInterface,
}: {
  section: RenderSettingsSection;
  projectInterface: ProjectInterface | null;
}) {
  const { t } = useTranslation();
  const { basePath } = useAppStore();
  const [expanded, setExpanded] = useState(section.default_expand ?? true);
  const optionKeys = section.option || [];
  const availableOptionKeys = optionKeys.filter((key) => !!projectInterface?.option?.[key]);
  const iconUrl = useResolvedIcon(basePath, section.resolvedIcon);

  return (
    <details
      id={`section-${section.name}`}
      open={expanded}
      onToggle={(e) => setExpanded((e.currentTarget as HTMLDetailsElement).open)}
      className="rounded-2xl border border-border bg-bg-secondary overflow-hidden"
    >
      <summary className="list-none cursor-pointer select-none px-4 py-3 flex items-center justify-between gap-3 hover:bg-bg-hover transition-colors">
        <div className="flex items-center gap-3 min-w-0">
          {iconUrl ? (
            <img src={iconUrl} alt="" className="w-5 h-5 object-contain flex-shrink-0" />
          ) : (
            <LayoutGrid className="w-5 h-5 text-accent flex-shrink-0" />
          )}
          <div className="min-w-0">
            <div className="text-sm font-semibold text-text-primary truncate">
              {section.resolvedLabel}
            </div>
            {section.resolvedDescription && (
              <div className="text-xs text-text-secondary line-clamp-2">
                <PiDescription source={section.description} />
              </div>
            )}
          </div>
        </div>
        <span
          className={clsx(
            'flex-shrink-0 text-text-secondary transition-transform duration-200',
            expanded ? 'rotate-90' : 'rotate-0',
          )}
        >
          <ChevronRight className="w-4 h-4" />
        </span>
      </summary>
      <div className="px-4 pb-4 pt-2 space-y-3">
        {availableOptionKeys.length === 0 ? (
          <div className="text-sm text-text-muted">{t('settings.taskSettingsEmpty')}</div>
        ) : (
          availableOptionKeys.map((optionKey) => (
            <TaskOptionCard key={optionKey} optionKey={optionKey} />
          ))
        )}
      </div>
    </details>
  );
}

function MaintenanceSubpageShell({
  title,
  backLabel,
  onBack,
  children,
}: {
  title: string;
  backLabel: string;
  onBack: () => void;
  children: ReactNode;
}) {
  const android = typeof window !== 'undefined' && '__FGAA_ANDROID__' in window;
  useSettingsNestedSubpage(true);
  return (
    <div className="flex h-full min-h-0 flex-col">
      {android ? (
        <SettingsSubpageHeader
          headerId="settings:maintenance-sub"
          depth={2}
          title={title}
          backLabel={backLabel}
          onBack={onBack}
        />
      ) : (
        <div className="shrink-0 px-4 pt-4">
          <div className="mx-auto w-full max-w-3xl">
            <SettingsSubpageHeader
              headerId="settings:maintenance-sub"
              depth={2}
              title={title}
              backLabel={backLabel}
              onBack={onBack}
            />
          </div>
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-hidden">{children}</div>
    </div>
  );
}

export function normalizeTargetSection(target: string): {
  categoryId: string;
  connectSubView?: string | null;
  maintenanceSubView?: string | null;
} {
  if (target === 'hotkeys') return { categoryId: 'general' };
  if (target === 'update' || target === 'debug' || target === 'webserver' || target === 'connectivity') {
    return { categoryId: 'maintenance', maintenanceSubView: null };
  }
  if (target === 'fgaa-privacy') {
    return { categoryId: 'maintenance', maintenanceSubView: target };
  }
  if (target === 'fgaa-sync') return { categoryId: 'fgaa-connect', connectSubView: 'sync' };
  if (target === 'fgaa-ugc') return { categoryId: 'fgaa-connect', connectSubView: 'ugc' };
  if (target === 'fgaa-agent-console') {
    return { categoryId: 'fgaa-connect', connectSubView: 'agent-console' };
  }
  return { categoryId: target };
}

export function SettingsPage({
  onClose,
  embedded = false,
  active = true,
  extraSections = NO_EXTRA_SECTIONS,
  maintenanceExtra,
  maintenanceSubpages = NO_EXTRA_SECTIONS,
  onJumpFgaSubView,
  onJumpConnectSubView,
  mobileNavSlot,
}: SettingsPageProps) {
  const { t } = useTranslation();
  const {
    projectInterface,
    customAccents,
    addCustomAccent,
    updateCustomAccent,
    removeCustomAccent,
    confirmBeforeDelete,
    interfaceTranslations,
    language,
    settingsTargetSection,
    setSettingsTargetSection,
    setCurrentPage,
  } = useAppStore();

  const settingsDrawerSlot = useShellNavigationStore((s) => s.settingsDrawerSlot);
  const setShellPage = useShellNavigationStore((s) => s.setPage);
  const closeGlobalDrawer = useShellNavigationStore((s) => s.closeDrawer);

  // 自定义强调色编辑状态
  const [isAccentModalOpen, setIsAccentModalOpen] = useState(false);
  const [editingAccent, setEditingAccent] = useState<CustomAccent | null>(null);
  const [pendingDeleteAccentId, setPendingDeleteAccentId] = useState<string | null>(null);
  const [undoDeletedAccent, setUndoDeletedAccent] = useState<CustomAccent | null>(null);
  const [nestedSubpageCount, setNestedSubpageCount] = useState(0);
  const undoTimerRef = useRef<number | null>(null);

  const registerNestedSubpage = useCallback(() => {
    setNestedSubpageCount((c) => c + 1);
    return () => {
      setNestedSubpageCount((c) => Math.max(0, c - 1));
    };
  }, []);

  const openCreateAccentModal = useCallback(() => {
    setEditingAccent(null);
    setIsAccentModalOpen(true);
  }, []);

  const openEditAccentModal = useCallback((accent: CustomAccent) => {
    setEditingAccent(accent);
    setIsAccentModalOpen(true);
  }, []);

  const handleCloseAccentModal = useCallback(() => {
    setIsAccentModalOpen(false);
    setEditingAccent(null);
  }, []);

  const handleSaveAccent = useCallback(
    (accent: CustomAccent) => {
      if (editingAccent) {
        updateCustomAccent(editingAccent.id, accent);
      } else {
        addCustomAccent(accent);
      }
    },
    [editingAccent, addCustomAccent, updateCustomAccent],
  );

  const performDeleteCustomAccent = useCallback(
    (id: string) => {
      const accent = customAccents.find((a) => a.id === id);
      if (!accent) return;
      if (undoTimerRef.current) {
        window.clearTimeout(undoTimerRef.current);
        undoTimerRef.current = null;
      }
      removeCustomAccent(id);
      setUndoDeletedAccent(accent);
      undoTimerRef.current = window.setTimeout(() => {
        setUndoDeletedAccent(null);
        undoTimerRef.current = null;
      }, 5000);
    },
    [customAccents, removeCustomAccent],
  );

  const handleDeleteAccent = useCallback(
    (id: string) => {
      if (confirmBeforeDelete) {
        setPendingDeleteAccentId(id);
      } else {
        performDeleteCustomAccent(id);
      }
    },
    [confirmBeforeDelete, performDeleteCustomAccent],
  );

  const handleUndoDeleteAccent = useCallback(() => {
    if (!undoDeletedAccent) return;
    if (undoTimerRef.current) {
      window.clearTimeout(undoTimerRef.current);
      undoTimerRef.current = null;
    }
    addCustomAccent(undoDeletedAccent);
    setUndoDeletedAccent(null);
  }, [undoDeletedAccent, addCustomAccent]);

  useEffect(() => {
    return () => {
      if (undoTimerRef.current) window.clearTimeout(undoTimerRef.current);
    };
  }, []);

  const langKey = getInterfaceLangKey(language);
  const settingsSections = useMemo<RenderSettingsSection[]>(() => {
    const sections = projectInterface?.setting || [];
    const langMap = interfaceTranslations[langKey] || {};
    return sections.map((section) => ({
      ...section,
      resolvedLabel: resolveSettingsText(section.label, section.name, langMap),
      resolvedDescription: resolveSettingsText(section.description, undefined, langMap),
      resolvedIcon: resolveSettingsText(section.icon, undefined, langMap),
    }));
  }, [projectInterface?.setting, interfaceTranslations, langKey]);

  const narrow = useIsMobile();
  const android = typeof window !== 'undefined' && '__FGAA_ANDROID__' in window;
  const isMobile = android || !!mobileNavSlot || narrow;

  // Build structured hierarchical categories
  const categories = useMemo<CategoryItem[]>(() => {
    const list: CategoryItem[] = [];
    for (const extra of extraSections) {
      list.push({
        id: extra.id,
        group: extra.group ?? 'core',
        icon: extra.icon,
        iconTone: extra.iconTone ?? 'accent',
        label: t(extra.labelKey),
        subtitle: extra.subtitle ?? '',
        keywords: [t(extra.labelKey), extra.subtitle ?? '', extra.id],
      });
    }
    list.push({
      id: 'appearance',
      group: 'app',
      icon: Paintbrush,
      iconTone: 'accent',
      label: t('settings.appearance'),
      subtitle: t('fgaa:settingsHub.appearanceSubtitle'),
      keywords: [t('settings.appearance'), t('fgaa:settingsHub.appearanceSubtitle'), 'appearance', 'theme', 'accent', 'language'],
    });
    list.push({
      id: 'general',
      group: 'app',
      icon: Settings2,
      iconTone: 'slate',
      label: t('settings.general'),
      subtitle: android
        ? t('fgaa:settingsHub.generalSubtitleAndroid')
        : t('fgaa:settingsHub.generalDesktopWithHotkeysSubtitle'),
      keywords: android
        ? [t('settings.general'), 'general', 'cutout', 'burn-in', 'oled', 'overlay', '烧屏', 'fps', 'startup', 'log']
        : [
            t('settings.general'),
            t('settings.hotkeys'),
            'general',
            'hotkey',
            'hotkeys',
            'shortcut',
            '快捷键',
            'fps',
            'startup',
            'log',
          ],
    });
    if (settingsSections.length > 0) {
      list.push({
        id: 'task-settings',
        group: 'app',
        icon: LayoutGrid,
        iconTone: 'emerald',
        label: t('settings.taskSettings'),
        subtitle: t('fgaa:settingsHub.taskSettingsSubtitle'),
        keywords: [t('settings.taskSettings'), ...settingsSections.map((s) => s.resolvedLabel)],
      });
    }
    list.push({
      id: 'maintenance',
      group: 'system',
      icon: Activity,
      iconTone: 'amber',
      label: t('fgaa:settingsHub.systemMaintenanceLabel'),
      subtitle: t('fgaa:settingsHub.systemMaintenanceSubtitle'),
      keywords: [
        t('fgaa:settingsHub.systemMaintenanceLabel'),
        t('fgaa:settingsHub.systemMaintenanceSubtitle'),
        t('fgaa:settingsHub.maintenanceLabel'),
        t('fgaa:settingsHub.advancedNetworkTitle'),
        t('webserver.title'),
        'web',
        'webserver',
        '12701',
        'maa',
        'maaframework',
        'ocr',
        'github',
        'gh-proxy',
        'proxy',
        'update',
        'debug',
        'diagnostics',
        'repair',
        'logs',
        '导出日志',
        '高级网络',
        ...maintenanceSubpages.flatMap((sub) => [t(sub.labelKey), sub.subtitle ?? '', sub.id]),
      ],
    });
    list.push({
      id: 'about',
      group: 'system',
      icon: Info,
      iconTone: 'slate',
      label: t('about.title'),
      subtitle: t('fgaa:settingsHub.aboutSubtitle'),
      keywords: [t('about.title'), 'about', 'license', 'version'],
    });
    return list;
  }, [extraSections, maintenanceSubpages, settingsSections, t, android]);

  // Mobile defaults to Level 1 Hub (null); Desktop defaults to first category
  const [selectedCategory, setSelectedCategory] = useState<string | null>(() =>
    isMobile ? null : categories[0]?.id ?? 'appearance',
  );
  const [maintenanceSubView, setMaintenanceSubView] = useState<string | null>(null);
  const [mountedExtraIds, setMountedExtraIds] = useState<string[]>(() =>
    !isMobile && categories[0] && extraSections.some((e) => e.id === categories[0].id)
      ? [categories[0].id]
      : [],
  );
  useEffect(() => {
    if (!selectedCategory) return;
    if (!extraSections.some((e) => e.id === selectedCategory)) return;
    setMountedExtraIds((prev) => (prev.includes(selectedCategory) ? prev : [...prev, selectedCategory]));
  }, [selectedCategory, extraSections]);
  const [searchQuery, setSearchQuery] = useState('');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const menuButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!isMobile && selectedCategory === null && categories[0]) {
      setSelectedCategory(categories[0].id);
    }
  }, [isMobile, selectedCategory, categories]);

  useEffect(() => {
    if (!settingsTargetSection) return;
    const resolved = normalizeTargetSection(settingsTargetSection);
    if (categories.some((c) => c.id === resolved.categoryId)) {
      setSelectedCategory(resolved.categoryId);
      if (resolved.categoryId === 'maintenance') {
        setMaintenanceSubView(resolved.maintenanceSubView ?? null);
      }
      if (resolved.categoryId === 'fgaa-connect' && resolved.connectSubView !== undefined) {
        onJumpConnectSubView?.(resolved.connectSubView);
      }
    }
    setSettingsTargetSection(null);
  }, [settingsTargetSection, setSettingsTargetSection, categories, onJumpConnectSubView]);

  // Search index covering categories, nested subcategories, FGA fields & Chaldea fields
  const searchHits = useMemo<SearchHit[]>(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return [];
    const hits: SearchHit[] = [];

    for (const cat of categories) {
      const hay = `${cat.label} ${cat.subtitle} ${cat.keywords.join(' ')}`.toLowerCase();
      if (hay.includes(q)) {
        hits.push({
          key: `cat:${cat.id}`,
          title: cat.label,
          path: cat.subtitle,
          categoryId: cat.id,
          icon: cat.icon,
          iconTone: cat.iconTone,
        });
      }
    }

    const fgaCat = categories.find((c) => c.id === 'fgaa-fga');
    if (fgaCat) {
      const nestedEntries: { title: string; sub: string; kw: string }[] = [
        { title: t('fgaa:globals.groups.storage'), sub: 'storage', kw: 'storage support recordings' },
        { title: t('fgaa:globals.groups.advanced'), sub: 'advanced', kw: 'advanced' },
        { title: t('fgaa:globals.fineTune'), sub: 'fineTune', kw: 'fine tune timing delay swipe support' },
        ...(android
          ? [{ title: t('fgaa:globals.androidRuntimeTitle'), sub: 'android', kw: 'android shizuku accessibility capture screensaver' }]
          : []),
      ];
      for (const item of nestedEntries) {
        if (`${item.title} ${item.kw}`.toLowerCase().includes(q)) {
          hits.push({
            key: `fga-sub:${item.sub}`,
            title: item.title,
            path: `${fgaCat.label} → ${item.title}`,
            categoryId: 'fgaa-fga',
            fgaSubView: item.sub,
            icon: fgaCat.icon,
            iconTone: fgaCat.iconTone,
          });
        }
      }
      for (const [group, keys] of Object.entries(globalGroups)) {
        const subView =
          group === 'battle'
            ? 'root'
            : group === 'advanced'
              ? 'advanced'
              : (fineTuneGroups as readonly string[]).includes(group)
                ? 'fineTune'
                : 'root';
        for (const key of keys) {
          const fieldLabel = t(`fgaa:globals.fields.${key}`, { defaultValue: key });
          if (`${fieldLabel} ${key}`.toLowerCase().includes(q)) {
            hits.push({
              key: `fga-field:${key}`,
              title: fieldLabel,
              path: `${fgaCat.label} → ${t(`fgaa:globals.groups.${group}`)}`,
              categoryId: 'fgaa-fga',
              fgaSubView: subView,
              icon: fgaCat.icon,
              iconTone: fgaCat.iconTone,
            });
          }
        }
      }
    }

    const chaldeaCat = categories.find((c) => c.id === 'fgaa-chaldea');
    if (chaldeaCat) {
      const chaldeaVoiceEntry = {
        key: 'chaldea-sub:voice',
        title: t('fgaa:chaldeaSettings.voice'),
        kw: 'whisper kotoba small asr hf-mirror voice transcription',
      };
      if (`${chaldeaVoiceEntry.title} ${chaldeaVoiceEntry.kw}`.toLowerCase().includes(q)) {
        hits.push({
          key: chaldeaVoiceEntry.key,
          title: chaldeaVoiceEntry.title,
          path: `${chaldeaCat.label} → ${chaldeaVoiceEntry.title}`,
          categoryId: 'fgaa-chaldea',
          icon: chaldeaCat.icon,
          iconTone: chaldeaCat.iconTone,
        });
      }
      for (const [group, keys] of Object.entries(chaldeaGroups)) {
        for (const key of keys) {
          const fieldLabel = t(`fgaa:chaldeaSettings.fields.${key}`, { defaultValue: key });
          if (`${fieldLabel} ${key}`.toLowerCase().includes(q)) {
            hits.push({
              key: `chaldea-field:${key}`,
              title: fieldLabel,
              path: `${chaldeaCat.label} → ${t(`fgaa:chaldeaSettings.${group}`)}`,
              categoryId: 'fgaa-chaldea',
              icon: chaldeaCat.icon,
              iconTone: chaldeaCat.iconTone,
            });
          }
        }
      }
    }

    const connectCat = categories.find((c) => c.id === 'fgaa-connect');
    const syncCat = categories.find((c) => c.id === 'fgaa-sync') ?? connectCat;
    if (syncCat) {
      const syncTitle = t('fgaa:globals.sync');
      const syncKeywords = [
        {
          key: 'root',
          title: syncTitle,
          kw: 'webdav sync backup cloud encryption passphrase 同步 备份 网盘',
        },
        {
          key: 'webdav',
          title: t('fgaa:sync.connection.sectionTitle'),
          kw: 'webdav sync backup cloud encryption passphrase',
        },
        {
          key: 'scopes',
          title: t('fgaa:sync.scopes.sectionTitle'),
          kw: 'scope attachment screenshot wifi schedule',
        },
        {
          key: 'recovery',
          title: t('fgaa:sync.recovery.sectionTitle'),
          kw: 'recovery rollback conflict unbind',
        },
      ];
      for (const item of syncKeywords) {
        if (`${item.title} ${item.kw}`.toLowerCase().includes(q)) {
          hits.push({
            key: `sync-sub:${item.key}`,
            title: item.title,
            path: syncCat.id === 'fgaa-connect' ? `${syncCat.label} → ${syncTitle}` : syncCat.label,
            categoryId: syncCat.id,
            connectSubView: syncCat.id === 'fgaa-connect' ? 'sync' : undefined,
            icon: syncCat.icon,
            iconTone: syncCat.iconTone,
          });
        }
      }
    }

    const ugcCat = categories.find((c) => c.id === 'fgaa-ugc') ?? connectCat;
    if (ugcCat) {
      const ugcTitle = t('fgaa:globals.community');
      const ugcKeywords = [
        {
          key: 'root',
          title: ugcTitle,
          kw: 'github discussions ugc community subscription collection plaza 社区 订阅 汉化',
        },
        {
          key: 'sources',
          title: t('fgaa:ugc.settings.sourcesSection'),
          kw: 'github discussions ugc community subscription collection plaza',
        },
        {
          key: 'token',
          title: t('fgaa:ugc.settings.tokenSection'),
          kw: 'github pat token credential',
        },
        {
          key: 'proxy',
          title: t('fgaa:ugc.settings.proxySection'),
          kw: 'proxy network skill',
        },
      ];
      for (const item of ugcKeywords) {
        if (`${item.title} ${item.kw}`.toLowerCase().includes(q)) {
          hits.push({
            key: `ugc-sub:${item.key}`,
            title: item.title,
            path: ugcCat.id === 'fgaa-connect' ? `${ugcCat.label} → ${ugcTitle}` : ugcCat.label,
            categoryId: ugcCat.id,
            connectSubView: ugcCat.id === 'fgaa-connect' ? 'ugc' : undefined,
            icon: ugcCat.icon,
            iconTone: ugcCat.iconTone,
          });
        }
      }
    }

    const agentConsoleCat = categories.find((c) => c.id === 'fgaa-agent-console') ?? connectCat;
    if (agentConsoleCat) {
      const remoteTitle = t('fgaa:agentConsole.navLabel');
      const agentConsoleKeywords = [
        {
          key: 'root',
          title: remoteTitle,
          kw: 'remote control agent console lan bridge http 12702 token qr mcp pair 远程控制 局域网 外部 控制台 配对 令牌 二维码',
        },
        {
          key: 'listener',
          title: t('fgaa:agentConsole.listener.sectionTitle'),
          kw: 'agent console lan bridge http 12702 token qr mcp pair 局域网 外部 控制台 配对 令牌 二维码',
        },
        {
          key: 'sessions',
          title: t('fgaa:agentConsole.sessions.sectionTitle'),
          kw: 'session token url prompt qr revoke rotate observer tuner operator 会话 链接 提示词 吊销',
        },
        {
          key: 'lan-peers',
          title: t('fgaa:agentConsole.lanPeers.sectionTitle'),
          kw: 'lan discovery mdns pair android pc trusted peer 6-digit 自动发现 配对 核对码 双端协同',
        },
        {
          key: 'drafts',
          title: t('fgaa:agentConsole.drafts.sectionTitle'),
          kw: 'agent draft inbox promote battle library audit 草稿 审阅 入库 审计日志',
        },
      ];
      for (const item of agentConsoleKeywords) {
        if (`${item.title} ${item.kw}`.toLowerCase().includes(q)) {
          hits.push({
            key: `agent-console-sub:${item.key}`,
            title: item.title,
            path:
              agentConsoleCat.id === 'fgaa-connect'
                ? `${agentConsoleCat.label} → ${remoteTitle}`
                : agentConsoleCat.label,
            categoryId: agentConsoleCat.id,
            connectSubView: agentConsoleCat.id === 'fgaa-connect' ? 'agent-console' : undefined,
            icon: agentConsoleCat.icon,
            iconTone: agentConsoleCat.iconTone,
          });
        }
      }
    }

    const maintenanceCat = categories.find((c) => c.id === 'maintenance');
    const generalCat = categories.find((c) => c.id === 'general');

    if (generalCat && !android) {
      const hotkeyTitle = t('settings.hotkeys');
      if (`${hotkeyTitle} ${t('fgaa:settingsHub.hotkeysSubtitle')} hotkey shortcut 快捷键`.toLowerCase().includes(q)) {
        hits.push({
          key: 'general-sub:hotkeys',
          title: hotkeyTitle,
          path: `${generalCat.label} → ${hotkeyTitle}`,
          categoryId: 'general',
          icon: generalCat.icon,
          iconTone: generalCat.iconTone,
        });
      }
    }

    if (maintenanceCat) {
      for (const sub of maintenanceSubpages) {
        const subTitle = t(sub.labelKey);
        const subKw =
          sub.id === 'fgaa-privacy'
            ? 'telemetry privacy clear runs breakdown liquidity support 遥测 隐私 数据与隐私 清空 好友池 画像'
            : '';
        if (`${subTitle} ${sub.subtitle ?? ''} ${subKw}`.toLowerCase().includes(q)) {
          hits.push({
            key: `maintenance-sub:${sub.id}`,
            title: subTitle,
            path: `${maintenanceCat.label} → ${subTitle}`,
            categoryId: 'maintenance',
            maintenanceSubView: sub.id,
            icon: sub.icon,
            iconTone: sub.iconTone ?? 'accent',
          });
        }
      }

      const webTitle = t('fgaa:settingsHub.advancedNetworkTitle');
      if (`${webTitle} ${t('webserver.title')} webserver lan 12701 web服务 高级网络`.toLowerCase().includes(q)) {
        hits.push({
          key: 'maintenance-sub:webserver',
          title: webTitle,
          path: `${maintenanceCat.label} → ${webTitle}`,
          categoryId: 'maintenance',
          icon: Globe,
          iconTone: 'slate',
        });
      }

      const debugTitle = t('debug.title');
      if (`${debugTitle} ${t('fgaa:settingsHub.exportProblemLogsTitle')} debug log export 调试 日志 导出`.toLowerCase().includes(q)) {
        hits.push({
          key: 'maintenance-sub:debug',
          title: debugTitle,
          path: `${maintenanceCat.label} → ${debugTitle}`,
          categoryId: 'maintenance',
          icon: maintenanceCat.icon,
          iconTone: maintenanceCat.iconTone,
        });
      }
    }

    const privacyCat = categories.find((c) => c.id === 'fgaa-privacy');
    if (privacyCat) {
      const privacyKeywords = [
        {
          key: 'telemetry',
          title: t('fgaa:telemetry.privacy.sectionTitle'),
          kw: 'telemetry privacy clear runs breakdown liquidity support 遥测 隐私 清空 好友池 画像',
        },
        {
          key: 'clear',
          title: t('fgaa:telemetry.privacy.clearSectionTitle'),
          kw: 'clear wipe reset delete telemetry liquidity 清空 清除 遥测 好友池',
        },
      ];
      for (const item of privacyKeywords) {
        if (`${item.title} ${item.kw}`.toLowerCase().includes(q)) {
          hits.push({
            key: `privacy-sub:${item.key}`,
            title: item.title,
            path: `${privacyCat.label}`,
            categoryId: 'fgaa-privacy',
            icon: privacyCat.icon,
            iconTone: privacyCat.iconTone,
          });
        }
      }
    }

    return hits
      .sort((a, b) => {
        const score = (hit: SearchHit) => {
          const title = hit.title.toLowerCase();
          if (title === q) return 0;
          if (title.startsWith(q)) return 1;
          if (title.includes(q)) return 2;
          return 3;
        };
        return score(a) - score(b);
      })
      .slice(0, 24);
  }, [searchQuery, categories, maintenanceSubpages, t, android]);

  const openCategory = useCallback(
    (
      categoryId: string,
      opts?: { fgaSubView?: string; connectSubView?: string | null; maintenanceSubView?: string | null },
    ) => {
      setSelectedCategory(categoryId);
      setSearchQuery('');
      if (categoryId === 'maintenance') {
        setMaintenanceSubView(opts?.maintenanceSubView ?? null);
      } else {
        setMaintenanceSubView(null);
      }
      if (categoryId === 'fgaa-fga' && opts?.fgaSubView) {
        onJumpFgaSubView?.(opts.fgaSubView);
      }
      if (categoryId === 'fgaa-connect') {
        onJumpConnectSubView?.(opts?.connectSubView ?? null);
      }
      if (android) setShellPage('settings');
      setDrawerOpen(false);
      closeGlobalDrawer();
    },
    [onJumpFgaSubView, onJumpConnectSubView, android, setShellPage, closeGlobalDrawer],
  );

  const groupMeta: { id: 'core' | 'app' | 'system'; title: string }[] = [
    { id: 'core', title: t('fgaa:settingsHub.groupCore') },
    { id: 'app', title: t('fgaa:settingsHub.groupApp') },
    { id: 'system', title: t('fgaa:settingsHub.groupSystem') },
  ];

  const renderCategoryContent = (categoryId: string) => {
    const extra = extraSections.find((item) => item.id === categoryId);
    if (extra) return extra.content;

    let body: ReactNode = null;
    switch (categoryId) {
      case 'appearance':
        body = (
          <AppearanceSection
            onOpenCreateAccentModal={openCreateAccentModal}
            onOpenEditAccentModal={openEditAccentModal}
            onDeleteAccent={handleDeleteAccent}
          />
        );
        break;
      case 'general':
        body = (
          <div className="space-y-4">
            <GeneralSection />
            {!android && <HotkeySection />}
          </div>
        );
        break;
      case 'task-settings':
        body = (
          <div className="space-y-4">
            {settingsSections.map((section) => (
              <TaskSettingsSection
                key={section.name}
                section={section}
                projectInterface={projectInterface}
              />
            ))}
          </div>
        );
        break;
      case 'maintenance': {
        const activeSubpage = maintenanceSubView
          ? maintenanceSubpages.find((sub) => sub.id === maintenanceSubView)
          : undefined;
        if (activeSubpage) {
          return (
            <MaintenanceSubpageShell
              title={t(activeSubpage.labelKey)}
              backLabel={t('fgaa:settingsHub.systemMaintenanceLabel')}
              onBack={() => setMaintenanceSubView(null)}
            >
              {activeSubpage.content}
            </MaintenanceSubpageShell>
          );
        }
        const canJumpRemote = categories.some(
          (c) => c.id === 'fgaa-connect' || c.id === 'fgaa-agent-console',
        );
        body = (
          <div className="space-y-4">
            {projectInterface?.mirrorchyan_rid && <UpdateSection />}
            {maintenanceExtra}
            {!android && <QuickExportLogsSection />}
            {maintenanceSubpages.length > 0 && (
              <SettingsSectionBlock title={t('fgaa:settingsHub.maintenanceSubpagesTitle')}>
                {maintenanceSubpages.map((sub) => (
                  <SettingsNavRow
                    key={sub.id}
                    id={`settings-sub-${sub.id}`}
                    icon={sub.icon}
                    iconTone={sub.iconTone ?? 'accent'}
                    title={t(sub.labelKey)}
                    subtitle={sub.subtitle}
                    onClick={() => setMaintenanceSubView(sub.id)}
                  />
                ))}
              </SettingsSectionBlock>
            )}
            <SettingsCollapsibleCard
              title={t('fgaa:settingsHub.advancedNetworkTitle')}
              subtitle={t('fgaa:settingsHub.advancedNetworkSubtitle')}
              defaultOpen={false}
            >
              <div className="space-y-4 p-4" data-testid="advanced-network-webserver-panel">
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-bg-primary px-3.5 py-2.5 text-xs text-text-secondary">
                  <span className="min-w-0 flex-1 leading-relaxed">
                    {t('fgaa:settingsHub.webServerRemoteGuide')}
                  </span>
                  {canJumpRemote && (
                    <button
                      type="button"
                      onClick={() => {
                        if (categories.some((c) => c.id === 'fgaa-agent-console')) {
                          openCategory('fgaa-agent-console');
                        } else {
                          openCategory('fgaa-connect', { connectSubView: 'agent-console' });
                        }
                      }}
                      className={settingsSecondaryButtonClass}
                    >
                      {t('fgaa:settingsHub.webServerGoRemote')}
                    </button>
                  )}
                </div>
                <WebServerSection embedded />
              </div>
            </SettingsCollapsibleCard>
            <SettingsCollapsibleCard
              title={t('debug.title')}
              subtitle={t('fgaa:settingsHub.debugSubtitle')}
              defaultOpen={false}
            >
              <div className="p-4">
                <DebugSection />
              </div>
            </SettingsCollapsibleCard>
          </div>
        );
        break;
      }
      case 'about':
        body = <AboutSection />;
        break;
      default:
        return null;
    }

    return <SettingsPaneLayout>{body}</SettingsPaneLayout>;
  };

  const activeCategoryMeta = categories.find((c) => c.id === selectedCategory);

  const searchBar = (
    <div className="relative">
      <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-text-muted" />
      <input
        id="fgaa-settings-search"
        type="text"
        role="searchbox"
        value={searchQuery}
        onChange={(e) => setSearchQuery(e.target.value)}
        placeholder={t('fgaa:settingsHub.searchPlaceholder')}
        aria-label={t('fgaa:settingsHub.searchAria')}
        className={`${settingsInputClass} pl-9 pr-11`}
      />
      {searchQuery && (
        <button
          type="button"
          aria-label={t('fgaa:settingsHub.clearSearch')}
          onClick={() => setSearchQuery('')}
          className="absolute right-0.5 top-1/2 flex h-10 w-10 -translate-y-1/2 items-center justify-center rounded-md text-text-muted hover:bg-bg-hover hover:text-text-primary"
        >
          <X className="h-4 w-4" />
        </button>
      )}
    </div>
  );

  const categoryJumpList = (
    <div className="space-y-0.5">
      <button
        type="button"
        id="fgaa-drawer-settings"
        onClick={() => {
          setSelectedCategory(null);
          if (android) setShellPage('settings');
          setDrawerOpen(false);
          closeGlobalDrawer();
        }}
        className={clsx(
          'flex min-h-[40px] w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-sm transition-colors',
          active && selectedCategory === null
            ? 'bg-accent/15 font-medium text-accent'
            : 'text-text-primary hover:bg-bg-hover',
        )}
      >
        <LayoutGrid className="h-4 w-4 shrink-0" />
        <span>{t('fgaa:settingsHub.allSettingsAndSearch')}</span>
      </button>
      {categories.map((item) => {
        const Icon = item.icon;
        const isActive = active && selectedCategory === item.id;
        return (
          <button
            key={item.id}
            type="button"
            id={`fgaa-drawer-settings-${item.id}`}
            aria-current={isActive ? 'location' : undefined}
            onClick={() => openCategory(item.id)}
            className={clsx(
              'flex min-h-[40px] w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-sm transition-colors',
              isActive
                ? 'bg-accent/15 font-medium text-accent'
                : 'text-text-secondary hover:bg-bg-hover hover:text-text-primary',
            )}
          >
            <Icon className="h-4 w-4 shrink-0" />
            <span className="truncate">{item.label}</span>
          </button>
        );
      })}
    </div>
  );

  return (
    <div data-skin-slot="settings" className="flex-1 min-h-0 flex flex-col bg-bg-primary">
      {/* Standalone header only when not embedded in ProductShell */}
      {!embedded && (
        <div className="flex items-center gap-3 px-4 py-3 bg-bg-secondary border-b border-border">
          {isMobile && !android && (
            <button
              type="button"
              ref={menuButtonRef}
              onClick={() => setDrawerOpen(true)}
              className="flex min-h-[40px] min-w-[40px] items-center justify-center rounded-lg p-2 hover:bg-bg-hover transition-colors"
              aria-label={t('settings.openNav')}
            >
              <Menu className="w-5 h-5 text-text-secondary" />
            </button>
          )}
          <button
            type="button"
            onClick={onClose ?? (() => setCurrentPage('main'))}
            aria-label={t('fgaa:shell.backAria')}
            title={t('fgaa:shell.backAria')}
            className="flex min-h-[40px] min-w-[40px] items-center justify-center rounded-lg p-2 hover:bg-bg-hover transition-colors"
          >
            <ArrowLeft className="w-5 h-5 text-text-secondary" />
          </button>
          <h1 className="text-lg font-semibold text-text-primary">{t('settings.title')}</h1>
        </div>
      )}

      {/* Portal Settings categories ALWAYS into the unified Global Sidebar on Android */}
      {android && settingsDrawerSlot && createPortal(categoryJumpList, settingsDrawerSlot)}

      {/* Non-Android narrow standalone drawer fallback */}
      {isMobile && !android && (
        <NavigationDrawer
          open={drawerOpen}
          onClose={() => setDrawerOpen(false)}
          title={t('settings.title')}
        >
          {categoryJumpList}
        </NavigationDrawer>
      )}

      <div className="flex-1 flex min-h-0 overflow-hidden">
        {/* Desktop left category rail */}
        {!isMobile && (
          <nav
            id="settings-nav"
            aria-label={t('settings.title')}
            className="w-64 shrink-0 overflow-y-auto border-r border-border bg-bg-secondary p-3 space-y-4"
          >
            {searchBar}
            {searchQuery.trim() ? (
              <div className="space-y-1">
                {searchHits.length === 0 ? (
                  <p className="px-2 py-4 text-center text-xs text-text-muted">
                    {t('fgaa:settingsHub.noSearchResults')}
                  </p>
                ) : (
                  searchHits.map((hit) => {
                    const HitIcon = hit.icon;
                    return (
                      <button
                        key={hit.key}
                        type="button"
                        onClick={() =>
                          openCategory(hit.categoryId, {
                            fgaSubView: hit.fgaSubView,
                            connectSubView: hit.connectSubView,
                            maintenanceSubView: hit.maintenanceSubView,
                          })
                        }
                        className="flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left hover:bg-bg-hover transition-colors"
                      >
                        <HitIcon className="mt-0.5 h-4 w-4 shrink-0 text-accent" />
                        <span className="min-w-0">
                          <span className="block truncate text-xs font-medium text-text-primary">
                            {hit.title}
                          </span>
                          <span className="block truncate text-[11px] text-text-muted">
                            {hit.path}
                          </span>
                        </span>
                      </button>
                    );
                  })
                )}
              </div>
            ) : (
              groupMeta.map((grp) => {
                const items = categories.filter((c) => c.group === grp.id);
                if (!items.length) return null;
                return (
                  <div key={grp.id} className="space-y-1">
                    <div className="px-2 text-[11px] font-semibold uppercase tracking-wider text-text-muted">
                      {grp.title}
                    </div>
                    {items.map((item) => {
                      const Icon = item.icon;
                      const isActive = selectedCategory === item.id;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          aria-current={isActive ? 'location' : undefined}
                          onClick={() => openCategory(item.id)}
                          className={clsx(
                            'w-full flex items-center gap-2.5 px-3 py-2 rounded-xl text-sm transition-colors text-left',
                            isActive
                              ? 'bg-accent/15 text-accent font-semibold'
                              : 'text-text-secondary hover:bg-bg-hover hover:text-text-primary',
                          )}
                        >
                          <Icon className="w-4 h-4 shrink-0" />
                          <span className="truncate">{item.label}</span>
                        </button>
                      );
                    })}
                  </div>
                );
              })
            )}
          </nav>
        )}

        {/* Right / Main Settings Canvas */}
        <div className="min-w-0 flex-1 flex flex-col overflow-hidden">
          {isMobile && selectedCategory === null ? (
            /* Level 1: Native Mobile Settings Category Hub + Instant Search */
            <div className="min-h-0 flex-1 overflow-y-auto">
              <div className="mx-auto max-w-2xl space-y-5 p-4 pb-8">
                {searchBar}

                {searchQuery.trim() ? (
                  <SettingsSectionBlock
                    title={t('fgaa:settingsHub.searchResultsTitle', { count: searchHits.length })}
                  >
                    {searchHits.length === 0 ? (
                      <div className="p-6 text-center text-xs text-text-muted">
                        {t('fgaa:settingsHub.noSearchResultsForQuery', { query: searchQuery })}
                      </div>
                    ) : (
                      searchHits.map((hit) => (
                        <SettingsNavRow
                          key={hit.key}
                          icon={hit.icon}
                          iconTone={hit.iconTone}
                          title={hit.title}
                          subtitle={hit.path}
                          onClick={() =>
                            openCategory(hit.categoryId, {
                              fgaSubView: hit.fgaSubView,
                              connectSubView: hit.connectSubView,
                              maintenanceSubView: hit.maintenanceSubView,
                            })
                          }
                        />
                      ))
                    )}
                  </SettingsSectionBlock>
                ) : (
                  groupMeta.map((grp) => {
                    const items = categories.filter((c) => c.group === grp.id);
                    if (!items.length) return null;
                    return (
                      <SettingsSectionBlock key={grp.id} title={grp.title}>
                        {items.map((item) => (
                          <SettingsNavRow
                            key={item.id}
                            id={`settings-cat-${item.id}`}
                            icon={item.icon}
                            iconTone={item.iconTone}
                            title={item.label}
                            subtitle={item.subtitle}
                            onClick={() => openCategory(item.id)}
                          />
                        ))}
                      </SettingsSectionBlock>
                    );
                  })
                )}
              </div>
            </div>
          ) : (
            /* Level 2: Focused Category Detail View (full-height flex so inner SettingsPaneLayout docks footer cleanly) */
            <div className="flex h-full min-h-0 flex-1 flex-col">
              {isMobile && activeCategoryMeta && (android || nestedSubpageCount === 0) && (
                <SettingsSubpageHeader
                  headerId="settings:cat"
                  depth={1}
                  active={active}
                  title={activeCategoryMeta.label}
                  backLabel={t('settings.title')}
                  onBack={() => setSelectedCategory(null)}
                />
              )}
              {!isMobile && activeCategoryMeta && (
                <div className="shrink-0 border-b border-border/70 bg-bg-primary px-6 py-4">
                  <div className="mx-auto max-w-3xl space-y-0.5">
                    <h2 className="flex items-center gap-2 text-lg font-semibold text-text-primary">
                      <activeCategoryMeta.icon className="h-5 w-5 text-accent" />
                      <span>{activeCategoryMeta.label}</span>
                    </h2>
                    {activeCategoryMeta.subtitle && (
                      <p className="text-xs text-text-secondary">{activeCategoryMeta.subtitle}</p>
                    )}
                  </div>
                </div>
              )}
              <div className="min-h-0 flex-1 overflow-hidden">
                {extraSections
                  .filter((extra) => mountedExtraIds.includes(extra.id))
                  .map((extra) => {
                    const visible = selectedCategory === extra.id;
                    return (
                      <div key={extra.id} hidden={!visible} className="h-full min-h-0">
                        <SettingsNestedSubpageContext.Provider
                          value={visible ? registerNestedSubpage : null}
                        >
                          {extra.content}
                        </SettingsNestedSubpageContext.Provider>
                      </div>
                    );
                  })}
                {selectedCategory && !extraSections.some((extra) => extra.id === selectedCategory) && (
                  <SettingsNestedSubpageContext.Provider value={registerNestedSubpage}>
                    {renderCategoryContent(selectedCategory)}
                  </SettingsNestedSubpageContext.Provider>
                )}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* 自定义强调色编辑模态框 */}
      <CustomAccentModal
        isOpen={isAccentModalOpen}
        editingAccent={editingAccent}
        onClose={handleCloseAccentModal}
        onSave={handleSaveAccent}
      />

      {/* 删除自定义强调色确认框 */}
      <ConfirmDialog
        open={pendingDeleteAccentId !== null}
        title={t('settings.deleteCustomAccent')}
        message={t('settings.deleteCustomAccentConfirm')}
        cancelText={t('common.cancel')}
        confirmText={t('common.confirm')}
        destructive
        onCancel={() => setPendingDeleteAccentId(null)}
        onConfirm={() => {
          if (pendingDeleteAccentId) performDeleteCustomAccent(pendingDeleteAccentId);
          setPendingDeleteAccentId(null);
        }}
      />

      {/* Undo 删除提示 */}
      {undoDeletedAccent && (
        <ModalPortal>
          <div className="fixed bottom-5 left-1/2 -translate-x-1/2 z-50">
            <div className="mxu-overlay-surface flex items-center gap-3 px-4 py-3 rounded-xl border border-border bg-bg-secondary shadow-2xl">
              <span className="text-sm text-text-secondary">
                {t('settings.customAccentDeleted', { name: undoDeletedAccent.name })}
              </span>
              <button
                type="button"
                onClick={handleUndoDeleteAccent}
                className="px-3 py-1.5 rounded-lg text-sm font-medium bg-bg-tertiary hover:bg-bg-hover text-text-secondary transition-colors"
              >
                {t('common.undo')}
              </button>
            </div>
          </div>
        </ModalPortal>
      )}
    </div>
  );
}
