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

test('doc export: one self-contained HTML file, escaped, with no scripts', async () => {
  const { exportDocHtml, exportFileName } = await import('../public/export.js');
  const html = exportDocHtml(
    { path: 'design/gate.md', title: 'Gate <design>', body: '# Gate <design>\n\nCopies start **private**. See [other](library/design/other.md), `library/x.md`, [bad](javascript:alert(1)) and [q](https://e.com/"onmouseover=x).\n\n- [x] shipped\n\n<script>alert(1)</script>', by: 'Dev (gate)', version: 2, updatedAt: '2026-12-07T10:00:00Z' },
    { exportedAt: '2026-12-07T12:00:00Z' },
  );
  assert.match(html, /^<!doctype html>/);
  assert.match(html, /<title>Gate &lt;design&gt;<\/title>/);
  assert.match(html, /<strong>private<\/strong>/);
  assert.match(html, /Dev \(gate\) · v2 · updated 2026-12-07/);
  assert.match(html, /default-src 'none'/);
  assert.doesNotMatch(html, /<script/);
  assert.doesNotMatch(html, /<link|src="http|img-src https/);
  assert.doesNotMatch(html, /javascript:/);
  assert.doesNotMatch(html, /href="#|href=""/, 'library links stay as plain names');
  assert.match(html, /<code>library\/x\.md<\/code>/);
  assert.match(html, /href="https:\/\/e\.com\/&quot;onmouseover=x"/);
  assert.match(html, /class="task done"/);
  assert.equal(html.match(/<h1>/g).length, 1, 'the repeated title heading is skipped');
  assert.equal(exportFileName('design/gate.md'), 'design-gate.html');
  assert.equal(exportFileName('../x y.md'), 'x-y.html');
});
