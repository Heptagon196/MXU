import { createElement, Fragment, useMemo, type ReactNode } from 'react';
import { BookOpen, ExternalLink } from 'lucide-react';
import { useShellNavigationStore } from '../shellNavigationStore';
import { AiRichWidgetBlock, AiRichWidgetLoadingCard } from './AiRichWidgets';
import {
  detectUnclosedRichWidgetFence,
  extractWidgetKindFromCodeClass,
  parseAiRichWidget,
  type AiRichWidgetKind,
} from './aiRichWidgetsCore';
import { FgaaDeepLinkChip } from './FgaaDeepLinkChip';
import { parseFgaaDeepLink } from './fgaaDeepLinks';
import { CompactMaterialRow } from './MaterialStripWidget';
import type { MaterialStripInput } from './materialStripCore';
import { renderSafeMarkdownHtml } from './safeMarkdownCore';

export { renderSafeMarkdownHtml };

interface DomRenderContext {
  onAskPrompt?: (prompt: string) => void;
  unclosedWidgetKind: AiRichWidgetKind | null;
  lastWidgetPreEl: Element | null;
}

function getDirectWidgetCodeElement(preEl: Element): { kind: AiRichWidgetKind; codeEl: Element } | null {
  const elementChildren: Element[] = [];
  preEl.childNodes.forEach((child) => {
    if (child.nodeType === 1) {
      elementChildren.push(child as Element);
    }
  });
  if (elementChildren.length !== 1) return null;
  const codeEl = elementChildren[0];
  if (codeEl.tagName.toLowerCase() !== 'code') return null;
  const kind = extractWidgetKindFromCodeClass(codeEl.getAttribute('class'));
  if (!kind) return null;
  return { kind, codeEl };
}

const VOID_TAGS = new Set(['br', 'hr', 'img', 'wbr']);
const SAFE_RENDER_TAGS = new Set([
  'a',
  'blockquote',
  'br',
  'code',
  'dd',
  'del',
  'details',
  'div',
  'dl',
  'dt',
  'em',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'hr',
  'ins',
  'kbd',
  'li',
  'mark',
  'ol',
  'p',
  'pre',
  's',
  'small',
  'span',
  'strong',
  'sub',
  'summary',
  'sup',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'tr',
  'u',
  'ul',
  'wbr',
]);

function isMooncellUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === 'fgo.wiki' || host.endsWith('.fgo.wiki');
  } catch {
    return false;
  }
}

function extractInlineMaterialLink(node: Node): MaterialStripInput | null {
  if (node.nodeType !== 1) return null;
  const el = node as Element;
  if (el.tagName.toLowerCase() !== 'a') return null;
  const href = el.getAttribute('href') ?? '';
  const parsed = parseFgaaDeepLink(href);
  if (!parsed || parsed.type !== 'entity' || parsed.entityKind !== 'item') return null;
  const label = (el.textContent ?? '').trim();
  return {
    itemId: parsed.id,
    rawTarget: parsed.rawTarget,
    name: label || parsed.rawTarget,
  };
}

function isMaterialSeparatorNode(node: Node): boolean {
  if (node.nodeType !== 3) return false;
  const text = node.textContent ?? '';
  return /^[\s、,，/·•|；;&和与及]+$/.test(text);
}

function renderChildNodesWithMaterialStrips(
  childNodes: NodeListOf<ChildNode>,
  keyPrefix: string,
  ctx: DomRenderContext,
): ReactNode[] {
  const nodes = Array.from(childNodes);
  const out: ReactNode[] = [];
  let i = 0;

  while (i < nodes.length) {
    const firstItem = extractInlineMaterialLink(nodes[i]);
    if (firstItem) {
      const items: MaterialStripInput[] = [firstItem];
      let j = i + 1;
      let lastItemIdx = i;
      while (j < nodes.length) {
        if (isMaterialSeparatorNode(nodes[j])) {
          const nextItem = j + 1 < nodes.length ? extractInlineMaterialLink(nodes[j + 1]) : null;
          if (nextItem) {
            items.push(nextItem);
            lastItemIdx = j + 1;
            j += 2;
            continue;
          }
          break;
        }
        const adjItem = extractInlineMaterialLink(nodes[j]);
        if (adjItem) {
          items.push(adjItem);
          lastItemIdx = j;
          j += 1;
          continue;
        }
        break;
      }

      if (items.length >= 2) {
        out.push(
          <CompactMaterialRow
            key={`${keyPrefix}_matstrip_${i}`}
            items={items}
            inline
          />,
        );
        i = lastItemIdx + 1;
        continue;
      }
    }

    const rendered = domNodeToReact(nodes[i], `${keyPrefix}_${i}`, ctx);
    if (rendered !== null && rendered !== undefined) out.push(rendered);
    i += 1;
  }

  return out;
}

function domNodeToReact(node: Node, key: string, ctx: DomRenderContext): ReactNode {
  if (node.nodeType === 3) {
    return node.textContent;
  }
  if (node.nodeType !== 1) {
    return null;
  }
  const el = node as Element;
  const tag = el.tagName.toLowerCase();

  if (!SAFE_RENDER_TAGS.has(tag)) {
    const fallbackChildren: ReactNode[] = [];
    el.childNodes.forEach((child, idx) => {
      const rendered = domNodeToReact(child, `${key}_${idx}`, ctx);
      if (rendered !== null && rendered !== undefined) fallbackChildren.push(rendered);
    });
    return fallbackChildren.length > 0 ? <Fragment key={key}>{fallbackChildren}</Fragment> : null;
  }

  if (tag === 'pre') {
    const widget = getDirectWidgetCodeElement(el);
    if (widget) {
      const parsed = parseAiRichWidget(widget.kind, widget.codeEl.textContent ?? '');
      if (parsed.status === 'ok') {
        return <AiRichWidgetBlock key={key} data={parsed.data} />;
      }
      if (ctx.unclosedWidgetKind === widget.kind && ctx.lastWidgetPreEl === el) {
        return <AiRichWidgetLoadingCard key={key} kind={widget.kind} />;
      }
      // Completed but malformed JSON falls back gracefully to normal <pre><code> rendering.
    }
  }

  if (tag === 'a') {
    const href = el.getAttribute('href') ?? '';
    const deepLink = parseFgaaDeepLink(href);
    if (deepLink) {
      const text = (el.textContent ?? '').trim();
      return (
        <FgaaDeepLinkChip
          key={key}
          link={deepLink}
          label={text}
          onAskPrompt={ctx.onAskPrompt}
        />
      );
    }
    const children: ReactNode[] = [];
    el.childNodes.forEach((child, idx) => {
      const rendered = domNodeToReact(child, `${key}_${idx}`, ctx);
      if (rendered !== null && rendered !== undefined) children.push(rendered);
    });
    if (/^https?:\/\//i.test(href.trim())) {
      const cleanHref = href.trim();
      const linkText = (el.textContent ?? '').trim();
      const mooncell = isMooncellUrl(cleanHref);
      if (mooncell) {
        return (
          <button
            key={key}
            type="button"
            data-testid="ai-mooncell-link-chip"
            onClick={() =>
              useShellNavigationStore
                .getState()
                .openInAppWebViewer(cleanHref, linkText || 'Mooncell')
            }
            className="mx-0.5 my-0.5 inline-flex max-w-full items-center gap-1 rounded-lg border border-accent/35 bg-accent/10 px-2 py-0.5 align-middle text-xs font-medium text-accent transition-colors hover:border-accent/65 hover:bg-accent/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            <BookOpen className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span className="truncate">{children}</span>
            <ExternalLink className="h-3 w-3 shrink-0 opacity-75" aria-hidden="true" />
          </button>
        );
      }
      return (
        <a
          key={key}
          href={cleanHref}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(e) => {
            e.preventDefault();
            useShellNavigationStore
              .getState()
              .openInAppWebViewer(cleanHref, linkText || cleanHref);
          }}
          className="inline-flex items-center gap-0.5 text-accent underline decoration-accent/50 underline-offset-2 hover:decoration-accent"
        >
          <span>{children}</span>
          <ExternalLink className="inline h-3 w-3 shrink-0 opacity-75" aria-hidden="true" />
        </a>
      );
    }
    return <span key={key}>{children}</span>;
  }

  const children: ReactNode[] = !VOID_TAGS.has(tag)
    ? renderChildNodesWithMaterialStrips(el.childNodes, key, ctx)
    : [];

  if (tag === 'table') {
    return (
      <div
        key={key}
        className="my-2 max-w-full overflow-x-auto rounded-lg border border-border/70"
      >
        <table className="w-full border-collapse text-xs">{children}</table>
      </div>
    );
  }

  const props: Record<string, unknown> = { key };
  if (tag === 'td' || tag === 'th') {
    const colSpan = Number(el.getAttribute('colspan'));
    const rowSpan = Number(el.getAttribute('rowspan'));
    if (Number.isInteger(colSpan) && colSpan > 1) props.colSpan = colSpan;
    if (Number.isInteger(rowSpan) && rowSpan > 1) props.rowSpan = rowSpan;
    const align = el.getAttribute('align');
    if (align === 'left' || align === 'center' || align === 'right') {
      props.style = { textAlign: align };
    }
  } else if (tag === 'ol') {
    const start = Number(el.getAttribute('start'));
    if (Number.isInteger(start) && start !== 1) props.start = start;
  } else if (tag === 'details') {
    if (el.hasAttribute('open')) props.open = true;
  }

  return VOID_TAGS.has(tag)
    ? createElement(tag, props)
    : createElement(tag, props, children);
}

/**
 * Incremental-friendly sanitized Markdown renderer supporting headings, lists,
 * horizontally scrollable wide tables, code blocks, double-tilde-only strikethrough,
 * FGO entity icon chips (`fgaa://servant|ce|item|mc|cc/...`), in-app navigation links (`fgaa://page/...`),
 * and structured FGO interactive widget cards (`fgaa-party`, `fgaa-materials`, `fgaa-reminders`).
 */
export function SafeMarkdown({
  content,
  onAskPrompt,
}: {
  content: string;
  onAskPrompt?: (prompt: string) => void;
}) {
  const sanitizedHtml = useMemo(() => renderSafeMarkdownHtml(content), [content]);
  const unclosedWidgetKind = useMemo(() => detectUnclosedRichWidgetFence(content), [content]);

  const renderedNodes = useMemo(() => {
    if (!sanitizedHtml || typeof DOMParser === 'undefined') return null;
    try {
      const doc = new DOMParser().parseFromString(sanitizedHtml, 'text/html');
      let lastWidgetPreEl: Element | null = null;
      if (unclosedWidgetKind) {
        const preEls = doc.body.querySelectorAll('pre');
        for (let i = preEls.length - 1; i >= 0; i -= 1) {
          const widget = getDirectWidgetCodeElement(preEls[i]);
          if (widget && widget.kind === unclosedWidgetKind) {
            lastWidgetPreEl = preEls[i];
            break;
          }
        }
      }
      const ctx: DomRenderContext = { onAskPrompt, unclosedWidgetKind, lastWidgetPreEl };
      const out: ReactNode[] = [];
      doc.body.childNodes.forEach((child, idx) => {
        const node = domNodeToReact(child, `md_${idx}`, ctx);
        if (node !== null && node !== undefined) out.push(node);
      });
      return out;
    } catch {
      return null;
    }
  }, [sanitizedHtml, unclosedWidgetKind, onAskPrompt]);

  const markdownClass =
    'fgaa-ai-markdown prose prose-sm max-w-none min-w-0 break-words text-text-primary leading-relaxed [&_p]:my-1.5 [&_h1]:mt-3 [&_h1]:mb-1.5 [&_h1]:text-base [&_h1]:font-semibold [&_h2]:mt-3 [&_h2]:mb-1.5 [&_h2]:text-sm [&_h2]:font-semibold [&_h3]:mt-2.5 [&_h3]:mb-1 [&_h3]:text-xs [&_h3]:font-semibold [&_hr]:my-2.5 [&_hr]:border-border [&_blockquote]:my-2 [&_blockquote]:border-l-2 [&_blockquote]:border-accent/50 [&_blockquote]:pl-2.5 [&_blockquote]:text-text-secondary [&_code]:rounded [&_code]:bg-bg-tertiary [&_code]:px-1 [&_code]:py-0.5 [&_code]:text-[12px] [&_pre]:my-2 [&_pre]:overflow-x-auto [&_pre]:rounded-lg [&_pre]:bg-bg-tertiary [&_pre]:p-2.5 [&_pre]:text-xs [&_td]:border [&_td]:border-border/80 [&_td]:px-1.5 sm:[&_td]:px-2 [&_td]:py-1 [&_th]:border [&_th]:border-border/80 [&_th]:bg-bg-tertiary/80 [&_th]:px-1.5 sm:[&_th]:px-2 [&_th]:py-1 [&_th]:text-left [&_th]:font-semibold [&_ul]:my-1.5 [&_ul]:list-disc [&_ul]:pl-4 sm:[&_ul]:pl-5 [&_ol]:my-1.5 [&_ol]:list-decimal [&_ol]:pl-4 sm:[&_ol]:pl-5 [&_li]:my-0.5';

  if (renderedNodes !== null) {
    return (
      <div data-allow-text-select="true" className={markdownClass}>
        {renderedNodes}
      </div>
    );
  }

  return (
    <div
      data-allow-text-select="true"
      className={markdownClass}
      dangerouslySetInnerHTML={{ __html: sanitizedHtml }}
    />
  );
}
