import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

new Function(await readFile(new URL('../server.js', import.meta.url), 'utf8'))();
const G = globalThis.game;

function fixture(mode, ids = ['alice', 'bob', 'charlie', 'darcy']) {
  const players = ids.map(id => ({ id, name: id }));
  const room = { metadata: { chessEvent: mode }, roster: players.map(({ id }, slot) => ({ userId: id, name: id, team: 0, slot })) };
  let context = { room, players, sessionId: 'event', now: 10_000, random: 0.2, playerStates: {} };
  const opened = G.createSession(context);
  assert.equal(opened.ok, true);
  function apply(result) {
    if (result.sessionState && result.ok) context.sessionState = JSON.parse(JSON.stringify(result.sessionState));
    return result;
  }
  apply(opened);
  return {
    opened,
    state: () => context.sessionState,
    send: (id, data, now = context.now) => apply(G.onPlayerMessage({ ...context, now, message: { from: id, data } })),
    tick: (now, presence = {}) => apply(G.onTick({ ...context, now, presence })),
  };
}

function resign(f, board) { return f.send(board.black, { type: 'event-resign', board: board.id }); }

test('Swiss pairs four players for three rounds without a repeat and ranks all six finished boards', () => {
  const f = fixture('swiss');
  const allPairs = new Set();
  for (let round = 1; round <= 3; round++) {
    const boards = f.state().boards.filter(board => board.round === round);
    assert.equal(boards.length, 2);
    assert.equal(new Set(boards.flatMap(board => [board.white, board.black])).size, 4);
    for (const board of boards) {
      const pairing = [board.white, board.black].sort().join('-');
      assert.equal(allPairs.has(pairing), false);
      allPairs.add(pairing);
      assert.equal(resign(f, board).ok, true);
    }
  }
  assert.equal(f.state().ended, true);
  const final = f.send('alice', { type: 'sync' }).result;
  assert.equal(final.reason, 'swiss');
  assert.equal(final.standings.reduce((sum, row) => sum + row.points, 0), 6);
  assert.equal(final.standings.every(row => row.played === 3), true);
  assert.equal(final.standings[0].points >= final.standings[3].points, true);
});

test('a Swiss bye earns one point and rotates among entrants', () => {
  const f = fixture('swiss', ['alice', 'bob', 'charlie', 'darcy', 'eden']);
  const sawBye = new Set();
  for (let round = 1; round <= 3; round++) {
    const state = f.state();
    const bye = state.entrants.find(entry => entry.byeRound === round);
    assert.ok(bye);
    assert.equal(sawBye.has(bye.id), false);
    sawBye.add(bye.id);
    const boards = state.boards.filter(board => board.round === round);
    assert.equal(boards.length, 2);
    assert.equal(boards.some(board => board.white === bye.id || board.black === bye.id), false);
    for (const board of boards) resign(f, board);
  }
  assert.equal(f.state().entrants.reduce((sum, entry) => sum + entry.points, 0), 9);
});

test('arena lets players choose rematches, preserving scores when the twelve-minute limit ends', () => {
  const f = fixture('arena');
  const [first, second] = f.state().boards;
  resign(f, first);
  assert.equal(f.state().boards.length, 2);
  assert.equal(f.send(first.black, { type: 'event-queue', ready: true }).ok, true);
  assert.equal(f.send(first.black, { type: 'event-queue', ready: true }).ok, true);
  assert.equal(f.state().entrants.find(entry => entry.id === first.black).waiting, true);
  assert.equal(f.state().boards.length, 2);
  resign(f, second);
  for (const id of [first.white, second.white, second.black]) f.send(id, { type: 'event-queue', ready: true }, f.state().endAt - 10_000);
  const boards = f.state().boards.slice(2);
  assert.equal(boards.length, 2);
  assert.equal(boards.some(board => board.white === first.black || board.black === first.black), true);
  const ended = f.tick(f.state().endAt);
  assert.equal(ended.result.reason, 'arena');
  assert.equal(ended.result.standings.reduce((sum, row) => sum + row.points, 0), 2);
  assert.equal(f.state().boards.slice(2).every(board => board.result.kind === 'unscored'), true);
});

test('a simul exhibitor plays White on several independent live boards', () => {
  const f = fixture('simul');
  const boards = f.state().boards;
  assert.equal(boards.length, 3);
  assert.equal(boards.every(board => board.white === 'alice'), true);
  const ownBoard = f.send('bob', { type: 'sync' }).broadcast[0];
  assert.deepEqual(ownBoard.to, ['bob']);
  assert.deepEqual(ownBoard.data.boards.map(board => board.id), [1]);
  assert.equal(f.send('bob', { type: 'event-move', board: 2, from: 'e7', to: 'e5' }).ok, false);
  assert.equal(f.send('alice', { type: 'event-move', board: 2, from: 'e2', to: 'e4' }).ok, true);
  assert.equal(f.send('alice', { type: 'event-move', board: 3, from: 'd2', to: 'd4' }).ok, true);
  assert.deepEqual(f.state().boards.map(board => board.game.moves.map(move => move.san)), [[], ['e4'], ['d4']]);
  assert.equal(f.tick(15_000, { bob: { online: false, left: true } }).sessionState.boards[0].result.kind, 'white');
  assert.equal(f.state().boards[1].result, null);
  assert.equal(f.state().ended, false);
});
