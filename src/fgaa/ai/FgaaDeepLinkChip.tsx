import { useEffect, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Blocks,
  BookOpen,
  CalendarClock,
  ChevronRight,
  Cloud,
  ExternalLink,
  Filter,
  FlaskConical,
  Globe,
  History,
  Layers,
  ListChecks,
  ListTodo,
  MessageSquare,
  Package,
  ScrollText,
  Settings,
  Shirt,
  Sparkles,
  Swords,
  UserRound,
  Users,
} from 'lucide-react';
import { useAppStore } from '@/stores/appStore';
import { FgoAssetImage } from '../FgoAssetImage';
import {
  useChaldeaDataStore,
  type WikiIndexSection,
} from '../chaldea/chaldeaDataStore';
import { pickLocalizedEntityName } from '../chaldea/wikiHelpers';
import {
  useShellNavigationStore,
  type ChaldeaSubRoute,
} from '../shellNavigationStore';
import type { FgaaDeepLink, FgaaEntityKind } from './fgaaDeepLinks';

function normalizeEntityLookup(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[〔〕【】\[\]（）()「」『』·・･\s\-_:：]/g, '');
}

function sectionForEntityKind(kind: FgaaEntityKind): WikiIndexSection {
  switch (kind) {
    case 'servant':
      return 'core';
    case 'craftEssence':
      return 'craftEssences';
    case 'item':
      return 'items';
    case 'mysticCode':
    case 'commandCode':
      return 'misc';
  }
}

function chaldeaRouteForEntityKind(kind: FgaaEntityKind): ChaldeaSubRoute {
  switch (kind) {
    case 'servant':
      return 'servants';
    case 'craftEssence':
      return 'craftEssences';
    case 'item':
      return 'items';
    case 'mysticCode':
      return 'mysticCodes';
    case 'commandCode':
      return 'commandCodes';
  }
}

function EntityFallbackIcon({ kind }: { kind: FgaaEntityKind }) {
  const cls = 'h-3.5 w-3.5 shrink-0 text-accent';
  switch (kind) {
    case 'servant':
      return <UserRound className={cls} aria-hidden="true" />;
    case 'craftEssence':
      return <Layers className={cls} aria-hidden="true" />;
    case 'item':
      return <Package className={cls} aria-hidden="true" />;
    case 'mysticCode':
      return <Shirt className={cls} aria-hidden="true" />;
    case 'commandCode':
      return <Sparkles className={cls} aria-hidden="true" />;
  }
}

function PageRouteIcon({
  routeKey,
}: {
  routeKey: Extract<FgaaDeepLink, { type: 'page' }>['routeKey'];
}) {
  const cls = 'h-3.5 w-3.5 shrink-0 text-accent';
  switch (routeKey) {
    case 'chaldea':
      return <BookOpen className={cls} aria-hidden="true" />;
    case 'chaldea_servants':
      return <UserRound className={cls} aria-hidden="true" />;
    case 'chaldea_ces':
      return <Layers className={cls} aria-hidden="true" />;
    case 'chaldea_items':
      return <Package className={cls} aria-hidden="true" />;
    case 'chaldea_mcs':
      return <Shirt className={cls} aria-hidden="true" />;
    case 'chaldea_ccs':
      return <Sparkles className={cls} aria-hidden="true" />;
    case 'chaldea_traits':
      return <Filter className={cls} aria-hidden="true" />;
    case 'laplace':
      return <FlaskConical className={cls} aria-hidden="true" />;
    case 'battle':
      return <Swords className={cls} aria-hidden="true" />;
    case 'automation':
      return <ListChecks className={cls} aria-hidden="true" />;
    case 'logs':
      return <ScrollText className={cls} aria-hidden="true" />;
    case 'ai_chat':
      return <MessageSquare className={cls} aria-hidden="true" />;
    case 'ai_history':
      return <History className={cls} aria-hidden="true" />;
    case 'ai_plans':
      return <CalendarClock className={cls} aria-hidden="true" />;
    case 'ai_tasks':
      return <ListTodo className={cls} aria-hidden="true" />;
    case 'ai_skills':
      return <Blocks className={cls} aria-hidden="true" />;
    case 'settings_sync':
      return <Cloud className={cls} aria-hidden="true" />;
    case 'settings_community':
      return <Users className={cls} aria-hidden="true" />;
    case 'settings':
    case 'settings_ai':
    case 'settings_fga':
    case 'settings_chaldea':
    default:
      return <Settings className={cls} aria-hidden="true" />;
  }
}

export function FgaaDeepLinkChip({
  link,
  label,
  onAskPrompt,
}: {
  link: FgaaDeepLink;
  label: string;
  onAskPrompt?: (prompt: string) => void;
}) {
  const { t, i18n } = useTranslation('fgaa');
  const displayLang = i18n.language;
  const wikiIndex = useChaldeaDataStore((s) => s.wikiIndex);
  const chaldeaStatusReady = useChaldeaDataStore((s) => s.status.ready);
  const loadedSections = useChaldeaDataStore((s) => s.loadedSections);
  const ensureSection = useChaldeaDataStore((s) => s.ensureSection);
  const refreshIndex = useChaldeaDataStore((s) => s.refreshIndex);

  const navigateToWikiTarget = useShellNavigationStore((s) => s.navigateToWikiTarget);
  const setPage = useShellNavigationStore((s) => s.setPage);
  const setAssistantSubTab = useShellNavigationStore((s) => s.setAssistantSubTab);
  const openAiWithPrompt = useShellNavigationStore((s) => s.openAiWithPrompt);
  const openInAppWebViewer = useShellNavigationStore((s) => s.openInAppWebViewer);
  const setSettingsTargetSection = useAppStore((s) => s.setSettingsTargetSection);

  // Lazily hydrate the needed Chaldea Wiki index section so inline entity icons load automatically
  const neededSection = link.type === 'entity' ? sectionForEntityKind(link.entityKind) : null;
  useEffect(() => {
    if (!neededSection) return;
    if (!wikiIndex && chaldeaStatusReady) {
      void refreshIndex().catch(() => {});
      return;
    }
    if (wikiIndex && !loadedSections[neededSection]) {
      void ensureSection(neededSection).catch(() => {});
    }
  }, [neededSection, wikiIndex, chaldeaStatusReady, loadedSections, ensureSection, refreshIndex]);

  const resolvedEntity = useMemo(() => {
    if (link.type !== 'entity' || !wikiIndex) return null;

    const matchName = (entry: {
      nameCn?: string;
      nameTw?: string;
      nameJp?: string;
      nameEn?: string;
      nameKr?: string;
      aliases?: string[];
    }) => {
      const needle = normalizeEntityLookup(link.rawTarget);
      const labelNeedle = normalizeEntityLookup(label);
      const candidates = [
        entry.nameCn,
        entry.nameTw,
        entry.nameJp,
        entry.nameEn,
        entry.nameKr,
        ...(entry.aliases ?? []),
      ].filter((s): s is string => typeof s === 'string' && s.trim().length > 0);
      for (const c of candidates) {
        const norm = normalizeEntityLookup(c);
        if (norm && (norm === needle || (labelNeedle && norm === labelNeedle))) {
          return true;
        }
      }
      return false;
    };

    if (link.entityKind === 'servant') {
      const found =
        (link.id !== null ? wikiIndex.servants.find((s) => s.id === link.id) : undefined) ??
        wikiIndex.servants.find(matchName);
      if (!found) return null;
      return {
        id: found.id,
        icon: found.icon,
        fallbackIcon: found.classIcon,
        name: pickLocalizedEntityName(found, displayLang),
      };
    }

    if (link.entityKind === 'craftEssence') {
      const found =
        (link.id !== null
          ? wikiIndex.craftEssences.find((c) => c.id === link.id)
          : undefined) ?? wikiIndex.craftEssences.find(matchName);
      if (!found) return null;
      return {
        id: found.id,
        icon: found.icon ?? found.equipFace,
        fallbackIcon: found.equipFace,
        name: pickLocalizedEntityName(found, displayLang),
      };
    }

    if (link.entityKind === 'item') {
      const found =
        (link.id !== null ? wikiIndex.items.find((i) => i.id === link.id) : undefined) ??
        wikiIndex.items.find(matchName);
      if (!found) return null;
      return {
        id: found.id,
        icon: found.icon,
        fallbackIcon: null,
        name: pickLocalizedEntityName(found, displayLang),
      };
    }

    if (link.entityKind === 'mysticCode') {
      const found =
        (link.id !== null
          ? wikiIndex.mysticCodes.find((m) => m.id === link.id)
          : undefined) ?? wikiIndex.mysticCodes.find(matchName);
      if (!found) return null;
      return {
        id: found.id,
        icon: found.masterFaceFemale ?? found.icon,
        fallbackIcon: found.icon,
        name: pickLocalizedEntityName(found, displayLang),
      };
    }

    if (link.entityKind === 'commandCode') {
      const found =
        (link.id !== null
          ? wikiIndex.commandCodes.find((c) => c.id === link.id)
          : undefined) ?? wikiIndex.commandCodes.find(matchName);
      if (!found) return null;
      return {
        id: found.id,
        icon: found.icon,
        fallbackIcon: null,
        name: pickLocalizedEntityName(found, displayLang),
      };
    }

    return null;
  }, [link, wikiIndex, displayLang, label]);

  const handleClick = () => {
    if (link.type === 'entity') {
      const targetId = resolvedEntity?.id ?? link.id;
      const route = chaldeaRouteForEntityKind(link.entityKind);
      if (targetId !== null) {
        navigateToWikiTarget({
          route,
          detail: { kind: link.entityKind, id: targetId },
        });
      } else {
        navigateToWikiTarget({
          route,
          search: label.trim() || link.rawTarget,
        });
      }
      return;
    }

    if (link.type === 'ask') {
      if (onAskPrompt) {
        onAskPrompt(link.prompt);
      } else {
        openAiWithPrompt(link.prompt, { autoSend: true });
      }
      return;
    }

    if (link.type === 'web') {
      openInAppWebViewer(link.url, label.trim() || link.title || 'Mooncell');
      return;
    }

    if (link.page === 'chaldea') {
      if (link.routeKey === 'chaldea_traits') {
        navigateToWikiTarget({
          route: 'servants',
          traitFilter: {
            ...(link.chaldeaTraitExpr ? { exprCompact: link.chaldeaTraitExpr } : {}),
            ...(link.chaldeaTraitTitle ? { title: link.chaldeaTraitTitle } : {}),
          },
        });
        return;
      }
      navigateToWikiTarget({
        route: link.chaldeaRoute ?? 'servants',
        ...(link.chaldeaSearch ? { search: link.chaldeaSearch } : {}),
      });
      return;
    }

    if (link.page === 'settings') {
      if (link.settingsSection) {
        setSettingsTargetSection(link.settingsSection);
      }
      setPage('settings');
      return;
    }

    if (link.page === 'assistant') {
      if (link.assistantSubTab) {
        setAssistantSubTab(link.assistantSubTab);
      }
      setPage('assistant');
      return;
    }

    setPage(link.page);
  };

  if (link.type === 'entity') {
    const displayLabel =
      label.trim() && !/^\d+$/.test(label.trim())
        ? label.trim()
        : resolvedEntity?.name || link.rawTarget;
    return (
      <button
        type="button"
        onClick={handleClick}
        title={t('ai.links.openEntityTitle', { name: displayLabel })}
        aria-label={t('ai.links.openEntityTitle', { name: displayLabel })}
        className="mx-0.5 my-0.5 inline-flex max-w-full items-center gap-1 rounded-lg border border-border bg-bg-tertiary/75 px-1.5 py-0.5 align-middle text-xs font-medium text-text-primary transition-colors hover:border-accent/60 hover:bg-accent/10 hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
      >
        {resolvedEntity?.icon ? (
          <FgoAssetImage
            src={resolvedEntity.icon}
            fallbackSrc={resolvedEntity.fallbackIcon}
            alt=""
            className="h-[18px] w-[18px] shrink-0 rounded-[4px] object-cover"
            fallback={<EntityFallbackIcon kind={link.entityKind} />}
          />
        ) : (
          <EntityFallbackIcon kind={link.entityKind} />
        )}
        <span className="truncate">{displayLabel}</span>
        <ChevronRight className="h-3 w-3 shrink-0 text-text-muted" aria-hidden="true" />
      </button>
    );
  }

  if (link.type === 'ask') {
    const displayLabel = label.trim() || link.prompt;
    return (
      <button
        type="button"
        onClick={handleClick}
        title={t('ai.links.askFollowupTitle', { prompt: link.prompt })}
        aria-label={t('ai.links.askFollowupTitle', { prompt: link.prompt })}
        className="mx-0.5 my-0.5 inline-flex max-w-full items-center gap-1 rounded-lg border border-accent/40 bg-accent/10 px-2 py-0.5 align-middle text-xs font-medium text-accent transition-colors hover:bg-accent/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
      >
        <Sparkles className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span className="truncate">{displayLabel}</span>
      </button>
    );
  }

  if (link.type === 'web') {
    const displayLabel = label.trim() || link.title || 'Mooncell';
    const isMooncell = link.site === 'mooncell';
    return (
      <button
        type="button"
        onClick={handleClick}
        data-testid={isMooncell ? 'ai-mooncell-link-chip' : 'ai-web-link-chip'}
        title={
          isMooncell
            ? t('ai.links.openMooncellTitle', { title: displayLabel })
            : t('ai.links.openWebTitle', { title: displayLabel })
        }
        aria-label={
          isMooncell
            ? t('ai.links.openMooncellTitle', { title: displayLabel })
            : t('ai.links.openWebTitle', { title: displayLabel })
        }
        className="mx-0.5 my-0.5 inline-flex max-w-full items-center gap-1 rounded-lg border border-accent/35 bg-accent/10 px-2 py-0.5 align-middle text-xs font-medium text-accent transition-colors hover:border-accent/65 hover:bg-accent/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
      >
        {isMooncell ? (
          <BookOpen className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        ) : (
          <Globe className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        )}
        <span className="truncate">{displayLabel}</span>
        <ExternalLink className="h-3 w-3 shrink-0 opacity-75" aria-hidden="true" />
      </button>
    );
  }

  const displayLabel = label.trim() || t(`ai.links.page.${link.routeKey}`);
  return (
    <button
      type="button"
      onClick={handleClick}
      title={t('ai.links.openPageTitle', { label: displayLabel })}
      aria-label={t('ai.links.openPageTitle', { label: displayLabel })}
      className="mx-0.5 my-0.5 inline-flex max-w-full items-center gap-1 rounded-lg border border-accent/35 bg-bg-primary/90 px-2 py-0.5 align-middle text-xs font-medium text-accent transition-colors hover:border-accent/70 hover:bg-accent/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
    >
      <PageRouteIcon routeKey={link.routeKey} />
      <span className="truncate">{displayLabel}</span>
      <ChevronRight className="h-3 w-3 shrink-0 opacity-75" aria-hidden="true" />
    </button>
  );
}
