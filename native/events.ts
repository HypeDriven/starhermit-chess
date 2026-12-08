import { clipboard, frame, type JsonValue } from "starhermit:engine";
import * as draw from "starhermit:draw";
import { connectGame, player, replays, rooms, type Room, type RoomSocket } from "starhermit:platform";
import { authority } from "starhermit:script";
import * as ui from "starhermit:ui";
import { drawBoard, drawCapturedBar, moveFocus, PALETTE, squareAt, type DragVisual } from "./board.js";
import { rememberEventBoard } from "./chess-history.js";
import { reasonText, T } from "./i18n.js";
import { localizedDrawOptions, localizedStyle } from "./l10n/font.js";
import { pgnResult } from "./pgn.js";
import { ReplayScreen } from "./replay.js";
import { checkSquare, moveSquares, replayMoves, rules, type Color, type GameState, type LoggedMove, type Move } from "./rules.js";
import { sfx, sfxForMove } from "./sfx.js";
import { errorText, nav, scrollPanel, short, splitLayout, toast, type Screen } from "./shell.js";
import { framedPanel, note, panelTitle, primaryButton, TOP_BAR, topBar } from "./style.js";
import { clockText, platformNow } from "./time-controls.js";

const MODES = ["swiss", "arena", "simul"] as const;
type Mode = typeof MODES[number];
type EventResult = { kind: Color | "draw" | "unscored"; reason: string };

interface Board {
  id: number;
  round: number;
  white: string;
  black: string;
  turn: Color;
  moves: LoggedMove[];
  result: EventResult | null;
  control: string;
  clock: Record<Color, number>;
  deadline: number;
}

interface EventView {
  type: "event-state";
  mode: Mode;
  round: number;
  rounds: number;
  endAt: number | null;
  ended: boolean;
  waiting: boolean;
  byeRound: number | null;
  standings: { id: string; name: string; points: number; played: number; tie: number }[];
  boards: Board[];
}

interface EventLink {
  send(command: JsonValue): boolean;
  close(): void;
}

function modeName(mode: Mode): string {
  if (mode === "swiss") return T("Swiss");
  if (mode === "arena") return T("Arena");
  return T("Simul");
}

function description(mode: Mode): string {
  if (mode === "swiss") return T("Three rounds against players on a similar score. Each win earns one point and each draw earns half.");
  if (mode === "arena") return T("Play as many games as you can in 12 minutes. Queue again whenever your board finishes.");
  return T("The exhibitor plays White on every board at once. Switch boards to answer the waiting opponents.");
}

const OFFLINE = "event-guest";

export class ChessEventScreen implements Screen {
  private readonly me: string;
  private mode: Mode = "swiss";
  private room: Room | null = null;
  private roomLink: RoomSocket | null = null;
  private link: EventLink | null = null;
  private busy = false;
  private closed = false;
  private joinCode = "";
  private event: EventView | null = null;
  private boardId: number | null = null;
  private historySession: string | null = null;
  private recordedBoards = new Set<number>();
  private game: GameState = rules.newGameState();
  private focus: number | null = null;
  private selected = -1;
  private dests: Move[] = [];
  private promo: { from: number; to: number } | null = null;
  private resigning = false;
  private awaiting = false;
  private replay: ReplayScreen | null = null;
  private dragState: { from: number; piece: string; startX: number; startY: number; x: number; y: number; active: boolean } | null = null;

  constructor(sessionId?: string, archived = false) {
    this.me = player()?.userId ?? OFFLINE;
    if (sessionId) {
      if (archived) this.openArchive(sessionId);
      else this.connectSession(sessionId);
    } else if (player()) {
      void rooms.mine().then(room => {
        if (!this.closed && !this.link && room && (room.metadata as { chessEvent?: Mode } | null)?.chessEvent) this.adoptRoom(room);
      }, () => { /* the player may create or join from the lobby */ });
    }
  }

  dispose(): void {
    this.closed = true;
    this.roomLink?.close();
    this.link?.close();
  }

  private run(operation: () => Promise<void>): void {
    if (this.busy) return;
    this.busy = true;
    void operation().catch(error => toast(errorText(error), true)).finally(() => { this.busy = false; });
  }

  private adoptRoom(room: Room): void {
    if (this.closed) return;
    this.room = room;
    const mode = (room.metadata as { chessEvent?: Mode } | null)?.chessEvent;
    if (mode && MODES.includes(mode)) this.mode = mode;
    if (room.gameSessionId) { if (!this.link) this.connectSession(room.gameSessionId); return; }
    if (!this.roomLink) {
      this.roomLink = rooms.connect(room.id);
      this.roomLink.on("roster", next => this.adoptRoom(next));
    }
  }

  private connectSession(id: string): void {
    this.historySession = id;
    const socket = connectGame(id);
    this.link = { send: command => socket.sendCommand(command), close: () => socket.close() };
    socket.on("open", () => socket.sendCommand({ type: "sync" }));
    socket.on("game", data => this.receive(data));
    socket.on("error", error => this.refuse(error));
  }

  private openArchive(sessionId: string): void {
    this.run(async () => {
      const replay = await replays.get(sessionId);
      if (this.closed) return;
      const standings = (replay.result as { kind?: string; standings?: EventView["standings"] } | null)?.standings;
      const state = replay.state as { kind?: string; mode?: Mode; round?: number; rounds?: number; boards?: (Omit<Board, "turn" | "moves"> & { game: GameState })[] } | null;
      if (!standings || state?.kind !== "chess-event" || !state.mode || !state.boards) return;
      const boards = state.boards.filter(board => board.white === this.me || board.black === this.me).map(board => ({
        id: board.id, round: board.round, white: board.white, black: board.black, turn: board.game.turn,
        moves: board.game.moves, result: board.result, clock: board.clock, deadline: board.deadline, control: board.control,
      }));
      this.receive({ type: "event-state", mode: state.mode, round: state.round ?? 1, rounds: state.rounds ?? 1,
        endAt: null, ended: true, waiting: false, byeRound: null, standings, boards } as unknown as JsonValue);
    });
  }

  private practice(): void {
    this.historySession = `practice-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    this.recordedBoards.clear();
    this.roomLink?.close();
    this.roomLink = null;
    const entrants = [
      { id: this.me, name: T("You") }, { id: "juniper", name: "Juniper", ai: true },
      { id: "marlowe", name: "Marlowe", ai: true }, { id: "rowan", name: "Rowan", ai: true },
    ];
    const worker = authority("server.js", {
      player: this.me,
      context: {
        sessionId: "offline-chess-event", players: entrants, sessionState: null,
        room: {
          roomId: "offline-chess-event", metadata: { chessEvent: this.mode },
          roster: entrants.map((entry, slot) => ({ userId: entry.id, name: entry.name, slot, team: 0, ai: !!entry.ai })),
        },
      },
    });
    this.link = { send: command => worker.sendCommand(command), close: () => worker.close() };
    worker.on("game", data => this.receive(data));
    worker.on("error", error => this.refuse(error));
  }

  private refuse(error: string): void {
    this.awaiting = false;
    if (error === "This chess event needs more players.") toast(T("This chess event needs more players."), true);
    else if (error === "This event action is not available now.") toast(T("This event action is not available now."), true);
    else toast(error, true);
  }

  private receive(raw: JsonValue): void {
    const view = raw as unknown as EventView;
    if (view?.type !== "event-state") return;
    if (this.historySession && (player()?.userId ?? OFFLINE) === this.me) for (const board of view.boards) {
      if (!board.result || this.recordedBoards.has(board.id)) continue;
      rememberEventBoard(this.historySession, this.me, board);
      this.recordedBoards.add(board.id);
    }
    const previous = this.board();
    this.event = view;
    const old = this.board();
    const firstActive = view.boards.find(board => !board.result);
    if (!old || (old.result && firstActive && (old.round < view.round || view.mode === "arena"))) {
      this.selectBoard((firstActive ?? view.boards.at(-1))?.id ?? null);
    } else if (old.moves.length !== previous?.moves.length || old.result?.kind !== previous?.result?.kind) {
      const move = old.moves.at(-1);
      if (move && old.moves.length !== previous?.moves.length) sfxForMove(move.san);
      this.selectBoard(old.id);
    }
    this.awaiting = false;
  }

  private board(): Board | undefined { return this.event?.boards.find(board => board.id === this.boardId); }

  private selectBoard(id: number | null): void {
    this.boardId = id;
    const board = this.board();
    if (board) this.game = replayMoves(board.moves).game;
    this.selected = -1;
    this.dests = [];
    this.promo = null;
    this.focus = null;
  }

  private seatName(id: string): string { return this.event?.standings.find(entry => entry.id === id)?.name ?? id; }

  private flipped(): boolean { return this.board()?.black === this.me; }

  private pick(i: number): void {
    const board = this.board();
    if (!board || board.result || board[board.turn] !== this.me || i < 0 || this.awaiting || this.resigning || this.promo) return;
    const targets = this.dests.filter(move => move.to === i);
    if (targets.length) {
      if (targets.some(move => move.promo)) this.promo = { from: this.selected, to: i };
      else this.send(this.selected, i, null);
    } else if (i !== this.selected && rules.pieceColor(this.game.board[i]!) === board.turn) {
      this.selected = i;
      this.dests = rules.legalMovesFrom(this.game, i);
      sfx("select");
    } else {
      this.selected = -1;
      this.dests = [];
    }
  }

  private send(from: number, to: number, promo: string | null): void {
    if (!this.link?.send({ type: "event-move", board: this.boardId, from: rules.algebraic(from), to: rules.algebraic(to), promo })) {
      toast(T("Too fast — try again."), true);
      return;
    }
    this.awaiting = true;
    this.selected = -1;
    this.dests = [];
    this.promo = null;
  }

  press(x: number, y: number): void {
    if (this.replay) { this.replay.press(x, y); return; }
    if (!this.event) return;
    this.focus = null;
    const board = this.board();
    const sq = squareAt(splitLayout().board, this.flipped(), x, y);
    if (!board || board.result || board[board.turn] !== this.me || sq < 0 || this.awaiting || this.resigning || this.promo) {
      this.dragState = null;
      return;
    }
    if (this.selected >= 0 && this.dests.some(m => m.to === sq)) {
      this.dragState = null;
      this.pick(sq);
      return;
    }
    const p = this.game.board[sq]!;
    if (p !== "." && rules.pieceColor(p) === board.turn) {
      if (sq !== this.selected) {
        this.selected = sq;
        this.dests = rules.legalMovesFrom(this.game, sq);
        sfx("select");
      }
      this.dragState = { from: sq, piece: p, startX: x, startY: y, x, y, active: false };
      return;
    }
    this.dragState = null;
    this.pick(sq);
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
    if (target >= 0 && target !== d.from && this.dests.some(m => m.to === target)) {
      this.pick(target);
    }
  }

  key(code: string): void { if (code === "Tab") this.focus = null; }
  widgetPress(): void { this.focus = null; }

  action(name: string): void {
    if (this.replay) { this.replay.action(name); return; }
    if (!this.board() || this.promo || this.resigning || ui.capturingKeys() || (this.focus == null && ui.focused() !== null)) return;
    const at = this.focus ?? (this.flipped() ? 60 : 4);
    const flipped = this.flipped();
    switch (name) {
      case "up": this.focus = moveFocus(at, flipped, 0, -1); break;
      case "down": this.focus = moveFocus(at, flipped, 0, 1); break;
      case "left": this.focus = moveFocus(at, flipped, -1, 0); break;
      case "right": this.focus = moveFocus(at, flipped, 1, 0); break;
      case "row_start": this.focus = moveFocus(at, flipped, -7, 0); break;
      case "row_end": this.focus = moveFocus(at, flipped, 7, 0); break;
      case "select": if (this.focus != null) this.pick(this.focus); else this.focus = at; break;
    }
  }

  private lobby(w: number): void {
    framedPanel("chess-event-lobby", w, () => {
      if (ui.id("event-club").button(T("← Club"))) nav.club();
      panelTitle(T("Chess events"));
      if (this.link || this.busy && !this.room) { note(T("Connecting…")); return; }
      if (this.room) { this.lobbyRoom(this.room, w - 32); return; }
      ui.row("event-modes", () => {
        for (const mode of MODES) {
          if (ui.id(`event-${mode}`).button(modeName(mode), { selected: this.mode === mode })) this.mode = mode;
        }
      }, { spacing: 6 });
      ui.paragraph(description(this.mode), w - 32);
      if (primaryButton("event-practice", T("Play with club bots"))) this.practice();
      if (player()) {
        if (ui.id("event-host").button(T("Host private event"), { disabled: this.busy })) {
          this.run(async () => {
            const room = await rooms.create({ teamCount: 1, seatsPerTeam: 4, isVisible: false, joinInProgress: false,
              backfillAiPlayers: false, metadata: { chessEvent: this.mode } });
            this.adoptRoom(room.status === "lobby" ? await rooms.open(room.id) : room);
          });
        }
        this.joinCode = ui.textField("event-code", this.joinCode, { placeholder: T("Room code"), maxChars: 24, width: Math.min(w - 45, 240) });
        if ((ui.id("event-join").button(T("Join event"), { disabled: this.busy || !this.joinCode.trim() }) || ui.submitted("event-code")) && this.joinCode.trim()) {
          this.run(async () => this.adoptRoom(await rooms.joinByCode(this.joinCode.trim())));
        }
      }
    }, 9);
  }

  private lobbyRoom(room: Room, inner: number): void {
    panelTitle(modeName(this.mode));
    const humans = room.participants.filter(seat => !seat.isAi);
    ui.paragraph(T("{n} of 4 seats", { n: humans.length }), inner);
    for (const seat of humans) ui.label(short(seat.displayName, 32));
    if (room.joinCode && ui.id("event-share-code").button(T("Copy code {code}", { code: room.joinCode }))) {
      try { clipboard.writeText(room.joinCode); toast(T("Room code copied.")); }
      catch { toast(room.joinCode); }
    }
    if (room.hostUserId === this.me) {
      const guests = this.mode === "simul" ? 3 : 4;
      if (primaryButton("event-start", T("Start event"), { disabled: this.busy || humans.length < guests })) {
        this.run(async () => this.adoptRoom(await rooms.start(room.id)));
      }
    }
    if (ui.id("event-leave-room").button(T("Leave room"), { disabled: this.busy })) {
      this.run(async () => {
        await rooms.leave(room.id);
        this.roomLink?.close();
        this.roomLink = null;
        this.room = null;
      });
    }
  }

  private status(board: Board | undefined): string {
    if (!board) return "";
    if (board.result?.kind === "unscored") return board.result.reason === "arena-ended" ? T("Arena time expired") : T("Board abandoned");
    if (board.result?.kind === "draw") return T("Drawn");
    if (board.result) return board[board.result.kind] === this.me ? T("You won") : T("You lost");
    return board[board.turn] === this.me ? T("Your move") : T("{name} to move", { name: short(this.seatName(board[board.turn]), 18) });
  }

  private panels(event: EventView, board: Board | undefined, w: number): void {
    ui.row("event-toolbar", () => {
      if (ui.id("event-club").button(T("← Club"))) nav.club();
      if (event.boards.length < 2) return;
      const index = event.boards.findIndex(item => item.id === this.boardId);
      const options = event.boards.map(item => {
        const opp = item.white === this.me ? item.black : item.white;
        return { text: T("Board {n}: {name}", { n: item.id, name: short(this.seatName(opp), 16) }), description: this.status(item) };
      });
      const selected = ui.id("event-board-choice").style(localizedStyle({ maxWidth: Math.max(96, w - 112) }))
        .select(T("Event boards"), index, options);
      if (selected !== index && event.boards[selected]) this.selectBoard(event.boards[selected].id);
    }, { spacing: 8 });
    framedPanel("event-status", w, () => {
      panelTitle(event.ended ? T("Final standings") : modeName(event.mode));
      if (!event.ended && event.mode === "swiss") note(T("Round {round} of {total}", { round: event.round, total: event.rounds }));
      if (!event.ended && event.endAt) note(T("{time} left", { time: clockText(event.endAt - platformNow()) }));
      if (!event.ended && event.byeRound === event.round) note(T("You have a bye this round."));
      if (board) {
        ui.label(this.status(board), { tone: "accent", size: 18 });
        const last = board.moves.at(-1);
        if (last) note(T("Last move: {move}", { move: last.san }));
        const reason = board.result && board.result.kind !== "unscored" ? reasonText(board.result.reason) : null;
        if (reason) note(reason);
        if (!board.result && ui.id("event-resign").style(localizedStyle("danger")).button(T("Resign board"))) this.resigning = true;
        if (board.result && ui.id("event-replay").button(T("View replay"))) {
          this.replay = new ReplayScreen({ white: this.seatName(board.white), black: this.seatName(board.black),
            moves: board.moves, result: pgnResult(board.result.kind) }, () => { this.replay = null; });
        }
      }
      if (!event.ended && event.mode === "arena" && !event.boards.some(item => !item.result)) {
        if (ui.id("event-queue").button(event.waiting ? T("Leave event queue") : T("Queue for next board"))) {
          this.link?.send({ type: "event-queue", ready: !event.waiting });
        }
      }
    });
    if (board && board.moves.length) {
      framedPanel("event-moves", w, () => {
        panelTitle(T("Scoresheet"));
        ui.scrollArea("event-sheet", { width: w - 32, height: 110 }, () => {
          for (let i = 0; i < board.moves.length; i += 2) {
            const black = board.moves[i + 1];
            ui.row(`ev-mv-${i}`, () => {
              ui.column(`ev-n-${i}`, () => ui.label(`${i / 2 + 1}.`, { color: PALETTE.muted }), { width: 34 });
              ui.column(`ev-w-${i}`, () => ui.label(board.moves[i]!.san), { width: 76 });
              if (black) ui.label(black.san);
            });
          }
        }, { scrollTo: { top: Infinity } });
      }, 6);
    }
    framedPanel("event-standing", w, () => {
      if (!event.ended) panelTitle(T("Standings"));
      for (const [index, entry] of event.standings.entries()) {
        ui.row(`standing-${entry.id}`, () => {
          ui.label(`${index + 1}. ${short(entry.name, 18)}`, { tone: entry.id === this.me ? "accent" : "normal" });
          ui.label(T("{n} pts", { n: entry.points }));
        }, { spacing: 8 });
      }
    }, 5);
  }

  private drawTable(board: Board, rect: ReturnType<typeof splitLayout>["board"], scale: number): void {
    const last = board.moves.at(-1);
    const dragVisual: DragVisual | null = this.dragState?.active ? {
      from: this.dragState.from, piece: this.dragState.piece, x: this.dragState.x, y: this.dragState.y,
      over: squareAt(rect, this.flipped(), this.dragState.x, this.dragState.y),
    } : null;
    drawBoard(rect, {
      board: this.game.board, flipped: this.flipped(), selected: this.selected, focus: this.focus,
      dests: this.dests.filter((m, i, all) => all.findIndex(n => n.to === m.to) === i)
        .map(m => ({ to: m.to, cap: this.game.board[m.to] !== "." || !!m.isEp })),
      last: last ? moveSquares(last) : null,
      check: checkSquare(this.game),
      drag: dragVisual,
    }, scale);
    const paint = (color: Color, y: number): void => {
      const active = !board.result && board.turn === color;
      const left = active ? Math.max(0, board.deadline - platformNow()) : board.clock[color];
      const name = short(this.seatName(board[color]), 18);
      const sz = 16 * scale;
      draw.text(name, rect.x, y, localizedDrawOptions({ size: sz, color: PALETTE.ink }));
      const nameW = draw.measureText(name, localizedDrawOptions({ size: sz })).width;
      const txt = clockText(left);
      const tw = draw.measureText(txt, localizedDrawOptions({ size: sz, weight: "700" })).width;
      const rightX = rect.x + rect.width;
      draw.roundRect(rightX - tw - 14 * scale, y - 3 * scale, tw + 14 * scale, sz + 7 * scale, 4 * scale, active ? "#2e241b" : PALETTE.panel);
      draw.strokeRoundRect(rightX - tw - 14 * scale, y - 3 * scale, tw + 14 * scale, sz + 7 * scale, 4 * scale, active ? PALETTE.brass : PALETTE.line, scale);
      draw.text(txt, rightX - 7 * scale, y, localizedDrawOptions({ align: "end", size: sz, weight: "700", color: active ? left < 10_000 ? PALETTE.danger : PALETTE.brassHi : PALETTE.muted }));
      drawCapturedBar(this.game.board, color, rightX - tw - 22 * scale, y, rect.width - nameW - tw - 32 * scale, scale);
    };
    paint(this.flipped() ? "white" : "black", rect.y - 31 * scale);
    paint(this.flipped() ? "black" : "white", rect.y + rect.height + 13 * scale);
  }

  update(): void {
    if (this.replay) { this.replay.update(); return; }
    const { width, height, scale, safeArea } = frame();
    topBar(null);
    if (!this.event) {
      const w = Math.min(430, (width - safeArea.left - safeArea.right) / scale - 36);
      const y = safeArea.top + (TOP_BAR + 20) * scale;
      scrollPanel("event-menu", { x: (width - w * scale) / 2, y, width: (w + 14) * scale, height: height - y - safeArea.bottom }, () => this.lobby(w));
      return;
    }
    const layout = splitLayout();
    const board = this.board();
    if (board) this.drawTable(board, layout.board, scale);
    if (this.focus != null && !this.promo && !this.resigning) {
      if (ui.back()) this.focus = null;
      else ui.setFocus(null);
    }
    const side = board ? layout.side : {
      x: Math.max(16 * scale, (width - 430 * scale) / 2), y: safeArea.top + (TOP_BAR + 18) * scale,
      width: Math.min(width - 32 * scale, 440 * scale), height: height - safeArea.top - safeArea.bottom - (TOP_BAR + 20) * scale,
    };
    const w = Math.min(430, side.width / scale - 14);
    scrollPanel("event-table", side, () => ui.column("event-panels", () => this.panels(this.event!, board, w), { spacing: 12 }));
    if (this.promo) {
      const promo = this.promo;
      const dialogW = Math.min(360, width / scale - 56);
      const open = ui.dialog("event-promotion", T("Promote to"), true, () => {
        ui.row("event-promotion-pieces", () => {
          for (const [piece, label] of [["q", T("Queen")], ["r", T("Rook")], ["b", T("Bishop")], ["n", T("Knight")]]) {
            if (ui.id(`select-promotion-${piece}`).button(label!)) this.send(promo.from, promo.to, piece!);
          }
        }, { spacing: 6, width: dialogW, wrap: true });
      });
      if (!open) this.promo = null;
    }
    if (this.resigning) {
      const open = ui.dialog("event-confirm", T("Resign this game?"), true, () => {
        if (ui.id("event-confirm-resign").style(localizedStyle("danger")).button(T("Resign"))) {
          this.link?.send({ type: "event-resign", board: this.boardId });
          this.resigning = false;
        }
        if (ui.id("event-cancel-resign").button(T("Cancel"))) this.resigning = false;
      });
      if (!open) this.resigning = false;
    }
  }
}
