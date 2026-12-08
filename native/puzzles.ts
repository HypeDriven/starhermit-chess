import { files, frame, type JsonValue } from "starhermit:engine";
import { storage } from "starhermit:storage";
import * as ui from "starhermit:ui";
import { drawBoard, moveFocus, PALETTE, resetBoardAnim, squareAt, type BoardFlash, type DragVisual } from "./board.js";
import { colorName, spokenSquare, T } from "./i18n.js";
import {
  nextRated, normalizeProgress, puzzlePosition, PuzzleRun, recordPuzzle, RUN_MODES, RUNS,
  type Puzzle, type PuzzleProgress, type RunMode,
} from "./puzzle-run.js";
import { checkSquare, rules, type Move } from "./rules.js";
import { sfx, sfxForMove } from "./sfx.js";
import { nav, scrollPanel, splitLayout, type Screen } from "./shell.js";
import { framedPanel, modeButton, note, panelTitle, primaryButton, smallButton, TOP_BAR, topBar } from "./style.js";

const PROGRESS_KEY = "puzzle.progress.1";
function clock(seconds: number): string {
  const rounded = Math.ceil(seconds);
  return `${Math.floor(rounded / 60)}:${String(rounded % 60).padStart(2, "0")}`;
}
// translated:
const MODE_NAMES = {
  rush: "Puzzle Rush",
  storm: "Puzzle Storm",
  streak: "Puzzle Streak",
  racer: "Puzzle Racer",
};
// translated:
const MODE_HELP = {
  rush: "Three minutes and three misses. The puzzles get harder.",
  storm: "Three minutes. Misses cost 5 seconds and every 5 solves adds 3.",
  streak: "No clock. Keep solving until your first miss.",
  racer: "Ninety seconds. Race your best pace over the same puzzle set.",
};

export class PuzzleScreen implements Screen {
  private readonly puzzles = files.readJson("assets/chess-puzzles.json") as unknown as readonly Puzzle[];
  private readonly progress: PuzzleProgress;
  private readonly ladder = [...this.puzzles].sort((a, b) => a.rating - b.rating);
  private run: PuzzleRun | null = null;
  private finished = false;
  private puzzle: Puzzle | null = null;
  private game = rules.newGameState();
  private lines: Puzzle["lines"] = [];
  private ply = 0;
  private selected = -1;
  private focus: number | null = null;
  private moves: Move[] = [];
  private promotion: { from: number; to: number } | null = null;
  private last: { from: number; to: number } | null = null;
  private state: "playing" | "solved" | "missed" | "revealed" = "playing";
  private schedule: { at: number; act: () => void } | null = null;
  private ratingChange = 0;
  private best = false;
  private reviewIndex = 0;
  private review = false;
  private dragState: { from: number; piece: string; startX: number; startY: number; x: number; y: number; active: boolean } | null = null;
  private flashAt = -10;
  private flashKind: "ok" | "danger" = "ok";
  private runHistory: ("ok" | "miss")[] = [];

  constructor() {
    let value: unknown;
    try { value = storage.getJson(PROGRESS_KEY); } catch { /* start fresh */ }
    this.progress = normalizeProgress(value, this.puzzles);
  }

  private save(): void {
    try { storage.setJson(PROGRESS_KEY, this.progress as unknown as JsonValue); } catch { /* keep it for this visit */ }
  }

  private load(puzzle: Puzzle): void {
    resetBoardAnim();
    this.puzzle = puzzle;
    this.game = puzzlePosition(puzzle, rules.newGameState());
    this.lines = puzzle.lines;
    this.ply = 0;
    this.selected = -1;
    this.moves = [];
    this.focus = null;
    this.promotion = null;
    this.last = null;
    this.schedule = null;
    this.dragState = null;
    this.state = "playing";
    this.ratingChange = 0;
    ui.announce(T("Find the mate in {moves}.", { moves: puzzle.mate }));
  }

  private rated(): void {
    this.run = null;
    this.finished = false;
    const next = nextRated(this.puzzles, this.progress);
    this.review = !next;
    this.load(next ?? this.ladder[this.reviewIndex++ % this.ladder.length]!);
  }

  private begin(mode: RunMode): void {
    // The racer always uses the same set so the saved splits remain comparable.
    this.run = new PuzzleRun(mode, this.ladder, frame().time);
    this.runHistory = [];
    this.finished = false;
    this.best = false;
    this.load(this.run.queue[0]!);
  }

  private modes(): void {
    this.schedule = null;
    this.run = null;
    this.finished = false;
    this.puzzle = null;
    this.focus = null;
  }

  private endRun(): void {
    if (!this.run || this.finished) return;
    this.finished = true;
    this.schedule = null;
    this.focus = null;
    this.promotion = null;
    this.best = this.run.record(this.progress);
    this.save();
    ui.announce(T("Run complete. Solved: {count}", { count: this.run.splits.length }));
  }

  private flipped(): boolean { return this.puzzle?.fen.split(" ")[1] === "b"; }

  private canPlay(): boolean {
    return !!this.puzzle && this.state === "playing" && !this.finished && !this.schedule && this.run?.remaining(frame().time) !== 0;
  }

  private clickSquare(i: number): void {
    if (!this.canPlay() || i < 0) return;
    const target = this.moves.find((m) => m.to === i);
    if (target) {
      if (target.promo) this.promotion = { from: target.from, to: target.to };
      else this.tryMove(target.from, target.to, "");
      return;
    }
    this.selected = this.selected !== i && rules.pieceColor(this.game.board[i]!) === this.game.turn ? i : -1;
    this.moves = this.selected < 0 ? [] : rules.legalMovesFrom(this.game, this.selected);
    if (this.selected >= 0) sfx("select");
  }

  private tryMove(from: number, to: number, promo: string): void {
    if (!this.canPlay()) return;
    const uci = rules.algebraic(from) + rules.algebraic(to) + promo;
    const branches = this.lines.filter((line) => line[this.ply] === uci);
    this.selected = -1;
    this.moves = [];
    this.promotion = null;
    if (!branches.length) { this.score(false); return; }
    this.lines = branches;
    this.apply(uci);
    if (this.ply === this.lines[0]!.length) { this.score(true); return; }
    this.schedule = { at: frame().time + 0.35, act: () => {
      const reply = this.lines[0]![this.ply]!;
      this.lines = this.lines.filter((line) => line[this.ply] === reply);
      this.apply(reply);
    } };
  }

  private apply(uci: string): void {
    const from = uci.slice(0, 2), to = uci.slice(2, 4);
    const played = rules.makeMove(this.game, { from, to, promo: uci[4] ?? null }, 0);
    if (!played.ok) return;
    this.ply += 1;
    this.last = { from: rules.parseSquare(from), to: rules.parseSquare(to) };
    if (played.san) sfxForMove(played.san);
  }

  private score(solved: boolean): void {
    const now = frame().time;
    this.state = solved ? "solved" : "missed";
    this.flashKind = solved ? "ok" : "danger";
    this.flashAt = now;
    sfx(solved ? "win" : "illegal");
    ui.announce(solved ? T("Puzzle solved!") : T("Missed puzzle."));
    if (this.run) {
      this.runHistory.push(solved ? "ok" : "miss");
      const run = this.run;
      run.score(solved, now);
      this.schedule = { at: now + 0.55, act: () => {
        if (run.done(frame().time)) this.endRun();
        else this.load(run.queue[run.index]!);
      } };
    } else if (this.puzzle && !this.review) {
      this.ratingChange = recordPuzzle(this.progress, this.puzzle, solved);
      this.save();
    }
  }

  private reveal(): void {
    if (this.state === "playing") this.score(false);
    this.state = "revealed";
    this.selected = -1;
    this.moves = [];
    const solution = this.lines[0]!;
    const step = () => {
      const move = solution[this.ply];
      if (!move) return;
      this.apply(move);
      if (this.ply < solution.length) this.schedule = { at: frame().time + 0.85, act: step };
    };
    step();
  }

  press(x: number, y: number): void {
    if (this.promotion) return;
    this.focus = null;
    const sq = squareAt(splitLayout().board, this.flipped(), x, y);
    if (!this.canPlay() || sq < 0) { this.dragState = null; return; }
    const target = this.moves.find((m) => m.to === sq);
    if (target) {
      this.dragState = null;
      this.clickSquare(sq);
      return;
    }
    const p = this.game.board[sq]!;
    if (p !== "." && rules.pieceColor(p) === this.game.turn) {
      if (sq !== this.selected) {
        this.selected = sq;
        this.moves = rules.legalMovesFrom(this.game, sq);
        sfx("select");
      }
      this.dragState = { from: sq, piece: p, startX: x, startY: y, x, y, active: false };
      return;
    }
    this.dragState = null;
    this.clickSquare(sq);
  }

  drag(x: number, y: number): void {
    const d = this.dragState;
    if (!d) return;
    d.x = x;
    d.y = y;
    if (!d.active && Math.hypot(x - d.startX, y - d.startY) >= 8 * frame().scale) d.active = true;
  }

  release(x: number, y: number): void {
    const d = this.dragState;
    this.dragState = null;
    if (!d || !d.active) return;
    const target = squareAt(splitLayout().board, this.flipped(), x, y);
    if (target >= 0 && target !== d.from && this.moves.some((m) => m.to === target)) {
      this.clickSquare(target);
    }
  }

  widgetPress(): void { this.focus = null; }
  key(code: string): void { if (code === "Tab") this.focus = null; }

  action(name: string): void {
    if (!this.canPlay() || this.promotion || ui.capturingKeys() || (this.focus == null && ui.focused() !== null)) return;
    const at = this.focus ?? (this.flipped() ? 60 : 4);
    const flip = this.flipped();
    switch (name) {
      case "up": this.focus = moveFocus(at, flip, 0, -1); break;
      case "down": this.focus = moveFocus(at, flip, 0, 1); break;
      case "left": this.focus = moveFocus(at, flip, -1, 0); break;
      case "right": this.focus = moveFocus(at, flip, 1, 0); break;
      case "row_start": this.focus = moveFocus(at, flip, -7, 0); break;
      case "row_end": this.focus = moveFocus(at, flip, 7, 0); break;
      case "select": if (this.focus != null) this.clickSquare(this.focus); else this.focus = at; break;
    }
    if (this.focus != null && name !== "select") ui.announce(spokenSquare(rules.algebraic(this.focus), this.game.board[this.focus]!));
  }

  update(): void {
    const { time, scale } = frame();
    if (this.focus != null) {
      if (ui.back()) this.focus = null;
      else ui.setFocus(null);
    }
    if (this.schedule && this.schedule.at <= time) {
      const next = this.schedule;
      this.schedule = null;
      next.act();
    }
    if (this.run && !this.finished && this.run.remaining(time) === 0) this.endRun();
    topBar(null);
    if (!this.puzzle) { this.menu(); return; }
    const { board, side } = splitLayout();
    if (this.promotion) this.focus = null;
    ui.area({ ...board, y: board.y - 52 * scale, height: 46 * scale }, () => {
      ui.row("puzzle-bar", () => {
        if (smallButton("puzzle-modes", T("Modes"))) this.modes();
        if (this.run) {
          const remaining = this.run.remaining(time);
          if (remaining !== null) ui.label(clock(remaining), { color: PALETTE.brassHi });
          ui.label(T("Solved: {count}", { count: this.run.splits.length }));
        } else ui.label(T("Puzzle rating: {rating}", { rating: this.progress.rating }));
      }, { spacing: 10, align: "center", width: board.width / scale });
    });
    if (!this.puzzle) return;
    const dragVisual: DragVisual | null = this.dragState?.active ? {
      from: this.dragState.from, piece: this.dragState.piece, x: this.dragState.x, y: this.dragState.y,
      over: squareAt(board, this.flipped(), this.dragState.x, this.dragState.y),
    } : null;
    const flashElapsed = time - this.flashAt;
    const flash: BoardFlash | null = flashElapsed >= 0 && flashElapsed < 0.45
      ? { kind: this.flashKind, alpha: (1 - flashElapsed / 0.45) * 0.9 } : null;
    drawBoard(board, {
      board: this.game.board, flipped: this.flipped(), selected: this.selected,
      dests: this.moves.map((m) => ({ to: m.to, cap: !!m.isEp || this.game.board[m.to] !== "." })),
      last: this.last, focus: this.focus, check: checkSquare(this.game),
      drag: dragVisual, flash,
    }, scale);
    // The standard table reserves space for two seat cards; puzzles need only the board.
    const below = side.y > board.y + board.height ? { ...side, y: side.y - 42 * scale, height: side.height + 42 * scale } : side;
    const pw = Math.min(440, below.width / scale - 14);
    scrollPanel("puzzle-controls", below, () => {
      framedPanel("puzzle-hud", pw, () => this.controls(pw - 32), 10);
    });
    this.promotionDialog();
  }

  private menu(): void {
    const { width, height, scale, safeArea } = frame();
    const w = Math.min(540, (width - safeArea.left - safeArea.right) / scale - 32);
    const y = safeArea.top + (TOP_BAR + 16) * scale;
    const x = (width - safeArea.left - safeArea.right - w * scale) / 2 + safeArea.left;
    scrollPanel("puzzle-menu", { x, y, width: (w + 12) * scale, height: height - y - safeArea.bottom }, () => {
      ui.column("puzzle-menu-list", () => {
        ui.row("puzzle-menu-top", () => {
          if (smallButton("puzzle-club", T("Back to club"))) nav.club();
          if (smallButton("puzzle-endgames", T("Endgame drills"))) nav.endgames();
        }, { spacing: 8 });
        framedPanel("puzzle-rated-card", w - 4, () => {
          ui.row("puzzle-head", () => {
            panelTitle(T("Puzzles"));
            ui.label(T("Puzzle rating: {rating}", { rating: this.progress.rating }), { color: PALETTE.brassHi, size: 14, weight: "600" });
          }, { spacing: 12, align: "center", width: w - 36, wrap: true });
          if (primaryButton("puzzle-rated", T("Rated puzzles"), { wide: true })) this.rated();
          ui.paragraph(T("Solve untimed positions to build your puzzle rating on this device."), w - 38, { size: 13.5, tone: "muted" });
        }, 8);
        framedPanel("puzzle-runs-card", w - 4, () => {
          for (const mode of RUN_MODES) {
            if (modeButton(`puzzle-${mode}`, T(MODE_NAMES[mode]))) this.begin(mode);
            ui.paragraph(T(MODE_HELP[mode]), w - 38, { size: 13.5, tone: "muted" });
            const best = this.progress.records[mode];
            if (best) ui.label(T("Best: {count}", { count: best.solved }), { size: 12.5, color: PALETTE.brass });
          }
        }, 8);
      }, { width: w, spacing: 12 });
    });
  }

  private controls(width: number): void {
    const puzzle = this.puzzle!;
    const run = this.run;
    panelTitle(run ? T(MODE_NAMES[run.mode]) : T("Rated puzzles"));
    if (this.finished && run) {
      ui.label(T("Run complete. Solved: {count}", { count: run.splits.length }), { size: 17, weight: "600", color: PALETTE.ink });
      if (this.best) ui.label(T("New personal best!"), { color: PALETTE.brassHi, weight: "600" });
      if (primaryButton("puzzle-run-again", T("Run again"))) this.begin(run.mode);
      return;
    }
    if (this.state === "solved") ui.label(T("Puzzle solved!"), { color: PALETTE.ok, size: 17, weight: "600" });
    else if (this.state === "missed") ui.label(T("Missed puzzle."), { color: PALETTE.danger, size: 17, weight: "600" });
    else if (this.state === "revealed") ui.label(T("Solution"), { color: PALETTE.brassHi, size: 16, weight: "600" });
    else {
      ui.paragraph(T("Find the mate in {moves}.", { moves: puzzle.mate }), width, { size: 15 });
      ui.label(T("{color} to move", { color: colorName(this.flipped() ? "black" : "white") }), { size: 14, color: PALETTE.brassHi, weight: "600" });
    }
    if (run) {
      const limit = RUNS[run.mode].misses;
      if (limit) {
        ui.row("puzzle-misses-row", () => {
          ui.label(T("Misses: {count}/{limit}", { count: run.misses, limit }), { size: 14, color: run.misses > 0 ? PALETTE.danger : PALETTE.ink, weight: "600" });
          const pips = Array.from({ length: limit }, (_, i) => i < run.misses ? "●" : "○").join(" ");
          ui.label(pips, { size: 15, color: run.misses > 0 ? PALETTE.danger : PALETTE.muted });
        }, { spacing: 10, align: "center" });
      }
      if (this.runHistory.length) {
        const recent = this.runHistory.slice(-12);
        ui.row("puzzle-streak-strip", () => {
          for (let i = 0; i < recent.length; i++) {
            const ok = recent[i] === "ok";
            ui.label(ok ? "✓" : "✗", { size: 14, weight: "700", color: ok ? PALETTE.ok : PALETTE.danger });
          }
        }, { spacing: 6, width, wrap: true });
      }
      if (run.mode === "racer") this.racePace(run);
      if (this.canPlay() && smallButton("puzzle-skip", T("Skip puzzle"))) this.score(false);
      return;
    }
    if (this.ratingChange) ui.label(T("Rating change: {change}", { change: this.ratingChange > 0 ? "+" + this.ratingChange : this.ratingChange }), {
      size: 14, weight: "600", color: this.ratingChange > 0 ? PALETTE.ok : PALETTE.danger,
    });
    if (this.review) note(T("Review this puzzle for practice."));
    if (!this.schedule && this.state !== "playing") {
      ui.row("puzzle-next-row", () => {
        if (primaryButton("puzzle-next", T("Next puzzle"))) this.rated();
        if (this.state !== "solved" && smallButton("puzzle-retry", T("Retry puzzle"))) {
          this.review = true;
          this.load(puzzle);
        }
      }, { spacing: 8, width, wrap: true });
    }
    if (!this.schedule && (this.state === "playing" || this.state === "missed") &&
      smallButton("puzzle-reveal", T("Show solution"))) this.reveal();
  }

  private racePace(run: PuzzleRun): void {
    const previous = this.progress.records.racer;
    if (!previous) { note(T("Set your first race time.")); return; }
    const i = run.splits.length - 1;
    if (i < 0) { note(T("Best: {count}", { count: previous.solved })); return; }
    const ghost = previous.splits[i];
    if (ghost === undefined) { note(T("Ahead of your best run")); return; }
    const delta = ghost - run.splits[i]!;
    note(delta >= 0 ? T("Ahead by {seconds}s", { seconds: delta.toFixed(1) }) : T("Behind by {seconds}s", { seconds: (-delta).toFixed(1) }));
  }

  private promotionDialog(): void {
    const p = this.promotion;
    if (!p) return;
    const open = ui.dialog("puzzle-promotion", T("Promote to"), true, () => {
      ui.column("puzzle-promotion-choices", () => {
        for (const [piece, title] of [["q", T("Queen")], ["r", T("Rook")], ["n", T("Knight")], ["b", T("Bishop")]] as const) {
          if (ui.id(`puzzle-promote-${piece}`).button(title)) this.tryMove(p.from, p.to, piece);
        }
      }, { spacing: 8 });
    });
    if (!open) this.promotion = null;
  }
}
