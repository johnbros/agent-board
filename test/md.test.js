import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderMarkdown, plainText } from '../public/md.js';

test('markdown: escapes HTML and only links to http(s) and library docs', () => {
  const html = renderMarkdown('<script>alert(1)</script> **bold** [x](javascript:alert(1)) [y](https://e.com) [d](library/design/a.md) `library/retro/b.md`', {
    docHref: (p) => `#doc/${p}`,
  });
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /<strong>bold<\/strong>/);
  assert.doesNotMatch(html, /javascript:/);
  assert.match(html, /<a href="https:\/\/e\.com" target="_blank" rel="noopener noreferrer">y<\/a>/);
  assert.match(html, /<a href="#doc\/design\/a\.md">d<\/a>/);
  assert.match(html, /<a class="doclink" href="#doc\/retro\/b\.md"><code>library\/retro\/b\.md<\/code><\/a>/);
  assert.doesNotMatch(renderMarkdown('[z](../../etc/x.md)'), /<a /);
});

test('markdown: blocks', () => {
  const html = renderMarkdown('# T\n\n- [x] done\n- [ ] todo\n  - sub\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n```\n<b>\n```\n\n> quote', { shiftHeadings: 1 });
  assert.match(html, /<h2>T<\/h2>/);
  assert.match(html, /class="task done"/);
  assert.match(html, /<ul><li>sub<\/li><\/ul>/);
  assert.match(html, /<td>1<\/td><td>2<\/td>/);
  assert.match(html, /<pre><code>&lt;b&gt;<\/code><\/pre>/);
  assert.match(html, /<blockquote><p>quote<\/p><\/blockquote>/);
  assert.equal(plainText('**Hi** [there](https://x)\n\n```\ncode\n```', 50), 'Hi there');
});
