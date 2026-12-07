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

test('markdown: hostile input stays inert', () => {
  const attack = renderMarkdown('[docs](https://x.com/(https://y.com/onmouseover=location=/javascript:alert%281%29/.source//)');
  assert.doesNotMatch(attack, /onmouseover="/);
  assert.equal((attack.match(/<a /g) || []).length, (attack.match(/<\/a>/g) || []).length);
  const code = renderMarkdown('[a](https://x.com/`library/a.md`) and https://e.com/_v_/x');
  assert.doesNotMatch(code, /href="[^"]*<a/);
  assert.doesNotMatch(code, /<em>/);
  assert.match(renderMarkdown('[q](https://e.com/?a="b")'), /href="https:\/\/e\.com\/\?a=&quot;b&quot;"/);
  // Placeholder characters in the input don't crash it.
  assert.doesNotThrow(() => renderMarkdown('x \u00000\u0000 \u00011\u0002 y'));
  // Deep nesting doesn't overflow the stack.
  assert.doesNotThrow(() => renderMarkdown('>'.repeat(8000) + ' hi'));
  assert.doesNotThrow(() => renderMarkdown(Array.from({ length: 3000 }, (_, k) => ' '.repeat(k * 2) + '- x').join('\n')));
});
