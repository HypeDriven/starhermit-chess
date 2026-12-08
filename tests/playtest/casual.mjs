import assert from 'node:assert/strict';
import { createReadStream, mkdirSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, resolve } from 'node:path';
import { chromium } from 'playwright-core';

const candidate = resolve('.');
const evidence = resolve('out/playtest/casual');
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.png': 'image/png', '.wasm': 'application/wasm' };
const server = createServer((req, res) => {
  const path = new URL(req.url, 'http://localhost').pathname;
  if (path === '/api/v1/time') {
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      serverTime: Date.now(), serverTimeIso: new Date().toISOString(),
    }));
    return;
  }
  const file = join(candidate, path === '/' ? 'index.html' : path);
  if (!statSync(file, { throwIfNoEntry: false })?.isFile()) {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, { 'content-type': mime[extname(file)] ?? 'application/octet-stream' });
  createReadStream(file).pipe(res);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));

const problems = [];
let browser;
let page;
try {
  browser = await chromium.launch({
    executablePath: process.env.CHROME_PATH || '/usr/bin/chromium',
    args: [
      '--no-sandbox', '--disable-dev-shm-usage', '--use-gl=angle', '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader', '--autoplay-policy=no-user-gesture-required',
      ...JSON.parse(process.env.CHROME_EXTRA_ARGS || '[]'),
    ],
  });
  page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  page.setDefaultTimeout(25000);
  if (process.env.STARHERMIT_WEB_MIRROR) {
    const root = resolve(process.env.STARHERMIT_WEB_MIRROR);
    await page.context().route('https://engine.starhermit.com/engine/1.59.0/**', async route => {
      const path = resolve(root, new URL(route.request().url()).pathname.slice('/engine/1.59.0/'.length));
      assert.ok(path.startsWith(root + '/'));
      await route.fulfill({
        path,
        contentType: mime[extname(path)] ?? 'application/octet-stream',
        headers: { 'Access-Control-Allow-Origin': '*' },
      });
    });
  }
  page.on('pageerror', err => problems.push(`pageerror: ${err.message}`));
  page.on('console', msg => {
    if (['error', 'warning'].includes(msg.type()) && !/^GL Driver Message|^No available adapters\.$/.test(msg.text())) {
      problems.push(`console.${msg.type()}: ${msg.text()}`);
    }
  });
  page.on('requestfailed', req => {
    if (req.failure()?.errorText !== 'net::ERR_ABORTED') problems.push(`requestfailed: ${req.url()} ${req.failure()?.errorText}`);
  });

  mkdirSync(evidence, { recursive: true });
  let n = 0;
  const shot = async (tag) => {
    const file = `${String(++n).padStart(2, '0')}-${tag}.png`;
    await page.screenshot({ path: join(evidence, file) });
    const text = (await page.evaluate(() => document.body.innerText)).replace(/\s+/g, ' ').trim();
    console.log(`[shot ${file}] ${text.slice(0, 260)}`);
  };

  const button = name => page.getByRole('button', { name, exact: true }).first();
  const label = (text, timeout = 15000) => page.getByText(text, { exact: typeof text === 'string' }).first().waitFor({ timeout });
  const click = async target => {
    const node = typeof target === 'string' ? button(target) : target;
    await node.waitFor({ timeout: 10000 });
    await node.click();
    await page.waitForTimeout(350);
  };

  // Centered desktop board geometry on 1280x720 (splitLayout): bx=151, by=126, size=514, cell=64.25
  const sq = (col, row) => ({ x: 151 + (col + 0.5) * 64.25, y: 126 + (row + 0.5) * 64.25 });
  const clickSq = async (col, row) => {
    const p = sq(col, row);
    await page.mouse.click(p.x, p.y);
    await page.waitForTimeout(250);
  };
  const dragSq = async (fc, fr, tc, tr) => {
    const a = sq(fc, fr), b = sq(tc, tr);
    await page.mouse.move(a.x, a.y);
    await page.mouse.down();
    await page.waitForTimeout(70);
    for (let s = 1; s <= 6; s++) {
      await page.mouse.move(a.x + (b.x - a.x) * s / 6, a.y + (b.y - a.y) * s / 6);
      await page.waitForTimeout(25);
    }
    await page.mouse.up();
    await page.waitForTimeout(250);
  };

  await page.goto(`http://127.0.0.1:${server.address().port}/?webgl2&quality=atomic`, { timeout: 120000 });
  await page.waitForFunction(() => document.documentElement.dataset.starhermit === 'running', null, { timeout: 120000 });
  await label('Take a seat');
  await page.waitForTimeout(400);
  await shot('landing');

  // Casual player wants immediate play: clicks Play right away
  await click('Play');
  await label('Your move');
  await shot('quick-play-start');

  // Play 3 fast moves (mixing click and drag-and-drop!)
  await dragSq(4, 6, 4, 4);
  await page.waitForTimeout(1100);
  for (const [fc, fr, tc, tr] of [[3, 6, 3, 4], [6, 7, 5, 5]]) {
    await clickSq(fc, fr);
    await clickSq(tc, tr);
    await page.waitForTimeout(1100);
  }
  await shot('quick-play-moves');

  // Return to club to see if Resume practice is offered
  await click('← Club');
  await label('Take a seat');
  await shot('club-with-resume');

  // Try Puzzle Rush for a 2-minute thrill
  await click('Puzzles');
  await button('Puzzle Rush').waitFor();
  await shot('puzzles-menu');
  await click('Puzzle Rush');
  await label(/Find the mate/);
  await shot('puzzle-rush-1');
  // Solve first puzzle via drag-and-drop (Ra1-a8#)
  await dragSq(0, 7, 0, 0);
  await page.waitForTimeout(300);
  await shot('puzzle-rush-after-solve');
  await page.waitForTimeout(600);
  // Skip puzzle 2 to show miss pip + strike feedback
  if (await button('Skip puzzle').isVisible().catch(() => false)) {
    await click('Skip puzzle');
    await page.waitForTimeout(300);
  }
  await shot('puzzle-rush-2');

  // Return to modes and try Chess960
  await click('Modes');
  await click('Back to club');
  await label('Take a seat');
  await click('Chess960');
  await label(/Chess960 · Position/);
  await shot('chess960-start');
  await clickSq(4, 6);
  await clickSq(4, 4);
  await page.waitForTimeout(1100);
  await shot('chess960-moved');

  // Check Studies briefly
  await click('← Club');
  await label('Take a seat');
  await click('Studies');
  await page.waitForTimeout(500);
  await shot('studies');

  console.log('CASUAL_PROBLEMS:', JSON.stringify(problems));
} catch (error) {
  console.error('CASUAL_FAIL:', error);
  if (page) await page.screenshot({ path: join(evidence, 'fail.png'), timeout: 5000 }).catch(() => {});
  process.exitCode = 1;
} finally {
  await browser?.close();
  server.close();
}
