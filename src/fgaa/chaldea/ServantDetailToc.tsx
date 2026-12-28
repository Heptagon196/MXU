import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronRight, ListTree, X } from 'lucide-react';
import { ModalBody, ModalDialog, ModalHeader } from '@/components/ui/Modal';

export type ServantDetailTab = 'combat' | 'materials' | 'profile';

export type ServantTocExpandableKey =
  | 'overwritePassives'
  | 'extraPassivesMain'
  | 'extraPassivesEvent'
  | 'lore'
  | 'voices';

export interface ServantTocItem {
  id: string;
  tab: ServantDetailTab | null;
  label: string;
  expandable?: ServantTocExpandableKey;
}

export interface ServantTocGroup {
  id: 'overview' | ServantDetailTab;
  tab: ServantDetailTab | null;
  label: string;
  items: ServantTocItem[];
}

export interface ServantTocSkillEntry {
  slot: number;
  name: string;
}

export type ServantTocTranslate = (
  key: string,
  options: { defaultValue: string } & Record<string, unknown>,
) => string;

export interface BuildServantTocInput {
  hasNpOrBattlePoints: boolean;
  skills: ReadonlyArray<ServantTocSkillEntry>;
  hasClassPassivesOrFixed: boolean;
  hasUnrepresentedOverwritePassives: boolean;
  hasAppendSkills: boolean;
  hasMainExtraPassives: boolean;
  hasEventExtraPassives: boolean;
  hasTotalMaterials: boolean;
  hasAscensionMaterials: boolean;
  hasSkillMaterials: boolean;
  hasAppendMaterials: boolean;
  hasBondCe: boolean;
  hasTraits: boolean;
  hasAliases: boolean;
  t?: ServantTocTranslate;
}

function tr(
  t: ServantTocTranslate | undefined,
  key: string,
  defaultValue: string,
  vars?: Record<string, unknown>,
): string {
  if (t) {
    return vars ? t(key, { defaultValue, ...vars }) : t(key, { defaultValue });
  }
  if (!vars) return defaultValue;
  return defaultValue.replace(/\{\{(\w+)\}\}/g, (_, k) => String(vars[k] ?? ''));
}

/**
 * Pure builder for Servant Detail Table of Contents groups.
 * Shares exact section visibility conditions with `ServantDetailView` and omits empty groups so
 * every generated TOC entry resolves to an active section anchor (zero dead links).
 */
export function buildServantTocGroups(input: BuildServantTocInput): ServantTocGroup[] {
  const { t } = input;
  const groups: ServantTocGroup[] = [];

  const overviewLabel = tr(t, 'wiki.toc.overview', '概览');
  groups.push({
    id: 'overview',
    tab: null,
    label: overviewLabel,
    items: [{ id: 'overview', tab: null, label: overviewLabel }],
  });

  const combatItems: ServantTocItem[] = [];
  if (input.hasNpOrBattlePoints) {
    combatItems.push({
      id: 'combat:np',
      tab: 'combat',
      label: tr(t, 'wiki.toc.np', '宝具'),
    });
  }
  for (const sk of input.skills) {
    const trimmedName = sk.name.trim();
    const label = trimmedName
      ? tr(t, 'wiki.toc.skillItem', '技能 {{slot}} · {{name}}', {
          slot: sk.slot,
          name: trimmedName,
        })
      : tr(t, 'wiki.detail.skillSlot', '技能 {{slot}}', { slot: sk.slot });
    combatItems.push({
      id: `combat:skill:${sk.slot}`,
      tab: 'combat',
      label,
    });
  }
  if (input.hasClassPassivesOrFixed) {
    combatItems.push({
      id: 'combat:passives',
      tab: 'combat',
      label: tr(t, 'wiki.toc.classPassives', '职阶技能'),
    });
  }
  if (input.hasUnrepresentedOverwritePassives) {
    combatItems.push({
      id: 'combat:overwrite-passives',
      tab: 'combat',
      label: tr(t, 'wiki.toc.overwritePassives', '形态 / 灵衣覆盖被动'),
      expandable: 'overwritePassives',
    });
  }
  if (input.hasAppendSkills) {
    combatItems.push({
      id: 'combat:append',
      tab: 'combat',
      label: tr(t, 'wiki.toc.appendSkills', '附加技能'),
    });
  }
  if (input.hasMainExtraPassives) {
    combatItems.push({
      id: 'combat:extra-passives-main',
      tab: 'combat',
      label: tr(t, 'wiki.toc.extraPassivesMain', '主线 / 特殊被动'),
      expandable: 'extraPassivesMain',
    });
  }
  if (input.hasEventExtraPassives) {
    combatItems.push({
      id: 'combat:extra-passives-event',
      tab: 'combat',
      label: tr(t, 'wiki.toc.extraPassivesEvent', '活动 / 历史加成被动'),
      expandable: 'extraPassivesEvent',
    });
  }
  if (combatItems.length > 0) {
    groups.push({
      id: 'combat',
      tab: 'combat',
      label: tr(t, 'wiki.servant.tabCombat', '宝具与技能'),
      items: combatItems,
    });
  }

  const materialsItems: ServantTocItem[] = [];
  if (input.hasTotalMaterials) {
    materialsItems.push({
      id: 'materials:total',
      tab: 'materials',
      label: tr(t, 'wiki.toc.materialsTotal', '素材总计'),
    });
  }
  if (input.hasAscensionMaterials) {
    materialsItems.push({
      id: 'materials:ascension',
      tab: 'materials',
      label: tr(t, 'wiki.toc.materialsAscension', '灵基再临'),
    });
  }
  if (input.hasSkillMaterials) {
    materialsItems.push({
      id: 'materials:skill',
      tab: 'materials',
      label: tr(t, 'wiki.toc.materialsSkill', '保有技能强化'),
    });
  }
  if (input.hasAppendMaterials) {
    materialsItems.push({
      id: 'materials:append',
      tab: 'materials',
      label: tr(t, 'wiki.toc.materialsAppend', '附加技能强化'),
    });
  }
  if (materialsItems.length > 0) {
    groups.push({
      id: 'materials',
      tab: 'materials',
      label: tr(t, 'wiki.servant.tabMaterials', '再临与素材'),
      items: materialsItems,
    });
  }

  const profileItems: ServantTocItem[] = [];
  if (input.hasBondCe) {
    profileItems.push({
      id: 'profile:bond-ce',
      tab: 'profile',
      label: tr(t, 'wiki.toc.bondCe', '羁绊礼装'),
    });
  }
  if (input.hasTraits) {
    profileItems.push({
      id: 'profile:traits',
      tab: 'profile',
      label: tr(t, 'wiki.toc.traits', '特性标签'),
    });
  }
  if (input.hasAliases) {
    profileItems.push({
      id: 'profile:aliases',
      tab: 'profile',
      label: tr(t, 'wiki.toc.aliases', '常用称呼与译名'),
    });
  }
  profileItems.push({
    id: 'profile:lore',
    tab: 'profile',
    label: tr(t, 'wiki.toc.bondLore', '羁绊故事与角色资料'),
    expandable: 'lore',
  });
  profileItems.push({
    id: 'profile:voices',
    tab: 'profile',
    label: tr(t, 'wiki.toc.myRoomVoices', '个人空间对话与语音'),
    expandable: 'voices',
  });
  if (profileItems.length > 0) {
    groups.push({
      id: 'profile',
      tab: 'profile',
      label: tr(t, 'wiki.servant.tabProfile', '资料与语音'),
      items: profileItems,
    });
  }

  return groups;
}

export interface TocAnchorPosition {
  id: string;
  top: number;
}

/**
 * Pure scrollspy resolver for Servant Detail TOC.
 * - Above tabs sentinel -> `'overview'`
 * - Reached bottom of scrollable viewport -> last visible anchor in current tab
 * - Otherwise -> last anchor whose top <= `scrollTop + stickyOffset + 16`
 */
export function computeActiveTocAnchor(params: {
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
  tabsAnchorTop: number;
  stickyOffset: number;
  anchors: ReadonlyArray<TocAnchorPosition>;
}): string {
  const { scrollTop, clientHeight, scrollHeight, tabsAnchorTop, stickyOffset, anchors } = params;
  if (anchors.length === 0) return 'overview';
  if (scrollTop < tabsAnchorTop - 40) {
    return 'overview';
  }
  if (scrollHeight > clientHeight && scrollTop + clientHeight >= scrollHeight - 12) {
    return anchors[anchors.length - 1].id;
  }
  const threshold = scrollTop + stickyOffset + 16;
  let activeId = anchors[0].id;
  for (const anchor of anchors) {
    if (anchor.top <= threshold) {
      activeId = anchor.id;
    } else {
      break;
    }
  }
  return activeId;
}

function buildExpandedStateForTab(activeTab: ServantDetailTab): Record<ServantDetailTab, boolean> {
  return {
    combat: activeTab === 'combat',
    materials: activeTab === 'materials',
    profile: activeTab === 'profile',
  };
}

function scrollItemIntoTocContainer(
  container: HTMLElement | null,
  itemEl: HTMLElement | null,
): void {
  if (!container || !itemEl) return;
  const cRect = container.getBoundingClientRect();
  const iRect = itemEl.getBoundingClientRect();
  if (cRect.height <= 0 || iRect.height <= 0) return;
  if (iRect.top < cRect.top + 8) {
    container.scrollTop = Math.max(0, container.scrollTop - (cRect.top - iRect.top + 16));
  } else if (iRect.bottom > cRect.bottom - 8) {
    container.scrollTop += iRect.bottom - cRect.bottom + 16;
  }
}

export interface ServantTocListProps {
  groups: ServantTocGroup[];
  activeTab: ServantDetailTab;
  activeAnchorId: string;
  onSelect: (item: ServantTocItem) => void;
  /** Increment whenever popover/sheet opens to expand activeTab group and bring active item into view. */
  openSignal?: number;
  scrollContainerRef?: RefObject<HTMLElement | null>;
  variant?: 'rail' | 'sheet';
  className?: string;
}

export function ServantTocList({
  groups,
  activeTab,
  activeAnchorId,
  onSelect,
  openSignal = 0,
  scrollContainerRef,
  variant = 'rail',
  className = '',
}: ServantTocListProps) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const activeAnchorIdRef = useRef(activeAnchorId);
  activeAnchorIdRef.current = activeAnchorId;
  const [expandedGroups, setExpandedGroups] = useState<Record<ServantDetailTab, boolean>>(() =>
    buildExpandedStateForTab(activeTab),
  );

  useLayoutEffect(() => {
    setExpandedGroups(buildExpandedStateForTab(activeTab));
  }, [activeTab, openSignal]);

  useEffect(() => {
    if (openSignal <= 0) return;
    const rafId = requestAnimationFrame(() => {
      const root = listRef.current;
      if (!root) return;
      const targetAnchorId = activeAnchorIdRef.current;
      const items = root.querySelectorAll<HTMLElement>('[data-toc-item-id]');
      let target: HTMLElement | null = null;
      for (const el of items) {
        if (el.dataset.tocItemId === targetAnchorId) {
          target = el;
          break;
        }
      }
      const container = scrollContainerRef?.current ?? root.parentElement;
      scrollItemIntoTocContainer(container, target);
    });
    return () => cancelAnimationFrame(rafId);
  }, [openSignal, scrollContainerRef]);

  const toggleGroup = useCallback((groupId: ServantDetailTab) => {
    setExpandedGroups((prev) => ({ ...prev, [groupId]: !prev[groupId] }));
  }, []);

  const handleKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    const root = listRef.current;
    if (!root) return;
    const target = event.target as HTMLElement | null;
    if (!target || target.tagName !== 'BUTTON') return;

    const buttons = Array.from(root.querySelectorAll<HTMLButtonElement>('button:not([disabled])'));
    const idx = buttons.indexOf(target as HTMLButtonElement);
    if (idx < 0) return;

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      buttons[(idx + 1) % buttons.length]?.focus({ preventScroll: false });
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      buttons[(idx - 1 + buttons.length) % buttons.length]?.focus({ preventScroll: false });
      return;
    }
    if (event.key === 'Home') {
      event.preventDefault();
      buttons[0]?.focus({ preventScroll: false });
      return;
    }
    if (event.key === 'End') {
      event.preventDefault();
      buttons[buttons.length - 1]?.focus({ preventScroll: false });
      return;
    }

    const groupToggleId = target.dataset.tocGroupToggle as ServantDetailTab | undefined;
    if (event.key === 'ArrowRight' && groupToggleId) {
      if (!expandedGroups[groupToggleId]) {
        event.preventDefault();
        setExpandedGroups((prev) => ({ ...prev, [groupToggleId]: true }));
      }
      return;
    }
    if (event.key === 'ArrowLeft') {
      if (groupToggleId && expandedGroups[groupToggleId]) {
        event.preventDefault();
        setExpandedGroups((prev) => ({ ...prev, [groupToggleId]: false }));
        return;
      }
      const parentGroupId = target.dataset.tocParentGroup as ServantDetailTab | undefined;
      if (parentGroupId) {
        const parentBtn = root.querySelector<HTMLButtonElement>(
          `button[data-toc-group-toggle="${parentGroupId}"]`,
        );
        if (parentBtn) {
          event.preventDefault();
          parentBtn.focus({ preventScroll: false });
        }
      }
    }
  }, [expandedGroups]);

  const isSheet = variant === 'sheet';

  return (
    <div
      ref={listRef}
      onKeyDown={handleKeyDown}
      className={`space-y-1 ${className}`.trim()}
    >
      {groups.map((group) => {
        if (group.id === 'overview' && group.items.length === 1) {
          const item = group.items[0];
          const isActive = activeAnchorId === item.id;
          return (
            <button
              key={item.id}
              type="button"
              data-toc-item-id={item.id}
              data-testid={`wiki-toc-item-${item.id}`}
              aria-current={isActive ? 'location' : undefined}
              onClick={() => onSelect(item)}
              className={`group relative flex w-full items-center gap-2 rounded-lg text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                isSheet ? 'min-h-[40px] px-3 py-2 text-sm' : 'px-2.5 py-1.5 text-[11px]'
              } ${
                isActive
                  ? 'bg-accent/10 font-semibold text-accent'
                  : 'font-medium text-text-secondary hover:bg-bg-hover hover:text-text-primary'
              }`}
            >
              <span
                aria-hidden="true"
                className={`h-3.5 w-[3px] shrink-0 rounded-full transition-colors ${
                  isActive ? 'bg-accent' : 'bg-transparent group-hover:bg-border-strong'
                }`}
              />
              <span className="min-w-0 flex-1 truncate">{item.label}</span>
            </button>
          );
        }

        const tabId = group.id as ServantDetailTab;
        const isExpanded = Boolean(expandedGroups[tabId]);
        const isActiveGroup = activeTab === tabId;
        const panelId = `wiki-toc-group-${variant}-${group.id}`;

        return (
          <div key={group.id} className="space-y-0.5">
            <button
              type="button"
              data-toc-group-toggle={tabId}
              data-testid={`wiki-toc-group-toggle-${group.id}`}
              aria-expanded={isExpanded}
              aria-controls={panelId}
              onClick={() => toggleGroup(tabId)}
              className={`flex w-full items-center gap-1.5 rounded-lg text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                isSheet ? 'min-h-[40px] px-2.5 py-2 text-xs' : 'px-2 py-1.5 text-[10px]'
              } ${
                isActiveGroup
                  ? 'font-bold text-text-primary hover:bg-bg-hover'
                  : 'font-semibold text-text-secondary hover:bg-bg-hover hover:text-text-primary'
              }`}
            >
              {isExpanded ? (
                <ChevronDown size={isSheet ? 15 : 12} className="shrink-0 text-text-muted" aria-hidden="true" />
              ) : (
                <ChevronRight size={isSheet ? 15 : 12} className="shrink-0 text-text-muted" aria-hidden="true" />
              )}
              <span className="min-w-0 flex-1 truncate">{group.label}</span>
              {isActiveGroup && (
                <span
                  aria-hidden="true"
                  className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent"
                />
              )}
            </button>

            {isExpanded && (
              <div
                id={panelId}
                className={`ml-2.5 space-y-0.5 border-l border-border/60 ${
                  isSheet ? 'pl-2' : 'pl-1.5'
                }`}
              >
                {group.items.map((item) => {
                  const isActive = activeAnchorId === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      data-toc-item-id={item.id}
                      data-toc-parent-group={tabId}
                      data-testid={`wiki-toc-item-${item.id}`}
                      aria-current={isActive ? 'location' : undefined}
                      title={item.label}
                      onClick={() => onSelect(item)}
                      className={`group relative flex w-full items-center gap-2 rounded-lg text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                        isSheet
                          ? 'min-h-[40px] px-2.5 py-2 text-xs leading-snug'
                          : 'px-2 py-1 text-[11px] leading-snug'
                      } ${
                        isActive
                          ? 'bg-accent/10 font-semibold text-accent'
                          : 'text-text-secondary hover:bg-bg-hover hover:text-text-primary'
                      }`}
                    >
                      <span
                        aria-hidden="true"
                        className={`h-3.5 w-[3px] shrink-0 rounded-full transition-colors ${
                          isActive ? 'bg-accent' : 'bg-transparent group-hover:bg-border-strong'
                        }`}
                      />
                      <span className={isSheet ? 'min-w-0 flex-1 break-words' : 'min-w-0 flex-1 truncate'}>
                        {item.label}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

export interface ServantTocRailProps {
  groups: ServantTocGroup[];
  activeTab: ServantDetailTab;
  activeAnchorId: string;
  onSelect: (item: ServantTocItem) => void;
}

/** Desktop right-margin persistent TOC rail (rendered when detail container width >= 1020px). */
export function ServantTocRail({
  groups,
  activeTab,
  activeAnchorId,
  onSelect,
}: ServantTocRailProps) {
  const { t } = useTranslation('fgaa');
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);

  return (
    <aside className="flex h-full min-h-0 w-48 shrink-0 flex-col overflow-hidden border-l border-border/60 bg-bg-primary/60">
      <nav
        aria-label={t('wiki.toc.navAria', '从者详情目录')}
        data-testid="wiki-servant-toc-rail"
        className="flex h-full min-h-0 flex-col overflow-hidden"
      >
        <div className="flex shrink-0 items-center gap-1.5 border-b border-border/50 px-3 py-2.5 text-[10px] font-bold uppercase tracking-wider text-text-muted">
          <ListTree size={12} className="shrink-0 text-accent" aria-hidden="true" />
          <span className="truncate">{t('wiki.toc.title', '本页目录')}</span>
        </div>
        <div
          ref={scrollContainerRef}
          className="min-h-0 flex-1 overflow-y-auto px-2 py-2"
        >
          <ServantTocList
            groups={groups}
            activeTab={activeTab}
            activeAnchorId={activeAnchorId}
            onSelect={onSelect}
            scrollContainerRef={scrollContainerRef}
            variant="rail"
          />
        </div>
      </nav>
    </aside>
  );
}

export interface ServantTocDesktopPopoverProps {
  open: boolean;
  groups: ServantTocGroup[];
  activeTab: ServantDetailTab;
  activeAnchorId: string;
  openSignal: number;
  triggerRef: RefObject<HTMLButtonElement | null>;
  onSelect: (item: ServantTocItem) => void;
  onClose: () => void;
}

/** Narrow desktop floating TOC popover triggered from detail header button. */
export function ServantTocDesktopPopover({
  open,
  groups,
  activeTab,
  activeAnchorId,
  openSignal,
  triggerRef,
  onSelect,
  onClose,
}: ServantTocDesktopPopoverProps) {
  const { t } = useTranslation('fgaa');
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const activeAnchorIdRef = useRef(activeAnchorId);
  activeAnchorIdRef.current = activeAnchorId;

  const restoreTriggerFocus = useCallback(() => {
    requestAnimationFrame(() => {
      triggerRef.current?.focus({ preventScroll: true });
    });
  }, [triggerRef]);

  useEffect(() => {
    if (!open) return;
    const rafId = requestAnimationFrame(() => {
      const root = popoverRef.current;
      if (!root) return;
      const targetAnchorId = activeAnchorIdRef.current;
      const items = root.querySelectorAll<HTMLButtonElement>('[data-toc-item-id]');
      let activeBtn: HTMLButtonElement | null = null;
      for (const btn of items) {
        if (btn.dataset.tocItemId === targetAnchorId) {
          activeBtn = btn;
          break;
        }
      }
      const fallbackBtn = root.querySelector<HTMLButtonElement>(
        'button[data-toc-item-id], button[data-toc-group-toggle]',
      );
      (activeBtn ?? fallbackBtn)?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(rafId);
  }, [open, openSignal]);

  useEffect(() => {
    if (!open) return;

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target)) return;
      if (triggerRef.current?.contains(target)) return;
      onClose();
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
      restoreTriggerFocus();
    };

    document.addEventListener('pointerdown', handlePointerDown, true);
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [open, triggerRef, onClose, restoreTriggerFocus]);

  if (!open) return null;

  return (
    <div
      ref={popoverRef}
      role="dialog"
      aria-modal="false"
      aria-label={t('wiki.toc.title', '本页目录')}
      data-testid="wiki-servant-toc-popover"
      className="mxu-overlay-surface absolute right-0 top-full z-30 mt-1.5 flex w-64 max-w-[calc(100vw-2rem)] flex-col overflow-hidden rounded-xl border border-border bg-bg-secondary shadow-xl"
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/70 px-3 py-2">
        <div className="flex min-w-0 items-center gap-1.5 text-xs font-semibold text-text-primary">
          <ListTree size={13} className="shrink-0 text-accent" aria-hidden="true" />
          <span className="truncate">{t('wiki.toc.title', '本页目录')}</span>
        </div>
        <button
          type="button"
          aria-label={t('wiki.actions.close', '关闭')}
          onClick={() => {
            onClose();
            restoreTriggerFocus();
          }}
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-text-muted transition hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          <X size={14} aria-hidden="true" />
        </button>
      </div>
      <nav
        aria-label={t('wiki.toc.navAria', '从者详情目录')}
        ref={scrollContainerRef}
        className="max-h-[min(65vh,460px)] overflow-y-auto px-2 py-2"
      >
        <ServantTocList
          groups={groups}
          activeTab={activeTab}
          activeAnchorId={activeAnchorId}
          onSelect={onSelect}
          openSignal={openSignal}
          scrollContainerRef={scrollContainerRef}
          variant="rail"
        />
      </nav>
    </div>
  );
}

export interface ServantTocMobileSheetProps {
  open: boolean;
  groups: ServantTocGroup[];
  activeTab: ServantDetailTab;
  activeAnchorId: string;
  openSignal: number;
  onSelect: (item: ServantTocItem) => void;
  onClose: () => void;
}

/** Mobile bottom-sheet TOC modal triggered from ProductShell topbar TOC icon button. */
export function ServantTocMobileSheet({
  open,
  groups,
  activeTab,
  activeAnchorId,
  openSignal,
  onSelect,
  onClose,
}: ServantTocMobileSheetProps) {
  const { t } = useTranslation('fgaa');
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);

  return (
    <ModalDialog
      open={open}
      onClose={onClose}
      ariaLabel={t('wiki.toc.title', '本页目录')}
      mobileVariant="sheet"
      surface="secondary"
      size="md"
      data-testid="wiki-servant-toc-sheet"
    >
      <ModalHeader
        title={t('wiki.toc.title', '本页目录')}
        icon={<ListTree size={16} />}
        density="compact"
        onClose={onClose}
        closeLabel={t('wiki.actions.close', '关闭')}
      />
      <ModalBody padding="none" scroll="none" className="flex flex-col">
        <nav
          ref={scrollContainerRef}
          aria-label={t('wiki.toc.navAria', '从者详情目录')}
          className="min-h-0 flex-1 overflow-y-auto px-3 py-2.5 pb-6"
        >
          <ServantTocList
            groups={groups}
            activeTab={activeTab}
            activeAnchorId={activeAnchorId}
            onSelect={onSelect}
            openSignal={openSignal}
            scrollContainerRef={scrollContainerRef}
            variant="sheet"
          />
        </nav>
      </ModalBody>
    </ModalDialog>
  );
}
