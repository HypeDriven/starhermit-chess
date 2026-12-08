// Portable study chapters, replayed and validated with the chess referee.
import { gameFromFen, gameFen, readPgn } from "./pgn.js";
import type { GameState, Move, rules as sharedRules } from "./rules.js";

type Rules = typeof sharedRules;

export interface StudyArrow { ply: number; from: number; to: number }
interface StudyMove { from: string; to: string; promo: string | null }
export interface StudyChapter {
  title: string;
  setup?: { fen: string; chess960: boolean };
  moves: StudyMove[];
  arrows: StudyArrow[];
}

const MAX_CHAPTER = 128 * 1024;
export const MAX_STUDY_MOVES = 300;
export const MAX_STUDY_ARROWS = 200;

export function initialStudyGame(chapter: StudyChapter, rules: Rules): GameState {
  return chapter.setup ? gameFromFen(chapter.setup.fen, rules, chapter.setup.chess960) : rules.newGameState();
}

export function studyPosition(chapter: StudyChapter, ply: number, rules: Rules): GameState {
  const game = initialStudyGame(chapter, rules);
  for (const move of chapter.moves.slice(0, ply)) {
    if (!rules.makeMove(game, move, 0).ok) throw new Error("Illegal study move");
  }
  return game;
}

export function studyFromPgn(title: string, source: string, rules: Rules): StudyChapter {
  const parsed = readPgn(source, rules);
  if (parsed.moves.length > MAX_STUDY_MOVES) throw new Error("Study line too long");
  return {
    title,
    ...(parsed.initial ? { setup: { fen: gameFen(parsed.initial), chess960: parsed.initial.variant === "chess960" } } : {}),
    moves: parsed.moves.map(m => ({ from: m.from, to: m.to, promo: m.promo ?? null })),
    arrows: [],
  };
}

export function appendStudyMove(chapter: StudyChapter, game: GameState, move: Move, rules: Rules): StudyChapter {
  if (chapter.moves.length >= MAX_STUDY_MOVES || game.moves.length !== chapter.moves.length) return chapter;
  const log = { from: rules.algebraic(move.from), to: rules.algebraic(move.to), promo: move.promo ?? null };
  if (!rules.makeMove(game, log, 0).ok) return chapter;
  return { ...chapter, moves: [...chapter.moves, log] };
}

export function toggleStudyArrow(chapter: StudyChapter, arrow: StudyArrow): StudyChapter {
  if (arrow.from === arrow.to || arrow.ply < 0 || arrow.ply > chapter.moves.length) return chapter;
  const existing = chapter.arrows.findIndex(a => a.ply === arrow.ply && a.from === arrow.from && a.to === arrow.to);
  if (existing >= 0) return { ...chapter, arrows: chapter.arrows.filter((_, index) => index !== existing) };
  if (chapter.arrows.length >= MAX_STUDY_ARROWS) return chapter;
  return { ...chapter, arrows: [...chapter.arrows, arrow] };
}

export function writeStudy(chapter: StudyChapter): string {
  return JSON.stringify({ type: "starhermit-chess-study", version: 1, chapter }, null, 2);
}

function studySquare(i: number): boolean { return Number.isInteger(i) && i >= 0 && i < 64; }

export function readStudy(source: string, rules: Rules): StudyChapter {
  if (source.length > MAX_CHAPTER) throw new Error("Study too large");
  const doc = JSON.parse(source) as { type?: string; version?: number; chapter?: StudyChapter } | null;
  const ch = doc?.chapter;
  if (doc?.type !== "starhermit-chess-study" || doc.version !== 1 || !ch
    || typeof ch.title !== "string" || !ch.title.trim() || ch.title.length > 80
    || !Array.isArray(ch.moves) || ch.moves.length > MAX_STUDY_MOVES
    || !Array.isArray(ch.arrows) || ch.arrows.length > MAX_STUDY_ARROWS) throw new Error("Invalid study");
  if (ch.setup && (typeof ch.setup.fen !== "string" || typeof ch.setup.chess960 !== "boolean")) throw new Error("Invalid study setup");
  if (ch.moves.some(m => !m || typeof m.from !== "string" || typeof m.to !== "string"
    || (m.promo !== null && !["q", "r", "b", "n"].includes(m.promo)))) throw new Error("Invalid study move");
  if (ch.arrows.some(a => !a || !Number.isInteger(a.ply) || a.ply < 0 || a.ply > ch.moves.length
    || !studySquare(a.from) || !studySquare(a.to) || a.from === a.to)) throw new Error("Invalid study arrow");
  studyPosition(ch, ch.moves.length, rules);
  return {
    title: ch.title.trim(), moves: ch.moves, arrows: ch.arrows,
    ...(ch.setup ? { setup: ch.setup } : {}),
  };
}
