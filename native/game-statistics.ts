// Position matching and aggregation for finished games. Consumers supply the
// shared referee so the same code works in the game and in Node verification.
import type { Color, GameState, LoggedMove, rules as sharedRules } from "./rules.js";

type Rules = typeof sharedRules;
export type GameOutcome = Color | "draw";
export type OutcomeCounts = Record<GameOutcome, number>;
export interface FinishedGame {
  id: string;
  moves: readonly LoggedMove[];
  result: GameOutcome;
  control: string;
  side?: Color;
  start960?: number;
}

export interface Continuation extends OutcomeCounts {
  from: string;
  to: string;
  promo: string | null;
  san: string;
}

export type OpeningIndex = Map<string, Map<string, Continuation>>;
export const OPENING_PLIES = 32;

export function count(c: OutcomeCounts): number { return c.white + c.draw + c.black; }

export function gameOutcome(kind?: string): GameOutcome | null {
  return kind === "white" || kind === "black" || kind === "draw" ? kind : null;
}

export function compactMoves(moves: readonly LoggedMove[]): LoggedMove[] {
  return moves.slice(0, OPENING_PLIES).map(({ from, to, promo, san }) => ({ from, to, promo: promo ?? null, san }));
}

export interface EventHistoryBoard {
  id: number;
  white: string;
  black: string;
  control: string;
  result: { kind?: string } | null;
  moves: readonly LoggedMove[];
}

export function finishedEventBoard(owner: string, session: string, board: EventHistoryBoard): FinishedGame[] {
  const result = gameOutcome(board.result?.kind);
  const side = board.white === owner ? "white" : board.black === owner ? "black" : null;
  return side && result ? [{ id: `event:${session}:${board.id}`, moves: compactMoves(board.moves), side, result, control: board.control }] : [];
}

/** Read the referee's persisted colors and clocks, including individual tournament boards. */
export function archivedFinishedGames(owner: string, replay: { sessionId: string; result: unknown },
  detail: { state: unknown; result: unknown } | null): FinishedGame[] {
  type Result = { kind?: string; white?: string; black?: string; control?: string };
  type ArchiveBoard = Omit<EventHistoryBoard, "moves"> & { game: { moves: LoggedMove[] } };
  const info = detail?.state as {
    white?: string; black?: string; control?: string; result?: Result; game?: { moves?: LoggedMove[]; start960?: number };
    boards?: ArchiveBoard[];
  } | null | undefined;
  if (Array.isArray(info?.boards)) return info.boards.flatMap(board => finishedEventBoard(owner, replay.sessionId, { ...board, moves: board.game.moves }));
  const summary = replay.result as Result | null;
  const outcome = detail?.result as Result | null | undefined;
  const result = gameOutcome(outcome?.kind ?? summary?.kind ?? info?.result?.kind);
  const white = info?.white ?? outcome?.white ?? summary?.white;
  const black = info?.black ?? outcome?.black ?? summary?.black;
  const side = white === owner ? "white" : black === owner ? "black" : null;
  if (!side || !result) return [];
  const rawStart = info?.game?.start960;
  const start960 = typeof rawStart === "number" && Number.isInteger(rawStart) && rawStart >= 0 && rawStart < 960 ? rawStart : undefined;
  return [{
    id: "online:" + replay.sessionId, moves: compactMoves(info?.game?.moves ?? []), side, result,
    control: info?.control ?? outcome?.control ?? summary?.control ?? (start960 === undefined ? "default" : "chess960"),
    ...(start960 === undefined ? {} : { start960 }),
  }];
}

/** Board and legal rights, with phantom en passant targets removed. */
export function openingKey(g: GameState, rules: Rules): string {
  const key = rules.positionKey(g);
  if (g.epSquare < 0) return key;
  const side = g.turn === "white" ? -8 : 8;
  const target = g.epSquare;
  const froms = [target + side - 1, target + side + 1];
  if (froms.some(from => from >= 0 && from < 64 && Math.abs(from % 8 - target % 8) === 1
    && rules.legalMovesFrom(g, from).some(move => move.isEp))) return key;
  return key.slice(0, key.lastIndexOf("|") + 1) + "-1";
}

function walk(game: FinishedGame, rules: Rules, visit: (key: string, move: LoggedMove) => void): string | null {
  const g = rules.newGameState(game.start960);
  const positions: { key: string; move: LoggedMove }[] = [];
  for (const logged of game.moves.slice(0, OPENING_PLIES)) {
    const key = openingKey(g, rules);
    const result = rules.makeMove(g, { from: logged.from, to: logged.to, promo: logged.promo ?? null }, 0);
    if (!result.ok) return null;
    positions.push({ key, move: { ...logged, san: result.san ?? logged.san } });
  }
  for (const { key, move } of positions) visit(key, move);
  return openingKey(g, rules);
}

/** One game counts once for each continuation it used from a position. */
export function addOpeningGame(index: OpeningIndex, game: FinishedGame, rules: Rules): void {
  const seen = new Map<string, Set<string>>();
  walk(game, rules, (key, move) => {
    const id = move.from + move.to + (move.promo ?? "");
    const played = seen.get(key) ?? new Set<string>();
    if (played.has(id)) return;
    played.add(id);
    seen.set(key, played);
    const branches = index.get(key) ?? new Map<string, Continuation>();
    const { from, to, san } = move;
    const data = branches.get(id) ?? { from, to, san, promo: move.promo ?? null, white: 0, black: 0, draw: 0 };
    data[game.result]++;
    branches.set(id, data);
    index.set(key, branches);
  });
}

export function openingRows(index: OpeningIndex, key: string): Continuation[] {
  const moves = index.get(key);
  return moves ? Array.from(moves.values()).sort((a, b) => count(b) - count(a) || a.san.localeCompare(b.san)) : [];
}

// The broad families are identified by positions, so common move-order
// transpositions share a name. Exact names are optional for personal results.
const openingLines: readonly [string, readonly string[]][] = [
  ["King's Pawn Game", ["e2e4"]], ["Queen's Pawn Game", ["d2d4"]],
  ["English Opening", ["c2c4"]], ["Réti Opening", ["g1f3"]],
  ["Sicilian Defense", ["e2e4", "c7c5"]], ["French Defense", ["e2e4", "e7e6"]],
  ["Caro-Kann Defense", ["e2e4", "c7c6"]], ["Scandinavian Defense", ["e2e4", "d7d5"]],
  ["Alekhine Defense", ["e2e4", "g8f6"]], ["Dutch Defense", ["d2d4", "f7f5"]],
  ["King's Gambit", ["e2e4", "e7e5", "f2f4"]], ["Scotch Game", ["e2e4", "e7e5", "g1f3", "b8c6", "d2d4"]],
  ["Italian Game", ["e2e4", "e7e5", "g1f3", "b8c6", "f1c4"]],
  ["Ruy Lopez", ["e2e4", "e7e5", "g1f3", "b8c6", "f1b5"]],
  ["Petrov Defense", ["e2e4", "e7e5", "g1f3", "g8f6"]],
  ["Philidor Defense", ["e2e4", "e7e5", "g1f3", "d7d6"]],
  ["Queen's Gambit", ["d2d4", "d7d5", "c2c4"]],
  ["Queen's Gambit Accepted", ["d2d4", "d7d5", "c2c4", "d5c4"]],
  ["Queen's Gambit Declined", ["d2d4", "d7d5", "c2c4", "e7e6"]],
  ["Slav Defense", ["d2d4", "d7d5", "c2c4", "c7c6"]],
  ["Queen's Gambit Declined", ["d2d4", "g8f6", "c2c4", "e7e6", "b1c3", "d7d5"]],
  ["Grünfeld Defense", ["d2d4", "g8f6", "c2c4", "g7g6", "b1c3", "d7d5"]],
  ["King's Indian Defense", ["d2d4", "g8f6", "c2c4", "g7g6", "b1c3", "f8g7"]],
  ["Nimzo-Indian Defense", ["d2d4", "g8f6", "c2c4", "e7e6", "b1c3", "f8b4"]],
  ["London System", ["d2d4", "d7d5", "c1f4", "g8f6", "g1f3"]],
];

export function openingNames(rules: Rules): Map<string, string> {
  const names = new Map<string, string>();
  for (const [name, line] of openingLines) {
    const moves = line.map(sq => ({ from: sq.slice(0, 2), to: sq.slice(2), san: "" }));
    const key = walk({ id: name, moves, control: "", result: "draw" }, rules, () => {});
    if (key !== null) names.set(key, name);
  }
  return names;
}

export function gameOpening(game: FinishedGame, names: ReadonlyMap<string, string>, rules: Rules): string {
  if (game.start960 !== undefined) return "Chess960";
  let name = "";
  const key = walk(game, rules, position => { name = names.get(position) ?? name; });
  return key === null ? "" : names.get(key) ?? name;
}

export interface PersonalCounts { won: number; drawn: number; lost: number }
export interface Insights {
  results: PersonalCounts;
  openings: Map<string, PersonalCounts>;
  colors: Map<Color, PersonalCounts>;
  controls: Map<string, PersonalCounts>;
}

function tally<Key>(map: Map<Key, PersonalCounts>, key: Key, outcome: keyof PersonalCounts): void {
  const row = map.get(key) ?? { won: 0, drawn: 0, lost: 0 };
  row[outcome]++;
  map.set(key, row);
}

export function gameInsights(games: readonly FinishedGame[], filter: { side?: Color; control?: string },
  names: ReadonlyMap<string, string>, rules: Rules): Insights {
  const stats: Insights = { results: { won: 0, drawn: 0, lost: 0 }, openings: new Map(), colors: new Map(), controls: new Map() };
  const used = new Set<string>();
  for (const game of games) {
    if (!game.side || used.has(game.id) || (filter.side && filter.side !== game.side)
      || (filter.control && filter.control !== game.control)) continue;
    const outcome = game.result === "draw" ? "drawn" : game.result === game.side ? "won" : "lost";
    used.add(game.id);
    stats.results[outcome]++;
    tally(stats.openings, gameOpening(game, names, rules), outcome);
    tally(stats.colors, game.side, outcome);
    tally(stats.controls, game.control, outcome);
  }
  return stats;
}
