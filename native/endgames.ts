import { files, frame } from "starhermit:engine";
import * as ui from "starhermit:ui";
import { drawBoard, moveFocus, PALETTE, resetBoardAnim, squareAt, type DragVisual } from "./board.js";
import { applyEndgameMove, endgameReply, outcomeAfterMove, type EndgameOutcome } from "./endgame-tablebase.js";
import { colorName, reasonText, spokenSquare, T } from "./i18n.js";
import { gameFromFen } from "./pgn.js";
import { checkSquare, rules, type Move } from "./rules.js";
import { nav, scrollPanel, splitLayout, type Screen } from "./shell.js";
import { sfxForMove } from "./sfx.js";
import { framedPanel, modeButton, note, panelTitle, primaryButton, smallButton, TOP_BAR, topBar } from "./style.js";

// translated:
const TITLES = [
  "Mate with a queen",
  "Mate with a rook",
  "Avoid stalemate",
  "Hold the opposition",
];
// translated:
const OBJECTIVES = [
  "Use both pieces to drive the king to the edge and give mate.",
  "Box the king in with your rook and bring your king closer.",
  "Choose a promotion that keeps the win. Watch for stalemate.",
  "Keep the opposing pawn from queening. Find a move that holds the draw.",
];
const DRILLS = [
  { fen: "8/8/8/4k3/8/8/4K3/7Q w - - 0 1", target: 1 },
  { fen: "8/8/8/4k3/8/8/6K1/R7 w - - 0 1", target: 1 },
  { fen: "8/k1P5/2K5/8/8/8/8/8 w - - 0 1", target: 1 },
  { fen: "8/4k3/8/3K4/4P3/8/8/8 b - - 0 1", target: 0 },
] as const;

const TABLE_PATH = "assets/chess-endgames.bin";
let tables: Uint8Array | undefined;

function outcomeName(outcome: EndgameOutcome): string {
  return outcome > 0 ? T("Win") : outcome < 0 ? T("Loss") : T("Draw");
}

export class EndgameScreen implements Screen {
  private drill = -1;
  private game = rules.newGameState();
  private selected = -1;
  private focus: number | null = null;
  private moves: Move[] = [];
  private last: { from: number; to: number } | null = null;
  private promotion: Move[] | null = null;
  private evaluation: EndgameOutcome | null = null;
  private ending: { kind: string; reason: string } | undefined;
  private loading = false;
  private unavailable = false;
  private active = true;
  private dragState: { from: number; piece: string; startX: number; startY: number; x: number; y: number; active: boolean } | null = null;

  dispose(): void { this.active = false; }

  private start(drill: number): void {
    if (!tables) {
      if (this.loading) return;
      this.loading = true;
      this.unavailable = false;
      void files.fetch(TABLE_PATH).then(() => {
        tables = files.readBytes(TABLE_PATH);
        this.loading = false;
        if (this.active) this.start(drill);
      }).catch(() => { this.loading = false; this.unavailable = true; });
      return;
    }
    resetBoardAnim();
    this.drill = drill;
    this.game = gameFromFen(DRILLS[drill]!.fen, rules);
    this.selected = -1;
    this.moves = [];
    this.promotion = null;
    this.last = null;
    this.focus = null;
    this.dragState = null;
    this.evaluation = null;
    this.ending = undefined;
    ui.announce(T(OBJECTIVES[drill]!));
  }

  private flipped(): boolean { return this.drill >= 0 && DRILLS[this.drill]!.fen.split(" ")[1] === "b"; }

  private clickSquare(i: number): void {
    if (this.drill < 0 || this.evaluation !== null || this.promotion || i < 0) return;
    const moves = this.moves.filter((move) => move.to === i);
    if (moves.length) {
      if (moves[0]!.promo) this.promotion = moves;
      else this.play(moves[0]!);
      return;
    }
    this.selected = this.selected !== i && rules.pieceColor(this.game.board[i]!) === this.game.turn ? i : -1;
    this.moves = this.selected < 0 ? [] : rules.legalMovesFrom(this.game, this.selected);
  }

  private play(move: Move, human = true): void {
    const played = applyEndgameMove(rules, this.game, move);
    if (!played.ok) return;
    if (played.san) sfxForMove(played.san);
    this.last = { from: move.from, to: move.to };
    this.selected = -1;
    this.focus = null;
    this.moves = [];
    this.promotion = null;
    this.ending = played.gameOver;
    const evaluated = outcomeAfterMove(tables!, played, this.game);
    if (evaluated && (human || this.ending)) {
      this.evaluation = this.game.turn === (this.flipped() ? "black" : "white") ? evaluated.outcome : (0 - evaluated.outcome) as EndgameOutcome;
      ui.announce(T("Tablebase result: {result}", { result: outcomeName(this.evaluation) }));
    } else {
      this.evaluation = null;
    }
  }

  private reply(): void {
    const move = endgameReply(rules, tables!, this.game);
    if (move) this.play(move, false);
  }

  press(x: number, y: number): void {
    this.focus = null;
    if (this.drill < 0 || this.evaluation !== null || this.promotion) { this.dragState = null; return; }
    const sq = squareAt(splitLayout().board, this.flipped(), x, y);
    if (sq < 0) { this.dragState = null; return; }
    if (this.moves.some(m => m.to === sq)) {
      this.dragState = null;
      this.clickSquare(sq);
      return;
    }
    const p = this.game.board[sq]!;
    if (p !== "." && rules.pieceColor(p) === this.game.turn) {
      if (sq !== this.selected) {
        this.selected = sq;
        this.moves = rules.legalMovesFrom(this.game, this.selected);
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
    const sq = squareAt(splitLayout().board, this.flipped(), x, y);
    if (sq >= 0 && sq !== d.from && this.moves.some(m => m.to === sq)) {
      this.clickSquare(sq);
    }
  }

  widgetPress(): void { this.focus = null; }
  key(code: string): void { if (code === "Tab") this.focus = null; }

  action(name: string): void {
    if (this.drill < 0 || this.evaluation !== null || this.promotion || ui.capturingKeys() || (this.focus == null && ui.focused() !== null)) return;
    const at = this.focus ?? (this.flipped() ? 60 : 4), flip = this.flipped();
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
    const { scale } = frame();
    if (this.focus != null) {
      if (ui.back()) this.focus = null;
      else ui.setFocus(null);
    }
    topBar(null);
    if (this.drill < 0) { this.menu(); return; }
    const { board, side } = splitLayout();
    const bar = { ...board, y: board.y - 52 * scale, height: 46 * scale };
    ui.area(bar, () => {
      ui.row("endgame-bar", () => {
        if (smallButton("endgame-list", T("Drills"))) this.drill = -1;
        if (smallButton("endgame-retry", T("Retry drill")) && this.drill >= 0) this.start(this.drill);
      }, { width: bar.width / scale, spacing: 8 });
    });
    if (this.drill < 0) return;
    const dragVisual: DragVisual | null = this.dragState?.active ? {
      from: this.dragState.from, piece: this.dragState.piece, x: this.dragState.x, y: this.dragState.y,
      over: squareAt(board, this.flipped(), this.dragState.x, this.dragState.y),
    } : null;
    drawBoard(board, {
      board: this.game.board, flipped: this.flipped(), selected: this.selected, focus: this.focus, last: this.last,
      dests: this.moves.map((m) => ({ to: m.to, cap: this.game.board[m.to] !== "." })), check: checkSquare(this.game),
      drag: dragVisual,
    }, scale);
    const below = side.y > board.y + board.height ? { ...side, y: side.y - 42 * scale, height: side.height + 42 * scale } : side;
    const pw = Math.min(440, below.width / scale - 14);
    scrollPanel("endgame-controls", below, () => {
      framedPanel("endgame-hud", pw, () => this.controls(pw - 32), 10);
    });
    this.promotionDialog();
  }

  private menu(): void {
    const { width, height, scale, safeArea } = frame();
    const w = Math.min(530, (width - safeArea.left - safeArea.right) / scale - 32);
    const x = (width - safeArea.left - safeArea.right - w * scale) / 2 + safeArea.left;
    const y = safeArea.top + (TOP_BAR + 16) * scale;
    scrollPanel("endgame-menu", { x, y, width: (w + 12) * scale, height: height - y - safeArea.bottom }, () => {
      ui.column("endgame-menu-list", () => {
        if (smallButton("endgame-back", T("Back to puzzles"))) nav.puzzles();
        framedPanel("endgame-card", w - 4, () => {
          panelTitle(T("Endgame drills"));
          ui.paragraph(T("Play a small-material ending. The tablebase evaluates your position after each move."), w - 38, { tone: "muted" });
          if (this.loading) note(T("Loading tablebase…"));
          if (this.unavailable) note(T("Tablebase unavailable. Select a drill to retry."));
          for (const [i, title] of TITLES.entries()) {
            if (i === 0 ? primaryButton(`endgame-${i}`, T(title), { wide: true, disabled: this.loading }) : modeButton(`endgame-${i}`, T(title), { disabled: this.loading })) this.start(i);
            ui.paragraph(T(OBJECTIVES[i]!), w - 38, { size: 13.5, tone: "muted" });
          }
        }, 8);
      }, { width: w, spacing: 10 });
    });
  }

  private controls(width: number): void {
    panelTitle(T(TITLES[this.drill]!));
    if (this.evaluation === null) {
      const goal = this.drill === 2 && !this.game.board.includes("P") ? OBJECTIVES[1] : OBJECTIVES[this.drill]!;
      ui.paragraph(T(goal), width);
      ui.label(T("{color} to move", { color: colorName(this.game.turn) }), { size: 14, color: PALETTE.brassHi, weight: "600" });
      return;
    }
    const good = this.evaluation >= DRILLS[this.drill]!.target;
    ui.label(T("Tablebase result: {result}", { result: outcomeName(this.evaluation) }), { color: good ? PALETTE.ok : PALETTE.danger });
    if (this.ending) note(reasonText(this.ending.reason));
    if (!good) {
      ui.paragraph(T("Try another move to keep the goal within reach."), width);
    } else if (this.ending) {
      note(T("Drill complete!"));
    } else {
      note(this.evaluation > 0 ? T("Win preserved.") : T("Draw held."));
      if (primaryButton("endgame-continue", T("Continue against tablebase"))) this.reply();
    }
  }

  private promotionDialog(): void {
    const moves = this.promotion;
    if (!moves) return;
    const open = ui.dialog("endgame-promotion", T("Promote to"), true, () => {
      ui.column("endgame-promotion-choices", () => {
        for (const [piece, title] of [["q", T("Queen")], ["r", T("Rook")], ["n", T("Knight")], ["b", T("Bishop")]] as const) {
          const move = moves.find((m) => m.promo === piece);
          if (move && ui.id(`endgame-promote-${piece}`).button(title)) this.play(move);
        }
      }, { spacing: 8 });
    });
    if (!open) this.promotion = null;
  }
}
