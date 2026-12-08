import assert from 'node:assert/strict';
import { createReadStream, mkdirSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, resolve } from 'node:path';
import { chromium } from 'playwright-core';

const candidate = resolve('.');
const evidence = resolve('out/playtest/phone');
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
  page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  page.setDefaultTimeout(25000);
  if (process.env.STARHERMIT_WEB_MIRROR) {
    const root = resolve(process.env.STARHERMIT_WEB_MIRROR);
    await page.context().route('https://engine.starhermit.com/engine/1.58.0/**', async route => {
      const path = resolve(root, new URL(route.request().url()).pathname.slice('/engine/1.58.0/'.length));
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
  const tap = async target => {
    const node = typeof target === 'string' ? button(target) : target;
    await node.waitFor({ timeout: 10000 });
    const box = await node.boundingBox();
    assert.ok(box, `visible touch target for ${target}`);
    await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
    await page.waitForTimeout(350);
  };
  const cdp = await page.context().newCDPSession(page);
  const swipe = async (fromY, toY) => {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 195, y: fromY }] });
    for (let step = 1; step <= 8; step++) {
      const y = fromY + (toY - fromY) * step / 8;
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: 195, y }] });
      await page.waitForTimeout(30);
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await page.waitForTimeout(350);
  };

  // Board geometry on 390x844 portrait (splitLayout): x=16, y=126, size=358, cell=44.75
  const sq = (col, row) => ({ x: 16 + (col + 0.5) * 44.75, y: 126 + (row + 0.5) * 44.75 });
  const tapSq = async (col, row) => {
    const p = sq(col, row);
    await page.touchscreen.tap(p.x, p.y);
    await page.waitForTimeout(280);
  };

  await page.goto(`http://127.0.0.1:${server.address().port}/?webgl2&quality=atomic`, { timeout: 120000 });
  await page.waitForFunction(() => document.documentElement.dataset.starhermit === 'running', null, { timeout: 120000 });
  await label('Take a seat');
  await page.waitForTimeout(400);
  await shot('landing');

  // Scroll landing to see lower options on phone
  await swipe(720, 420);
  await shot('landing-scrolled');
  await swipe(420, 720);

  // First-time player checks How to play
  await tap('How to play');
  await button('Got it').waitFor();
  await shot('how-to-play');
  await tap('Got it');

  // Start practice vs hal
  await tap('Play');
  await label('Your move');
  await shot('table-start');

  // Select a center pawn and see legal-move dots
  await tapSq(4, 6);
  await shot('piece-selected');
  // Move it two squares forward
  await tapSq(4, 4);
  await page.waitForTimeout(1300); // wait for hal's reply
  await shot('after-move-1');

  // Play 3 more natural moves (knight, other pawn, bishop/knight)
  for (const [fc, fr, tc, tr] of [[6, 7, 5, 5], [3, 6, 3, 4], [1, 7, 2, 5], [5, 7, 2, 4]]) {
    await tapSq(fc, fr);
    await tapSq(tc, tr);
    await page.waitForTimeout(1200);
  }
  await shot('midgame');

  // Scroll side panel below board to see scoresheet
  await swipe(760, 560);
  await shot('scoresheet');
  await swipe(560, 760);

  // Offer draw then resign to see dialog flow
  await tap('Offer draw');
  await shot('draw-confirm');
  if (await button('Cancel').isVisible().catch(() => false)) await tap('Cancel');

  await tap('Resign');
  await shot('resign-confirm');
  await tap(page.getByRole('button', { name: 'Resign', exact: true }).last());
  await page.waitForTimeout(500);
  await shot('game-over');
  if (await button('Back to the club').isVisible().catch(() => false)) {
    await tap('Back to the club');
  } else if (await button('Back to club').isVisible().catch(() => false)) {
    await tap('Back to club');
  } else {
    await tap('← Club');
  }
  await label('Take a seat');

  // Check Puzzles on phone
  await tap('Puzzles');
  await button('Rated puzzles').waitFor();
  await shot('puzzles-menu');
  await tap('Rated puzzles');
  await label(/Find the mate/);
  await shot('puzzle-start');
  // Solve first rated puzzle (Ra1-a8#)
  await tapSq(0, 7);
  await tapSq(0, 0);
  await page.waitForTimeout(450);
  await shot('puzzle-solved');

  // Go to Endgame drills
  await tap('Modes');
  await swipe(740, 420);
  await shot('puzzles-modes-bottom');
  if (await button('Endgame drills').isVisible().catch(() => false)) {
    await tap('Endgame drills');
    await button('Mate with a queen').waitFor();
    await shot('endgames-menu');
    await tap('Mate with a queen');
    await page.waitForTimeout(1500);
    await shot('endgame-queen');
  }

  console.log('PHONE_PROBLEMS:', JSON.stringify(problems));
} catch (error) {
  console.error('PHONE_FAIL:', error);
  if (page) await page.screenshot({ path: join(evidence, 'fail.png'), timeout: 5000 }).catch(() => {});
  process.exitCode = 1;
} finally {
  await browser?.close();
  server.close();
}
