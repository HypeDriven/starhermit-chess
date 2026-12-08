import assert from 'node:assert/strict';
import { createReadStream, mkdirSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, resolve } from 'node:path';
import { chromium } from 'playwright-core';

const candidate = resolve('.');
const evidence = resolve('out/playtest/desktop');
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
  page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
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
  const click = async target => {
    const node = typeof target === 'string' ? button(target) : target;
    await node.waitFor({ timeout: 10000 });
    const box = await node.boundingBox();
    assert.ok(box, `visible click target for ${target}`);
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await page.waitForTimeout(350);
  };

  // Centered desktop board geometry on 1440x900 (splitLayout): bx=141, by=126, size=694, cell=86.75
  const sq = (col, row) => ({ x: 141 + (col + 0.5) * 86.75, y: 126 + (row + 0.5) * 86.75 });
  const clickSq = async (col, row) => {
    const p = sq(col, row);
    await page.mouse.click(p.x, p.y);
    await page.waitForTimeout(250);
  };
  const dragSq = async (fc, fr, tc, tr) => {
    const a = sq(fc, fr), b = sq(tc, tr);
    await page.mouse.move(a.x, a.y);
    await page.mouse.down();
    await page.waitForTimeout(80);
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

  // Open Practice opponents dialog and play against a styled bot
  await click('Practice opponents');
  await page.waitForTimeout(300);
  await shot('bots-dialog');
  const botButtons = await page.getByRole('button').evaluateAll(els => els.map(e => (e.getAttribute('aria-label') || e.textContent || '').trim()));
  console.log('BOT_DIALOG_BUTTONS:', JSON.stringify(botButtons));
  // Click first bot (Pressing / Attacking bot)
  const firstBot = botButtons.find(b => /Attack|Press|Positional|Defen|Tact|Viper|Bastion|Forge|Juniper|Marlowe|Rowan/i.test(b) && !/Practice|Play|Close/i.test(b));
  if (firstBot) {
    await click(firstBot);
  } else {
    // Fallback: close and play hal
    await page.keyboard.press('Escape');
    await click('Play');
  }
  await label('Your move');
  await shot('bot-game-start');

  // Play move 1 via click, move 2 via mouse drag-and-drop!
  await clickSq(4, 6);
  await shot('bot-selected');
  await clickSq(4, 4);
  await page.waitForTimeout(1300);
  await dragSq(6, 7, 5, 5);
  await page.waitForTimeout(1300);
  await shot('bot-after-2-moves');

  // Test keyboard navigation on board
  await page.keyboard.press('ArrowUp');
  await page.waitForTimeout(150);
  await page.keyboard.press('ArrowRight');
  await page.waitForTimeout(150);
  await page.keyboard.press('Enter');
  await page.waitForTimeout(250);
  await shot('keyboard-focus');

  // Resign and inspect game-over summary
  await click('Resign');
  await click(page.getByRole('button', { name: 'Resign', exact: true }).last());
  await page.waitForTimeout(500);
  await shot('bot-game-over');
  if (await button('Back to the club').isVisible().catch(() => false)) await click('Back to the club');
  else if (await button('Back to club').isVisible().catch(() => false)) await click('Back to club');
  else await click('← Club');
  await label('Take a seat');

  // Competitive feature 1: Chess events (Swiss with bots)
  await click('Chess events');
  await page.waitForTimeout(400);
  await shot('events-lobby');
  const eventBtns = await page.getByRole('button').evaluateAll(els => els.map(e => (e.getAttribute('aria-label') || e.textContent || '').trim()));
  console.log('EVENT_BUTTONS:', JSON.stringify(eventBtns));
  const startBotEvent = eventBtns.find(b => /Play with club bots|bot|practice/i.test(b) && !/←/.test(b));
  if (startBotEvent) {
    await click(startBotEvent);
    await page.waitForTimeout(900);
    await shot('event-swiss-live');
    // Make a move in the timed Swiss board
    await clickSq(4, 6);
    await clickSq(4, 4);
    await page.waitForTimeout(1200);
    await shot('event-swiss-moved');
  }
  for (const b of ['← Club', 'Back to club']) {
    if (await button(b).isVisible().catch(() => false)) { await click(b); break; }
  }
  await label('Take a seat');

  // Competitive feature 2: Opening explorer & Insights
  await click('Opening explorer');
  await page.waitForTimeout(500);
  await shot('opening-explorer');
  // Click a move in opening explorer (e4 square or explorer list)
  await clickSq(4, 6);
  await clickSq(4, 4);
  await page.waitForTimeout(400);
  await shot('explorer-after-e4');
  for (const b of ['← Club', 'Back to club']) {
    if (await button(b).isVisible().catch(() => false)) { await click(b); break; }
  }
  await label('Take a seat');

  await click('Insights');
  await page.waitForTimeout(500);
  await shot('insights');
  for (const b of ['← Club', 'Back to club']) {
    if (await button(b).isVisible().catch(() => false)) { await click(b); break; }
  }
  await label('Take a seat');

  // Competitive feature 3: PGN Import + Game Review (with blunder arrow & eval bar)
  await click('Open PGN');
  await click(page.getByRole('textbox', { name: 'pgn-source', exact: true }));
  await page.locator('input[aria-label="Text entry"]').waitFor({ state: 'attached' });
  await page.keyboard.insertText('1. e4 e5 2. Nf3 Nc6 3. Bc4 Bc5 4. b4 Bxb4 5. c3 Ba5 6. d4 exd4 7. O-O *');
  await button('Open replay').and(page.locator(':not([aria-disabled="true"])')).waitFor();
  await click('Open replay');
  await page.waitForTimeout(400);
  await shot('pgn-replay');
  await click('Review game');
  await label(/white accuracy:/, 90000);
  await shot('pgn-reviewed');
  // Test Flip board in Replay
  if (await button('⇅').isVisible().catch(() => false)) {
    await click('⇅');
    await shot('pgn-flipped');
  }

  console.log('DESKTOP_PROBLEMS:', JSON.stringify(problems));
} catch (error) {
  console.error('DESKTOP_FAIL:', error);
  if (page) await page.screenshot({ path: join(evidence, 'fail.png'), timeout: 5000 }).catch(() => {});
  process.exitCode = 1;
} finally {
  await browser?.close();
  server.close();
}
