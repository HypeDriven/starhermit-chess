import { files, frame } from "starhermit:engine";
import { player } from "starhermit:platform";
import * as ui from "starhermit:ui";
import { drawBoard, PALETTE, squareAt, type DragVisual } from "./board.js";
import { archivedHistory, localHistory } from "./chess-history.js";
import { addOpeningGame, count, gameInsights, openingKey, openingNames, openingRows,
  type Continuation, type FinishedGame, type Insights, type OpeningIndex, type PersonalCounts } from "./game-statistics.js";
import { colorName, T } from "./i18n.js";
import { moveSquares, checkSquare, replayMoves, rules, type Color, type LoggedMove, type Move } from "./rules.js";
import { nav, scrollPanel, splitLayout, type Screen } from "./shell.js";
import { framedPanel, panelTitle, topBar, wdlBar } from "./style.js";
import { CONTROLS, controlLabel, type TimeControlKey } from "./time-controls.js";

export type AnalyticsPage = "explorer" | "insights";
interface Reference { gameCount: number; positions: Record<string, Continuation[]> }
let reference: Reference | null = null;
function referenceGames(): Reference {
  if (!reference) reference = files.readJson("assets/opening-reference.json") as unknown as Reference;
  return reference;
}

function personalCount(c: PersonalCounts): number { return c.won + c.drawn + c.lost; }

function explorerLayout(): ReturnType<typeof splitLayout> {
  const layout = splitLayout();
  const { scale } = frame();
  if (layout.side.y < layout.board.y) return layout;
  const inset = 10 * scale;
  const size = Math.max(1, layout.board.width - 2 * inset);
  return {
    board: { x: layout.board.x + inset, y: layout.board.y - 28 * scale, width: size, height: size },
    side: { ...layout.side, y: layout.side.y - 78 * scale, height: layout.side.height + 78 * scale },
  };
}

function controlText(key: string): string {
  if (key === "practice") return T("Practice · untimed");
  if (key === "practice960") return T("Chess960 practice · untimed");
  return CONTROLS.includes(key as TimeControlKey) ? controlLabel(key as TimeControlKey) : T("Other time control");
}

export class AnalyticsScreen implements Screen {
  private page: AnalyticsPage;
  private corpus: "reference" | "personal" = "reference";
  private games: FinishedGame[];
  private personal: OpeningIndex = new Map();
  private indexed = 0;
  private querying: boolean;
  private missingArchive = false;
  private disposed = false;
  private names = openingNames(rules);
  private moves: LoggedMove[] = [];
  private position = rules.newGameState();
  private start960: number | undefined;
  private selected = -1;
  private options: Move[] = [];
  private promotion: Move[] = [];
  private sideFilter = 0;
  private controlFilter = "";
  private insightCache: { key: string; data: Insights } | null = null;
  private flipped = false;
  private dragState: { from: number; piece: string; startX: number; startY: number; x: number; y: number; active: boolean } | null = null;

  constructor(page: AnalyticsPage) {
    this.page = page;
    this.games = localHistory();
    this.querying = !!player();
    if (this.querying) void archivedHistory(games => {
      if (this.disposed) return;
      for (const game of games) {
        if (this.games.some(existing => existing.id === game.id)) continue;
        this.games.push(game);
      }
    }).catch(() => { this.missingArchive = true; }).finally(() => { this.querying = false; });
  }

  dispose(): void { this.disposed = true; }

  private changeSource(source: "reference" | "personal"): void {
    this.corpus = source;
    if (source === "reference" && this.start960 !== undefined) this.resetPosition(undefined);
    this.selected = -1;
    this.options = [];
  }

  private resetPosition(start960: number | undefined): void {
    this.start960 = start960;
    this.moves = [];
    this.position = rules.newGameState(start960);
    this.selected = -1;
    this.options = [];
    this.promotion = [];
  }

  private play(from: string, to: string, promo: string | null): void {
    const played = rules.makeMove(this.position, { from, to, promo }, 0);
    if (!played.ok) return;
    this.moves.push({ from, to, promo, san: played.san ?? "" });
    this.selected = -1;
    this.options = [];
    this.promotion = [];
  }

  private undo(): void {
    this.moves.pop();
    this.position = replayMoves(this.moves, this.start960).game;
    this.selected = -1;
    this.options = [];
    this.promotion = [];
  }

  press(x: number, y: number): void {
    if (this.page !== "explorer" || this.promotion.length) return;
    const square = squareAt(explorerLayout().board, this.flipped, x, y);
    if (square < 0) { this.dragState = null; return; }
    const matches = this.options.filter(move => move.to === square);
    if (matches.length > 1) { this.dragState = null; this.promotion = matches; return; }
    if (matches[0]) {
      this.dragState = null;
      this.play(rules.algebraic(matches[0].from), rules.algebraic(matches[0].to), matches[0].promo ?? null);
      return;
    }
    const p = this.position.board[square]!;
    if (p !== "." && rules.pieceColor(p) === this.position.turn) {
      if (square !== this.selected) {
        this.selected = square;
        this.options = rules.legalMovesFrom(this.position, this.selected);
      }
      this.dragState = { from: square, piece: p, startX: x, startY: y, x, y, active: false };
      return;
    }
    this.dragState = null;
    this.selected = -1;
    this.options = [];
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
    if (!d || !d.active || this.page !== "explorer") return;
    const square = squareAt(explorerLayout().board, this.flipped, x, y);
    if (square < 0 || square === d.from) return;
    const matches = this.options.filter(move => move.to === square);
    if (matches.length > 1) this.promotion = matches;
    else if (matches[0]) this.play(rules.algebraic(matches[0].from), rules.algebraic(matches[0].to), matches[0].promo ?? null);
  }

  private pageButtons(width: number): void {
    ui.row("analytics-nav", () => {
      if (ui.id("analytics-back").button(T("← Club"))) nav.club();
      if (this.page === "explorer") {
        if (ui.id("to-insights").button(T("Insights"))) this.page = "insights";
      } else if (ui.id("to-explorer").button(T("Opening explorer"))) this.page = "explorer";
    }, { spacing: 7, width, wrap: true });
  }

  private explorer(width: number): void {
    const key = openingKey(this.position, rules);
    const reference = referenceGames();
    const rows = this.corpus === "reference" ? reference.positions[key] ?? [] : openingRows(this.personal, key);
    const total = rows.reduce((n, row) => n + count(row), 0);
    ui.label(T("Opening explorer"), { size: 22, weight: "600" });
    ui.row("explorer-source", () => {
      if (ui.id("historic-games").button(T("Historic games"), { selected: this.corpus === "reference" })) this.changeSource("reference");
      if (ui.id("my-games").button(T("My games"), { selected: this.corpus === "personal" })) this.changeSource("personal");
    }, { spacing: 7, width, wrap: true });
    ui.paragraph(this.corpus === "reference"
      ? T("Sample of {n} historic world championship games.", { n: reference.gameCount })
      : T("Your finished online and practice games."), width);
    if (this.corpus === "personal" && (this.querying || this.indexed < this.games.length)) ui.label(T("Loading past games…"), { tone: "muted" });
    if (this.corpus === "personal" && this.missingArchive) ui.paragraph(T("Online archive unavailable. Showing games on this device."), width);
    if (this.corpus === "personal") {
      const variants = [...new Set(this.games.flatMap(game => game.start960 === undefined ? [] : [game.start960]))].sort((a, b) => a - b);
      if (variants.length) {
        const current = this.start960 === undefined ? 0 : variants.indexOf(this.start960) + 1;
        const selected = ui.select(T("Starting position"), current, [T("Standard chess"), ...variants.map(n => T("Chess960 · Position {n}", { n }))]);
        if (selected !== current) this.resetPosition(variants[selected - 1]);
      }
    }
    ui.row("explorer-position", () => {
      if (ui.id("explorer-previous").button(T("Previous move"), { disabled: !this.moves.length })) this.undo();
      if (ui.id("explorer-flip").button("⇅", { selected: this.flipped })) this.flipped = !this.flipped;
      ui.label(this.moves.at(-1)?.san ?? T("Starting position"), { tone: "accent" });
    }, { spacing: 8, align: "center", width, wrap: true });
    const name = this.names.get(key);
    if (name) ui.label(name, { weight: "600", color: PALETTE.brassHi });
    if (!rows.length) ui.paragraph(T("No recorded moves from this position. You can still play a move on the board."), width);
    const barW = Math.max(80, width - 84);
    for (const move of rows) {
      const plays = count(move);
      ui.row(`continuation-${move.from}${move.to}${move.promo ?? ""}`, () => {
        if (ui.id(`branch-${move.from}${move.to}${move.promo ?? ""}`).button(move.san)) this.play(move.from, move.to, move.promo);
        ui.column(`opening-outcomes-${move.from}${move.to}${move.promo ?? ""}`, () => {
          ui.label(T("{n} played · {share}%", { n: plays, share: Math.round(plays * 100 / total) }), { size: 13.5, weight: "600" });
          wdlBar(`wdl-${move.from}${move.to}${move.promo ?? ""}`, move.white, move.draw, move.black, barW, ["wdl-white", "wdl-draw", "wdl-black"]);
          ui.paragraph(T("White {white} · Draw {draw} · Black {black}", { white: move.white, draw: move.draw, black: move.black }), barW, { size: 12.5, tone: "muted" });
        }, { spacing: 3 });
      }, { spacing: 8, align: "center" });
    }
  }

  private insights(width: number): void {
    ui.label(T("Insights"), { size: 22, weight: "600" });
    if (this.querying) ui.label(T("Loading past games…"), { tone: "muted" });
    if (this.missingArchive) ui.paragraph(T("Online archive unavailable. Showing games on this device."), width);
    if (!this.games.length) {
      ui.paragraph(T("Finish a game to see results by opening, color, and time control."), width);
      return;
    }
    const controls = Array.from(new Set(this.games.map(game => game.control))).sort();
    const side: Color | undefined = this.sideFilter === 1 ? "white" : this.sideFilter === 2 ? "black" : undefined;
    const selectedControl = this.controlFilter;
    const cacheKey = `${this.games.length}:${this.sideFilter}:${selectedControl}`;
    if (cacheKey !== this.insightCache?.key) this.insightCache = { key: cacheKey, data: gameInsights(this.games, {
      ...(side ? { side } : {}), ...(selectedControl ? { control: selectedControl } : {}),
    }, this.names, rules) };
    const stats = this.insightCache.data;
    this.sideFilter = ui.select(T("Color"), this.sideFilter, [T("All colors"), colorName("white"), colorName("black")]);
    const controlIndex = ui.select(T("Time control"), controls.indexOf(selectedControl) + 1, [T("All time controls"), ...controls.map(controlText)]);
    this.controlFilter = controls[controlIndex - 1] ?? "";
    const total = personalCount(stats.results);
    ui.label(total === 1 ? T("1 finished game") : T("{n} finished games", { n: total }), { weight: "600", size: 16 });
    this.resultRow("total", stats.results, width);
    const sections: { key: string; title: string; rows: [string, PersonalCounts][] }[] = [
      { key: "opening", title: T("By opening"), rows: [...stats.openings].map(([name, counts]) => [name || T("Other openings"), counts]) },
      { key: "color", title: T("By color"), rows: [...stats.colors].map(([color, counts]) => [colorName(color), counts]) },
      { key: "control", title: T("By time control"), rows: [...stats.controls].map(([control, counts]) => [controlText(control), counts]) },
    ];
    for (const section of sections) framedPanel(`insight-card-${section.key}`, width, () => {
      panelTitle(section.title);
      section.rows.sort((a, b) => personalCount(b[1]) - personalCount(a[1]) || a[0].localeCompare(b[0]));
      for (const [index, [label, counts]] of section.rows.entries()) ui.column(`insight-${section.key}-${index}`, () => {
        ui.paragraph(label, width - 36, { weight: "600" });
        this.resultRow(`${section.key}-${index}`, counts, width - 36);
      }, { spacing: 3 });
    }, 8);
  }

  private resultRow(id: string, counts: PersonalCounts, width: number): void {
    wdlBar(`ins-bar-${id}`, counts.won, counts.drawn, counts.lost, Math.min(260, width), ["wdl-win", "wdl-draw", "wdl-loss"]);
    ui.label(T("Won {won} · Drawn {drawn} · Lost {lost}", { ...counts }), { tone: "muted", size: 13 });
  }

  update(): void {
    for (let i = 0; i < 3 && this.indexed < this.games.length; i++) addOpeningGame(this.personal, this.games[this.indexed++]!, rules);
    const { width, height, scale, safeArea } = frame();
    topBar(null);
    const layout = explorerLayout();
    if (this.page === "explorer") {
      const board = this.position.board;
      const last = this.moves.at(-1);
      const dragVisual: DragVisual | null = this.dragState?.active ? {
        from: this.dragState.from, piece: this.dragState.piece, x: this.dragState.x, y: this.dragState.y,
        over: squareAt(layout.board, this.flipped, this.dragState.x, this.dragState.y),
      } : null;
      drawBoard(layout.board, {
        board, flipped: this.flipped, selected: this.selected, check: checkSquare(this.position),
        last: last ? moveSquares(last) : null, drag: dragVisual,
        dests: this.options.map(move => ({ to: move.to, cap: !move.isCastle && (board[move.to] !== "." || !!move.isEp), castle: !!move.isCastle })),
      }, scale);
    }
    const pageWidth = Math.min(620 * scale, width - safeArea.left - safeArea.right - 32 * scale);
    const side = this.page === "explorer" ? layout.side
      : { x: (width - pageWidth) / 2, y: safeArea.top + 71 * scale, width: pageWidth, height: height - safeArea.bottom - 78 * scale };
    const panelW = Math.min(580, side.width / scale - 16);
    scrollPanel(`analytics-${this.page}`, side, () => {
      ui.column("chess-analytics", () => {
        this.pageButtons(panelW);
        if (this.page === "explorer") framedPanel("explorer-card", panelW, () => this.explorer(panelW - 32), 10);
        else framedPanel("insights-card", panelW, () => this.insights(panelW - 32), 10);
      }, { spacing: 10, width: panelW });
    });
    if (this.promotion.length) {
      const open = ui.dialog("explorer-promote", T("Choose promotion"), true, () => {
        ui.row("explorer-promotion-choices", () => {
          for (const move of this.promotion) {
            if (ui.id(`explorer-promo-${move.promo}`).button(move.promo!.toUpperCase())) {
              this.play(rules.algebraic(move.from), rules.algebraic(move.to), move.promo ?? null);
            }
          }
        }, { spacing: 8 });
      });
      if (!open) this.promotion = [];
    }
  }
}
