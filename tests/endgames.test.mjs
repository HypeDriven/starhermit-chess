import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { gameFromFen } from "../native/pgn.ts";
import { applyEndgameMove, endgameReply, outcomeAfterMove, probeEndgame } from "../native/endgame-tablebase.ts";

const read = (path) => readFileSync(new URL(path, import.meta.url));
new Function(read("../server.js").toString())();
const rules = globalThis.chessRules;
const table = read("../assets/chess-endgames.bin");
const position = fen => gameFromFen(fen, rules);
const underpromotion = "8/k1P5/2K5/8/8/8/8/8 w - - 0 1";
const defense = "8/4k3/8/3K4/4P3/8/8/8 b - - 0 1";
const moveId = move => rules.algebraic(move.from) + rules.algebraic(move.to) + (move.promo ?? "");

function after(game, move) {
  const next = structuredClone(game);
  const played = applyEndgameMove(rules, next, move);
  assert.equal(played.ok, true);
  return { played, next, exact: outcomeAfterMove(table, played, next) };
}

test("the underpromotion drill distinguishes rook win, queen stalemate, and dead material", () => {
  const start = position(underpromotion);
  assert.equal(probeEndgame(table, start).outcome, 1);
  const options = rules.legalMovesFrom(start, rules.parseSquare("c7"));
  for (const move of options) {
    const { played, exact } = after(start, move);
    assert.equal(exact.outcome, move.promo === "r" ? -1 : 0);
    if (move.promo === "q") assert.equal(played.gameOver.reason, "stalemate");
  }
});

test("the defender can hold the pawn, but a legal king move can give the win away", () => {
  const start = position(defense);
  assert.equal(probeEndgame(table, start).outcome, 0);
  const choices = rules.allLegalMoves(start).map((move) => [moveId(move), after(start, move).exact.outcome]);
  assert.deepEqual(choices.filter(([, value]) => value === 0), [["e7d7", 0]]);
  assert.equal(choices.find(([move]) => move === "e7e8")[1], 1);
  const optimal = endgameReply(rules, table, start);
  assert.equal(after(start, optimal).exact.outcome, 0);
});

test("zeroing moves reset the fifty-move clock and color symmetry preserves exact values", () => {
  const rook = position("8/8/8/4k3/8/8/6K1/R7 w - - 99 1");
  assert.equal(probeEndgame(table, rook).outcome, 0);
  const pawn = position(underpromotion);
  pawn.halfmoveClock = 99;
  assert.equal(probeEndgame(table, pawn).outcome, 1);
  assert.equal(probeEndgame(table, pawn).zero, 1);
  assert.deepEqual(probeEndgame(table, position("8/8/8/8/8/2k5/K1p5/8 b - - 0 1")),
    probeEndgame(table, position(underpromotion)));
  const mate = position("k7/1Q6/2K5/8/8/8/8/8 b - - 100 1");
  assert.deepEqual(probeEndgame(table, mate), { outcome: -1, mate: 0, zero: 0 });
});

test("the table's values and mate distances satisfy minimax with the shipping chess rules", () => {
  let state = 0x3dc54a9b;
  const random = (max) => {
    state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
    return (state >>> 0) % max;
  };
  let checked = 0;
  let drawn = 0;
  for (let i = 0; i < 1800; i++) {
    const [a, b, p] = [random(64), random(64), random(64)];
    const material = "QRP"[random(3)];
    if (a === b || p === a || p === b || (material === "P" && (p < 8 || p >= 56))) continue;
    const board = Array(64).fill(".");
    board[a] = "K"; board[b] = "k"; board[p] = material;
    const turn = random(2) ? "white" : "black";
    if (rules.inCheck(board.join(""), turn === "white" ? "black" : "white")) continue;
    const game = {
      ...rules.newGameState(), board: board.join(""), turn,
      castling: { K: false, Q: false, k: false, q: false }, positionCounts: {},
    };
    const exact = probeEndgame(table, game);
    assert.ok(exact, game.board);
    const results = rules.allLegalMoves(game).map((move) => after(game, move).exact);
    if (results.length) {
      const best = Math.max(...results.map((result) => 0 - result.outcome));
      assert.equal(exact.outcome, best, game.board);
      if (best) {
        const distances = results.filter((result) => 0 - result.outcome === best).map((result) => result.mate);
        assert.equal(exact.mate, 1 + (best > 0 ? Math.min(...distances) : Math.max(...distances)), game.board);
      }
    } else {
      assert.equal(exact.outcome, rules.inCheck(game.board, game.turn) ? -1 : 0);
    }
    checked += 1;
    if (!exact.outcome) drawn += 1;
  }
  assert.ok(checked > 900);
  assert.ok(drawn > 100);
});
