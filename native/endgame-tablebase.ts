import type { GameState, Move, MoveResult, rules as sharedRules } from "./rules.js";

type Rules = typeof sharedRules;
export type EndgameOutcome = -1 | 0 | 1;
export interface EndgameEvaluation {
  outcome: EndgameOutcome;
  mate: number;
  zero: number;
}

const FILE_SIZE = 3 * 64 * 64 * 32 * 2 * 2;
const byMaterial = "qrp";
const draw: EndgameEvaluation = { outcome: 0, mate: 0, zero: 0 };

/**
 * Exact per-side-to-move win, draw or loss with a fresh history for KQK,
 * KRK and KPK. The kings-only and single-minor endings are dead positions.
 * Distance to mate and to the next pawn move, capture or mate are in plies.
 */
export function probeEndgame(table: Uint8Array, game: GameState): EndgameEvaluation | undefined {
  if (table.length !== FILE_SIZE || game.board.length !== 64 || Object.values(game.castling).some(Boolean)) return;
  const white = game.board.indexOf("K"), black = game.board.indexOf("k");
  if (white < 0 || black < 0) return;
  const units = Array.from(game.board.matchAll(/[^.Kk]/g));
  if (units.length > 1) return;
  if (units.length === 0) return draw;
  const unit = units[0]!;
  const lower = unit[0].toLowerCase();
  if (lower === "b" || lower === "n") return draw;
  const material = byMaterial.indexOf(lower);
  if (material < 0) return;
  const strongWhite = unit[0] !== lower;
  const rank = strongWhite ? 0 : 56;
  const mirror = unit.index % 8 >= 4 ? 7 : 0;
  const strong = (strongWhite ? white : black) ^ rank ^ mirror;
  const weak = (strongWhite ? black : white) ^ rank ^ mirror;
  const piece = unit.index ^ rank ^ mirror;
  const side = (game.turn === "white") === strongWhite ? 0 : 1;
  const square = (piece >> 3) * 4 + piece % 8;
  const offset = ((((material * 64 + strong) * 64 + weak) * 32 + square) * 2 + side) * 2;
  const encoded = table[offset]!;
  const zero = table[offset + 1]!;
  if (encoded === 128) return;
  if (encoded === 0 || zero > 100 - game.halfmoveClock) return draw;
  const mate = encoded > 127 ? encoded - 256 : encoded;
  return { outcome: mate > 0 ? 1 : -1, mate: Math.abs(mate) - 1, zero };
}

export function applyEndgameMove(rules: Rules, game: GameState, move: Move): MoveResult {
  return rules.makeMove(game, { from: rules.algebraic(move.from), to: rules.algebraic(move.to), promo: move.promo ?? null }, 0);
}

export function outcomeAfterMove(table: Uint8Array, moved: MoveResult, game: GameState): EndgameEvaluation | undefined {
  if (!moved.ok) return;
  if (moved.gameOver) return moved.gameOver.kind === "draw" ? draw : {
    outcome: moved.gameOver.kind === game.turn ? 1 : -1, mate: 0, zero: 0,
  };
  return probeEndgame(table, game);
}

/** The trainer makes an optimal reply, preferring to win sooner or defend longer. */
export function endgameReply(rules: Rules, table: Uint8Array, game: GameState): Move | undefined {
  let best: Move | undefined;
  let bestScore = -Infinity;
  for (const move of rules.allLegalMoves(game)) {
    const next = { ...game, moves: [], castling: { ...game.castling }, positionCounts: { ...game.positionCounts } };
    const played = applyEndgameMove(rules, next, move);
    const result = outcomeAfterMove(table, played, next);
    if (!result) continue;
    const decisive = -result.outcome;
    const distance = result.mate > 100 - next.halfmoveClock ? result.zero : result.mate;
    const drawNow = decisive === 0 && played.gameOver ? 1 : 0;
    const score = decisive * (1000 - distance) + drawNow;
    if (score > bestScore) { bestScore = score; best = move; }
  }
  return best;
}
