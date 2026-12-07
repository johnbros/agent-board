// Export one library doc as a single self-contained HTML file: the rendered
// doc, a small stylesheet and nothing else. No scripts, no outside requests
// (its Content-Security-Policy allows neither),
// so it opens anywhere and can be passed to people who don't use the board.

import { renderMarkdown } from './md.js';

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const STYLE = `
:root { color-scheme: light dark; --bg: #fffcf6; --fg: #1f1c17; --muted: #655d50; --line: #e0d8c7; --code: #f3efe6; --link: #0b6b66; }
@media (prefers-color-scheme: dark) { :root { --bg: #16140f; --fg: #efe9dc; --muted: #aba291; --line: #343026; --code: #201d17; --link: #5fcbbf; } }
body { margin: 0; font: 16px/1.6 system-ui, -apple-system, "Segoe UI", sans-serif; color: var(--fg); background: var(--bg); }
header h1, h2, h3 { font-family: "Iowan Old Style", "Palatino Linotype", Palatino, Charter, Georgia, serif; }
main { max-width: 760px; margin: 0 auto; padding: 40px 20px 60px; }
header { border-bottom: 1px solid var(--line); margin-bottom: 24px; padding-bottom: 12px; }
header h1 { margin: 0 0 6px; font-size: 1.8em; line-height: 1.25; }
.meta, footer { color: var(--muted); font-size: 0.875em; }
.path { font-family: ui-monospace, Menlo, Consolas, monospace; }
h2, h3, h4, h5 { line-height: 1.3; margin: 1.6em 0 0.5em; }
a { color: var(--link); }
code { font: 0.9em ui-monospace, Menlo, Consolas, monospace; background: var(--code); padding: 0.1em 0.3em; border-radius: 4px; }
pre { background: var(--code); padding: 12px 14px; border-radius: 6px; overflow-x: auto; }
pre code { padding: 0; background: none; }
blockquote { margin: 0; padding-left: 14px; border-left: 3px solid var(--line); color: var(--muted); }
table { border-collapse: collapse; } th, td { border: 1px solid var(--line); padding: 4px 8px; text-align: left; }
hr { border: 0; border-top: 1px solid var(--line); }
.task { display: inline-block; width: 13px; height: 13px; border: 1.5px solid var(--muted); border-radius: 4px; margin: 0 7px -2px -2px; }
.task.done { background: var(--link); border-color: var(--link); }
li:has(> .task) { list-style: none; margin-left: -1.2em; }
footer { margin-top: 40px; border-top: 1px solid var(--line); padding-top: 12px; }
`;

/** A file name for the export: `design/gate.md` becomes `design-gate.html`. */
export function exportFileName(path) {
  return `${String(path).replace(/\.md$/i, '').replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'doc'}.html`;
}

/**
 * @param {{path: string, title: string, body: string, by?: string, version?: number, updatedAt?: string}} doc
 * @param {{exportedAt?: string}} [opts]
 */
export function exportDocHtml(doc, { exportedAt = new Date().toISOString() } = {}) {
  // Skip a first heading that repeats the title, as the page does.
  const text = String(doc.body ?? '').replace(/^\s*#\s+(.+)\n+/, (m, h) => (h.trim() === doc.title ? '' : m));
  // Links to other library docs can't go anywhere outside the board, so they stay as names.
  const body = renderMarkdown(text, { shiftHeadings: 1, docHref: () => '' });
  // The reader's own calendar day, as YYYY-MM-DD.
  const day = (iso) => {
    const d = new Date(iso);
    return iso && !Number.isNaN(d.getTime()) ? d.toLocaleDateString('en-CA') : '';
  };
  const meta = [doc.by && `By ${esc(doc.by)}`, doc.version && `v${esc(doc.version)}`, doc.updatedAt && `updated ${esc(day(doc.updatedAt))}`].filter(Boolean).join(' · ');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'">
<meta name="referrer" content="no-referrer">
<title>${esc(doc.title)}</title>
<style>${STYLE}</style>
</head>
<body>
<main>
<header>
<h1>${esc(doc.title)}</h1>
<div class="meta"><span class="path">${esc(doc.path)}</span>${meta ? ` · ${meta}` : ''}</div>
</header>
<article>
${body}
</article>
<footer>Exported from agent-board on ${esc(day(exportedAt))}.</footer>
</main>
</body>
</html>
`;
}
