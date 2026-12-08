import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { addOpeningGame, archivedFinishedGames, count, gameInsights, openingKey, openingNames, openingRows } from '../native/game-statistics.ts';

new Function(await readFile(new URL('../server.js', import.meta.url), 'utf8'))();
const rules = globalThis.chessRules;
const moves = line => line.split(' ').map(sq => ({ from: sq.slice(0, 2), to: sq.slice(2), san: '' }));
const finish = (id, line, result, side, control) => ({ id, moves: moves(line), result, side, control });
const position = line => {
  const g = rules.newGameState();
  for (const m of moves(line)) assert.ok(rules.makeMove(g, m, 0).ok, m.from + m.to);
  return g;
};

test('opening transpositions merge phantom en passant but preserve legal en passant', () => {
  const orderA = position('d2d4 d7d5 g1f3 g8f6');
  const orderB = position('g1f3 g8f6 d2d4 d7d5');
  assert.notEqual(rules.positionKey(orderA), rules.positionKey(orderB));
  assert.equal(openingKey(orderA, rules), openingKey(orderB, rules));

  const withCapture = position('e2e4 h7h6 e4e5 d7d5');
  assert.notEqual(openingKey(withCapture, rules), openingKey({ ...withCapture, epSquare: -1 }, rules));
});

test('continuation counts are by distinct game and include both sides and draws', () => {
  const index = new Map();
  for (const game of [
    finish('a', 'g1f3 g8f6 f3g1 f6g8 g1f3', 'white', 'white', 'rapid'),
    finish('b', 'g1f3 g8f6', 'black', 'black', 'blitz'),
    finish('c', 'g1f3 g8f6', 'draw', 'white', 'rapid'),
    finish('d', 'd2d4 d7d5', 'white', 'black', 'blitz'),
  ]) addOpeningGame(index, game, rules);
  const rows = openingRows(index, openingKey(rules.newGameState(), rules));
  assert.deepEqual(rows.map(m => [m.san, count(m), m.white, m.black, m.draw]), [
    ['Nf3', 3, 1, 1, 1], ['d4', 1, 1, 0, 0],
  ]);
});

test('personal insights count user-relative outcomes by color, actual clock, and transposed opening', () => {
  const first = finish('a', 'e2e4 e7e5 g1f3 b8c6 f1c4', 'white', 'white', 'rapid');
  const games = [
    first, first,
    finish('b', 'e2e4 e7e5 f1c4 b8c6 g1f3', 'white', 'black', 'blitz'),
    finish('c', 'd2d4 g8f6 c2c4 e7e6 b1c3 d7d5', 'draw', 'white', 'rapid'),
  ];
  const names = openingNames(rules);
  const stats = gameInsights(games, {}, names, rules);
  assert.deepEqual(stats.results, { won: 1, drawn: 1, lost: 1 });
  assert.deepEqual(stats.openings.get('Italian Game'), { won: 1, drawn: 0, lost: 1 });
  assert.deepEqual(stats.openings.get("Queen's Gambit Declined"), { won: 0, drawn: 1, lost: 0 });
  assert.deepEqual(gameInsights(games, { side: 'black', control: 'blitz' }, names, rules).results, { won: 0, drawn: 0, lost: 1 });
});

test('personal Chess960 counts match the recorded start and keep standard openings separate', () => {
  const chess960 = rules.newGameState(3);
  const first = rules.allLegalMoves(chess960)[0];
  const moves = [{ from: rules.algebraic(first.from), to: rules.algebraic(first.to), promo: first.promo ?? null, san: '' }];
  const game = { id: '960', moves, result: 'white', side: 'white', control: 'practice960', start960: 3 };
  const index = new Map();
  addOpeningGame(index, game, rules);
  assert.equal(count(openingRows(index, openingKey(chess960, rules))[0]), 1);
  assert.deepEqual(openingRows(index, openingKey(rules.newGameState(), rules)), []);
  assert.deepEqual(gameInsights([game], {}, openingNames(rules), rules).openings.get('Chess960'), { won: 1, drawn: 0, lost: 0 });
});

test('official replay results retain participant color and clock with or without the snapshot', () => {
  const engine = globalThis.game;
  const ctx = {
    now: 1000, random: 0.1, players: [{ id: 'alice' }, { id: 'bob' }],
    playerStates: {}, sessionId: 'blitz-one', matchmaking: { queue: 'blitz' },
  };
  const open = engine.createSession(ctx);
  const white = open.sessionState.white;
  const black = open.sessionState.black;
  function send(sessionState, from, data, now) {
    return engine.onPlayerMessage({ ...ctx, sessionState, now, message: { from, data } });
  }
  const postMove = send(open.sessionState, white, { type: 'move', from: 'e2', to: 'e4' }, 2000);
  const ended = send(postMove.sessionState, white, { type: 'resign' }, 3000);
  assert.equal(ended.ok, true);
  const summary = { sessionId: ctx.sessionId, result: ended.result };
  const detail = { state: ended.sessionState, result: ended.result };
  const blackGames = archivedFinishedGames(black, summary, detail);
  assert.deepEqual(blackGames[0], {
    id: 'online:blitz-one', side: 'black', result: 'black', control: 'blitz',
    moves: [{ from: 'e2', to: 'e4', promo: null, san: 'e4' }],
  });
  assert.deepEqual(archivedFinishedGames(white, summary, null), [
    { id: 'online:blitz-one', side: 'white', result: 'black', control: 'blitz', moves: [] },
  ]);
  assert.deepEqual(archivedFinishedGames('observer', summary, detail), []);
});

test('event replay histories include separate finished boards played by the owner', () => {
  const summary = { sessionId: 'swiss-one', result: { kind: 'event', reason: 'swiss' } };
  const board = (id, white, black, kind, control) => ({
    id, white, black, result: { kind }, control, game: { moves: moves('d2d4 d7d5') },
  });
  const detail = { result: summary.result, state: { boards: [
    board(1, 'alice', 'bob', 'black', 'blitz'),
    board(2, 'carol', 'alice', 'draw', 'rapid'),
    board(3, 'bob', 'carol', 'white', 'blitz'),
    board(4, 'alice', 'carol', 'unscored', 'blitz'),
  ] } };
  const games = archivedFinishedGames('alice', summary, detail);
  assert.deepEqual(games.map(({ id, side, result, control }) => [id, side, result, control]), [
    ['event:swiss-one:1', 'white', 'black', 'blitz'],
    ['event:swiss-one:2', 'black', 'draw', 'rapid'],
  ]);
  assert.deepEqual(gameInsights(games, {}, openingNames(rules), rules).results, { won: 0, drawn: 1, lost: 1 });
});
