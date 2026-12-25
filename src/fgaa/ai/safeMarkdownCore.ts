import DOMPurify from 'dompurify';
import { Marked } from 'marked';
import {
  detectUnclosedRichWidgetFence,
  extractWidgetKindFromCodeClass,
  type AiRichWidgetKind,
} from './aiRichWidgetsCore';

export { detectUnclosedRichWidgetFence, extractWidgetKindFromCodeClass, type AiRichWidgetKind };

/**
 * Dedicated Marked instance with GFM enabled EXCEPT single-tilde `~text~` strikethrough is disabled.
 * FGO schedules and guides frequently contain two single `~` characters in one paragraph
 * (e.g. "1/23 ~ 2/13 ... 4/25 ~ 5/16" or "~10 ~20"), which GFM's default single-tilde rule
 * erroneously turns into <del>strikethrough</del>. Only explicit double-tilde `~~text~~` strikes through.
 */
const safeMarked = new Marked({
  gfm: true,
  breaks: true,
  tokenizer: {
    del(src: string) {
      const match = /^~~(?=\S)([\s\S]*?\S)~~(?!~)/.exec(src);
      if (match) {
        return {
          type: 'del',
          raw: match[0],
          text: match[1],
          tokens: this.lexer.inlineTokens(match[1]),
        };
      }
      return undefined;
    },
  },
});

const ALLOWED_URI_REGEXP = /^(?:https?:|fgaa:\/\/)/i;

/**
 * Pure Markdown -> sanitized HTML compiler (zero React/DOM store deps so Node tests can run it cleanly).
 * Enforces double-tilde-only strikethrough, preserves `language-fgaa-*` fenced code classes for rich
 * widgets, and enforces strict http/https/fgaa:// URI sanitization.
 */
export function renderSafeMarkdownHtml(content: string): string {
  if (!content) return '';
  const raw = safeMarked.parse(content, { async: false }) as string;
  if (typeof window === 'undefined' || typeof DOMPurify.sanitize !== 'function') {
    return raw
      .replace(/<(script|iframe|object|embed|style|form)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
      .replace(/<(script|iframe|object|embed|style|form|input)\b[^>]*\/?>/gi, '')
      .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
      .replace(/\s+href\s*=\s*(["'])(?!https?:\/\/|fgaa:\/\/)[^"']*\1/gi, '');
  }
  return DOMPurify.sanitize(raw, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'style', 'form', 'input'],
    ALLOWED_URI_REGEXP,
  });
}
