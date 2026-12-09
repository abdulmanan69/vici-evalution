/**
 * Comments, coaching notes and text answers are stored as the rich text
 * editor's HTML. Values saved before the editor existed are plain text; these
 * helpers let both kinds show and edit the same way.
 */

const BLOCK_START = /^\s*<(p|ul|ol|blockquote)[\s>]/i;

/** The editor always writes a block element first; plain text never starts with one. */
export function isRichText(value: string): boolean {
  return BLOCK_START.test(value);
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Editor content for a stored value: plain text becomes one paragraph per line. */
export function toEditorHtml(value: string | null | undefined): string {
  if (!value) return '';
  if (isRichText(value)) return value;
  return value
    .split(/\r?\n/)
    .map((line) => `<p>${escapeHtml(line)}</p>`)
    .join('');
}

/** The words only — for one-line cells and tooltips. */
export function richTextToPlain(value: string | null | undefined): string {
  if (value == null) return '';
  if (!isRichText(value)) return value;
  // DOMParser builds an inert document: nothing in it runs or loads
  const doc = new DOMParser().parseFromString(value, 'text/html');
  const lines: string[] = [];
  doc.body.querySelectorAll('p, li, blockquote').forEach((el) => {
    if (el.querySelector('p, li')) return; // its children give the text
    const text = (el.textContent ?? '').trim();
    if (text) lines.push(el.closest('li') ? `• ${text}` : text);
  });
  return lines.length ? lines.join('\n') : (doc.body.textContent ?? '').trim();
}
