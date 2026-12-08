import { localizedDrawOptions as __l10nDrawOptions } from "./l10n/font.js";
// localization-runtime:attached
import { localizedFont as __l10nFont } from "./l10n/font.js";
// The replay viewer: a finished session's move log stepped through server.js.
import { clipboard, files, frame } from "starhermit:engine";
import * as draw from "starhermit:draw";
import * as ui from "starhermit:ui";
import { player, replays } from "starhermit:platform";
import { worker, type Worker } from "starhermit:script";
import { drawBoard, drawCapturedBar, drawEvalBar, moveFocus, PALETTE, squareAt, type BoardArrow } from "./board.js";
import { colorName, reasonText, spokenMove, T } from "./i18n.js";
import { pgnResult, writePgn, type PgnGame } from "./pgn.js";
import { checkSquare, replayMoves, rules, type Color, type GameState, type LoggedMove, type Move, type Position } from "./rules.js";
import { sfxForMove } from "./sfx.js";
import { errorText, nameOf, nav, scrollPanel, splitLayout, toast, type Screen } from "./shell.js";
import { framedPanel, panelTitle, primaryButton, topBar } from "./style.js";

interface ReviewMark { color: Color; loss: number; best: string; evalCp?: number; bestFrom?: number; bestTo?: number }
interface Review { position: GameState; marks: ReviewMark[]; worker: Worker | null; pending: boolean }
interface RetryMove { index: number; state: GameState; selected: number; focus: number | null; choices: Move[]; promotions: Move[]; solved: boolean; reply: string | null }
const RETRY_STEPS: Partial<Record<string, readonly [number, number]>> = { left: [-1, 0], right: [1, 0], up: [0, -1], down: [0, 1] };

export class ReplayScreen implements Screen {
  private positions: Position[] = [];
  private moves: LoggedMove[] = [];
  private ply = 0;
  /** Where the scoresheet scrolls on the next frame, if anywhere. */
  private scrollTop: number | null = null;
  /** Window pixels from one scoresheet row to the next, once measured, and the
   * sheet's scroll state last frame. */
  private pitch = 0;
  private sheet: ui.ScrollAreaRect | null = null;
  private white = "";
  private black = "";
  private resultLine = "";
  private flipped = false;
  private dropFocus = false;
  private game: PgnGame | null = null;
  private namesAreIds = false;
  private review: Review | null = null;
  private retry: RetryMove | null = null;

  constructor(source: string | PgnGame, private readonly returnToEvent?: () => void) {
    if (typeof source !== "string") {
      this.load(source);
      this.resultLine = this.resultText(source.result);
      return;
    }
    this.namesAreIds = true;
    replays.get(source).then((d) => {
      const s = d.state as { white?: string; black?: string; game?: { moves?: LoggedMove[]; start960?: number } } | null;
      const res = d.result as { kind?: string; reason?: string } | null;
      const start = s?.game?.start960;
      this.load({
        white: s?.white ?? "", black: s?.black ?? "", moves: s?.game?.moves ?? [], result: pgnResult(res?.kind),
        ...(start === undefined ? {} : { initial: rules.newGameState(start) }),
      });
      this.resultLine = (res?.kind === "abandoned" ? T("Abandoned") : this.resultText(this.game!.result))
        + (res?.reason ? " — " + reasonText(res.reason) : "");
    }, (e) => { toast(`${T("Could not open the replay.")} ${errorText(e)}`, true); nav.club(); });
  }

  private load(game: PgnGame): void {
    this.game = game;
    this.moves = [...game.moves];
    this.positions = replayMoves(this.moves, game.initial?.start960, game.initial).positions;
    this.ply = this.positions.length - 1;
    this.scrollTop = this.ply > 0 ? Infinity : null;
    this.white = game.white;
    this.black = game.black;
    this.flipped = this.namesAreIds && this.black === player()?.userId;
  }

  private name(id: string, fallbackColor?: Color): string {
    const raw = !this.namesAreIds || id === "hal" ? id : nameOf(id, "");
    if (!raw || raw === "?") return fallbackColor ? colorName(fallbackColor) : "";
    return raw;
  }

  private resultText(result: PgnGame["result"]): string {
    if (result === "*") return T("In progress");
    if (result === "1/2-1/2") return T("Drawn");
    const winner = result === "1-0" ? "white" : "black";
    const name = this.name(winner === "white" ? this.white : this.black);
    return T("{name} won", { name: name && name !== "?" ? name : colorName(winner) });
  }

  private exportPgn(copy: boolean): void {
    if (!this.game) return;
    const pgn = writePgn({ ...this.game, white: this.name(this.white), black: this.name(this.black) });
    if (copy) {
      try { clipboard.writeText(pgn); toast(T("PGN copied.")); }
      catch { toast(T("Could not copy the PGN."), true); }
      return;
    }
    void files.saveAs("chess-game.pgn", pgn, { type: "application/x-chess-pgn" }).catch(() => toast(T("Could not save the PGN."), true));
  }

  private go(ply: number): void {
    this.retry = null;
    const next = Math.max(0, Math.min(this.positions.length - 1, ply));
    if (next === this.ply + 1) sfxForMove(this.moves[this.ply]!.san);
    if (next !== this.ply) ui.announce(next === 0 ? `0 / ${this.positions.length - 1}` : `${this.moveLabel(next - 1)} ${spokenMove(this.moves[next - 1]!.san)}`);
    this.ply = next;
    // Bring the move's scoresheet row into view on the next frame (rows are
    // evenly spaced; the pitch and the sheet's scroll come from the last frame).
    const { pitch, sheet } = this;
    if (!pitch || !sheet) return;
    const top = (next === 0 ? 0 : Math.floor((next - 1 + this.firstBlack()) / 2)) * pitch;
    if (top < sheet.scrollTop || top + pitch > sheet.scrollTop + sheet.clientHeight) {
      this.scrollTop = Math.max(0, top - (sheet.clientHeight - pitch) / 2);
    }
  }

  private firstBlack(): number { return this.game?.initial?.turn === "black" ? 1 : 0; }

  private moveLabel(index: number): string {
    const offset = index + this.firstBlack();
    return `${(this.game?.initial?.fullmove ?? 1) + Math.floor(offset / 2)}${offset % 2 ? "..." : "."}`;
  }

  private beginReview(): void {
    const review: Review = { position: this.reviewPosition(0), marks: [], worker: null, pending: false };
    this.review = review;
    try {
      const search = worker("native/review-worker.js", { type: "module" });
      review.worker = search;
      search.on("message", (mark: ReviewMark) => {
        const move = this.moves[review.marks.length];
        if (this.review === review && review.pending && move) this.recordReviewMark(review, move, mark);
      });
      const fallBack = (reason: string): void => {
        if (review.worker !== search) return;
        console.warn(`Chess review worker: ${reason}`);
        this.stopReviewWorker(review);
      };
      search.on("error", (reason) => {
        // The watchdog also reports entries that are still making progress on a busy device.
        if (!reason.startsWith("the worker is not responding:")) fallBack(reason);
      });
      search.on("stopped", fallBack);
    } catch (error) {
      console.warn(`Chess review worker: ${String(error)}`);
      this.stopReviewWorker(review);
    }
  }

  private stopReviewWorker(review: Review): void {
    const search = review.worker;
    review.worker = null;
    review.pending = false;
    if (search) void search.terminate();
  }

  dispose(): void {
    if (this.review) this.stopReviewWorker(this.review);
  }

  private reviewPosition(ply: number): GameState {
    return replayMoves(this.moves.slice(0, ply), this.game?.initial?.start960, this.game?.initial).game;
  }

  private advanceReview(): void {
    const review = this.review;
    if (!review || review.pending) return;
    const logged = this.moves[review.marks.length];
    if (!logged) return;
    const pos = review.position;
    if (review.worker) {
      // Search needs the board and its rights, but not the growing move log.
      const { board, turn, castling, castlingRooks, epSquare, variant } = pos;
      try {
        review.pending = true;
        review.worker.post({ position: { board, turn, castling, castlingRooks, epSquare, variant }, move: logged });
        return;
      } catch (error) {
        console.warn(`Chess review worker: ${String(error)}`);
        this.stopReviewWorker(review);
      }
    }
    const result = rules.analysePosition(pos, logged, 3, 1500);
    const sign = pos.turn === "white" ? 1 : -1;
    const rawScore = result?.playedScore ?? result?.score ?? 0;
    this.recordReviewMark(review, logged, {
      color: pos.turn,
      loss: result?.playedScore == null ? 0 : result.score - result.playedScore,
      best: result ? rules.sanFor(pos, result.best, false, false) : logged.san,
      evalCp: sign * rawScore,
      bestFrom: result?.best?.from ?? -1,
      bestTo: result?.best?.to ?? -1,
    });
  }

  private recordReviewMark(review: Review, move: LoggedMove, mark: ReviewMark): void {
    review.pending = false;
    review.marks.push(mark);
    rules.makeMove(review.position, { from: move.from, to: move.to, promo: move.promo ?? null }, move.at ?? 0);
    if (review.marks.length === this.moves.length) this.stopReviewWorker(review);
  }

  private startRetry(index: number): void {
    this.go(index);
    this.retry = { index, state: this.reviewPosition(index), selected: -1, focus: null, choices: [], promotions: [], solved: false, reply: null };
  }

  press(x: number, y: number): void {
    this.retrySquare(squareAt(splitLayout().board, this.flipped, x, y));
  }

  private retrySquare(square: number): void {
    const retry = this.retry;
    if (!retry || retry.solved || retry.promotions.length) return;
    if (square < 0) return;
    const moves = retry.choices.filter(move => move.to === square);
    if (moves.length > 1) { retry.promotions = moves; return; }
    if (moves[0]) { this.tryMove(moves[0]); return; }
    retry.selected = square;
    retry.choices = rules.legalMovesFrom(retry.state, square);
  }

  private tryMove(move: Move): void {
    const retry = this.retry;
    if (!retry || retry.solved) return;
    const state = retry.state;
    const from = rules.algebraic(move.from), to = rules.algebraic(move.to);
    const requested = { from, to, promo: move.promo ?? null, san: "" };
    const alternative = rules.analysePosition(state, requested, 3, 900);
    retry.promotions = [];
    if (!alternative || alternative.playedScore === null || alternative.score - alternative.playedScore >= 70) {
      retry.selected = -1;
      retry.choices = [];
      retry.reply = alternative?.playedReply ?? null;
      toast(T("That move still gives up an advantage. Try again."));
      if (retry.reply) ui.announce(`${T("Preview opponent’s move")} · ${spokenMove(retry.reply)}`);
      return;
    }
    const result = rules.makeMove(state, requested, 0);
    if (!result.ok) return;
    retry.solved = true;
    retry.reply = null;
    if (result.san) sfxForMove(result.san);
    ui.announce(T("You found a stronger move."));
  }

  private moveGrade(loss: number): string {
    return loss >= 300 ? T("Blunder") : loss >= 150 ? T("Mistake") : loss >= 85 ? T("Inaccuracy")
      : loss < 12 ? T("Best move") : T("Good move");
  }

  private moveGradeColor(loss: number): string {
    return loss >= 150 ? PALETTE.danger : loss >= 85 ? PALETTE.brass : loss < 12 ? PALETTE.ok : PALETTE.brassHi;
  }

  private formatEval(cp: number): string {
    if (Math.abs(cp) >= 20000) return cp > 0 ? "+M" : "-M";
    const pawns = (cp / 100).toFixed(1);
    return cp > 0 ? `+${pawns}` : pawns;
  }

  private reviewPanel(width: number): void {
    if (!this.moves.length) return;
    const review = this.review;
    if (!review) {
      if (primaryButton("review-game", T("Review game"), { wide: true })) this.beginReview();
      return;
    }
    if (review.marks.length < this.moves.length) {
      ui.label(T("Reviewing moves: {done} of {total}", { done: review.marks.length, total: this.moves.length }), { color: PALETTE.brassHi });
      ui.progress(review.marks.length / Math.max(1, this.moves.length), width);
    } else {
      for (const color of ["white", "black"] as const) {
        const marks = review.marks.filter(mark => mark.color === color);
        if (!marks.length) continue;
        const accuracy = Math.round(marks.reduce((sum, mark) => sum + 100 * Math.exp(-mark.loss / 500), 0) / marks.length);
        ui.label(T("{side} accuracy: {n}%", { side: colorName(color), n: accuracy }), { size: 14.5, weight: "600", color: PALETTE.ink });
      }
    }
    if (this.retry) {
      ui.label(this.retry.solved ? T("You found a stronger move.") : T("Play a stronger move on the board."), { color: this.retry.solved ? PALETTE.ok : PALETTE.brassHi, weight: "600" });
      if (this.retry.reply) ui.label(`${T("Preview opponent’s move")} · ${this.retry.reply}`, { tone: "muted" });
      for (const move of this.retry.promotions) {
        if (ui.id(`retry-promo-${move.promo}`).button(move.promo!.toUpperCase())) this.tryMove(move);
      }
      if (ui.id("retry-done").button(T("Back to review"))) this.go(this.retry.index + 1);
      return;
    }
    const mark = review.marks[this.ply - 1];
    if (mark) {
      ui.row("review-grade-row", () => {
        ui.label(this.moveGrade(mark.loss), { color: this.moveGradeColor(mark.loss), weight: "600", size: 15 });
        if (mark.evalCp !== undefined) ui.label(this.formatEval(mark.evalCp), { color: PALETTE.muted, size: 13.5, weight: "600" });
      }, { spacing: 10, align: "center" });
      if (mark.loss >= 85) {
        ui.row("review-mistake-row", () => {
          if (primaryButton("retry-move", T("Retry this move"))) this.startRetry(this.ply - 1);
          ui.label(T("Stronger move: {move}", { move: mark.best }), { color: PALETTE.ok, size: 14 });
        }, { spacing: 8, width, wrap: true, align: "center" });
      }
    }
    const next = review.marks.findIndex((mark, index) => index >= this.ply && mark.loss >= 85);
    if (next >= 0 && ui.id("next-mistake").button(T("Next mistake"))) this.go(next + 1);
  }

  // The stepping keys always step (the screen has no text field), and take the
  // focus off the buttons so the widgets' own arrow navigation does not hold them.
  action(name: string): void {
    const retry = this.retry;
    if (retry && !retry.solved) {
      if (retry.promotions.length) return;
      if (name === "select" && retry.focus !== null) this.retrySquare(retry.focus);
      const step = RETRY_STEPS[name];
      if (step) { retry.focus = moveFocus(retry.focus ?? (this.flipped ? 59 : 4), this.flipped, ...step); this.dropFocus = true; }
      return;
    }
    const to = name === "left" ? this.ply - 1 : name === "right" ? this.ply + 1
      : name === "row_start" ? 0 : name === "row_end" ? this.positions.length - 1 : null;
    if (to == null) return;
    this.go(to);
    this.dropFocus = true;
  }

  update(): void {
    this.advanceReview();
    if (this.dropFocus) { ui.setFocus(null); this.dropFocus = false; }
    const { scale } = frame();
    const layout = splitLayout();
    topBar(null);
    const pos = this.positions[this.ply];
    if (pos) {
      const retry = this.retry;
      const mark = this.review?.marks[this.ply - 1];
      const arrows: BoardArrow[] = !retry && mark && mark.loss >= 85 && mark.bestFrom != null && mark.bestTo != null && mark.bestFrom >= 0 && mark.bestTo >= 0
        ? [{ from: mark.bestFrom, to: mark.bestTo, color: "rgba(140,175,120,0.85)" }] : [];
      if (retry) drawBoard(layout.board, {
        board: retry.state.board, flipped: this.flipped, check: checkSquare(retry.state),
        ...(retry.solved ? {} : {
          selected: retry.selected,
          focus: retry.focus,
          dests: retry.choices.map(move => ({ to: move.to, cap: !move.isCastle && (retry.state.board[move.to] !== "." || !!move.isEp) })),
        }),
      }, scale);
      else drawBoard(layout.board, { board: pos.board, flipped: this.flipped, last: pos.last, check: pos.check, arrows }, scale);
      if (mark?.evalCp !== undefined && !retry) {
        drawEvalBar(layout.board, mark.evalCp, this.flipped, scale);
      }
      const topColor: Color = this.flipped ? "white" : "black";
      const bottomColor: Color = this.flipped ? "black" : "white";
      const topName = this.name(this.flipped ? this.white : this.black, topColor);
      const bottomName = this.name(this.flipped ? this.black : this.white, bottomColor);
      const size = 16.5 * scale;
      const boardStr = retry ? retry.state.board : pos.board;
      const topText = topName === colorName(topColor) ? topName : `${topName} · ${colorName(topColor)}`;
      const bottomText = bottomName === colorName(bottomColor) ? bottomName : `${bottomName} · ${colorName(bottomColor)}`;
      draw.text(topText, layout.board.x, layout.board.y - 36 * scale, __l10nDrawOptions({ size, color: PALETTE.ink }));
      const topW = draw.measureText(topText, __l10nDrawOptions({ size })).width;
      drawCapturedBar(boardStr, topColor, layout.board.x + layout.board.width, layout.board.y - 35 * scale, layout.board.width - topW - 12 * scale, scale);
      draw.text(bottomText, layout.board.x, layout.board.y + layout.board.height + 12 * scale, __l10nDrawOptions({ size, color: PALETTE.ink }));
      const botW = draw.measureText(bottomText, __l10nDrawOptions({ size })).width;
      drawCapturedBar(boardStr, bottomColor, layout.board.x + layout.board.width, layout.board.y + layout.board.height + 13 * scale, layout.board.width - botW - 12 * scale, scale);
    } else {
      draw.text(T("Loading…"), layout.board.x, layout.board.y, __l10nDrawOptions({ size: 18 * scale, color: PALETTE.muted }));
    }
    const w = Math.min(440, layout.side.width / scale - 14);
    const inner = w - 32;
    scrollPanel("replay-scroll", layout.side, () => {
      ui.column("replay", () => {
        ui.row("replay-top", () => {
          if (ui.id("back").button(this.returnToEvent ? T("Back to event") : T("← Club"))) {
            if (this.returnToEvent) this.returnToEvent();
            else nav.club();
          }
          if (this.game) {
            if (ui.id("save-pgn").button(T("Save PGN"))) this.exportPgn(false);
            if (ui.id("copy-pgn").button(T("Copy PGN"))) this.exportPgn(true);
          }
        }, { spacing: 8, width: w, wrap: true });
        framedPanel("replay-head", w, () => {
          ui.row("replay-title-row", () => {
            ui.label(T("Replay"), { font: __l10nFont("serif"), size: 20, weight: "600", color: PALETTE.brass });
            if (this.resultLine) ui.label(this.resultLine, { tone: "accent", size: 14 });
          }, { spacing: 10, align: "center", width: inner, wrap: true });
          ui.row("replay-controls", () => {
            if (ui.id("first").button("|◀")) this.go(0);
            if (ui.id("prev").button("◀")) this.go(this.ply - 1);
            if (ui.id("next").button("▶")) this.go(this.ply + 1);
            if (ui.id("last").button("▶|")) this.go(this.positions.length - 1);
            if (ui.id("replay-flip").button("⇅", { selected: this.flipped })) this.flipped = !this.flipped;
            ui.label(`${this.ply} / ${Math.max(0, this.positions.length - 1)}`, { tone: "muted" });
          }, { spacing: 6, align: "center", width: inner, wrap: true });
          this.reviewPanel(inner);
        }, 10);
        framedPanel("replay-sheet-panel", w, () => {
          panelTitle(T("Scoresheet"));
          const scrollTo = this.scrollTop == null ? undefined : { scrollTo: { top: this.scrollTop, behavior: this.scrollTop === Infinity ? "instant" as const : "smooth" as const } };
          this.scrollTop = null;
          const tops: number[] = [];
          const sheet = ui.scrollArea("replay-moves", { width: inner, height: 240 }, () => {
            for (let rowIndex = 0; rowIndex * 2 < this.moves.length + this.firstBlack(); rowIndex++) {
              const whiteIndex = rowIndex * 2 - this.firstBlack();
              const row = ui.row(`mv-${rowIndex}`, () => {
                ui.column(`mv-num-${rowIndex}`, () => ui.label(this.moveLabel(Math.max(0, whiteIndex)), { tone: "muted" }), { width: 34 });
                for (const i of [whiteIndex, whiteIndex + 1]) {
                  const move = this.moves[i];
                  if (!move) continue;
                  const mk = this.review?.marks[i];
                  const badge = mk && mk.loss >= 300 ? " ??" : mk && mk.loss >= 150 ? " ?" : mk && mk.loss >= 85 ? " ?!" : "";
                  if (ui.id(`ply-${i + 1}`).button(`${move.san}${badge}`, { selected: this.ply === i + 1 })) this.go(i + 1);
                }
              }, { spacing: 6, align: "center" });
              if (rowIndex < 2) tops.push(row.y);
            }
          }, scrollTo);
          if (tops.length >= 2 && tops[1]! - tops[0]! > 0) this.pitch = tops[1]! - tops[0]!;
          this.sheet = sheet;
        }, 8);
      }, { spacing: 12 });
    });
  }
}
