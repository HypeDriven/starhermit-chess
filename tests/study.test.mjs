import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';

const hook = registerHooks({
  resolve(specifier, context, resolve) {
    return resolve(specifier === './pgn.js' && context.parentURL.endsWith('/study-model.ts') ? './pgn.ts' : specifier, context);
  },
});
const { appendStudyMove, readStudy, studyFromPgn, studyPosition, toggleStudyArrow, writeStudy } = await import('../native/study-model.ts');
hook.deregister();

new Function(await readFile(new URL('../server.js', import.meta.url), 'utf8'))();
const rules = globalThis.chessRules;

test('a portable study preserves an imported position, a legal line, and arrows at individual plies', () => {
  const setup = '[SetUp "1"] [FEN "4k3/p7/8/1P6/8/8/8/4K3 b - - 0 19"]';
  let chapter = studyFromPgn('En passant', setup + ' 19...a5 *', rules);
  const game = studyPosition(chapter, 1, rules);
  const move = rules.legalMovesFrom(game, rules.parseSquare('b5')).find(m => m.isEp);
  chapter = appendStudyMove(chapter, game, move, rules);
  const arrow = { ply: 1, from: rules.parseSquare('b5'), to: rules.parseSquare('a6') };
  chapter = toggleStudyArrow(chapter, arrow);
  const imported = readStudy(writeStudy(chapter), rules);
  assert.deepEqual(chapter, imported);
  assert.equal(studyPosition(imported, 0, rules).turn, 'black');
  assert.equal(studyPosition(imported, 2, rules).board[rules.parseSquare('a6')], 'P');
  assert.deepEqual(toggleStudyArrow(imported, arrow).arrows, []);
});

test('a study reader rejects illegal lines and arrows beyond the line', () => {
  const study = { title: 'Invalid', moves: [{ from: 'e2', to: 'e5', promo: null }], arrows: [] };
  assert.throws(() => readStudy(writeStudy(study), rules), /Illegal study move/);
  study.moves = [];
  study.arrows = [{ ply: 1, from: 0, to: 8 }];
  assert.throws(() => readStudy(writeStudy(study), rules), /Invalid study arrow/);
});
