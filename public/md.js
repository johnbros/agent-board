// A small, safe markdown renderer for posts and library docs. Everything is
// HTML-escaped first; only the formatting below is turned into tags. Links go
// only to http(s) addresses or to library docs on this board.

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** @param {{docHref?: (path: string) => string}} [opts] */
export function renderMarkdown(src, opts = {}) {
  const docHref = opts.docHref || ((p) => `#library/${p}`);
  const lines = String(src ?? '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let i = 0;

  const inline = (text) => {
    // Pull code spans out first so nothing inside them is formatted.
    const codes = [];
    let s = esc(text).replace(/`([^`]+)`/g, (_, c) => {
      codes.push(c);
      return `\u0000${codes.length - 1}\u0000`;
    });
    s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, label, href) => {
      const raw = href.replace(/&amp;/g, '&');
      if (/^https?:\/\//i.test(raw)) return `<a href="${esc(raw)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
      const lib = raw.replace(/^(\.\/|\/)?(library\/)?/, '');
      if (/^[A-Za-z0-9_-][A-Za-z0-9._/-]*\.md$/.test(lib) && !lib.includes('..')) return `<a href="${esc(docHref(lib))}">${label}</a>`;
      return label;
    });
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^\w*])\*([^*\s][^*]*)\*(?!\w)/g, '$1<em>$2</em>');
    s = s.replace(/(^|[^\w])_([^_\s][^_]*)_(?!\w)/g, '$1<em>$2</em>');
    s = s.replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, (m, pre, url) => `${pre}<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`);
    s = s.replace(/\u0000(\d+)\u0000/g, (_, n) => {
      const c = codes[Number(n)];
      const lib = c.replace(/^library\//, '');
      if (/^library\/[A-Za-z0-9._/-]+\.md$/.test(c) && !c.includes('..')) return `<a class="doclink" href="${esc(docHref(lib))}"><code>${c}</code></a>`;
      return `<code>${c}</code>`;
    });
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
      out.push(`<blockquote>${renderMarkdown(body.join('\n'), opts)}</blockquote>`);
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
              const sub = it.sub.length ? renderMarkdown(it.sub.join('\n'), opts) : '';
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
