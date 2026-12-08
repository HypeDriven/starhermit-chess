import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  nextRated, normalizeProgress, puzzlePosition, PuzzleRun, recordPuzzle,
} from "../native/puzzle-run.ts";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
new Function(read("../server.js"))();
const rules = globalThis.chessRules;
const puzzles = JSON.parse(read("../assets/chess-puzzles.json"));
const progress = () => normalizeProgress(null, puzzles);

function request(uci) {
  return { from: uci.slice(0, 2), to: uci.slice(2, 4), promo: uci[4] ?? null };
}
function moveId(move) {
  return `${rules.algebraic(move.from)}${rules.algebraic(move.to)}${move.promo ?? ""}`;
}
function outcomes(game) {
  return rules.allLegalMoves(game).map((move) => {
    const next = structuredClone(game);
    const id = moveId(move);
    return { id, next, result: rules.makeMove(next, request(id), 0) };
  });
}

test("each catalogue position has one shortest forcing first move and accepts every winning reply", () => {
  assert.ok(puzzles.length >= 35);
  assert.equal(new Set(puzzles.map((puzzle) => puzzle.id)).size, puzzles.length);
  assert.equal(new Set(puzzles.map((puzzle) => puzzle.fen)).size, puzzles.length);
  assert.ok(puzzles.some((puzzle) => puzzle.mate === 2));
  assert.ok(puzzles.some((puzzle) => puzzle.fen.includes(" b ")));
  assert.ok(puzzles.some((puzzle) => puzzle.lines[0][0].endsWith("n")));
  for (const puzzle of puzzles) {
    const game = puzzlePosition(puzzle, rules.newGameState());
    assert.equal(game.board.length, 64, puzzle.id);
    assert.equal(rules.inCheck(game.board, game.turn === "white" ? "black" : "white"), false, puzzle.id);
    const candidates = outcomes(game);
    const mateInOne = (moves) => moves.filter((move) => move.result.gameOver?.reason === "checkmate");
    if (puzzle.mate === 1) {
      assert.deepEqual(mateInOne(candidates).map((move) => [move.id]), puzzle.lines, puzzle.id);
      assert.equal(puzzle.lines.length, 1, puzzle.id);
      continue;
    }
    assert.equal(mateInOne(candidates).length, 0, puzzle.id);
    const forcingLines = [];
    for (const first of candidates) {
      if (first.result.gameOver) continue;
      const defenses = outcomes(first.next).map((reply) => {
        const mates = reply.result.gameOver ? [] : mateInOne(outcomes(reply.next));
        return mates.map((mate) => [first.id, reply.id, mate.id]);
      });
      if (defenses.length && defenses.every((lines) => lines.length)) forcingLines.push(...defenses.flat());
    }
    assert.deepEqual(forcingLines.sort(), puzzle.lines.slice().sort(), puzzle.id);
    assert.equal(new Set(forcingLines.map((line) => line[0])).size, 1, puzzle.id);
  }
});

test("rated puzzles update only the first attempt and choose an unseen challenge near the new rating", () => {
  const result = progress();
  const first = nextRated(puzzles, result);
  assert.equal(first.id, "back-rank");
  assert.equal(recordPuzzle(result, first, true), 16);
  assert.equal(result.rating, 1216);
  assert.equal(recordPuzzle(result, first, false), 0);
  const next = nextRated(puzzles, result);
  assert.notEqual(next.id, first.id);
  assert.ok(recordPuzzle(result, next, false) < 0);
  assert.deepEqual(normalizeProgress(structuredClone(result), puzzles), result);
});

test("rush and streak enforce distinct miss limits", () => {
  const rush = new PuzzleRun("rush", puzzles, 10);
  assert.equal(rush.remaining(10), 180);
  rush.score(false, 11);
  rush.score(false, 12);
  assert.equal(rush.done(12), false);
  rush.score(false, 13);
  assert.equal(rush.done(13), true);
  const streak = new PuzzleRun("streak", puzzles, 10);
  assert.equal(streak.remaining(1_000), null);
  streak.score(true, 1_005);
  streak.score(false, 1_010);
  assert.equal(streak.done(1_010), true);
  assert.deepEqual(streak.splits, [995]);
});

test("storm adjusts the clock and ignores moves after it expires", () => {
  const storm = new PuzzleRun("storm", puzzles, 0);
  for (let i = 1; i <= 5; i++) storm.score(true, i);
  assert.equal(storm.remaining(5), 178);
  storm.score(false, 10);
  assert.equal(storm.remaining(10), 168);
  assert.equal(storm.done(178), true);
  storm.score(true, 178);
  assert.equal(storm.splits.length, 5);
});

test("racer retains the fastest splits at the highest solved count", () => {
  const result = progress();
  const racer = new PuzzleRun("racer", puzzles, 5);
  assert.equal(racer.remaining(5), 90);
  racer.score(true, 12);
  racer.score(true, 17);
  assert.equal(racer.record(result), true);
  const faster = new PuzzleRun("racer", puzzles, 20);
  faster.score(true, 23);
  assert.equal(faster.record(result), false);
  faster.score(true, 24);
  assert.equal(faster.record(result), true);
  assert.deepEqual(result.records.racer, { solved: 2, splits: [3, 4] });
});
