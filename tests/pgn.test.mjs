import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { gameFen, readPgn, writePgn } from '../native/pgn.ts';

new Function(await readFile(new URL('../server.js', import.meta.url), 'utf8'))();
const rules = globalThis.chessRules;

test('PGN reads SAN, escapes tags, and skips comments, NAGs and nested alternatives', () => {
  const game = readPgn([
    '[White "Rosa \\"Knight\\" Lee"] [Black "hal"] [Result "1-0"]',
    '1.e4 {A line with spaces.} (1.d4 d5 (1... Nf6)) e5 2.Qh5 Nc6 $2',
    '3.Bc4 Nf6 4.Qxf7# 1-0',
  ].join('\n'), rules);
  assert.equal(game.white, 'Rosa "Knight" Lee');
  assert.equal(game.moves.at(-1).san, 'Qxf7#');
  assert.equal(game.moves.length, 7);
  const output = writePgn(game);
  assert.match(output, /^\[Event .+\]\n\[Site .+\]\n\[Date .+\]\n\[Round /);
  assert.deepEqual(readPgn(output, rules).moves, game.moves);
  assert.equal(readPgn(output, rules).white, game.white);
});

test('PGN retains a black-to-move FEN, full-move numbers, and en passant', () => {
  const fen = '4k3/p7/8/1P6/8/8/8/4K3 b - - 0 19';
  const game = readPgn(`[SetUp "1"] [FEN "${fen}"] 19...a5 20.bxa6 *`, rules);
  assert.equal(game.moves[1].san, 'bxa6');
  assert.equal(gameFen(game.initial), fen);
  assert.match(writePgn(game), /19\.\.\. a5 20\. bxa6 \*/);
});

test('PGN validates ordinary and Chess960 castling with the game referee', () => {
  const standard = readPgn('[SetUp "1"] [FEN "r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1"] 1.0-0 O-O-O *', rules);
  assert.deepEqual(standard.moves.map(({ from, to }) => from + to), ['e1g1', 'e8c8']);
  const frc = readPgn('[Variant "Chess960"] [SetUp "1"] [FEN "1k6/8/8/8/8/8/8/RK1R4 w DA - 0 1"] 1.O-O *', rules);
  assert.equal(frc.moves[0].from + frc.moves[0].to, 'b1d1');
  assert.equal(readPgn(writePgn(frc), rules).moves[0].san, 'O-O');
});

test('PGN rejects impossible moves, invalid setups, and contradictory results', () => {
  assert.throws(() => readPgn('1.e5 *', rules), /Illegal PGN/);
  assert.throws(() => readPgn('[SetUp "1"] [FEN "8/8/8/8/8/8/8/8 w - - 0 1"] *', rules), /Invalid FEN/);
  assert.throws(() => readPgn('[Result "1-0"] 1.e4 0-1', rules), /result/);
});
