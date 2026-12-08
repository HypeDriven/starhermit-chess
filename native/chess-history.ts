// Local practice results and online archive share the same compact record.
import type { JsonValue } from "starhermit:engine";
import { player, replays } from "starhermit:platform";
import { storage } from "starhermit:storage";
import { archivedFinishedGames, compactMoves, finishedEventBoard, type EventHistoryBoard, type FinishedGame, type GameOutcome } from "./game-statistics.js";
import type { Color, LoggedMove } from "./rules.js";

function storageKey(): string { return "chess-history.v1." + (player()?.userId ?? "guest"); }

export function localHistory(): FinishedGame[] {
  try {
    const data = storage.getJson(storageKey());
    return Array.isArray(data) ? data as unknown as FinishedGame[] : [];
  } catch { return []; }
}

function rememberGame(game: FinishedGame): void {
  const history = localHistory();
  if (history.some(item => item.id === game.id)) return;
  const entry = { ...game, moves: compactMoves(game.moves) };
  try { storage.setJson(storageKey(), [entry, ...history].slice(0, 160) as unknown as JsonValue); }
  catch { /* existing games remain available if storage is full */ }
}

export function rememberPractice(moves: readonly LoggedMove[], result: GameOutcome, side: Color, finishedAt?: number, start960?: number): void {
  const first = moves[0];
  const last = moves.at(-1);
  const id = `practice:${finishedAt ?? last?.at ?? 0}:${first?.at ?? 0}:${moves.length}:${side}:${result}:${start960 ?? ""}`;
  rememberGame({ id, moves, result, side, control: start960 === undefined ? "practice" : "practice960",
    ...(start960 === undefined ? {} : { start960 }) });
}

export function rememberOnline(session: string, user: string, moves: readonly LoggedMove[], result: GameOutcome, side: Color,
  control: string, start960?: number): void {
  if (player()?.userId === user) rememberGame({ id: "online:" + session, moves, result, side, control,
    ...(start960 === undefined ? {} : { start960 }) });
}

export function rememberEventBoard(session: string, user: string, board: EventHistoryBoard): void {
  for (const game of finishedEventBoard(user, session, board)) rememberGame(game);
}

export async function archivedHistory(onBatch: (games: FinishedGame[]) => void): Promise<void> {
  const owner = player()?.userId;
  if (!owner) return;
  const archive = await replays.list({ limit: 50 });
  for (let offset = 0; offset < archive.length; offset += 5) {
    const batch = archive.slice(offset, offset + 5);
    const results = await Promise.allSettled(batch.map(item => replays.get(item.sessionId)));
    const games: FinishedGame[] = [];
    for (const [i, result] of results.entries()) {
      games.push(...archivedFinishedGames(owner, batch[i]!, result.status === "fulfilled" ? result.value : null));
    }
    onBatch(games);
  }
}
