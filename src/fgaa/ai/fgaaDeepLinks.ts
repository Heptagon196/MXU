import type { AssistantSubTab, ChaldeaSubRoute, ProductPage } from '../shellNavigationStore';
import { parseTraitExprCompact } from '../chaldea/wikiTraitExpr';

export type FgaaEntityKind = 'servant' | 'craftEssence' | 'item' | 'mysticCode' | 'commandCode';

export type FgaaDeepLink =
  | {
      type: 'entity';
      entityKind: FgaaEntityKind;
      /** Numeric ID if provided, otherwise null (resolved by name against local Chaldea index). */
      id: number | null;
      /** Raw target token after scheme/kind (ID string or entity name). */
      rawTarget: string;
    }
  | {
      type: 'page';
      page: ProductPage;
      chaldeaRoute?: ChaldeaSubRoute;
      chaldeaSearch?: string;
      chaldeaTraitExpr?: string;
      chaldeaTraitTitle?: string;
      assistantSubTab?: AssistantSubTab;
      settingsSection?: string;
      /** Short route key for default icon & i18n label fallback. */
      routeKey:
        | 'chaldea'
        | 'chaldea_servants'
        | 'chaldea_ces'
        | 'chaldea_items'
        | 'chaldea_mcs'
        | 'chaldea_ccs'
        | 'chaldea_traits'
        | 'laplace'
        | 'battle'
        | 'automation'
        | 'logs'
        | 'ai_chat'
        | 'ai_history'
        | 'ai_plans'
        | 'ai_tasks'
        | 'ai_skills'
        | 'settings'
        | 'settings_ai'
        | 'settings_fga'
        | 'settings_chaldea'
        | 'settings_sync'
        | 'settings_community';
    }
  | {
      type: 'ask';
      prompt: string;
    }
  | {
      type: 'web';
      url: string;
      site: 'mooncell' | 'external';
      title?: string;
    };

const VALID_CHALDEA_ROUTES = new Set<ChaldeaSubRoute>([
  'servants',
  'craftEssences',
  'items',
  'mysticCodes',
  'commandCodes',
  'laplace',
]);

const VALID_SETTINGS_SECTIONS = new Set([
  'fgaa-ai',
  'fgaa-fga',
  'fgaa-chaldea',
  'fgaa-sync',
  'fgaa-ugc',
]);

function safeDecode(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function normalizeEntityKind(raw: string): FgaaEntityKind | null {
  switch (raw.toLowerCase()) {
    case 'servant':
    case 'servants':
    case 'svt':
      return 'servant';
    case 'ce':
    case 'ces':
    case 'craftessence':
    case 'craft-essence':
    case 'craft_essence':
      return 'craftEssence';
    case 'item':
    case 'items':
    case 'material':
    case 'materials':
    case 'mat':
      return 'item';
    case 'mc':
    case 'mysticcode':
    case 'mystic-code':
    case 'mystic_code':
      return 'mysticCode';
    case 'cc':
    case 'commandcode':
    case 'command-code':
    case 'command_code':
      return 'commandCode';
    default:
      return null;
  }
}

function normalizeChaldeaTab(raw: string | null): ChaldeaSubRoute | undefined {
  if (!raw) return undefined;
  const lower = raw.trim().toLowerCase();
  if (lower === 'servants' || lower === 'servant') return 'servants';
  if (lower === 'craftessences' || lower === 'ce' || lower === 'ces') return 'craftEssences';
  if (lower === 'items' || lower === 'item' || lower === 'materials') return 'items';
  if (lower === 'mysticcodes' || lower === 'mc' || lower === 'mcs') return 'mysticCodes';
  if (lower === 'commandcodes' || lower === 'cc' || lower === 'ccs') return 'commandCodes';
  if (lower === 'laplace' || lower === 'simulator' || lower === 'sim') return 'laplace';
  return VALID_CHALDEA_ROUTES.has(raw as ChaldeaSubRoute) ? (raw as ChaldeaSubRoute) : undefined;
}

function normalizeSettingsSection(raw: string | null): string | undefined {
  if (!raw) return undefined;
  const lower = raw.trim().toLowerCase();
  if (VALID_SETTINGS_SECTIONS.has(lower)) return lower;
  if (lower === 'ai') return 'fgaa-ai';
  if (lower === 'fga') return 'fgaa-fga';
  if (lower === 'chaldea' || lower === 'wiki') return 'fgaa-chaldea';
  if (lower === 'sync' || lower === 'webdav') return 'fgaa-sync';
  if (lower === 'ugc' || lower === 'community') return 'fgaa-ugc';
  return undefined;
}

/**
 * Strictly parses a controlled `fgaa://` deep link URI into a typed internal route or entity target.
 * Returns `null` for any unrecognized or malformed URI so untrusted links can never execute arbitrary actions.
 */
export function parseFgaaDeepLink(href: string | null | undefined): FgaaDeepLink | null {
  if (!href) return null;
  const trimmed = href.trim();
  if (!/^fgaa:\/\//i.test(trimmed)) return null;

  const withoutScheme = trimmed.slice('fgaa://'.length);
  const queryIdx = withoutScheme.indexOf('?');
  const pathPart = (queryIdx >= 0 ? withoutScheme.slice(0, queryIdx) : withoutScheme).replace(/\/+$/, '');
  const queryStr = queryIdx >= 0 ? withoutScheme.slice(queryIdx + 1) : '';
  const query = new URLSearchParams(queryStr);

  const segments = pathPart.split('/').filter(Boolean);
  if (segments.length === 0) return null;

  const head = segments[0].toLowerCase();

  // 1. Entity links: fgaa://servant/105600, fgaa://item/6503, fgaa://ce/黑之圣杯, etc.
  const entityKind = normalizeEntityKind(head);
  if (entityKind) {
    const rawTarget = safeDecode(segments.slice(1).join('/')).trim();
    if (!rawTarget) return null;
    const numeric = /^\d+$/.test(rawTarget) ? Number(rawTarget) : null;
    return {
      type: 'entity',
      entityKind,
      id: numeric !== null && Number.isSafeInteger(numeric) && numeric > 0 ? numeric : null,
      rawTarget,
    };
  }

  // 2. Action links: fgaa://action/ask?q=...
  if (head === 'action' && segments[1]?.toLowerCase() === 'ask') {
    const prompt = (query.get('q') ?? query.get('prompt') ?? safeDecode(segments.slice(2).join('/'))).trim();
    if (!prompt) return null;
    return { type: 'ask', prompt };
  }

  // 2b. Mooncell shortcut links: fgaa://mooncell/<page-or-search> or fgaa://mooncell/w/<exact-page>
  if (head === 'mooncell' || head === 'mcwiki') {
    const rest = segments.slice(1);
    if (rest.length === 0) {
      return {
        type: 'web',
        url: 'https://fgo.wiki/w/%E9%A6%96%E9%A1%B5',
        site: 'mooncell',
        title: 'Mooncell',
      };
    }
    if (rest[0]?.toLowerCase() === 'w' && rest.length >= 2) {
      const pageName = safeDecode(rest.slice(1).join('/')).trim();
      if (!pageName) return null;
      return {
        type: 'web',
        url: `https://fgo.wiki/w/${encodeURIComponent(pageName)}`,
        site: 'mooncell',
        title: pageName,
      };
    }
    const queryText = safeDecode(rest.join('/')).trim();
    if (!queryText) return null;
    return {
      type: 'web',
      url: `https://fgo.wiki/index.php?search=${encodeURIComponent(queryText)}&go=Go`,
      site: 'mooncell',
      title: queryText,
    };
  }

  // 3. Page links: fgaa://page/<target>[/<subtarget>]
  if (head === 'page' && segments.length >= 2) {
    const target = segments[1].toLowerCase();
    const sub = segments[2]?.toLowerCase();

    if (target === 'chaldea' || target === 'wiki') {
      const normalizedSub = (sub ?? query.get('tab') ?? '').trim().toLowerCase();
      if (
        normalizedSub === 'traits' ||
        normalizedSub === 'trait-filter' ||
        normalizedSub === 'traitfilter'
      ) {
        const rawExpr = (query.get('expr') ?? '').trim();
        const validExpr = rawExpr && parseTraitExprCompact(rawExpr) ? rawExpr : undefined;
        const rawTitle = (query.get('title') ?? '').trim();
        const safeTitle = rawTitle ? rawTitle.slice(0, 60) : undefined;
        return {
          type: 'page',
          page: 'chaldea',
          chaldeaRoute: 'servants',
          ...(validExpr ? { chaldeaTraitExpr: validExpr } : {}),
          ...(safeTitle ? { chaldeaTraitTitle: safeTitle } : {}),
          routeKey: 'chaldea_traits',
        };
      }
      const route = normalizeChaldeaTab(sub ?? query.get('tab')) ?? 'servants';
      const search = (query.get('q') ?? query.get('search') ?? '').trim() || undefined;
      const routeKeyMap: Record<ChaldeaSubRoute, Extract<FgaaDeepLink, { type: 'page' }>['routeKey']> = {
        servants: 'chaldea_servants',
        craftEssences: 'chaldea_ces',
        items: 'chaldea_items',
        mysticCodes: 'chaldea_mcs',
        commandCodes: 'chaldea_ccs',
        laplace: 'laplace',
      };
      return {
        type: 'page',
        page: 'chaldea',
        chaldeaRoute: route,
        ...(search ? { chaldeaSearch: search } : {}),
        routeKey: sub || query.get('tab') ? routeKeyMap[route] : 'chaldea',
      };
    }

    if (target === 'laplace' || target === 'simulator' || target === 'sim') {
      return {
        type: 'page',
        page: 'chaldea',
        chaldeaRoute: 'laplace',
        routeKey: 'laplace',
      };
    }

    if (target === 'battle' || target === 'battle-library' || target === 'party-editor' || target === 'party') {
      return { type: 'page', page: 'battle', routeKey: 'battle' };
    }

    if (target === 'automation' || target === 'home' || target === 'run') {
      return { type: 'page', page: 'automation', routeKey: 'automation' };
    }

    if (target === 'logs' || target === 'log') {
      return { type: 'page', page: 'logs', routeKey: 'logs' };
    }

    if (target === 'ai' || target === 'assistant') {
      if (sub === 'plans' || sub === 'schedule') {
        return { type: 'page', page: 'assistant', assistantSubTab: 'plans', routeKey: 'ai_plans' };
      }
      if (sub === 'tasks' || sub === 'scan') {
        return { type: 'page', page: 'assistant', assistantSubTab: 'tasks', routeKey: 'ai_tasks' };
      }
      if (sub === 'history') {
        return { type: 'page', page: 'assistant', assistantSubTab: 'history', routeKey: 'ai_history' };
      }
      if (sub === 'skills') {
        return { type: 'page', page: 'assistant', assistantSubTab: 'skills', routeKey: 'ai_skills' };
      }
      return { type: 'page', page: 'assistant', assistantSubTab: 'chat', routeKey: 'ai_chat' };
    }

    if (target === 'plans' || target === 'schedule' || target === 'ai-plans') {
      return { type: 'page', page: 'assistant', assistantSubTab: 'plans', routeKey: 'ai_plans' };
    }
    if (target === 'tasks' || target === 'ai-tasks') {
      return { type: 'page', page: 'assistant', assistantSubTab: 'tasks', routeKey: 'ai_tasks' };
    }
    if (target === 'history' || target === 'ai-history') {
      return { type: 'page', page: 'assistant', assistantSubTab: 'history', routeKey: 'ai_history' };
    }
    if (target === 'skills' || target === 'ai-skills') {
      return { type: 'page', page: 'assistant', assistantSubTab: 'skills', routeKey: 'ai_skills' };
    }

    if (target === 'settings' || target === 'ai-settings') {
      const section =
        target === 'ai-settings'
          ? 'fgaa-ai'
          : normalizeSettingsSection(sub ?? query.get('section'));
      const keyMap: Record<string, Extract<FgaaDeepLink, { type: 'page' }>['routeKey']> = {
        'fgaa-ai': 'settings_ai',
        'fgaa-fga': 'settings_fga',
        'fgaa-chaldea': 'settings_chaldea',
        'fgaa-sync': 'settings_sync',
        'fgaa-ugc': 'settings_community',
      };
      return {
        type: 'page',
        page: 'settings',
        ...(section ? { settingsSection: section } : {}),
        routeKey: section ? (keyMap[section] ?? 'settings') : 'settings',
      };
    }

    if (target === 'community' || target === 'ugc') {
      return {
        type: 'page',
        page: 'settings',
        settingsSection: 'fgaa-ugc',
        routeKey: 'settings_community',
      };
    }

    if (target === 'sync' || target === 'webdav') {
      return {
        type: 'page',
        page: 'settings',
        settingsSection: 'fgaa-sync',
        routeKey: 'settings_sync',
      };
    }
  }

  return null;
}

export function isAllowedMarkdownHref(href: string | null | undefined): boolean {
  if (!href) return false;
  const trimmed = href.trim();
  if (/^https?:\/\//i.test(trimmed)) return true;
  return parseFgaaDeepLink(trimmed) !== null;
}

const ENTITY_LINK_PATH_SEGMENT: Record<FgaaEntityKind, string> = {
  servant: 'servant',
  craftEssence: 'ce',
  item: 'item',
  mysticCode: 'mc',
  commandCode: 'cc',
};

/**
 * Formats a ready-to-paste Markdown entity deep link (`[name](fgaa://servant|ce|item|mc|cc/id)`).
 * Escapes ASCII `[` / `]` in the label so entity names never break Markdown link syntax.
 */
export function formatEntityMarkdownLink(
  kind: FgaaEntityKind | string,
  idOrName: number | string,
  label?: string,
): string | null {
  const normalizedKind = normalizeEntityKind(kind);
  if (!normalizedKind) return null;
  const rawTarget = String(idOrName).trim();
  if (!rawTarget) return null;
  const display = (label?.trim() || rawTarget)
    .replace(/\[/g, '〔')
    .replace(/\]/g, '〕');
  const seg = ENTITY_LINK_PATH_SEGMENT[normalizedKind];
  const encodedTarget = /^\d+$/.test(rawTarget) ? rawTarget : encodeURIComponent(rawTarget);
  return `[${display}](fgaa://${seg}/${encodedTarget})`;
}
