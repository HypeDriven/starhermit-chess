import { localizedStyle as __l10nStyle } from "./l10n/font.js";
import { localizedDrawOptions as __l10nDrawOptions } from "./l10n/font.js";
// localization-runtime:attached
import { localizedFont as __l10nFont } from "./l10n/font.js";
// The game screen. Online it talks to the platform's game socket; offline
// practice runs server.js itself as a local authority, so both paths receive
// the same broadcasts and this screen has one code path.
import { frame, type JsonValue } from "starhermit:engine";
import * as draw from "starhermit:draw";
import * as ui from "starhermit:ui";
import {
  chat, connectGame, gameInfo, leaderboards, player, sessions, voice,
  type ChatChannel, type ChatMessage,
} from "starhermit:platform";
import { authority } from "starhermit:script";
import { storage } from "starhermit:storage";
import { drawBoard, drawCapturedBar, moveFocus, PALETTE, squareAt, type DragVisual } from "./board.js";
import { rememberOnline, rememberPractice } from "./chess-history.js";
import { gameOutcome } from "./game-statistics.js";
import type { PracticeBot } from "./bots.js";
import { hintFor, hintText, markSeen, type HintId } from "./hints.js";
import { achievementText, colorName, fmtLeft, reasonText, spokenMove, spokenSquare, T } from "./i18n.js";
import { pgnResult } from "./pgn.js";
import { checkSquare, moveSquares, replayMoves, rules, type Color, type GameState, type LoggedMove, type Move } from "./rules.js";
import { sfx, sfxForMove } from "./sfx.js";
import { errorText, loadName, nameOf, nav, scrollPanel, short, splitLayout, toast, type Screen } from "./shell.js";
import { framedPanel, note, panelTitle, primaryButton, topBar } from "./style.js";
import { clockText, controlLabel, controlSettings, platformNow, type TimeControlKey } from "./time-controls.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const PRACTICE_ME = "you";
const PRACTICE_HAL = "hal";

// -- The practice game kept on the device -------------------------------------------
// Offline practice survives leaving the table: its colour and moves are kept
// after every move and replayed by server.js when the player resumes.
interface KeptPractice {
  humanWhite: boolean;
  start960?: number;
  bot?: PracticeBot;
  moves: { from: string; to: string; promo: string | null }[];
}
const KEPT_KEY = "practice.game";
let kept: KeptPractice | null | undefined; // read once, then kept in step with storage
function keptPractice(): KeptPractice | null {
  if (kept === undefined) {
    try {
      const k = storage.getJson(KEPT_KEY) as KeptPractice | null;
      kept = k && Array.isArray(k.moves) ? k : null;
    } catch { kept = null; }
  }
  return kept;
}
function keepPractice(k: KeptPractice | null): void {
  kept = k;
  try { if (k) storage.setJson(KEPT_KEY, k as unknown as JsonValue); else storage.remove(KEPT_KEY); }
  catch { /* practice just is not kept */ }
}
/** Whether there is a practice game to resume. */
export function hasKeptPractice(): boolean { return keptPractice() != null; }

/** server.js publicSessionView. */
interface View {
  white: string;
  black: string;
  ratings: { white: number; black: number };
  board: string;
  start960?: number | null;
  turn: Color;
  moves: LoggedMove[];
  status: "active" | "finished";
  result: { kind: string; reason: string; at?: number } | null;
  deadline: number;
  control?: TimeControlKey;
  clock?: Record<Color, number> | null;
  drawOfferBy: Color | null;
  ai: Color | null;
  aiName: string | null;
  bot?: PracticeBot | null;
}

interface Link {
  send(cmd: JsonValue): boolean;
  close(): void;
}

type Pending = { at: number; data: { [k: string]: JsonValue } };
type PlannedMove = { from: string; to: string; promo: string | null };
type ConditionalLine = { expect: PlannedMove; reply: PlannedMove };
type ConditionalPlan = { game: GameState; ply: number; expect: PlannedMove | null };

const RULE_MESSAGES = [
  "Malformed square.", "Invalid promotion piece.", "Promotion piece required (q, r, b or n).",
  "Illegal move.", "No such session.", "You are not a player in this game.", "Game is over.",
  "Not your turn.", "Draw already offered.", "No draw offer to accept.", "No draw offer to decline.",
  "Conditional replies are only available while waiting in a Daily game.", "Invalid conditional reply.",
  "You can save up to eight conditional replies.",
  "Command rejected.",
];

export class TableScreen implements Screen {
  private link: Link;
  private view: View | null = null;
  private game: GameState = rules.newGameState();
  private me: string;
  private selected = -1;
  private dests: Move[] = [];
  private manualFlip = false;
  private dragState: { from: number; piece: string; startX: number; startY: number; x: number; y: number; active: boolean } | null = null;
  /** The first-time hint for this position ("" until worked out) and the one shown. */
  private hint: HintId | null | "" = "";
  private shownHint: HintId | null = null;
  private sheetMoves = -1;
  private chatSeen = -1;
  private focus: number | null = null;
  private promo: { from: number; to: number } | null = null;
  private confirm: "resign" | "draw" | null = null;
  private over: { title: string; reason: string; rating: string; rank: string } | null = null;
  private awaitingEcho = false;
  private botPly = -1;
  private awaitingConditional = false;
  private conditionalPlan: ConditionalPlan | null = null;
  private conditionalLines: ConditionalLine[] = [];
  private conn: "connecting" | "open" | "reconnecting" | "closed" = "connecting";
  private oppOnline: boolean | null = null;
  private warned = false;
  private queue: Pending[] = [];
  private eloBefore: number | null = null;
  private replaysEnabled = true;
  // table talk (online, human opponents only)
  private channel: ChatChannel | null = null;
  private messages: ChatMessage[] = [];
  private draft = "";
  private conversationId: string | null = null;
  private voiceOn = false;
  private failure = "";

  constructor(private readonly sessionId: string | null, resume = false, start960?: number, bot?: PracticeBot) {
    const p = player();
    this.me = sessionId ? p!.userId : PRACTICE_ME;
    if (!sessionId && !resume) keepPractice(null);
    this.link = sessionId ? this.connect(sessionId) : this.practice(p?.displayName ?? T("You"), resume ? keptPractice() : null, start960, bot);
  }

  // -- Connections ----------------------------------------------------------------
  private connect(sessionId: string): Link {
    const socket = connectGame(sessionId);
    socket.on("open", () => { this.conn = "open"; socket.sendCommand({ type: "sync" }); });
    socket.on("disconnected", () => { this.conn = "reconnecting"; });
    socket.on("resumed", () => { socket.sendCommand({ type: "sync" }); });
    socket.on("stopped", (reason) => {
      this.conn = "closed";
      if (reason === "build-mismatch") toast(T("The game was updated — restart it to keep playing."), true);
    });
    socket.on("game", (data) => this.receive(data));
    socket.on("error", (message) => this.refused(message));
    socket.on("presence", (userId, online) => { if (userId !== this.me) this.oppOnline = online; });
    socket.on("abandoned", () => { toast(reasonText("abandoned")); });
    socket.on("achievement", (data) => {
      const text = T("Achievement unlocked: {name}", { name: achievementText(data as unknown as { key: string; name: string }).name });
      toast(text);
      sfx("promote");
      ui.announce(text);
    });
    sessions.get(sessionId).then(async (s) => {
      if (!s) return;
      for (const pl of s.players) loadName(pl.userId);
      // A finished game's conversation is closed to its players (403s).
      if (s.chatConversationId && s.status === "active") await this.openChat(s.chatConversationId);
    }, () => { /* the board works without the session's details */ });
    gameInfo().then((info) => {
      this.eloBefore = info.me?.elo ?? null;
      this.replaysEnabled = info.replaysEnabled;
    }, () => { /* rating lines stay empty */ });
    return { send: (c) => socket.sendCommand(c), close: () => socket.close() };
  }

  private practice(myName: string, resumeFrom: KeptPractice | null, start960?: number, bot?: PracticeBot): Link {
    const setup = resumeFrom ? { resumePractice: resumeFrom as unknown as JsonValue } : {
      ...(start960 == null ? {} : { start960 }), ...(bot ? { bot } : {}),
    };
    const a = authority("server.js", {
      context: {
        sessionId: "practice",
        players: [{ id: PRACTICE_ME, name: myName }, { id: PRACTICE_HAL, name: "hal", ai: true }],
        // server.js replays a kept game's moves (createSession's resumePractice).
        sessionState: setup,
        playerStates: {},
      },
      player: PRACTICE_ME,
    });
    a.on("open", () => { this.conn = "open"; });
    a.on("game", (data) => this.receive(data));
    a.on("error", (message) => { if (this.conn === "open") this.refused(message); else this.failure = message; });
    a.on("stopped", (reason) => {
      if (reason !== "failed") return;
      this.conn = "closed";
      if (resumeFrom) keepPractice(null); // a kept game that no longer replays is dropped
      toast(T("Practice could not start."), true);
    });
    return { send: (c) => a.sendCommand(c), close: () => a.close() };
  }

  private async openChat(conversationId: string): Promise<void> {
    if (this.view?.ai) return;
    try {
      const page = await chat.messages(conversationId, { pageSize: 30 });
      this.messages = page.items.slice().sort((a, b) => a.sentAt - b.sentAt);
    } catch { /* start empty */ }
    this.conversationId = conversationId;
    this.channel = chat.subscribe(conversationId);
    this.channel.on("message", (m) => {
      if (this.messages.some((x) => x.id === m.id)) return;
      this.messages.push(m);
      if (this.messages.length > 60) this.messages.shift();
      if (m.senderId !== this.me) sfx("chat");
    });
  }

  dispose(): void {
    this.link.close();
    this.channel?.close();
    if (this.voiceOn) void voice.leave();
  }

  // -- Server messages --------------------------------------------------------------
  private receive(raw: JsonValue): void {
    const data = raw as { [k: string]: JsonValue };
    // hal answers inside the same invocation as the move it answers; a short
    // pause makes the reply read as a reply. Later messages keep their order.
    const halMove = data.type === "moved" && this.view?.ai && data.by === this.view.ai;
    const last = this.queue.length ? this.queue[this.queue.length - 1]!.at : 0;
    const at = halMove ? Math.max(last, frame().time) + 0.45 + Math.random() * 0.5 : last;
    if (at > frame().time || this.queue.length) this.queue.push({ at, data });
    else this.apply(data);
  }

  private apply(data: { [k: string]: JsonValue }): void {
    switch (data.type) {
      case "state":
        this.setView(data as unknown as View);
        break;
      case "event-state":
        if (this.sessionId) nav.events(this.sessionId);
        break;
      case "moved": {
        this.awaitingEcho = false;
        sfxForMove(String(data.san));
        this.setView(data.view as unknown as View);
        const move = spokenMove(String(data.san));
        ui.announce(data.by === this.myColor() ? T("You played {move}", { move }) : T("{name} played {move}", { name: this.oppName(), move }));
        break;
      }
      case "conditionals":
        if (data.ply === this.view?.moves.length) {
          this.conditionalLines = data.lines as unknown as ConditionalLine[];
          if (this.awaitingConditional) {
            ui.announce(T("Conditional reply saved."));
          }
        }
        this.awaitingConditional = false;
        break;
      case "game-over":
        this.setView(data.view as unknown as View);
        this.finished();
        break;
      case "draw-offered":
        // Platform messages arrive frozen in browsers: replace, never mutate.
        if (this.view) this.view = { ...this.view, drawOfferBy: data.by as Color };
        if (data.by !== this.myColor()) {
          sfx("drawOffer");
          ui.announce(T("{name} offers a draw", { name: this.oppName() }), { politeness: "assertive" });
        }
        break;
      case "draw-declined":
        if (this.view) this.view = { ...this.view, drawOfferBy: null };
        if (data.by !== this.myColor()) toast(this.view?.aiName === "hal" ? T("hal declines the draw.") : T("{name} declines the draw.", { name: this.oppName() }));
        break;
    }
  }

  private refused(message: string): void {
    console.warn(`refused: ${message}`);
    this.awaitingEcho = false;
    this.awaitingConditional = false;
    sfx("illegal");
    toast(RULE_MESSAGES.includes(message) ? T(message) : message, true);
  }

  private setView(v: View): void {
    const first = !this.view;
    if (this.view?.moves.length !== v.moves.length || v.status !== "active") {
      this.conditionalLines = [];
      this.awaitingConditional = false;
    }
    this.conditionalPlan = null;
    this.view = v;
    const result = v.status === "finished" ? gameOutcome(v.result?.kind) : null;
    const side = v.white === this.me ? "white" : v.black === this.me ? "black" : null;
    if (result && side && this.sessionId) rememberOnline(this.sessionId, this.me, v.moves, result, side,
      v.control ?? (v.start960 == null ? "default" : "chess960"), v.start960 ?? undefined);
    if (!this.sessionId) {
      if (result && side) rememberPractice(v.moves, result, side, v.result?.at, v.start960 ?? undefined);
      keepPractice(v.status === "active" && (v.moves.length > 0 || v.start960 != null || v.bot) ? {
        humanWhite: v.white === PRACTICE_ME,
        ...(v.start960 != null ? { start960: v.start960 } : {}),
        ...(v.bot ? { bot: v.bot } : {}),
        moves: v.moves.map((m) => ({ from: m.from, to: m.to, promo: m.promo ?? null })),
      } : null);
    }
    this.game = replayMoves(v.moves, v.start960 ?? undefined).game;
    this.hint = "";
    this.selected = -1;
    this.dests = [];
    this.promo = null;
    if (first && v.status === "finished" && v.result) this.finished(false);
  }

  private playStyledReply(): void {
    const v = this.view;
    if (this.sessionId || !v?.bot || v.status !== "active" || v.turn !== v.ai || this.botPly === v.moves.length) return;
    const move = rules.styledPracticeMove(this.game, v.bot);
    if (!move) return;
    this.botPly = v.moves.length;
    if (!this.link.send({ type: "practice-ai-move", ply: this.botPly, from: rules.algebraic(move.from),
      to: rules.algebraic(move.to), promo: move.promo ?? null })) this.botPly = -1;
  }

  private finished(withSound = true): void {
    const v = this.view!;
    const res = v.result!;
    const mine = this.myColor();
    const won = res.kind === mine, drawn = res.kind === "draw";
    const decided = res.kind === "white" || res.kind === "black";
    if (withSound && (decided || drawn)) sfx(drawn ? "draw" : won ? "win" : "lose");
    this.over = {
      title: drawn ? T("Drawn") : !decided ? T("Abandoned") : won ? T("You won") : T("You lost"),
      reason: reasonText(res.reason),
      rating: "",
      rank: "",
    };
    if (withSound) ui.announce(`${this.over.title}, ${this.over.reason}`, { politeness: "assertive" });
    // The platform closes the session's conversation with the game: stop polling it.
    this.channel?.close();
    this.channel = null;
    if (!this.sessionId) return;
    const over = this.over;
    const before = this.eloBefore;
    // The platform publishes the new rating as the session ends; ask a moment later.
    setTimeout(() => {
      gameInfo().then((info) => {
        const elo = info.me?.elo;
        if (elo == null) return;
        const d = before == null ? null : elo - before;
        over.rating = T("Rating: {elo}", { elo }) + (d == null ? "" : ` (${d >= 0 ? "+" : ""}${d})`);
      }, () => { /* no rating line */ });
      if (v.ai && won) this.practiceRank(over);
    }, 1500);
  }

  private async practiceRank(over: { rank: string }): Promise<void> {
    try {
      const board = (await leaderboards.list()).find((b) => b.key === "practice-wins");
      if (!board) return;
      const page = await leaderboards.entries(board.id, { pageSize: 100 });
      const mine = page.items.find((e) => e.userId === this.me);
      if (mine) over.rank = T("Practice wins: {score} — rank #{rank}", { score: mine.score, rank: mine.rank });
    } catch { /* no rank line */ }
  }

  // -- Helpers ----------------------------------------------------------------------------
  private myColor(): Color | null {
    const v = this.view;
    if (!v) return null;
    return v.white === this.me ? "white" : v.black === this.me ? "black" : null;
  }
  private oppName(): string {
    return this.view ? this.seatName(this.myColor() === "white" ? "black" : "white") : "…";
  }
  private seatName(color: Color): string {
    const v = this.view;
    if (!v) return "…";
    if (v.ai === color) return v.aiName ?? "hal";
    return nameOf(v[color], colorName(color));
  }
  /** The first-time hint while it is my move (see hints.ts). */
  private hintLine(width: number): void {
    const mine = this.myColor();
    if (!this.canMove() || !mine) { this.shownHint = null; return; }
    if (this.hint === "") this.hint = hintFor(this.game, mine, !!this.sessionId);
    this.shownHint = this.hint;
    if (this.hint) ui.paragraph(hintText(this.hint), width, { size: 14 });
  }
  private canMove(): boolean {
    const v = this.view;
    return !!v && v.status === "active" && v.turn === this.myColor() && !this.awaitingEcho && !this.queue.length;
  }
  private canPlan(): boolean {
    const v = this.view;
    return !!this.sessionId && !!v && this.conn === "open" && v.status === "active" && !v.ai && !v.clock
      && this.myColor() !== null && v.turn !== this.myColor();
  }
  private flipped(): boolean { return (this.myColor() === "black") !== this.manualFlip; }

  // -- Input ----------------------------------------------------------------------------
  private clickSquare(i: number): void {
    if (i < 0 || (!this.canMove() && !this.conditionalPlan)) return;
    const game = this.conditionalPlan?.game ?? this.game;
    const p = game.board[i]!;
    if (this.selected >= 0) {
      const moves = this.dests.filter((m) => m.to === i);
      if (moves.length) {
        if (moves.some((m) => m.promo)) this.promo = { from: this.selected, to: i };
        else this.sendMove(this.selected, i, null);
        return;
      }
    }
    if (p !== "." && rules.pieceColor(p) === game.turn && i !== this.selected) {
      this.selected = i;
      this.dests = rules.legalMovesFrom(game, i);
      sfx("select");
      return;
    }
    this.selected = -1;
    this.dests = [];
  }

  private sendMove(from: number, to: number, promo: string | null): void {
    if (this.conditionalPlan) {
      this.planMove({ from: rules.algebraic(from), to: rules.algebraic(to), promo });
      return;
    }
    const sent = this.link.send({ type: "move", from: rules.algebraic(from), to: rules.algebraic(to), promo });
    if (!sent) { toast(T("Too fast — try again."), true); return; }
    if (this.shownHint) markSeen(this.shownHint);
    this.awaitingEcho = true;
    this.selected = -1;
    this.dests = [];
    this.promo = null;
  }

  private finishPlan(): void {
    this.conditionalPlan = null;
    this.selected = -1;
    this.dests = [];
    this.promo = null;
  }

  private planMove(move: PlannedMove): void {
    const plan = this.conditionalPlan!;
    if (!plan.expect) {
      const result = rules.makeMove(plan.game, move, 0);
      if (!result.ok || result.gameOver) {
        this.finishPlan();
        toast(T("That move ends the game. Choose a different condition."));
        return;
      }
      plan.expect = move;
      this.selected = -1;
      this.dests = [];
      this.promo = null;
      ui.announce(T("Choose your reply on the preview board."));
      return;
    }
    if (!this.link.send({ type: "save-conditional", ply: plan.ply, expect: plan.expect, reply: move })) {
      toast(T("Too fast — try again."), true);
      return;
    }
    this.awaitingConditional = true;
    this.finishPlan();
  }

  press(x: number, y: number): void {
    if (this.promo || this.confirm || this.over) return;
    this.focus = null;
    const sq = squareAt(splitLayout().board, this.flipped(), x, y);
    if (sq < 0 || (!this.canMove() && !this.conditionalPlan)) {
      this.dragState = null;
      return;
    }
    const game = this.conditionalPlan?.game ?? this.game;
    const p = game.board[sq]!;
    const isMyPiece = p !== "." && rules.pieceColor(p) === game.turn;
    const isTarget = this.selected >= 0 && this.dests.some((m) => m.to === sq);
    if (isTarget) {
      this.dragState = null;
      this.clickSquare(sq);
      return;
    }
    if (isMyPiece) {
      if (sq !== this.selected) {
        this.selected = sq;
        this.dests = rules.legalMovesFrom(game, sq);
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
    if (target >= 0 && target !== d.from && this.dests.some((m) => m.to === target)) {
      this.clickSquare(target);
    }
  }

  action(name: string): void {
    if (this.promo || this.confirm || this.over || ui.capturingKeys()) return;
    // The board owns the arrows and Select once it has the focus square
    // (update() keeps the widgets unfocused); Tab or Back hands them back.
    if (this.focus == null && ui.focused() !== null) return;
    const f = this.flipped();
    const at = this.focus ?? (this.selected >= 0 ? this.selected : (f ? 60 : 4));
    switch (name) {
      case "up": this.focus = moveFocus(at, f, 0, -1); break;
      case "down": this.focus = moveFocus(at, f, 0, 1); break;
      case "left": this.focus = moveFocus(at, f, -1, 0); break;
      case "right": this.focus = moveFocus(at, f, 1, 0); break;
      case "row_start": this.focus = moveFocus(at, f, -7, 0); break;
      case "row_end": this.focus = moveFocus(at, f, 7, 0); break;
      case "select": if (this.focus != null) this.clickSquare(this.focus); else this.focus = at; break;
    }
    // A screen reader hears the square the keyboard is on (the board is drawn).
    if (this.focus != null && name !== "select") ui.announce(spokenSquare(rules.algebraic(this.focus), (this.conditionalPlan?.game ?? this.game).board[this.focus]!));
  }

  // -- Frame --------------------------------------------------------------------------
  /** Clicking a widget (the chat field) takes the keyboard off the board. */
  widgetPress(): void { this.focus = null; }

  /** Tab moves the keyboard from the board back to the widgets. */
  key(code: string): void {
    if (code === "Tab") this.focus = null;
  }

  update(): void {
    this.playStyledReply();
    // A dialog takes the keyboard from the board.
    if (this.promo || this.confirm || this.over) this.focus = null;
    if (this.focus != null) {
      if (ui.back()) this.focus = null;
      else ui.setFocus(null);
    }
    while (this.queue.length && this.queue[0]!.at <= frame().time) this.apply(this.queue.shift()!.data);
    const { scale } = frame();
    const layout = splitLayout();
    const v = this.view;
    const mine = this.myColor();

    if (!v) {
      draw.text(T("Connecting…"), layout.board.x, layout.board.y, __l10nDrawOptions({ size: 18 * scale, color: PALETTE.muted }));
    } else {
      const last = v.moves[v.moves.length - 1];
      const expected = this.conditionalPlan?.expect;
      const game = this.conditionalPlan?.game ?? this.game;
      const dragVisual: DragVisual | null = this.dragState?.active ? {
        from: this.dragState.from, piece: this.dragState.piece, x: this.dragState.x, y: this.dragState.y,
        over: squareAt(layout.board, this.flipped(), this.dragState.x, this.dragState.y),
      } : null;
      drawBoard(layout.board, {
        board: this.conditionalPlan ? game.board : v.board,
        flipped: this.flipped(),
        selected: this.selected,
        dests: this.dests.filter((m, i, all) => all.findIndex((n) => n.to === m.to) === i)
          .map((m) => ({ to: m.to, cap: !m.isCastle && (game.board[m.to] !== "." || !!m.isEp), castle: v.start960 != null && !!m.isCastle })),
        last: expected ? { from: rules.parseSquare(expected.from), to: rules.parseSquare(expected.to) } : last ? moveSquares(last) : null,
        check: checkSquare(game),
        focus: this.focus,
        drag: dragVisual,
      }, scale);
      this.seats(layout.board, v, mine);
      if (this.conditionalPlan) {
        const step = expected ? T("Preview your reply") : T("Preview opponent’s move");
        draw.text(step, layout.board.x + layout.board.width / 2, layout.board.y - 58 * scale,
          __l10nDrawOptions({ align: "center", size: 13 * scale, color: PALETTE.brass }));
      }
    }

    topBar(this.sessionId && mine && v ? v.ratings[mine] : null);
    // The side column: the actions, then framed panels as in the club.
    const w = Math.min(440, layout.side.width / scale - 14);
    scrollPanel("table-scroll", layout.side, () => {
      ui.column("table", () => {
        ui.row("table-top", () => {
          if (ui.id("back").button(T("← Club"))) nav.club();
          if (v && v.status === "active" && mine) {
            if (ui.id("draw").button(T("Offer draw"), { disabled: v.drawOfferBy === mine })) this.confirm = "draw";
            if (ui.id("resign").style(__l10nStyle("danger")).button(T("Resign"))) this.confirm = "resign";
          }
          if (ui.id("flip-board").button("⇅", { selected: this.manualFlip })) this.manualFlip = !this.manualFlip;
        }, { spacing: 8, width: w, wrap: true });
        framedPanel("status", w, () => {
          if (v?.start960 != null) note(T("Chess960 · Position {n}", { n: v.start960 }));
          if (v) this.clock(v, mine, w - 32);
          if (v) this.drawBanner(v, mine);
          this.hintLine(w - 32);
          if (!this.sessionId) note(T("Offline practice — no clock, no rating."));
          else if (v?.ai) note(T("No table talk with hal."));
        }, 8);
        if (v && (this.canPlan() || this.conditionalPlan)) framedPanel("conditional-panel", w, () => this.conditionalPanel(v, w - 32), 8);
        framedPanel("scoresheet-panel", w, () => this.scoresheet(v, w - 32), 8);
        if (this.sessionId && v && !v.ai && this.conversationId) framedPanel("voice-panel", w, () => this.voicePanel(this.conversationId!), 8);
        if (this.sessionId && v && !v.ai && (v.status === "active" || this.messages.length)) framedPanel("chat-panel", w, () => this.chatPanel(w - 32), 8);
      }, { spacing: 16 });
    });

    this.dialogs(v);
  }

  private conditionalPanel(v: View, inner: number): void {
    const plan = this.conditionalPlan;
    panelTitle(T("Conditional replies"));
    if (plan) {
      const step = plan.expect ? T("Choose your reply on the preview board.") : T("Choose the move you expect your opponent to play.");
      ui.paragraph(step, inner, { size: 14 });
      if (ui.id("cancel-conditional").button(T("Cancel"))) this.finishPlan();
      return;
    }
    if (this.conditionalLines.length) ui.label(T("Conditional reply saved."), { tone: "accent", size: 14 });
    if (ui.id("plan-reply").button(T("Plan a reply"), { disabled: this.awaitingConditional })) {
      this.conditionalPlan = { game: replayMoves(v.moves, v.start960 ?? undefined).game, ply: v.moves.length, expect: null };
      ui.announce(T("Choose the move you expect your opponent to play."));
    }
    const fmt = (move: PlannedMove) => `${move.from}–${move.to}${move.promo ? `=${move.promo.toUpperCase()}` : ""}`;
    for (const [index, line] of this.conditionalLines.entries()) {
      ui.row(`condition-${index}`, () => {
        ui.label(T("If {expect}, play {reply}", { expect: fmt(line.expect), reply: fmt(line.reply) }), { size: 14 });
        if (ui.id(`remove-condition-${index}`).button(T("Remove"))) {
          this.link.send({ type: "clear-conditionals", ply: v.moves.length, expect: line.expect });
        }
      }, { spacing: 8 });
    }
  }

  private seats(board: { x: number; y: number; width: number; height: number }, v: View, mine: Color | null): void {
    const { scale } = frame();
    const size = 16.5 * scale;
    const topColor: Color = this.flipped() ? "white" : "black";
    const bottomColor: Color = this.flipped() ? "black" : "white";
    const meName = this.sessionId ? nameOf(this.me, T("You")) : (player()?.displayName ?? T("You"));
    const rated = !!this.sessionId;
    const limit = v.clock ? Math.max(8, Math.min(18, Math.floor(board.width / scale / 20))) : Math.max(10, Math.min(20, Math.floor(board.width / scale / 18)));
    const labelFor = (color: Color): string => {
      const isMe = color === mine;
      const dot = isMe || this.oppOnline == null || v.ai === color ? "" : this.oppOnline ? "● " : "○ ";
      const name = isMe ? meName : this.seatName(color);
      return `${dot}${short(name, limit)}${rated ? `  ${v.ratings[color]}` : ""}  · ${colorName(color)}`;
    };
    const boardStr = this.conditionalPlan ? this.conditionalPlan.game.board : v.board;
    const drawRow = (color: Color, y: number): void => {
      const label = labelFor(color);
      draw.text(label, board.x, y, __l10nDrawOptions({ size, color: PALETTE.ink }));
      const labelW = draw.measureText(label, __l10nDrawOptions({ size })).width;
      const inChk = v.status === "active" && v.turn === color && checkSquare(this.game) >= 0;
      let leftEdge = board.x + labelW + 10 * scale;
      if (inChk) {
        const chk = T("Check");
        draw.text(chk, leftEdge, y, __l10nDrawOptions({ size: 14 * scale, weight: "700", color: PALETTE.danger }));
        leftEdge += draw.measureText(chk, __l10nDrawOptions({ size: 14 * scale, weight: "700" })).width + 10 * scale;
      }
      let rightEdge = board.x + board.width;
      if (v.clock) {
        const now = platformNow();
        const active = v.status === "active" && v.turn === color;
        const left = active ? Math.max(0, v.deadline - now) : v.clock[color];
        const ink = active ? left < 10_000 ? PALETTE.danger : PALETTE.brassHi : PALETTE.muted;
        const txt = clockText(left);
        const tw = draw.measureText(txt, __l10nDrawOptions({ size, weight: "700" })).width;
        draw.roundRect(rightEdge - tw - 14 * scale, y - 3 * scale, tw + 14 * scale, size + 7 * scale, 4 * scale, active ? "#2e241b" : PALETTE.panel);
        draw.strokeRoundRect(rightEdge - tw - 14 * scale, y - 3 * scale, tw + 14 * scale, size + 7 * scale, 4 * scale, active ? PALETTE.brass : PALETTE.line, scale);
        draw.text(txt, rightEdge - 7 * scale, y, __l10nDrawOptions({ align: "end", size, color: ink, weight: "700" }));
        rightEdge -= tw + 22 * scale;
      }
      drawCapturedBar(boardStr, color, rightEdge, y + 1 * scale, rightEdge - leftEdge, scale);
    };
    drawRow(topColor, board.y - 36 * scale);
    drawRow(bottomColor, board.y + board.height + 12 * scale);
  }

  private clock(v: View, mine: Color | null, inner: number): void {
    if (v.status !== "active") {
      if (v.result) {
        const k = v.result.kind;
        const outcome = k === "draw" ? T("Drawn")
          : k === "white" || k === "black" ? (k === this.myColor() ? T("You won") : T("{name} won", { name: short(this.seatName(k)) }))
          : T("Abandoned");
        ui.label(v.result.reason ? `${outcome} — ${reasonText(v.result.reason)}` : outcome, { font: __l10nFont("serif"), size: 20, color: PALETTE.brass });
      }
      return;
    }
    const myTurn = v.turn === mine;
    ui.label(myTurn ? T("Your move") : T("{name} to move", { name: short(this.oppName()) }), { font: __l10nFont("serif"), size: 22, weight: "600", color: myTurn ? PALETTE.brass : PALETTE.ink });
    if (!this.sessionId) return; // offline practice has no clock
    const control = v.control ?? "default";
    const setting = controlSettings(control);
    const left = Math.max(0, v.deadline - platformNow());
    const urgent = left < (v.clock ? 10_000 : HOUR_MS);
    ui.label(controlLabel(control), { size: 13, tone: "muted" });
    ui.label(T("{time} left", { time: v.clock || left < 60_000 ? clockText(left) : fmtLeft(left) }), { size: 13, tone: urgent ? "danger" : "muted" });
    ui.progress(Math.min(1, left / (setting.moveMs ?? setting.bankMs ?? DAY_MS)), inner);
    if (myTurn && urgent && !this.warned) { this.warned = true; sfx("clockWarning"); }
    if (!myTurn || !urgent) this.warned = false;
  }

  private drawBanner(v: View, mine: Color | null): void {
    if (v.status !== "active" || !v.drawOfferBy) return;
    if (v.drawOfferBy === mine) {
      ui.label(T("Draw offered — waiting for {name}", { name: this.oppName() }), { tone: "muted" });
      return;
    }
    ui.panel("draw-banner", () => {
      ui.label(T("{name} offers a draw", { name: this.oppName() }), { tone: "accent" });
      ui.row("draw-answer", () => {
        if (ui.id("accept-draw").button(T("Accept"))) this.link.send({ type: "accept-draw" });
        if (ui.id("decline-draw").button(T("Decline"))) this.link.send({ type: "decline-draw" });
      }, { spacing: 8 });
    }, { padding: 10, spacing: 8 });
  }

  private scoresheet(v: View | null, inner: number): void {
    const moves = v?.moves ?? [];
    // A new move scrolls the sheet to its end.
    const grew = moves.length !== this.sheetMoves;
    this.sheetMoves = moves.length;
    panelTitle(T("Scoresheet"));
    ui.scrollArea("scoresheet", { width: inner, height: 160 }, () => {
      if (!moves.length) ui.label(T("No moves yet."), { font: __l10nFont("serif"), color: PALETTE.faint });
      for (let i = 0; i < moves.length; i += 2) {
        const black = moves[i + 1];
        ui.row(`sheet-${i}`, () => {
          ui.column(`sheet-n-${i}`, () => ui.label(`${i / 2 + 1}.`, { color: PALETTE.faint }), { width: 36 });
          ui.column(`sheet-w-${i}`, () => ui.label(moves[i]!.san, { font: __l10nFont("serif") }), { width: 80 });
          if (black) ui.label(black.san, { font: __l10nFont("serif") });
        });
      }
      if (this.conn === "connecting") ui.label(T("connecting…"), { tone: "muted" });
      if (this.conn === "reconnecting") ui.label(T("reconnecting…"), { tone: "muted" });
      if (this.conn === "closed") ui.label(T("connection closed"), { tone: "danger" });
      if (this.conn === "closed" && this.failure) ui.paragraph(this.failure, inner - 16);
    }, grew ? { scrollTo: { top: Infinity } } : undefined);
  }

  private chatPanel(inner: number): void {
    panelTitle(T("Table talk"));
    ui.scrollArea("chat", { width: inner, height: 150 }, () => {
      ui.column("chat-lines", () => {
        for (const m of this.messages.slice(-30)) {
          if (m.isDeleted) continue;
          const mine = m.senderId === this.me;
          // Mine at the end, as the browser client's .msg.mine.
          ui.row(`msg-row-${m.id}`, () => {
            ui.column(`msg-${m.id}`, () => {
              ui.label(mine ? T("You") : nameOf(m.senderId), { size: 10, color: PALETTE.faint });
              ui.paragraph(m.content, Math.min(inner * 0.88 - 22, ui.measureText(m.content, { size: 14 }).width / frame().scale + 2), { size: 14 });
            }, { spacing: 1, style: mine ? "msg-mine" : "msg" });
          }, { width: inner - 12, justify: mine ? "end" : "start" });
        }
      }, { spacing: 6 });
    }, this.messages.length !== this.chatSeen ? { scrollTo: { top: Infinity } } : undefined);
    this.chatSeen = this.messages.length;
    if (this.channel) {
      ui.row("chat-send", () => {
        this.draft = ui.textField("chat-input", this.draft, { maxChars: 500, placeholder: T("Message your opponent"), width: inner - 80 });
        const send = primaryButton("chat-send-button", T("Send"));
        if ((send || ui.submitted("chat-input")) && this.draft.trim()) {
          if (this.channel!.send(this.draft.trim())) this.draft = "";
        }
      }, { spacing: 8, align: "center" });
    }
  }

  // Voice is opt-in per game (open mic), off until the player enables it.
  private voicePanel(conversationId: string): void {
    panelTitle(T("Voice"));
    const st = voice.status();
    if (!this.voiceOn) {
      if (ui.id("voice-on").button(T("Enable voice"))) {
        this.voiceOn = true;
        voice.join(conversationId).then(() => voice.setMode("open-mic"), (e) => {
          this.voiceOn = false;
          toast(`${T("Voice is unavailable.")} ${errorText(e)}`, true);
        });
      }
      return;
    }
    ui.row("voice-controls", () => {
      if (ui.id("voice-mute").button(st.muted ? T("Unmute") : T("Mute"))) voice.setMuted(!st.muted);
      if (ui.id("voice-off").button(T("Leave voice"))) { this.voiceOn = false; void voice.leave(); }
      if (st.connection !== "connected") ui.label(st.connection === "failed" ? T("voice failed") : T("connecting…"), { tone: st.connection === "failed" ? "danger" : "muted" });
    }, { spacing: 8, align: "center" });
    for (const p of st.participants) {
      const marks = (p.speaking ? " ●" : "") + (p.muted || p.serverMuted ? ` (${T("muted")})` : "");
      ui.label(`${p.userId === this.me ? T("You") : nameOf(p.userId)}${marks}`, { tone: p.speaking ? "accent" : "normal" });
    }
  }

  private dialogs(v: View | null): void {
    const dialogW = Math.min(390, frame().width / frame().scale - 56);
    if (this.promo) {
      const promo = this.promo;
      const white = (this.conditionalPlan?.game.turn ?? this.myColor()) === "white";
      const open = ui.dialog("promotion", T("Promote to"), true, () => {
        ui.row("promo-choices", () => {
          for (const [p, label] of [["q", T("Queen")], ["r", T("Rook")], ["n", T("Knight")], ["b", T("Bishop")]] as const) {
            if (ui.id(`promo-${p}`).button(`${white ? p.toUpperCase() : p}  ${label}`)) this.sendMove(promo.from, promo.to, p);
          }
        }, { spacing: 8, width: dialogW, wrap: true });
      });
      if (!open) this.promo = null;
    }
    if (this.confirm) {
      const kind = this.confirm;
      const open = ui.dialog("confirm", kind === "resign" ? T("Resign this game?") : T("Offer a draw to {name}?", { name: this.oppName() }), true, () => {
        ui.row("confirm-row", () => {
          if (ui.id("confirm-yes").style(__l10nStyle(kind === "resign" ? "danger" : "primary")).button(kind === "resign" ? T("Resign") : T("Offer draw"))) {
            this.link.send({ type: kind === "resign" ? "resign" : "offer-draw" });
            this.confirm = null;
          }
          if (ui.id("confirm-no").button(T("Cancel"))) this.confirm = null;
        }, { spacing: 8, width: dialogW, wrap: true });
      });
      if (!open) this.confirm = null;
    }
    if (this.over && v) {
      const over = this.over;
      const open = ui.dialog("game-over", over.title, true, () => {
        ui.label(over.reason);
        if (over.rating) ui.label(over.rating, { tone: "accent" });
        if (over.rank) ui.label(over.rank, { tone: "muted" });
        ui.row("over-row", () => {
          if (!this.sessionId && primaryButton("over-rematch", T("Play"))) {
            nav.practice(false, v.start960 != null ? Math.floor(Math.random() * 960) : undefined, v.bot ?? undefined);
          }
          if (this.sessionId && this.replaysEnabled && ui.id("over-replay").button(T("View replay"))) nav.replay(this.sessionId);
          if (!this.sessionId && ui.id("over-practice-replay").button(T("View replay"))) {
            const start = this.game.start960;
            nav.replay({ white: this.seatName("white"), black: this.seatName("black"), moves: v.moves,
              result: pgnResult(v.result?.kind), ...(start === undefined ? {} : { initial: rules.newGameState(start) }) });
          }
          if (ui.id("over-club").button(T("Back to the club"))) nav.club();
          if (ui.id("over-board").button(T("Look at the board"))) this.over = null;
        }, { spacing: 8, width: dialogW, wrap: true });
      });
      if (!open) this.over = null;
    }
  }
}
