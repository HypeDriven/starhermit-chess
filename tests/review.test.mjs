import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

new Function(await readFile(new URL('../server.js', import.meta.url), 'utf8'))();
const rules = globalThis.chessRules;

test('review grades a forced mate blunder against stronger moves without changing the position', () => {
  const game = rules.newGameState();
  assert.ok(rules.makeMove(game, { from: 'f2', to: 'f3' }, 0).ok);
  assert.ok(rules.makeMove(game, { from: 'e7', to: 'e5' }, 0).ok);
  const original = structuredClone(game);
  const review = rules.analysePosition(game, { from: 'g2', to: 'g4' }, 3, 1500);
  assert.ok(review.depth >= 2);
  assert.ok(review.score > -300 && review.playedScore <= -29000);
  assert.equal(review.playedReply, 'Qh4#');
  assert.deepEqual(game, original);
  const tryMove = { from: rules.algebraic(review.best.from), to: rules.algebraic(review.best.to) };
  assert.ok(rules.makeMove(game, tryMove, 0).ok);
});

test('each styled opponent plays an authoritative move and stays selected after resume', () => {
  const game = globalThis.game;
  const players = [{ id: 'you', name: 'You' }, { id: 'hal', name: 'hal', ai: true }];
  const context = { sessionId: 'practice', now: 1000, random: 0.8, players, playerStates: {} };
  for (const [bot, name] of [['rook', 'Rook'], ['sage', 'Sage'], ['ward', 'Ward']]) {
    const created = game.createSession({ ...context, sessionState: { bot } });
    assert.equal(created.sessionState.game.moves.length, 0);
    assert.equal(created.broadcast.at(-1).data.aiName, name);
    const move = rules.styledPracticeMove(created.sessionState.game, bot);
    const data = { type: 'practice-ai-move', ply: 0, from: rules.algebraic(move.from), to: rules.algebraic(move.to) };
    const reply = game.onPlayerMessage({ ...context, sessionState: created.sessionState, message: { from: 'you', data } });
    assert.equal(reply.ok, true);
    assert.equal(reply.sessionState.game.moves.length, 1);
    assert.equal(game.onPlayerMessage({ ...context, sessionState: reply.sessionState, message: { from: 'you', data } }).ok, false);
    assert.equal(game.onPlayerMessage({ ...context, sessionId: 'hosted', sessionState: reply.sessionState, message: { from: 'you', data } }).ok, false);
    const moves = reply.sessionState.game.moves;
    const resumed = game.createSession({ ...context, sessionState: { resumePractice: { humanWhite: false, bot, moves } } });
    assert.equal(resumed.broadcast.at(-1).data.aiName, name);
    assert.deepEqual(resumed.sessionState.game.moves, moves);
  }
});
