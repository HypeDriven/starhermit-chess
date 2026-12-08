import { files, frame } from "starhermit:engine";
import * as draw from "starhermit:draw";
import * as ui from "starhermit:ui";
import { storage } from "starhermit:storage";
import { drawBoard, moveFocus, PALETTE, squareAt, type DragVisual, type Rect } from "./board.js";
import { T } from "./i18n.js";
import { checkSquare, moveSquares, rules, type GameState, type Move } from "./rules.js";
import { nav, scrollPanel, splitLayout, toast, type Screen } from "./shell.js";
import { framedPanel, panelTitle, primaryButton, topBar } from "./style.js";
import { appendStudyMove, readStudy, studyFromPgn, studyPosition, toggleStudyArrow, writeStudy, type StudyChapter } from "./study-model.js";

const STORAGE_KEY = "study.chapters.v1";
const MAX_CHAPTERS = 30;
const STEPS: Partial<Record<string, readonly [number, number]>> = { left: [-1, 0], right: [1, 0], up: [0, -1], down: [0, 1] };

function loadChapters(): StudyChapter[] {
  try {
    const saved = storage.getJson(STORAGE_KEY);
    if (!Array.isArray(saved)) return [];
    return saved.slice(0, MAX_CHAPTERS).flatMap(value => {
      if (typeof value !== "string") return [];
      try { return [readStudy(value, rules)]; } catch { return []; }
    });
  } catch { return []; }
}

function center(rect: Rect, square: number): readonly [number, number] {
  const w = rect.width / 8;
  return [rect.x + (square % 8 + 0.5) * w, rect.y + (7 - Math.floor(square / 8) + 0.5) * w];
}

function drawArrow(rect: Rect, from: number, to: number): void {
  const [x, y] = center(rect, from), [endX, endY] = center(rect, to);
  const dx = endX - x, dy = endY - y;
  const length = Math.hypot(dx, dy);
  const ux = dx / length, uy = dy / length;
  const unit = rect.width / 8;
  const tipX = endX - ux * unit * 0.15, tipY = endY - uy * unit * 0.15;
  const jointX = tipX - ux * unit * 0.26, jointY = tipY - uy * unit * 0.26;
  draw.line(x, y, tipX, tipY, PALETTE.brass, unit * 0.11);
  draw.line(jointX - uy * unit * 0.15, jointY + ux * unit * 0.15, tipX, tipY, PALETTE.brass, unit * 0.11);
  draw.line(jointX + uy * unit * 0.15, jointY - ux * unit * 0.15, tipX, tipY, PALETTE.brass, unit * 0.11);
}

export class StudyScreen implements Screen {
  private readonly chapters = loadChapters();
  private active = -1;
  private ply = 0;
  private state: GameState = rules.newGameState();
  private adding = false;
  private title = "";
  private pgn = "";
  private setupChanged = false;
  private focused: number | null = null;
  private selected: number | null = null;
  private moves: Move[] = [];
  private promotions: Move[] = [];
  private arrows = false;
  private live = true;
  private dragState: { from: number; piece: string; startX: number; startY: number; x: number; y: number; active: boolean } | null = null;

  constructor() { if (this.chapters.length) this.open(0); }

  dispose(): void { this.live = false; }

  private chapter(): StudyChapter | undefined { return this.chapters[this.active]; }

  private open(index: number): void {
    if (!this.chapters[index]) return;
    this.active = index;
    this.adding = false;
    this.title = this.chapters[index]!.title;
    this.go(0);
  }

  private save(): void {
    try { storage.setJson(STORAGE_KEY, this.chapters.map(writeStudy)); }
    catch { toast(T("This device could not save the study."), true); }
  }

  private go(ply: number): void {
    const chapter = this.chapter();
    if (!chapter) return;
    this.ply = Math.max(0, Math.min(ply, chapter.moves.length));
    this.state = studyPosition(chapter, this.ply, rules);
    this.selected = null;
    this.moves = [];
    this.promotions = [];
  }

  private add(chapter: StudyChapter): void {
    if (this.chapters.length >= MAX_CHAPTERS) { toast(T("The study library is full."), true); return; }
    this.chapters.push(chapter);
    this.open(this.chapters.length - 1);
    this.save();
  }

  private create(): void {
    const title = this.title.trim();
    if (!title) return;
    try {
      this.add(this.pgn.trim() ? studyFromPgn(title, this.pgn, rules) : { title, moves: [], arrows: [] });
    } catch { toast(T("Could not read a legal game from this PGN."), true); }
  }

  private importChapter(): void {
    void files.open({ accept: [".json"] }).then(file => {
      if (file && this.live) this.add(readStudy(new TextDecoder().decode(file.bytes), rules));
    }).catch(() => toast(T("Could not open the study chapter."), true));
  }

  private exportChapter(chapter: StudyChapter): void {
    void files.saveAs("chess-study.json", writeStudy(chapter), { type: "application/json" })
      .catch(() => toast(T("Could not save the study chapter."), true));
  }

  private newChapter(): void {
    this.title = "";
    this.pgn = "";
    this.setupChanged = false;
    this.adding = true;
  }

  press(x: number, y: number): void {
    const square = squareAt(splitLayout().board, false, x, y);
    if (square < 0) { this.dragState = null; return; }
    const chapter = this.chapter();
    if (chapter && !this.adding && !this.promotions.length && !this.arrows && this.ply === chapter.moves.length) {
      if (this.moves.some(m => m.to === square)) {
        this.dragState = null;
        this.playSquare(square);
        return;
      }
      const p = this.state.board[square]!;
      if (p !== "." && rules.pieceColor(p) === this.state.turn) {
        if (square !== this.selected) {
          this.moves = rules.legalMovesFrom(this.state, square);
          this.selected = this.moves.length ? square : null;
        }
        if (this.selected === square) {
          this.dragState = { from: square, piece: p, startX: x, startY: y, x, y, active: false };
          return;
        }
      }
    }
    this.dragState = null;
    this.playSquare(square);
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
    const target = squareAt(splitLayout().board, false, x, y);
    if (target >= 0 && target !== d.from && this.moves.some(m => m.to === target)) {
      this.playSquare(target);
    }
  }

  action(name: string): void {
    if (this.adding || !this.chapter() || ui.capturingKeys()) return;
    if (name === "row_start" || name === "row_end") {
      this.go(name === "row_start" ? 0 : this.chapter()!.moves.length);
      return;
    }
    if (name === "select" && this.focused !== null) this.playSquare(this.focused);
    const step = STEPS[name];
    if (step) {
      this.focused = moveFocus(this.focused ?? 4, false, ...step);
      ui.setFocus(null);
    }
  }

  private playSquare(square: number): void {
    const chapter = this.chapter();
    if (!chapter || this.adding || this.promotions.length) return;
    if (this.arrows) {
      if (this.selected === null) { this.selected = square; return; }
      const arrow = { ply: this.ply, from: this.selected, to: square };
      this.chapters[this.active] = toggleStudyArrow(chapter, arrow);
      this.selected = null;
      this.save();
      ui.announce(T("Arrow from {from} to {to}", { from: rules.algebraic(arrow.from), to: rules.algebraic(arrow.to) }));
      return;
    }
    if (this.ply !== chapter.moves.length) return;
    const moves = this.moves.filter(move => move.to === square);
    if (moves.length > 1) this.promotions = moves;
    else if (moves[0]) this.place(moves[0]);
    else {
      this.moves = rules.legalMovesFrom(this.state, square);
      this.selected = this.moves.length ? square : null;
    }
  }

  private place(move: Move): void {
    const chapter = this.chapter();
    if (!chapter) return;
    const next = appendStudyMove(chapter, this.state, move, rules);
    this.selected = null;
    this.moves = [];
    this.promotions = [];
    if (next === chapter) return;
    this.ply++;
    this.chapters[this.active] = next;
    this.save();
    ui.announce(this.state.moves.at(-1)?.san ?? "");
  }

  private buildPanel(w: number): void {
    if (ui.id("study-club").button(T("← Club"))) nav.club();
    panelTitle(T("Studies"));
    if (this.chapters.length) {
      const next = ui.id("study-choose").select(T("Chapter"), Math.max(0, this.active), this.chapters.map(chapter => chapter.title));
      if (next !== this.active) this.open(next);
    }
    ui.row("study-chapter-actions", () => {
      if (!this.chapters.length ? primaryButton("study-new", T("New chapter")) : ui.id("study-new").button(T("New chapter"))) this.newChapter();
      if (ui.id("study-import").button(T("Import chapter"))) this.importChapter();
    }, { spacing: 8, width: w, wrap: true });
    if (this.adding) {
      this.title = ui.textField("study-title", this.title, { width: w, maxChars: 80, placeholder: T("Chapter title") });
      if (ui.id("study-pgn-toggle").button(T("Start from PGN"), { selected: this.setupChanged })) this.setupChanged = !this.setupChanged;
      if (this.setupChanged) this.pgn = ui.textField("study-pgn", this.pgn, { width: w, maxChars: 64000, placeholder: T("Paste PGN") });
      if (primaryButton("study-create", T("Create chapter"), { disabled: !this.title.trim() || (this.setupChanged && !this.pgn.trim()) })) this.create();
      return;
    }
    const chapter = this.chapter();
    if (!chapter) {
      ui.paragraph(T("Play a move on the board to extend the line."), w, { tone: "muted" });
      return;
    }
    ui.row("study-step", () => {
      if (ui.id("study-prev").button(T("Previous move"), { disabled: this.ply === 0 })) this.go(this.ply - 1);
      if (ui.id("study-next").button(T("Next move"), { disabled: this.ply >= chapter.moves.length })) this.go(this.ply + 1);
      ui.label(`${this.ply}/${chapter.moves.length}`);
    }, { spacing: 6 });
    const san = this.state.moves.at(-1)?.san;
    if (san) ui.label(san, { tone: "accent" });
    ui.row("study-mark", () => {
      if (ui.id("study-arrows").button(T("Draw arrows"), { selected: this.arrows })) {
        this.arrows = !this.arrows;
        this.selected = null;
        this.moves = [];
      }
      if (ui.id("study-export").button(T("Export chapter"))) this.exportChapter(chapter);
    }, { spacing: 6 });
    if (this.arrows) ui.paragraph(T("Pick two squares to add or remove an arrow."), w);
    else if (this.ply === chapter.moves.length) ui.paragraph(T("Play a move on the board to extend the line."), w);
    if (this.promotions.length) ui.row("study-promotions", () => {
      for (const move of this.promotions) {
        if (ui.id(`study-promo-${move.promo}`).button(move.promo!.toUpperCase())) this.place(move);
      }
    }, { spacing: 6 });
  }

  update(): void {
    const { scale } = frame();
    const layout = splitLayout();
    const chapter = this.chapter();
    topBar(null);
    const dragVisual: DragVisual | null = this.dragState?.active ? {
      from: this.dragState.from, piece: this.dragState.piece, x: this.dragState.x, y: this.dragState.y,
      over: squareAt(layout.board, false, this.dragState.x, this.dragState.y),
    } : null;
    drawBoard(layout.board, {
      board: this.state.board, flipped: false, selected: this.selected ?? -1, focus: this.focused,
      check: checkSquare(this.state), last: this.state.moves.length ? moveSquares(this.state.moves.at(-1)!) : null,
      dests: this.moves.map(move => ({ to: move.to, cap: !move.isCastle && (this.state.board[move.to] !== "." || !!move.isEp) })),
      drag: dragVisual,
    }, scale);
    for (const line of chapter?.arrows ?? []) if (line.ply === this.ply) drawArrow(layout.board, line.from, line.to);
    if (chapter && !this.adding) {
      draw.text(chapter.title, layout.board.x, layout.board.y - 30 * scale, { size: 17 * scale, color: PALETTE.ink });
    }
    const pw = Math.min(440, layout.side.width / scale - 14);
    scrollPanel("study-panel", layout.side, () => {
      framedPanel("study-card", pw, () => this.buildPanel(pw - 32), 10);
    });
  }
}
