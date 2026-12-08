import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

new Function(await readFile(new URL('../server.js', import.meta.url), 'utf8'))();
const G = globalThis.game;
const HOUR = 60 * 60 * 1000;

function fixture(queue) {
  let ctx = {
    now: 1000, random: 0.1, players: [{ id: 'alice' }, { id: 'bob' }],
    playerStates: {}, sessionId: 'time-controls',
    ...(queue ? { matchmaking: { queue } } : {}),
  };
  const opening = G.createSession(ctx);
  assert.equal(opening.ok, true);
  ctx = { ...ctx, sessionState: opening.sessionState, playerStates: opening.playerStates };
  const send = (seat, data, elapsed = 0) => {
    const result = G.onPlayerMessage({ ...ctx, now: ctx.now + elapsed, message: { from: seat, data } });
    if (result.ok && result.sessionState) {
      ctx.sessionState = JSON.parse(JSON.stringify(result.sessionState));
    }
    return result;
  };
  return { ctx, send, opening };
}

const move = (from, to, promo = null) => ({ type: 'move', from, to, promo });
const branch = (ply, expect, reply) => ({ type: 'save-conditional', ply, expect, reply });

test('all live and Daily queues declare one player per color', () => {
  const keys = G.queues.map(({ key, teams, teamSize }) => {
    assert.equal(teams, 2);
    assert.equal(teamSize, 1);
    return key;
  });
  assert.deepEqual(keys, ['default', 'daily12', 'daily3', 'bullet', 'blitz', 'rapid', 'classical', 'chess960']);
  for (const [queue, minutes] of [['bullet', 1], ['blitz', 3], ['rapid', 10], ['classical', 30]]) {
    const { ctx, opening } = fixture(queue);
    assert.equal(ctx.sessionState.deadline, ctx.now + minutes * 60_000);
    assert.equal(opening.broadcast[0].data.clock.white, minutes * 60_000);
  }
});

test('blitz deducts only the moving color and applies its increment once', () => {
  const { ctx, send, opening } = fixture('blitz');
  const white = ctx.sessionState.white;
  const black = ctx.sessionState.black;
  assert.equal(send(white, move('e2', 'e5'), 5000).ok, false);
  const first = send(white, move('e2', 'e4'), 5000);
  assert.deepEqual(first.broadcast[0].data.view.clock, { white: 177_000, black: 180_000 });
  const second = send(black, move('e7', 'e5'), 6000);
  assert.equal(second.sessionState.deadline, ctx.now + 6000 + 177_000);
  assert.deepEqual(second.broadcast[0].data.view.clock, { white: 177_000, black: 181_000 });
  assert.equal(opening.broadcast[0].data.clock.white, 180_000);
});

test('a late live move loses at the exact deadline, including before the first move', () => {
  const { ctx, send } = fixture('bullet');
  const late = send(ctx.sessionState.white, move('e2', 'e4'), 60_000);
  assert.equal(late.result.kind, 'black');
  assert.equal(late.result.reason, 'timeout');
  assert.equal(late.sessionState.game.moves.length, 0);
  assert.equal(late.broadcast[0].data.view.clock.white, 0);
});

test('Daily limits reset per move and legacy states keep their deployed deadlines', () => {
  for (const [queue, hours] of [[undefined, 24], ['daily12', 12], ['daily3', 72]]) {
    const { ctx, send } = fixture(queue);
    assert.equal(ctx.sessionState.deadline, ctx.now + hours * HOUR);
    const first = send(ctx.sessionState.white, move('e2', 'e4'), 3000);
    assert.equal(first.sessionState.deadline, ctx.now + 3000 + hours * HOUR);
    assert.equal(first.broadcast[0].data.view.clock, null);
  }
  const { ctx, send } = fixture();
  delete ctx.sessionState.control;
  ctx.sessionState.deadline = ctx.now + 20_000;
  assert.equal(send(ctx.sessionState.white, { type: 'sync' }, 20_000).result.reason, 'timeout-no-moves');
});

test('an exact expected move runs only its private reply, once, at the server time', () => {
  const { ctx, send } = fixture('daily12');
  const { white, black } = ctx.sessionState;
  const first = send(black, branch(0, move('e2', 'e4'), move('e7', 'e5')));
  assert.deepEqual(first.broadcast[0].to, [black]);
  assert.equal(first.broadcast[0].data.lines.length, 1);
  send(black, branch(0, move('d2', 'd4'), move('d7', 'd5')));
  send(black, branch(0, move('e2', 'e4'), move('c7', 'c5')));
  const blackSync = send(black, { type: 'sync' });
  assert.equal(blackSync.broadcast[1].data.lines.length, 2);
  assert.equal(send(white, { type: 'sync' }).broadcast[1].data.lines.length, 0);
  assert.equal(ctx.sessionState.game.moves.length, 0);
  const actual = send(white, move('e2', 'e4'), 800);
  assert.deepEqual(actual.sessionState.game.moves.map(({ san, at }) => [san, at]), [['e4', 1800], ['c5', 1800]]);
  assert.deepEqual(actual.broadcast.map(({ to, data }) => [to, data.type]), [['all', 'moved'], ['all', 'moved'], [[black], 'conditionals']]);
  assert.equal(actual.broadcast[0].data.view.moves.length, 1);
  assert.equal(actual.sessionState.deadline, ctx.now + 800 + 12 * HOUR);
  assert.equal(send(black, { type: 'sync' }).broadcast[1].data.lines.length, 0);
});

test('invalid, expired and live branches cannot act and a different move clears old branches', () => {
  const { ctx, send } = fixture('daily3');
  const { white, black } = ctx.sessionState;
  const expect = move('e2', 'e4');
  const reply = move('e7', 'e5');
  assert.equal(send(white, branch(0, expect, reply)).ok, false);
  assert.equal(send(black, branch(1, expect, reply)).ok, false);
  assert.equal(send(black, branch(0, expect, move('e7', 'e4'))).ok, false);
  assert.equal(send(black, branch(0, expect, reply)).ok, true);
  assert.equal(send(black, { type: 'clear-conditionals', ply: 0, expect }).broadcast[0].data.lines.length, 0);
  assert.equal(send(black, branch(0, expect, reply)).ok, true);
  assert.equal(send(white, move('d2', 'd4')).sessionState.game.moves.length, 1);
  assert.equal(send(black, { type: 'sync' }).broadcast[1].data.lines.length, 0);
  const live = fixture('rapid');
  assert.equal(live.send(live.ctx.sessionState.black, branch(0, expect, reply)).ok, false);
});
