import type { GameState } from "./rules.js";

export interface Puzzle {
  readonly id: string;
  readonly rating: number;
  readonly mate: number;
  readonly fen: string;
  readonly lines: readonly (readonly string[])[];
}

export type RunMode = "rush" | "storm" | "streak" | "racer";
export const RUNS = {
  rush: { seconds: 180, misses: 3, penalty: 0, bonusEvery: 0, bonus: 0 },
  storm: { seconds: 180, misses: 0, penalty: 5, bonusEvery: 5, bonus: 3 },
  streak: { seconds: 0, misses: 1, penalty: 0, bonusEvery: 0, bonus: 0 },
  racer: { seconds: 90, misses: 0, penalty: 0, bonusEvery: 0, bonus: 0 },
} as const;
export const RUN_MODES: readonly RunMode[] = ["rush", "storm", "streak", "racer"];

export interface RunRecord { solved: number; splits: number[] }
export interface PuzzleProgress {
  rating: number;
  results: Record<string, boolean>;
  records: Partial<Record<RunMode, RunRecord>>;
}

export function normalizeProgress(value: unknown, puzzles: readonly Puzzle[]): PuzzleProgress {
  const source = (value && typeof value === "object" ? value : {}) as Partial<PuzzleProgress>;
  const progress: PuzzleProgress = {
    rating: typeof source.rating === "number" && Number.isFinite(source.rating) ? Math.max(100, Math.min(3000, Math.round(source.rating))) : 1200,
    results: {},
    records: {},
  };
  for (const puzzle of puzzles) {
    const result = source.results?.[puzzle.id];
    if (typeof result === "boolean") progress.results[puzzle.id] = result;
  }
  for (const mode of RUN_MODES) {
    const record = source.records?.[mode];
    if (!record || !Number.isSafeInteger(record.solved) || record.solved < 1 || record.solved > puzzles.length ||
      !Array.isArray(record.splits) || record.splits.length !== record.solved ||
      !record.splits.every((split, i) => Number.isFinite(split) && split >= (record.splits[i - 1] ?? 0))) continue;
    progress.records[mode] = record;
  }
  return progress;
}

/** FEN positions in the authored catalogue start without castling or en-passant rights. */
export function puzzlePosition(puzzle: Puzzle, initial: GameState): GameState {
  const [placement, color] = puzzle.fen.split(" ");
  const board = placement!.split("/").reverse().join("").replace(/[1-8]/g, (n) => ".".repeat(Number(n)));
  const turn = color === "b" ? "black" : "white";
  return Object.assign(initial, {
    board, turn, castling: { K: false, Q: false, k: false, q: false },
    positionCounts: { [`${board}|${turn}||-1`]: 1 },
  });
}

export function nextRated(puzzles: readonly Puzzle[], progress: PuzzleProgress): Puzzle | undefined {
  return puzzles.filter((puzzle) => progress.results[puzzle.id] === undefined)
    .sort((a, b) => Math.abs(a.rating - progress.rating) - Math.abs(b.rating - progress.rating))[0];
}

/** Only a puzzle's first rated attempt changes the device rating. */
export function recordPuzzle(progress: PuzzleProgress, puzzle: Puzzle, solved: boolean): number {
  if (progress.results[puzzle.id] !== undefined) return 0;
  const expected = 1 / (1 + Math.pow(10, (puzzle.rating - progress.rating) / 400));
  const before = progress.rating;
  progress.rating = Math.max(100, Math.min(3000, before + Math.round(32 * (Number(solved) - expected))));
  progress.results[puzzle.id] = solved;
  return progress.rating - before;
}

export class PuzzleRun {
  private deadline: number | null;
  private readonly started: number;
  readonly mode: RunMode;
  readonly queue: readonly Puzzle[];
  readonly splits: number[] = [];
  misses = 0;
  index = 0;

  constructor(mode: RunMode, queue: readonly Puzzle[], now: number) {
    this.mode = mode;
    this.queue = queue;
    this.started = now;
    const seconds = RUNS[mode].seconds;
    this.deadline = seconds ? now + seconds : null;
  }

  remaining(now: number): number | null {
    return this.deadline === null ? null : Math.max(0, this.deadline - now);
  }

  done(now: number): boolean {
    const limit = RUNS[this.mode].misses;
    return this.index >= this.queue.length || this.remaining(now) === 0 || (limit > 0 && this.misses >= limit);
  }

  score(solved: boolean, now: number): void {
    if (this.done(now)) return;
    const config = RUNS[this.mode];
    if (solved) {
      this.splits.push(now - this.started);
      if (this.deadline !== null && config.bonusEvery && this.splits.length % config.bonusEvery === 0) this.deadline += config.bonus;
    } else {
      this.misses += 1;
      if (this.deadline !== null) this.deadline -= config.penalty;
    }
    this.index += 1;
  }

  record(progress: PuzzleProgress): boolean {
    if (!this.splits.length) return false;
    const previous = progress.records[this.mode];
    const solved = this.splits.length;
    if (previous && (previous.solved > solved ||
      (previous.solved === solved && previous.splits.at(-1)! <= this.splits.at(-1)!))) return false;
    progress.records[this.mode] = { solved, splits: [...this.splits] };
    return true;
  }
}
