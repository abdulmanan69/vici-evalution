import { describe, expect, it } from 'vitest';
import { isRichText, richTextToPlain, sanitizeAnswers, sanitizeRichText } from './richText.js';

describe('rich text', () => {
  it('leaves plain text alone', () => {
    expect(isRichText('Good call, <5 min hold')).toBe(false);
    expect(sanitizeRichText('Good call, <5 min hold')).toBe('Good call, <5 min hold');
    expect(richTextToPlain('line 1\nline 2')).toBe('line 1\nline 2');
    expect(richTextToPlain(null)).toBe('');
  });

  it('keeps the formatting the editor makes', () => {
    const html =
      '<p><strong>Bold</strong> <em>it</em> <u>u</u> <s>s</s> <span style="color: rgb(220, 38, 38)">red</span> ' +
      '<mark data-color="#fef08a" style="background-color: #fef08a; color: inherit">hi</mark></p><ul><li><p>one</p></li></ul>';
    // the sanitizer rewrites style="a: b; c: d" as style="a:b;c:d"
    const squeeze = (s: string) => s.replace(/:\s+/g, ':').replace(/;\s+/g, ';');
    expect(squeeze(sanitizeRichText(html))).toBe(squeeze(html));
  });

  it('removes scripts, handlers, links and unsafe styles', () => {
    const dirty =
      '<p onclick="x()">ok<script>alert(1)</script><img src=x onerror=alert(1)>' +
      '<a href="javascript:alert(1)">link</a><span style="color: red; background: url(x)">c</span>' +
      '<span style="color: expression(alert(1))">e</span></p>';
    const clean = sanitizeRichText(dirty);
    expect(clean).not.toMatch(/script|onclick|onerror|img|javascript|url\(|expression|<a/i);
    expect(clean).toContain('ok');
  });

  it('sanitizes only string answers', () => {
    expect(sanitizeAnswers({ a: '<p>x<script>y</script></p>', b: 4, c: 'yes', d: null })).toEqual({
      a: '<p>x</p>',
      b: 4,
      c: 'yes',
      d: null,
    });
  });

  it('turns editor HTML into readable plain text for exports', () => {
    const html =
      '<p>Opening was <strong>weak</strong> &amp; rushed</p><p></p><ul><li><p>no VIN</p></li><li><p>price &lt; 100</p></li></ul><p>a<br>b</p>';
    expect(richTextToPlain(html)).toBe('Opening was weak & rushed\n• no VIN\n• price < 100\na\nb');
  });
});
