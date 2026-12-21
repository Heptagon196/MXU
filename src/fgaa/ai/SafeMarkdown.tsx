import { useMemo } from 'react';
import DOMPurify from 'dompurify';
import { marked } from 'marked';

marked.setOptions({
  gfm: true,
  breaks: true,
});

/**
 * Incremental-friendly sanitized Markdown renderer supporting headings, lists,
 * horizontally scrollable wide tables, code blocks, and inline citations.
 */
export function SafeMarkdown({ content }: { content: string }) {
  const html = useMemo(() => {
    if (!content) return '';
    const raw = marked.parse(content, { async: false }) as string;
    const sanitized = DOMPurify.sanitize(raw, {
      USE_PROFILES: { html: true },
      FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'style'],
    });
    // Wrap tables so wide tables scroll horizontally inside message cards on Android/narrow viewports
    return sanitized
      .replace(/<table/g, '<div class="overflow-x-auto my-2"><table class="w-full border-collapse text-xs"')
      .replace(/<\/table>/g, '</table></div>');
  }, [content]);

  return (
    <div
      data-allow-text-select="true"
      className="fgaa-ai-markdown prose prose-sm max-w-none break-words text-text-primary [&_a]:text-accent [&_a]:underline [&_code]:rounded [&_code]:bg-bg-tertiary [&_code]:px-1 [&_code]:py-0.5 [&_code]:text-[12px] [&_pre]:overflow-x-auto [&_pre]:rounded-lg [&_pre]:bg-bg-tertiary [&_pre]:p-2.5 [&_pre]:text-xs [&_td]:border [&_td]:border-border [&_td]:px-2 [&_td]:py-1 [&_th]:border [&_th]:border-border [&_th]:bg-bg-tertiary [&_th]:px-2 [&_th]:py-1 [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:list-decimal [&_ol]:pl-5"
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
