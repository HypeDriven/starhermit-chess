// The chess rules for the native client: server.js itself, evaluated in the
// game's realm so legal-move highlights and replay stepping use the very code
// the platform referees with (its Node static-server tail is guarded off here).
import { loadClassic } from "starhermit:script";
import type { TimeControl } from "./time-controls.js";

export type Color = "white" | "black";

/** A legal move as `legalMovesFrom` gives it (square indices, a1 = 0). */
export interface Move {
  readonly from: number;
  readonly to: number;
  readonly promo?: string;
  readonly isEp?: boolean;
  readonly isCastle?: "K" | "Q";
  readonly castleKingTo?: number;
}

/** A move in a game's log (server.js `makeMove`). */
export interface LoggedMove {
  readonly from: string;
  readonly to: string;
  readonly promo?: string | null;
  readonly san: string;
  readonly at?: number;
}

/** server.js `newGameState()`; only the fields the client reads are typed. */
export interface GameState {
  board: string;
  turn: Color;
  moves: LoggedMove[];
  status: "active" | "finished";
  variant?: "chess960";
  start960?: number;
  castling: Record<"K" | "Q" | "k" | "q", boolean>;
  castlingRooks?: Record<"K" | "Q" | "k" | "q", number>;
  epSquare: number;
  halfmoveClock: number;
  fullmove: number;
  positionCounts: Record<string, number>;
}

export interface MoveResult {
  readonly ok: boolean;
  readonly error?: string;
  readonly san?: string;
  readonly gameOver?: { kind: string; reason: string };
}

interface ChessRules {
  readonly timeControls: Readonly<Record<string, TimeControl>>;
  newGameState(start960?: number): GameState;
  legalMovesFrom(g: GameState, from: number): Move[];
  allLegalMoves(g: GameState): Move[];
  makeMove(g: GameState, req: { from: string; to: string; promo?: string | null }, now: number): MoveResult;
  sanFor(g: GameState, move: Move, gaveCheck: boolean, wasMate: boolean): string;
  analysePosition(g: GameState, played: LoggedMove | null, depth: number, nodes: number): {
    best: Move; score: number; playedScore: number | null; playedReply: string | null; depth: number;
  } | null;
  styledPracticeMove(g: GameState, bot: string): Move | null;
  positionKey(g: GameState): string;
  inCheck(board: string, color: Color): boolean;
  pieceColor(p: string): Color | null;
  parseSquare(s: string): number;
  algebraic(i: number): string;
}

loadClassic("server.js");
export const rules = (globalThis as unknown as { chessRules: ChessRules }).chessRules;

/** The king's square of `color` when it is in check, else -1. */
export function checkSquare(g: GameState): number {
  if (!rules.inCheck(g.board, g.turn)) return -1;
  return g.board.indexOf(g.turn === "white" ? "K" : "k");
}

/** One position of a game being stepped through. */
export interface Position {
  readonly board: string;
  readonly turn: Color;
  readonly check: number;
  readonly last: { from: number; to: number } | null;
}

/** A castling log can point at the rook. Highlight whichever piece moved. */
export function moveSquares(move: LoggedMove): { from: number; to: number } {
  const from = rules.parseSquare(move.from);
  const loggedTo = rules.parseSquare(move.to);
  if (!move.san.startsWith("O-O")) return { from, to: loggedTo };
  const queenside = move.san.startsWith("O-O-O");
  const rank = from - from % 8;
  const kingTo = rank + (queenside ? 2 : 6);
  if (from === kingTo) return { from: loggedTo, to: rank + (queenside ? 3 : 5) };
  return { from, to: kingTo };
}

/** Rebuilds a game from its move log: the final state (castling and en-passant
 * rights included, which a bare board cannot carry) and every position on the way. */
export function replayMoves(moves: readonly LoggedMove[], start960?: number, initial?: GameState): { game: GameState; positions: Position[] } {
  const g = initial ? {
    ...initial, castling: { ...initial.castling }, positionCounts: { ...initial.positionCounts }, moves: [],
  } : rules.newGameState(start960);
  const positions: Position[] = [{ board: g.board, turn: g.turn, check: checkSquare(g), last: null }];
  for (const m of moves) {
    const res = rules.makeMove(g, { from: m.from, to: m.to, promo: m.promo ?? null }, m.at ?? 0);
    if (!res.ok) break;
    positions.push({
      board: g.board,
      turn: g.turn,
      check: checkSquare(g),
      last: moveSquares(m),
    });
  }
  return { game: g, positions };
}
