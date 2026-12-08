import assert from 'node:assert/strict';
import { createReadStream, mkdirSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, resolve } from 'node:path';
import { chromium } from 'playwright-core';

const candidate = resolve(process.argv[2] ?? '.');
const evidence = resolve(process.argv[3] ?? 'evidence');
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
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const problems = [];
let browser;
let page;
try {
  browser = await chromium.launch({
    executablePath: process.env.CHROME_PATH || '/usr/bin/chromium',
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--use-gl=angle', '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader', '--autoplay-policy=no-user-gesture-required',
      ...JSON.parse(process.env.CHROME_EXTRA_ARGS || '[]')],
  });
  page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  page.setDefaultTimeout(30000);
  if (process.env.STARHERMIT_WEB_MIRROR) {
    const root = resolve(process.env.STARHERMIT_WEB_MIRROR);
    await page.context().route('https://engine.starhermit.com/engine/1.59.0/**', async route => {
      const path = resolve(root, new URL(route.request().url()).pathname.slice('/engine/1.59.0/'.length));
      assert.ok(path.startsWith(root + '/'), 'the published file is inside the engine mirror');
      await route.fulfill({ path, contentType: mime[extname(path)] ?? 'application/octet-stream',
        headers: { 'Access-Control-Allow-Origin': '*' } });
    });
  }
  page.on('pageerror', error => problems.push(error.message));
  page.on('console', message => {
    if (['error', 'warning'].includes(message.type())
        && !/^GL Driver Message|^No available adapters\.$/.test(message.text())) problems.push(message.text());
  });
  page.on('requestfailed', request => {
    if (request.failure()?.errorText !== 'net::ERR_ABORTED') problems.push(`${request.url()} ${request.failure()?.errorText}`);
  });
  const button = name => page.getByRole('button', { name, exact: true });
  const label = (text, timeout) => page.getByText(text, { exact: typeof text === 'string' }).first().waitFor({ timeout });
  const tap = async target => {
    const node = typeof target === 'string' ? button(target) : target;
    await node.waitFor().catch(error => { throw new Error(`Touch target ${target}: ${error.message}`); });
    const box = await node.boundingBox();
    assert.ok(box, 'the control has a visible touch target');
    await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
    await page.waitForTimeout(250);
  };
  const cdp = await page.context().newCDPSession(page);
  const swipe = async (fromY, toY) => {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 180, y: fromY }] });
    for (let step = 1; step <= 8; step++) {
      const y = fromY + (toY - fromY) * step / 8;
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: 180, y }] });
      await page.waitForTimeout(35);
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await page.waitForTimeout(350);
  };
  mkdirSync(evidence, { recursive: true });
  const save = name => page.screenshot({ path: join(evidence, `browser-${name}.png`) });
  await page.goto(`http://127.0.0.1:${server.address().port}/?webgl2&quality=atomic`, { timeout: 120000 });
  await page.waitForFunction(() => document.documentElement.dataset.starhermit === 'running', null, { timeout: 120000 });
  await label('Take a seat');
  await tap('Puzzles');
  await tap('Rated puzzles');
  await label('Find the mate in 1.');
  await page.touchscreen.tap(38, 462);
  await page.waitForTimeout(250);
  await page.touchscreen.tap(38, 148);
  await label('Puzzle solved!');
  await label('Puzzle rating: 1216');
  await save('rated-solved');
  console.log('ok - guest rated puzzle completed, rating 1216');

  await tap('Modes');
  await tap('Back to club');
  await tap('Open PGN');
  await tap(page.getByRole('textbox', { name: 'pgn-source', exact: true }));
  await page.locator('input[aria-label="Text entry"]').waitFor({ state: 'attached' });
  await page.keyboard.insertText('1.f3 e5 2.g4 Qh4# 0-1');
  await button('Open replay').and(page.locator(':not([aria-disabled="true"])')).waitFor();
  await tap('Open replay');
  await label('4 / 4');
  await tap('|◀');
  await label('0 / 4');
  await tap('▶');
  await label('1 / 4');
  await tap('▶|');
  await label('4 / 4');
  await tap('Review game');
  await label(/white accuracy:/, 90000);
  await label(/black accuracy:/);
  await tap('◀');
  await label('3 / 4');
  await swipe(778, 650);
  await label('Blunder');
  await save('review');
  console.log('ok - standard PGN replay stepped and reviewed, blunder marked');

  await swipe(630, 806);
  await tap('← Club');
  await tap('Chess960');
  await label(/Chess960 · Position/);
  await label('Your move');
  await tap('← Club');
  await tap('Resume practice');
  await label(/Chess960 · Position/);
  await label('Your move');
  await save('chess960-resumed');
  console.log('ok - guest Chess960 practice started and resumed');
  assert.deepEqual(problems, []);
} catch (error) {
  if (page) await page.screenshot({ path: join(evidence, 'browser-failure.png'), timeout: 5000 }).catch(() => {});
  console.error(problems);
  throw error;
} finally {
  await browser?.close();
  server.close();
}
