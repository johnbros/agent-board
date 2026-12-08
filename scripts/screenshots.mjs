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
// With every view and the light look, it also signs in to a hosted board (BOARD_URL
// set) the way a person would: the signed-out page, a link from `npm run signin`,
// the You view, and signing out.
//
// CI runs this on pull requests that touch the page; see .github/workflows/screenshots.yml.
import { execFile, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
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
  // A doc with a wide table, the side panels folded away for room.
  ['docs-wide', '/docs/decisions/0012-sync-conflicts.md', { rail: true, needs: true, tree: true }],
  ['runs', '/runs'],
  ['keys', '/keys'],
  ['you', '/you'],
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
    for (const [name, hash, fold] of shots) {
      // Load each shot fresh, so nothing carries over from the last one (like an open tour).
      await page.goto('about:blank');
      await page.goto(hash.startsWith('#') ? root + hash : base + hash);
      await page.waitForSelector('#live.on', { state: 'attached', timeout: 10_000 });
      // A board switch keeps the page; wait until it shows the board asked for.
      const want = (hash.startsWith('#') ? hash : `#/demo${hash}`).split('/')[1];
      await page.waitForFunction((b) => document.querySelector('#project')?.value === b, want, { timeout: 10_000 });
      if (fold) {
        await page.evaluate((f) => localStorage.setItem('board-panels', JSON.stringify(f)), fold);
        await page.reload();
        await page.waitForSelector('#live.on', { state: 'attached', timeout: 10_000 });
      }
      await page.waitForTimeout(300);
      await page.screenshot({ path: join(out, `${name}-${look.name}.png`), fullPage: look.name === 'phone' });
      if (fold) await page.evaluate(() => localStorage.removeItem('board-panels'));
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
    // Fold the side panels with their buttons, check it sticks after a reload, then open them again.
    if (!process.env.SHOTS) {
      const phone = look.name === 'phone';
      const folded = () => page.evaluate(() => ['rail', 'needs', 'tree'].filter((n) => document.querySelector('.app').classList.contains(`${n}-folded`)).join(','));
      const want = phone ? 'needs,tree' : 'rail,needs,tree';
      await page.goto('about:blank');
      await page.goto(`${base}/docs/decisions/0012-sync-conflicts.md`);
      await page.waitForSelector('article.doc .md table');
      if (!phone) await page.click('.rail-top .fold');
      await page.click('.needs-head .fold');
      await page.click('.tree-head .fold');
      await page.waitForTimeout(400);
      await page.screenshot({ path: join(out, `docs-folded-${look.name}.png`), fullPage: phone });
      await page.reload();
      await page.waitForSelector('article.doc .md table');
      if ((await folded()) !== want) errors.push(`${look.name}: folded panels after a reload were "${await folded()}", not "${want}"`);
      // A wide table scrolls sideways inside the doc; its cells don't squeeze to a letter a line.
      const table = await page.evaluate(() => {
        const rows = [...document.querySelectorAll('article.doc .md table')].map((t) => t.querySelector('tbody td').getBoundingClientRect().width);
        return Math.min(...rows);
      });
      if (table < 60) errors.push(`${look.name}: a doc table's first column is ${Math.round(table)}px wide`);
      await page.goto(`${base}/memory/w/lantern/rc-4.2/LAN-212`);
      await page.waitForSelector('.node-pane');
      await page.waitForTimeout(300);
      await page.screenshot({ path: join(out, `ticket-folded-${look.name}.png`), fullPage: phone });
      if (!phone) await page.click('.rail-top .fold');
      await page.click(phone ? '.needs-head .fold' : '#needs-peek');
      await page.click('.tree-head .fold');
      if ((await folded()) !== '') errors.push(`${look.name}: panels still folded after opening them: "${await folded()}"`);
    }
    await ctx.close();
  }
} finally {
  await browser.close();
  server.kill();
}

// A hosted board, signed in for real. The browser maps board.test to this machine,
// so the page runs at a hosted address, as behind a proxy or tunnel.
let hostedShots = 0;
if (dragged) {
  const hport = port + 1;
  const site = `http://board.test:${hport}`;
  const dir = mkdtempSync(join(tmpdir(), 'board-shots-'));
  const env = { ...process.env, BOARD_URL: site, BOARD_DATA: dir, PORT: String(hport), HOST: '127.0.0.1' };
  const hosted = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/server.js'], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  const hb = await chromium.launch({ args: [`--host-resolver-rules=MAP board.test 127.0.0.1`] });
  try {
    await new Promise((resolve, reject) => {
      let seen = '';
      hosted.stdout.on('data', (d) => {
        seen += d;
        if (seen.includes('MCP for agents')) resolve();
      });
      hosted.on('exit', (code) => reject(new Error(`the hosted board exited with ${code}`)));
    });
    const ctx = await hb.newContext({ viewport: { width: 1440, height: 900 } });
    await ctx.addInitScript(() => localStorage.setItem('board-tour-closed', '1'));
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(`hosted: ${e.message}`));
    // A signed-out page asks for sign-in, so its 401s are expected; anything else isn't.
    page.on('console', (m) => m.type() === 'error' && !/401/.test(m.text()) && errors.push(`hosted: ${m.text()}`));
    page.on('dialog', (d) => d.accept());
    await page.goto(`${site}/`);
    await page.waitForSelector('.signin-help', { timeout: 10_000 });
    await page.screenshot({ path: join(out, 'signin-light.png') });

    const { stdout } = await promisify(execFile)(process.execPath, ['--disable-warning=ExperimentalWarning', 'bin/board-admin.js', 'signin', 'John'], { env });
    const link = stdout.trim();
    if (!link.startsWith(`${site}/signin#sgn_`)) throw new Error(`Unexpected sign-in link: ${link}`);
    await page.goto(link);
    await page.waitForSelector('#live.on', { state: 'attached', timeout: 10_000 });
    if (page.url().includes('sgn_')) throw new Error('The sign-in code stayed in the address');
    await page.goto(`${site}/#/default/you`);
    await page.waitForSelector('[data-signin-link]', { timeout: 10_000 });
    await page.click('[data-signin-link]');
    await page.waitForSelector('.new-key code.secret', { timeout: 10_000 });
    await page.screenshot({ path: join(out, 'you-hosted-light.png') });
    await page.click('[data-sign-out]');
    await page.waitForSelector('.signin-help', { timeout: 10_000 });
    await page.reload();
    await page.waitForSelector('.signin-help', { timeout: 10_000 });
    hostedShots = 2;
    await ctx.close();
  } catch (err) {
    errors.push(`hosted: ${err.message}`);
  } finally {
    await hb.close();
    hosted.kill();
    rmSync(dir, { recursive: true, force: true });
  }
}

if (errors.length) {
  console.error(`The page logged errors:\n${errors.join('\n')}`);
  process.exit(1);
}
const foldedShots = process.env.SHOTS ? 0 : looks.length * 2;
console.log(`Saved ${shots.length * looks.length + (dragged ? 1 : 0) + foldedShots + hostedShots} screenshots to ${out}/`);
