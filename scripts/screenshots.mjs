// Screenshots of the page, for the README and for checking a change by eye.
// Starts try mode (sample data, no demo agents running), opens each view in
// headless Chromium, light and dark, wide and phone-sized, and saves PNGs.
// Fails if the page logs an error.
//
//   npm i --no-save playwright && npx playwright install chromium
//   node scripts/screenshots.mjs [out-dir]     (default: screenshots/)
//   SHOTS=board,thread LOOKS=light,dark ...      only those views and looks
//                                                (the drag test runs only when SHOTS is unset)
//
// CI runs this on pull requests that touch the page; see .github/workflows/screenshots.yml.
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';

const out = process.argv[2] || 'screenshots';
const port = Number(process.env.PORT || 4799);
mkdirSync(out, { recursive: true });

const pick = (list, env, nameOf) => {
  if (!env) return list;
  const want = env.split(',').map((n) => n.trim());
  const unknown = want.filter((n) => !list.some((x) => nameOf(x) === n));
  if (unknown.length) throw new Error(`Unknown name: ${unknown.join(', ')}`);
  return list.filter((x) => want.includes(nameOf(x)));
};
const shots = pick([
  ['board', '/board'],
  ['website', '#/website/board'],
  ['threads', '/threads'],
  ['thread', '/threads/t/2'],
  ['memory', '/memory'],
  ['ticket', '/memory/w/lantern/rc-4.2/LAN-212'],
  ['docs', '/docs/design/share-gate.md'],
  ['runs', '/runs'],
  ['keys', '/keys'],
  // A board nobody has used yet, where the first-run tour opens by itself.
  ['tour', '#/fresh/board'],
], process.env.SHOTS, ([n]) => n);
const allLooks = [
  { name: 'light', colorScheme: 'light', viewport: { width: 1440, height: 900 } },
  { name: 'dark', colorScheme: 'dark', viewport: { width: 1440, height: 900 } },
  { name: 'phone', colorScheme: 'light', viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 },
];
const looks = pick(allLooks, process.env.LOOKS, (l) => l.name);
const dragged = !process.env.SHOTS && looks.some((l) => l.name === 'light');

const server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/try.js'], {
  env: { ...process.env, PORT: String(port), TRY_INTERVAL: '0' },
  stdio: ['ignore', 'pipe', 'inherit'],
});
await new Promise((resolve, reject) => {
  let seen = '';
  server.stdout.on('data', (d) => {
    seen += d;
    if (seen.includes('Demo agents are off')) resolve();
  });
  server.on('exit', (code) => reject(new Error(`try mode exited with ${code}`)));
});

const root = `http://127.0.0.1:${port}/`;
const base = `${root}#/demo`;

const errors = [];
const browser = await chromium.launch();
try {
  for (const look of looks) {
    const ctx = await browser.newContext({ colorScheme: look.colorScheme, viewport: look.viewport, deviceScaleFactor: look.deviceScaleFactor || 1 });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(`${look.name}: ${e.message}`));
    page.on('console', (m) => m.type() === 'error' && errors.push(`${look.name}: ${m.text()}`));
    for (const [name, hash] of shots) {
      // Load each shot fresh, so nothing carries over from the last one (like an open tour).
      await page.goto('about:blank');
      await page.goto(hash.startsWith('#') ? root + hash : base + hash);
      await page.waitForSelector('#live.on', { state: 'attached', timeout: 10_000 });
      // A board switch keeps the page; wait until it shows the board asked for.
      const want = (hash.startsWith('#') ? hash : `#/demo${hash}`).split('/')[1];
      await page.waitForFunction((b) => document.querySelector('#project')?.value === b, want, { timeout: 10_000 });
      await page.waitForTimeout(300);
      await page.screenshot({ path: join(out, `${name}-${look.name}.png`), fullPage: look.name === 'phone' });
    }
    // Drag a card from To do to Doing, the way you would with a mouse.
    if (look.name === 'light' && dragged) {
      await page.goto('about:blank');
      await page.goto(`${base}/board`);
      await page.waitForSelector('.kcard');
      const card = page.locator('.kcol[data-col="todo"] .kcard').first();
      const path = await card.getAttribute('data-path');
      await card.dragTo(page.locator('.kcol[data-col="doing"]'));
      await page.waitForSelector(`.kcol[data-col="doing"] .kcard[data-path="${path}"]`, { timeout: 5000 });
      await page.screenshot({ path: join(out, 'board-after-drag-light.png') });
    }
    await ctx.close();
  }
} finally {
  await browser.close();
  server.kill();
}
if (errors.length) {
  console.error(`The page logged errors:\n${errors.join('\n')}`);
  process.exit(1);
}
console.log(`Saved ${shots.length * looks.length + (dragged ? 1 : 0)} screenshots to ${out}/`);
