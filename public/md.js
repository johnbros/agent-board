// A small, safe markdown renderer for posts and library docs. Code spans,
// links and autolinks are built from the raw text with every attribute
// escaped, then held aside as placeholders; everything else is HTML-escaped
// before bold and italics are applied. Links go only to http(s) addresses or
// to library docs on this board.

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const MAX_DEPTH = 12; // nested quotes and lists deeper than this render flat
const LIB = /^[A-Za-z0-9_-][A-Za-z0-9._/-]*\.md$/;
const ext = (url, label) => `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
const emphasis = (s) =>
  s
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^\w*])\*([^*\s][^*]*)\*(?!\w)/g, '$1<em>$2</em>')
    .replace(/(^|[^\w])_([^_\s][^_]*)_(?!\w)/g, '$1<em>$2</em>');

/** @param {{docHref?: (path: string) => string, shiftHeadings?: number, depth?: number}} [opts] */
export function renderMarkdown(src, opts = {}) {
  const docHref = opts.docHref || ((p) => `#library/${p}`);
  const depth = opts.depth || 0;
  const deeper = { ...opts, depth: depth + 1 };
  // The placeholder characters can't come from the input.
  const lines = String(src ?? '').replace(/[\u0000-\u0002]/g, '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let i = 0;

  const inline = (text) => {
    const held = [];
    const hold = (html) => `\u0001${held.push(html) - 1}\u0002`;
    const libHref = (p) => {
      const lib = p.replace(/^(\.\/|\/)?(library\/)?/, '');
      return LIB.test(lib) && !lib.includes('..') ? docHref(lib) : null;
    };
    // Code spans first, so nothing inside them is formatted.
    let s = text.replace(/`([^`]+)`/g, (_, c) => {
      const lib = /^library\//.test(c) ? libHref(c) : null;
      return hold(lib ? `<a class="doclink" href="${esc(lib)}"><code>${esc(c)}</code></a>` : `<code>${esc(c)}</code>`);
    });
    s = s.replace(/\[([^\]]+)\]\(([^)\s\u0001]+)\)/g, (m, label, href) => {
      const text = emphasis(esc(label));
      if (/^https?:\/\//i.test(href)) return hold(ext(href, text));
      const lib = libHref(href);
      return lib ? hold(`<a href="${esc(lib)}">${text}</a>`) : hold(text);
    });
    s = s.replace(/(^|[\s(])(https?:\/\/[^\s<>()"'\u0001\u0002]+)/g, (m, pre, url) => pre + hold(ext(url, esc(url))));
    s = emphasis(esc(s));
    // Link labels can hold code spans, so restore until nothing's left.
    for (let k = 0; k < 3 && s.includes('\u0001'); k++) s = s.replace(/\u0001(\d+)\u0002/g, (_, n) => held[Number(n)] ?? '');
    return s;
  };

  const isBlockStart = (l) =>
    /^\s*(#{1,6}\s|```|~~~|>|[-*+]\s|\d+[.)]\s|\|)/.test(l) || /^\s*(-{3,}|\*{3,})\s*$/.test(l);

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    // Board header comment on library files.
    if (/^<!--[\s\S]*-->\s*$/.test(line.trim())) {
      i++;
      continue;
    }
    let m;
    if ((m = line.match(/^\s*(```|~~~)\s*([\w+-]*)/))) {
      const fence = m[1];
      const body = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(fence)) body.push(lines[i++]);
      i++;
      out.push(`<pre><code${m[2] ? ` data-lang="${esc(m[2])}"` : ''}>${esc(body.join('\n'))}</code></pre>`);
      continue;
    }
    if ((m = line.match(/^\s*(#{1,6})\s+(.*?)\s*#*\s*$/))) {
      const level = Math.min(6, m[1].length + (opts.shiftHeadings || 0));
      out.push(`<h${level}>${inline(m[2])}</h${level}>`);
      i++;
      continue;
    }
    if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
      out.push('<hr>');
      i++;
      continue;
    }
    if (/^\s*>/.test(line)) {
      const body = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) body.push(lines[i++].replace(/^\s*>\s?/, ''));
      out.push(
        depth < MAX_DEPTH
          ? `<blockquote>${renderMarkdown(body.join('\n'), deeper)}</blockquote>`
          : `<blockquote><p>${inline(body.join(' ').replace(/^[\s>]+/, ''))}</p></blockquote>`,
      );
      continue;
    }
    if (/^\s*\|/.test(line) && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1])) {
      const cells = (l) => l.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
      const head = cells(line);
      i += 2;
      const rows = [];
      while (i < lines.length && /^\s*\|/.test(lines[i])) rows.push(cells(lines[i++]));
      out.push(
        `<div class="table"><table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join('')}</tr></thead><tbody>` +
          rows.map((r) => `<tr>${head.map((_, k) => `<td>${inline(r[k] ?? '')}</td>`).join('')}</tr>`).join('') +
          '</tbody></table></div>',
      );
      continue;
    }
    if ((m = line.match(/^(\s*)([-*+]|\d+[.)])\s+/))) {
      const ordered = /\d/.test(m[2]);
      const items = [];
      while (i < lines.length) {
        const l = lines[i];
        const im = l.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
        if (im && im[1].length < 2) {
          const task = im[3].match(/^\[([ xX])\]\s+(.*)$/);
          items.push({ text: task ? task[2] : im[3], done: task ? task[1] !== ' ' : null, sub: [] });
          i++;
        } else if (l.trim() && /^\s{2,}/.test(l) && items.length) {
          items.at(-1).sub.push(l.replace(/^\s{2,4}/, ''));
          i++;
        } else break;
      }
      const tag = ordered ? 'ol' : 'ul';
      out.push(
        `<${tag}>` +
          items
            .map((it) => {
              const box = it.done === null ? '' : `<span class="task ${it.done ? 'done' : ''}" aria-hidden="true"></span>`;
              const sub = !it.sub.length ? '' : depth < MAX_DEPTH ? renderMarkdown(it.sub.join('\n'), deeper) : `<p>${inline(it.sub.join(' ').trim())}</p>`;
              return `<li>${box}${inline(it.text)}${sub}</li>`;
            })
            .join('') +
          `</${tag}>`,
      );
      continue;
    }
    const para = [];
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines[i])) para.push(lines[i++].trim());
    if (!para.length) para.push(lines[i++].trim());
    out.push(`<p>${inline(para.join(' '))}</p>`);
  }
  return out.join('\n');
}

/** Plain text of a markdown snippet, for previews. */
export function plainText(src, n = 160) {
  const s = String(src ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[#>*_`|]/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}
