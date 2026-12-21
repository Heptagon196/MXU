import { NavigationDrawer } from '@/fgaa/NavigationDrawer';
import { useShellNavigationStore } from '@/fgaa/shellNavigationStore';
import { globalGroups, fineTuneGroups } from '@/fgaa/globalSettings';
import { chaldeaGroups } from '@/fgaa/chaldeaSettings';
import { PiDescription } from './PiContent';
import { useState, useEffect, useRef, useCallback, useMemo, type ReactNode } from 'react';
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

interface ExtraSection {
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
  onJumpFgaSubView?: (subView: string) => void;
  mobileNavSlot?: HTMLElement | null;
}

const NO_EXTRA_SECTIONS: ExtraSection[] = [];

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

function normalizeTargetSection(target: string): string {
  if (target === 'update' || target === 'debug') return 'maintenance';
  if (target === 'hotkeys' || target === 'webserver') return 'connectivity';
  return target;
}

export function SettingsPage({
  onClose,
  embedded = false,
  active = true,
  extraSections = NO_EXTRA_SECTIONS,
  maintenanceExtra,
  onJumpFgaSubView,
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
  const undoTimerRef = useRef<number | null>(null);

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
  const android = '__FGAA_ANDROID__' in window;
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
      subtitle: '语言、明暗主题、强调色、皮肤与背景',
      keywords: ['外观', '语言', '主题', '暗色', '浅色', '强调色', '皮肤', '背景', 'appearance', 'theme', 'accent', 'language'],
    });
    list.push({
      id: 'general',
      group: 'app',
      icon: Settings2,
      iconTone: 'slate',
      label: t('settings.general'),
      subtitle: android
        ? '避让挖孔、截图帧率、日志清理与删除确认'
        : '启动行为、截图帧率、日志清理与删除确认',
      keywords: ['常规', '通用', '刘海', '挖孔', '帧率', '启动', '通知', '确认', '日志', 'general', 'cutout'],
    });
    if (settingsSections.length > 0) {
      list.push({
        id: 'task-settings',
        group: 'app',
        icon: LayoutGrid,
        iconTone: 'emerald',
        label: t('settings.taskSettings'),
        subtitle: '项目接口定义的全局任务选项',
        keywords: ['任务设置', '全局选项', ...settingsSections.map((s) => s.resolvedLabel)],
      });
    }
    list.push({
      id: 'maintenance',
      group: 'system',
      icon: Activity,
      iconTone: 'amber',
      label: '下载与更新',
      subtitle: '自动化组件（MaaFramework + OCR）、GitHub 下载加速、更新检查与诊断',
      keywords: [
        '下载',
        '更新',
        '自动化组件',
        'maa',
        'maaframework',
        'ocr',
        'github',
        'gh-proxy',
        '代理',
        '加速',
        '离线导入',
        '诊断',
        '日志',
        '调试',
        '修复',
        '回滚',
        '版本',
        'update',
        'debug',
        'diagnostics',
        'repair',
      ],
    });
    list.push({
      id: 'connectivity',
      group: 'system',
      icon: Globe,
      iconTone: 'slate',
      label: android ? t('webserver.title') : '网络与快捷工具',
      subtitle: android
        ? '局域网 WebUI 远程访问服务'
        : `${t('webserver.title')} · ${t('settings.hotkeys')}`,
      keywords: android
        ? ['web', '服务', '远程', 'webserver']
        : ['web', '服务', '远程', '快捷键', '热键', 'hotkey', 'webserver'],
    });
    list.push({
      id: 'about',
      group: 'system',
      icon: Info,
      iconTone: 'slate',
      label: t('about.title'),
      subtitle: '版本信息、致谢与开源许可',
      keywords: ['关于', '版本', '许可', '开源', 'about', 'license'],
    });
    return list;
  }, [extraSections, settingsSections, t]);

  // Mobile defaults to Level 1 Hub (null); Desktop defaults to first category
  const [selectedCategory, setSelectedCategory] = useState<string | null>(() =>
    isMobile ? null : categories[0]?.id ?? 'appearance',
  );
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
    const normalized = normalizeTargetSection(settingsTargetSection);
    if (categories.some((c) => c.id === normalized)) {
      setSelectedCategory(normalized);
    }
    setSettingsTargetSection(null);
  }, [settingsTargetSection, setSettingsTargetSection, categories]);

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
        { title: t('fgaa:globals.groups.storage'), sub: 'storage', kw: '存储 目录 助战图库 录像 storage' },
        { title: t('fgaa:globals.groups.advanced'), sub: 'advanced', kw: '高级 advanced' },
        { title: t('fgaa:globals.fineTune'), sub: 'fineTune', kw: '微调 参数 延迟 滑动 助战 fine tune' },
        ...(android
          ? [{ title: 'Android 运行时与权限', sub: 'android', kw: 'android shizuku 无障碍 截屏 屏保 权限 独立屏' }]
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
        title: t('fgaa:chaldeaSettings.voice', { defaultValue: '从者语音' }),
        kw: '从者语音 语音转写 whisper kotoba small asr 离线转写 模型下载 hf-mirror 本机试转 voice transcription',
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

    const syncCat = categories.find((c) => c.id === 'fgaa-sync');
    if (syncCat) {
      const syncKeywords = [
        {
          key: 'webdav',
          title: t('fgaa:sync.connection.sectionTitle', { defaultValue: 'WebDAV 连接与客户端加密' }),
          kw: 'webdav 同步 备份 云端 加密 口令 sync backup cloud encryption passphrase',
        },
        {
          key: 'scopes',
          title: t('fgaa:sync.scopes.sectionTitle', { defaultValue: '同步范围与附件粒度' }),
          kw: '同步范围 附件 截图 个人报告 wifi 仅wifi 定时 计划 scope attachment screenshot',
        },
        {
          key: 'recovery',
          title: t('fgaa:sync.recovery.sectionTitle', { defaultValue: '本地恢复点与单向备份' }),
          kw: '恢复点 回滚 单向备份 冲突 解绑 清除云端 recovery rollback conflict unbind',
        },
      ];
      for (const item of syncKeywords) {
        if (`${item.title} ${item.kw}`.toLowerCase().includes(q)) {
          hits.push({
            key: `sync-sub:${item.key}`,
            title: item.title,
            path: `${syncCat.label}`,
            categoryId: 'fgaa-sync',
            icon: syncCat.icon,
            iconTone: syncCat.iconTone,
          });
        }
      }
    }

    const ugcCat = categories.find((c) => c.id === 'fgaa-ugc');
    if (ugcCat) {
      const ugcKeywords = [
        {
          key: 'sources',
          title: t('fgaa:ugc.settings.sourcesSection', { defaultValue: 'GitHub Discussions 社区源' }),
          kw: '社区 订阅 广场 合集 github discussions ugc community subscription collection plaza',
        },
        {
          key: 'token',
          title: t('fgaa:ugc.settings.tokenSection', { defaultValue: 'GitHub 个人访问令牌（PAT）' }),
          kw: 'github pat token 令牌 投稿 凭据 credential',
        },
        {
          key: 'proxy',
          title: t('fgaa:ugc.settings.proxySection', { defaultValue: '社区网络与代理' }),
          kw: '代理 网络 proxy network skill 外部技能',
        },
      ];
      for (const item of ugcKeywords) {
        if (`${item.title} ${item.kw}`.toLowerCase().includes(q)) {
          hits.push({
            key: `ugc-sub:${item.key}`,
            title: item.title,
            path: `${ugcCat.label}`,
            categoryId: 'fgaa-ugc',
            icon: ugcCat.icon,
            iconTone: ugcCat.iconTone,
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
  }, [searchQuery, categories, t, android]);

  const openCategory = useCallback(
    (categoryId: string, fgaSubView?: string) => {
      setSelectedCategory(categoryId);
      setSearchQuery('');
      if (categoryId === 'fgaa-fga' && fgaSubView) {
        onJumpFgaSubView?.(fgaSubView);
      }
      if (android) setShellPage('settings');
      setDrawerOpen(false);
      closeGlobalDrawer();
    },
    [onJumpFgaSubView, android, setShellPage, closeGlobalDrawer],
  );

  const groupMeta: { id: 'core' | 'app' | 'system'; title: string }[] = [
    { id: 'core', title: '核心功能' },
    { id: 'app', title: '外观与常规' },
    { id: 'system', title: '系统与维护' },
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
        body = <GeneralSection />;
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
      case 'maintenance':
        body = (
          <div className="space-y-4">
            {projectInterface?.mirrorchyan_rid && <UpdateSection />}
            {maintenanceExtra}
            <SettingsCollapsibleCard
              title={t('debug.title')}
              subtitle="运行日志导出、开发者诊断与底层选项"
              defaultOpen={!android}
            >
              <div className="p-4">
                <DebugSection />
              </div>
            </SettingsCollapsibleCard>
          </div>
        );
        break;
      case 'connectivity':
        body = (
          <div className="space-y-4">
            <SettingsCollapsibleCard
              title={t('webserver.title')}
              subtitle="局域网 WebUI 远程访问服务"
              defaultOpen
            >
              <div className="p-4">
                <WebServerSection />
              </div>
            </SettingsCollapsibleCard>
            {!android && (
              <SettingsCollapsibleCard
                title={t('settings.hotkeys')}
                subtitle="桌面端全局启动与停止快捷键"
                defaultOpen
              >
                <div className="p-4">
                  <HotkeySection />
                </div>
              </SettingsCollapsibleCard>
            )}
          </div>
        );
        break;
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
        placeholder="搜索设置项（如：微调、密钥、镜像、主题、屏保…）"
        aria-label="搜索设置"
        className={`${settingsInputClass} pl-9 pr-9`}
      />
      {searchQuery && (
        <button
          type="button"
          aria-label="清除搜索"
          onClick={() => setSearchQuery('')}
          className="absolute right-2 top-1/2 -translate-y-1/2 rounded-md p-1 text-text-muted hover:bg-bg-hover hover:text-text-primary"
        >
          <X className="h-3.5 w-3.5" />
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
          'flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-sm transition-colors',
          active && selectedCategory === null
            ? 'bg-accent/15 font-medium text-accent'
            : 'text-text-primary hover:bg-bg-hover',
        )}
      >
        <LayoutGrid className="h-4 w-4 shrink-0" />
        <span>全部设置与搜索</span>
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
              'flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-sm transition-colors',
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
              ref={menuButtonRef}
              onClick={() => setDrawerOpen(true)}
              className="p-2 rounded-lg hover:bg-bg-hover transition-colors"
              aria-label={t('settings.openNav')}
            >
              <Menu className="w-5 h-5 text-text-secondary" />
            </button>
          )}
          <button
            onClick={onClose ?? (() => setCurrentPage('main'))}
            className="p-2 rounded-lg hover:bg-bg-hover transition-colors"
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
                  <p className="px-2 py-4 text-center text-xs text-text-muted">未找到匹配的设置项</p>
                ) : (
                  searchHits.map((hit) => {
                    const HitIcon = hit.icon;
                    return (
                      <button
                        key={hit.key}
                        type="button"
                        onClick={() => openCategory(hit.categoryId, hit.fgaSubView)}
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
                  <SettingsSectionBlock title={`搜索结果 (${searchHits.length})`}>
                    {searchHits.length === 0 ? (
                      <div className="p-6 text-center text-xs text-text-muted">
                        没有找到与「{searchQuery}」匹配的设置项
                      </div>
                    ) : (
                      searchHits.map((hit) => (
                        <SettingsNavRow
                          key={hit.key}
                          icon={hit.icon}
                          iconTone={hit.iconTone}
                          title={hit.title}
                          subtitle={hit.path}
                          onClick={() => openCategory(hit.categoryId, hit.fgaSubView)}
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
              {isMobile && activeCategoryMeta && (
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
                {selectedCategory && renderCategoryContent(selectedCategory)}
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
