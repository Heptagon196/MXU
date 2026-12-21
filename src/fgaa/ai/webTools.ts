import type { HostToolRegistry } from './toolRegistry';
import type { AiRegion } from './types';
import { tai } from './aiLocaleText';

export type EngineOutcome =
  | 'success'
  | 'valid_empty'
  | 'low_relevance'
  | 'structure_changed'
  | 'access_restricted'
  | 'timeout'
  | 'unavailable';

export interface WebSearchEngineReport {
  engine: string;
  outcome: EngineOutcome;
  httpStatus?: number | null;
  landingDomain?: string | null;
  resultCount: number;
  elapsedMs: number;
  reason?: string | null;
}

export interface WebSearchMergedHit {
  title: string;
  href: string;
  canonicalUrl: string;
  body: string;
  primaryEngine: string;
  engineRanks: Array<{ engine: string; rank: number }>;
}

export interface WebSearchOutput {
  status: string;
  offline: boolean;
  query: string;
  market: string;
  queriedAt: string;
  hits: WebSearchMergedHit[];
  engineReports: WebSearchEngineReport[];
  notice: string;
}

export interface WebDocParagraph {
  index: number;
  heading?: string | null;
  text: string;
}

export interface WebDocTable {
  index: number;
  caption?: string | null;
  headers: string[];
  rows: string[][];
}

export interface WebDocLink {
  text: string;
  href: string;
}

export interface WebDocument {
  docId: string;
  version: number;
  contentHash: string;
  title: string;
  sourceUrl: string;
  finalUrl: string;
  publishedAt?: string | null;
  fetchedAt: string;
  extractionMode?: string;
  markdown?: string;
  paragraphs: WebDocParagraph[];
  tables: WebDocTable[];
  links: WebDocLink[];
  needsDynamicRender: boolean;
  untrustedDataNotice: string;
}

export interface WebFindOutput {
  docId: string;
  version: number;
  contentHash: string;
  finalUrl: string;
  keyword: string;
  paragraphMatches: Array<{
    locationRef: string;
    paragraphIndex: number;
    heading?: string | null;
    matchedText: string;
    contextBefore: string[];
    contextAfter: string[];
  }>;
  tableMatches: Array<{
    locationRef: string;
    tableIndex: number;
    rowIndex: number;
    headers: string[];
    row: string[];
  }>;
  note: string;
}

export interface BrowserIsolationInfo {
  containerKind: string;
  hasTauriPrivileges: false;
  hasGameInputAccess: false;
  sharesPersonalLoginState: false;
  allowsArbitraryScriptExecution: false;
}

export interface BrowserActionOutput {
  status: 'ok' | 'closed' | 'foreground_unavailable';
  sessionId?: string | null;
  url?: string | null;
  title?: string | null;
  scrollOffset: number;
  totalParagraphs: number;
  docId?: string | null;
  visibleParagraphs: WebDocParagraph[];
  elements: Array<{ elementRef: string; kind: string; text: string; href?: string | null }>;
  isolation: BrowserIsolationInfo;
  message: string;
}

export interface WebToolsHostBridge {
  search: (input: {
    query: string;
    language: string;
    market: string;
    site?: string;
    maxResults: number;
    engines?: string[];
    includeBingInAuto: boolean;
    onlineEnabled: boolean;
  }) => Promise<WebSearchOutput>;
  read: (input: {
    url: string;
    maxBytes?: number;
    onlineEnabled: boolean;
  }) => Promise<WebDocument>;
  find: (input: {
    docId: string;
    keyword: string;
    contextLines: number;
  }) => Promise<WebFindOutput>;
  browser: (input: {
    action: 'open' | 'view' | 'scroll' | 'follow_link' | 'close';
    sessionId?: string;
    url?: string;
    elementRef?: string;
    scrollDelta?: number;
    foregroundAvailable: boolean;
    onlineEnabled: boolean;
  }) => Promise<BrowserActionOutput>;
}

const REGION_DEFAULTS: Record<AiRegion, { language: string; market: string }> = {
  CN: { language: 'zh', market: 'CN-zh' },
  JP: { language: 'ja', market: 'JP-ja' },
  NA: { language: 'en', market: 'US-en' },
  TW: { language: 'zh', market: 'TW-zh' },
  KR: { language: 'ko', market: 'KR-ko' },
};

const PRIVATE_URL_PATTERNS = [
  /^file:/i,
  /^javascript:/i,
  /^data:/i,
  /^tauri:/i,
  /^ftp:/i,
  /^https?:\/\/[^/]*@/i,
  /^https?:\/\/(localhost|127\.|10\.|192\.168\.|169\.254\.|0\.0\.0\.0|\[::1\]|172\.(1[6-9]|2\d|3[0-1])\.)/i,
];

export function validatePublicWebUrlClientSide(rawUrl: string): { ok: boolean; reason?: string } {
  const trimmed = rawUrl.trim();
  if (!/^https?:\/\//i.test(trimmed)) {
    return { ok: false, reason: 'URL_SCHEME_BLOCKED: only public http/https URLs are permitted' };
  }
  for (const pat of PRIVATE_URL_PATTERNS) {
    if (pat.test(trimmed)) {
      return { ok: false, reason: 'URL_TARGET_BLOCKED: local file, private network, or credential URL forbidden' };
    }
  }
  return { ok: true };
}

/**
 * Default bridge that delegates all network & isolated browser operations to the Rust Tauri host.
 */
export function createTauriWebToolsBridge(): WebToolsHostBridge {
  const call = async <T>(cmd: string, input: Record<string, unknown>): Promise<T> => {
    const { invoke } = await import('@tauri-apps/api/core');
    return invoke<T>(cmd, { input });
  };
  return {
    search: (input) => call<WebSearchOutput>('fgaa_web_search', input),
    read: (input) => call<WebDocument>('fgaa_web_read', input),
    find: (input) => call<WebFindOutput>('fgaa_web_find', input),
    browser: (input) => call<BrowserActionOutput>('fgaa_web_browser_action', input),
  };
}

/**
 * Register the four AI-4 web retrieval & isolated browser tools (`web.search`, `web.read`,
 * `web.find`, `browser`) on `HostToolRegistry`.
 *
 * Security & privacy invariants:
 * - `web.search` only forwards sanitized search terms (never raw chat, profileId, or inventory).
 * - `web.read` rejects local files, private IPs, and credentials; wraps content as untrusted data.
 * - `web.find` searches cached local `docId` without re-downloading (works offline once read).
 * - `browser` runs only in an isolated public-page container (zero Tauri/game/login/script access)
 *   and refuses background popups when foreground container is unavailable.
 */
export function registerWebTools(
  registry: HostToolRegistry,
  deps: {
    bridge?: WebToolsHostBridge;
    isOnline?: () => boolean;
    includeBingInAuto?: () => boolean;
    isForegroundAvailable?: () => boolean;
  } = {},
): void {
  const bridge = deps.bridge ?? createTauriWebToolsBridge();
  const isOnline = deps.isOnline ?? (() => true);
  const includeBingInAuto = deps.includeBingInAuto ?? (() => true);
  const isForegroundAvailable = deps.isForegroundAvailable ?? (() => true);

  registry.register({
    name: 'web.search',
    label: tai('ai.tools.web.searchLabel', '联网检索公开来源'),
    description:
      'Search public web sources via Rust host websearch-rs (auto order: Bing -> Baidu -> Sogou, stopping once relevant evidence is obtained; CAPTCHA pauses only that source with cooldown). Sends only public search terms (no account/inventory/private chat). Summary hits require web.read + web.find to confirm.',
    effect: 'network_public_read',
    allowedScopes: ['chat', 'mcp'],
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Concise public search keywords only (no personal/account info)' },
        language: { type: 'string' },
        market: { type: 'string' },
        site: { type: 'string', description: 'Optional public domain filter e.g. game.bilibili.com or fgo.wiki' },
        maxResults: { type: 'number' },
        engines: { type: 'array', items: { type: 'string' } },
      },
      required: ['query'],
      additionalProperties: false,
    },
    execute: async (raw, ctx) => {
      const p = raw as {
        query: string;
        language?: string;
        market?: string;
        site?: string;
        maxResults?: number;
        engines?: string[];
      };
      const defaults = REGION_DEFAULTS[ctx.scope.region] ?? REGION_DEFAULTS.CN;
      // Privacy guard: strip any accidental profileId or private inventory tokens from outbound query
      const sanitizedQuery = p.query
        .split(ctx.scope.profileId)
        .join('')
        .replace(/\b(profileId|inventory|cookie|token|apiKey)\s*[:=]\s*\S+/gi, '')
        .trim();
      const online = isOnline();
      const out = await bridge.search({
        query: sanitizedQuery,
        language: p.language?.trim() || defaults.language,
        market: p.market?.trim() || defaults.market,
        site: p.site?.trim() || undefined,
        maxResults: Math.max(1, Math.min(20, Math.floor(p.maxResults ?? 8))),
        engines: p.engines,
        includeBingInAuto: includeBingInAuto(),
        onlineEnabled: online,
      });

      const art = ctx.artifacts.put({
        type: 'SourceEvidence',
        scope: ctx.scope,
        summary: out.offline
          ? tai('ai.tools.web.searchOfflineArtifact', '联网检索已关闭：未查询「{{query}}」', {
              query: sanitizedQuery,
            })
          : tai('ai.tools.web.searchArtifact', '联网检索「{{query}}」：{{count}} 条去重结果（待核实）', {
              query: out.query,
              count: out.hits.length,
            }),
        source: 'web.search',
        data: {
          ...out,
          pendingVerification: true,
        },
      });

      return {
        status: out.offline ? 'incomplete' : 'ok',
        summary: out.offline
          ? out.notice
          : tai(
              'ai.tools.web.searchSummary',
              '检索到 {{count}} 条去重结果（摘要命中属待核实，请用 web.read 读取原页并引用原址）',
              { count: out.hits.length },
            ),
        artifactRef: art.refId,
        data: {
          ...out,
          pendingVerification: true,
        },
      };
    },
  });

  registry.register({
    name: 'web.read',
    label: tai('ai.tools.web.readLabel', '读取公开网页原文与表格'),
    description:
      'Fetch and parse a static public webpage (preserving headings, Chinese encoding, tables, and citations) into a cached docId for web.find. Rejects local files, private IPs, and credentials.',
    effect: 'network_public_read',
    allowedScopes: ['chat', 'mcp'],
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Public http/https URL from search hit or player input' },
        maxBytes: { type: 'number' },
      },
      required: ['url'],
      additionalProperties: false,
    },
    execute: async (raw, ctx) => {
      const p = raw as { url: string; maxBytes?: number };
      const check = validatePublicWebUrlClientSide(p.url);
      if (!check.ok) {
        return {
          status: 'denied',
          summary: check.reason ?? tai('ai.tools.web.urlBlocked', '目标地址不符合公开网页安全规则'),
          failureReason: check.reason,
        };
      }
      const online = isOnline();
      if (!online) {
        return {
          status: 'incomplete',
          summary: tai(
            'ai.tools.web.offlineRead',
            '联网已关闭，无法拉取新网页；已读取的 docId 仍可用 web.find 本地检索。',
          ),
          failureReason: 'OFFLINE_MODE',
        };
      }
      try {
        const doc = await bridge.read({
          url: p.url,
          maxBytes: p.maxBytes,
          onlineEnabled: true,
        });
        const art = ctx.artifacts.put({
          type: 'SourceEvidence',
          scope: ctx.scope,
          summary: tai('ai.tools.web.readArtifact', '已读取网页：{{title}} ({{docId}})', {
            title: doc.title,
            docId: doc.docId,
          }),
          source: 'web.read',
          data: {
            docId: doc.docId,
            version: doc.version,
            title: doc.title,
            finalUrl: doc.finalUrl,
            publishedAt: doc.publishedAt ?? null,
            fetchedAt: doc.fetchedAt,
            paragraphCount: doc.paragraphs.length,
            tableCount: doc.tables.length,
            needsDynamicRender: doc.needsDynamicRender,
          },
        });
        return {
          status: 'ok',
          summary: `${tai(
            'ai.tools.web.readSummary',
            '已读取「{{title}}」({{paragraphs}} 段，{{tables}} 表，docId={{docId}})',
            {
              title: doc.title,
              paragraphs: doc.paragraphs.length,
              tables: doc.tables.length,
              docId: doc.docId,
            },
          )}${
            doc.needsDynamicRender
              ? tai('ai.tools.web.readDynamicHint', '；页面疑似动态渲染，可按需启用 browser')
              : ''
          }`,
          artifactRef: art.refId,
          data: {
            docId: doc.docId,
            version: doc.version,
            contentHash: doc.contentHash,
            title: doc.title,
            sourceUrl: doc.sourceUrl,
            finalUrl: doc.finalUrl,
            publishedAt: doc.publishedAt ?? null,
            fetchedAt: doc.fetchedAt,
            extractionMode: doc.extractionMode ?? 'structured_fallback',
            markdownPreview: doc.markdown ? doc.markdown.slice(0, 2400) : undefined,
            paragraphPreview: doc.paragraphs.slice(0, 8),
            tables: doc.tables.slice(0, 4),
            needsDynamicRender: doc.needsDynamicRender,
            untrustedReferenceTag: '<UNTRUSTED_REFERENCE>',
            untrustedDataNotice: doc.untrustedDataNotice,
          },
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          status: 'failed',
          summary: tai('ai.tools.web.readFailed', '读取网页失败：{{error}}', { error: msg }),
          failureReason: msg,
        };
      }
    },
  });

  registry.register({
    name: 'web.find',
    label: tai('ai.tools.web.findLabel', '本地定位已读网页段落与表格'),
    description:
      'Search locally inside a previously read webpage version (`docId`) by keyword with surrounding context lines and table rows. Does not re-download; works offline.',
    effect: 'local_read',
    allowedScopes: ['chat', 'mcp'],
    parameters: {
      type: 'object',
      properties: {
        docId: { type: 'string', description: 'Cached document id returned by web.read or browser' },
        keyword: { type: 'string', description: 'Keyword(s) to locate in paragraphs and tables' },
        contextLines: { type: 'number', description: 'Number of surrounding lines (0..6)' },
      },
      required: ['docId', 'keyword'],
      additionalProperties: false,
    },
    execute: async (raw) => {
      const p = raw as { docId: string; keyword: string; contextLines?: number };
      try {
        const found = await bridge.find({
          docId: p.docId,
          keyword: p.keyword,
          contextLines: Math.max(0, Math.min(6, Math.floor(p.contextLines ?? 2))),
        });
        return {
          status: 'ok',
          summary: found.note,
          data: found,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          status: 'failed',
          summary: tai('ai.tools.web.findFailed', '本地定位失败：{{error}}', { error: msg }),
          failureReason: msg,
        };
      }
    },
  });

  registry.register({
    name: 'browser',
    label: tai('ai.tools.web.browserLabel', '隔离公开页面浏览器会话'),
    description:
      'Isolated public-page browser session (open/view/scroll/follow_link/close) used ONLY when dynamic rendering is required. Has zero Tauri privileges, zero game input, zero personal login state, and forbids arbitrary scripts or background popups.',
    effect: 'network_public_read',
    allowedScopes: ['chat'],
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['open', 'view', 'scroll', 'follow_link', 'close'] },
        sessionId: { type: 'string' },
        url: { type: 'string' },
        elementRef: { type: 'string' },
        scrollDelta: { type: 'number' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    execute: async (raw, ctx) => {
      const p = raw as {
        action: 'open' | 'view' | 'scroll' | 'follow_link' | 'close';
        sessionId?: string;
        url?: string;
        elementRef?: string;
        scrollDelta?: number;
      };
      if (p.url) {
        const check = validatePublicWebUrlClientSide(p.url);
        if (!check.ok) {
          return {
            status: 'denied',
            summary: check.reason ?? tai('ai.tools.web.browserBlocked', '隔离浏览器拒绝非公开地址'),
            failureReason: check.reason,
          };
        }
      }
      try {
        const res = await bridge.browser({
          action: p.action,
          sessionId: p.sessionId,
          url: p.url,
          elementRef: p.elementRef,
          scrollDelta: p.scrollDelta,
          foregroundAvailable: isForegroundAvailable(),
          onlineEnabled: isOnline(),
        });
        if (res.status === 'foreground_unavailable') {
          return {
            status: 'incomplete',
            summary: res.message,
            data: res,
          };
        }
        let artifactRef: string | undefined;
        if (res.docId && res.url) {
          const art = ctx.artifacts.put({
            type: 'SourceEvidence',
            scope: ctx.scope,
            summary: tai('ai.tools.web.browserRendered', '隔离浏览器已渲染：{{title}} ({{docId}})', {
              title: res.title ?? res.url,
              docId: res.docId,
            }),
            source: 'browser',
            data: {
              docId: res.docId,
              url: res.url,
              title: res.title,
              isolation: res.isolation,
            },
          });
          artifactRef = art.refId;
        }
        return {
          status: 'ok',
          summary: res.message,
          artifactRef,
          data: res,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          status: 'failed',
          summary: tai('ai.tools.web.browserFailed', '隔离浏览器操作失败：{{error}}', { error: msg }),
          failureReason: msg,
        };
      }
    },
  });
}
