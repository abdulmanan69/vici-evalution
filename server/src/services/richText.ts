import sanitizeHtml from 'sanitize-html';

/**
 * Reviewer comments, coaching notes and text answers are written in a rich
 * text editor and stored as a small HTML fragment (<p>, lists, bold, italic,
 * underline, strike, text colour, highlight). Older values — and values sent
 * through the API — may still be plain text, so everything here leaves a
 * plain string alone.
 */

const BLOCK_START = /^\s*<(p|ul|ol|blockquote)[\s>]/i;

/** The editor always writes a block element first; plain text never starts with one. */
export function isRichText(value: string): boolean {
  return BLOCK_START.test(value);
}

// what the editor's text colour and highlight produce: #hex, or the rgb()
// form a browser normalises it to
const COLOR = [/^#[0-9a-f]{3,8}$/i, /^rgba?\(\s*[\d.]+%?\s*,\s*[\d.]+%?\s*,\s*[\d.]+%?\s*(,\s*[\d.]+%?\s*)?\)$/i];

const SANITIZE: sanitizeHtml.IOptions = {
  allowedTags: ['p', 'br', 'strong', 'b', 'em', 'i', 'u', 's', 'ul', 'ol', 'li', 'blockquote', 'span', 'mark'],
  allowedAttributes: { span: ['style'], mark: ['style', 'data-color'] },
  allowedStyles: {
    span: { color: COLOR },
    mark: { 'background-color': COLOR, color: [/^inherit$/] },
  },
  allowedSchemes: [],
  // anything else (script, iframe, links, images) goes with its content
  disallowedTagsMode: 'discard',
  nonTextTags: ['script', 'style', 'textarea', 'option', 'noscript', 'iframe', 'object', 'embed', 'svg', 'math'],
};

/** Strip everything the editor cannot produce. Plain text is returned unchanged. */
export function sanitizeRichText(value: string): string {
  if (!isRichText(value)) return value;
  return sanitizeHtml(value, SANITIZE);
}

/** Sanitize every rich-text string answer; other answers pass through. */
export function sanitizeAnswers<T extends Record<string, unknown>>(answers: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(answers)) out[k] = typeof v === 'string' ? sanitizeRichText(v) : v;
  return out as T;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/**
 * Plain text for CSV exports and anything else that is not a browser:
 * paragraphs and list items on their own lines, bullets as "• ", no markup.
 */
export function richTextToPlain(value: string | null | undefined): string {
  if (value == null) return '';
  if (!isRichText(value)) return value;
  return value
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<li[^>]*>/gi, '• ')
    .replace(/<\/(p|li|blockquote|ul|ol)>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
      if (e[0] === '#') {
        const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(code) ? String.fromCodePoint(code) : m;
      }
      return ENTITIES[e.toLowerCase()] ?? m;
    })
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim();
}
