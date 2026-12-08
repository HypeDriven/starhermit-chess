import { localizedStyle as __l10nStyle } from "./l10n/font.js";
// localization-runtime:attached
import { localizedFont as __l10nFont } from "./l10n/font.js";
// The club: practice for everyone; for a signed-in player matchmaking, My
// games, invitations, friends' ratings and recent games.
import { clipboard, files, frame } from "starhermit:engine";
import * as ui from "starhermit:ui";
import {
  achievements, friends, gameInfo, inviteLink, leaderboards, matchmaking, player, replays, requestSignIn, sessions,
  type Achievement, type Friend, type GameStats, type LeaderboardEntry, type ReplaySummary, type Session, type SessionInvite,
} from "starhermit:platform";
import { storage } from "starhermit:storage";
import { PALETTE } from "./board.js";
import { botDescription, botName, PRACTICE_BOTS } from "./bots.js";
import { achievementText, fmtLeft, reasonText, T } from "./i18n.js";
import { MAX_PGN_SIZE, readPgn } from "./pgn.js";
import { rules } from "./rules.js";
import { sfx } from "./sfx.js";
import { hasKeptPractice } from "./table.js";
import { errorText, loadName, nameOf, nav, scrollPanel, short, toast, type Screen } from "./shell.js";
import { card, cardButton, divider, drawKeyArt, framedPanel, modeButton, note, panelTitle, pill, primaryButton, smallButton, spacer, TOP_BAR, topBar } from "./style.js";
import { CONTROLS, controlLabel, platformNow, type TimeControlKey } from "./time-controls.js";

const HOUR_MS = 60 * 60 * 1000;
const HAL_AFTER_S = 30;
// translated:
const HOW_TO = [
  "Checkmate the other king: attack it so that it has no way out.",
  "Pick one of your pieces to see where it can go, then pick one of its dots. Only legal moves are shown.",
  "Special moves: castling (the king steps two squares toward a rook, which jumps over it), en passant, and promotion when a pawn reaches the far side.",
  "A game is drawn by stalemate, threefold repetition, the fifty-move rule, too little material to mate, or agreement.",
  "Choose a Live clock or a Daily move limit for rated club games. Practice any time without a clock or rating.",
];

export class ClubScreen implements Screen {
  private pgnImport = false;
  private pgnDraft = "";
  private pgnError = false;
  private botPicker = false;
  private me: GameStats | null = null;
  private replaysEnabled = true;
  private games: Session[] = [];
  private incoming: SessionInvite[] = [];
  private outgoing: SessionInvite[] = [];
  private friendRatings: LeaderboardEntry[] = [];
  private recent: ReplaySummary[] = [];
  private link: string | null = null;
  private searchingSince: number | null = null;
  private control: TimeControlKey = "default";
  private friendPicker: Friend[] | null = null;
  private timers: number[] = [];
  private busy = false;
  private howTo = false;
  private achievements: Achievement[] = [];

  constructor() {
    if (!player()) return;
    this.refresh();
    this.refreshInvites();
    this.resumeSearch();
    this.timers.push(setInterval(() => this.refreshGames(), 30_000));
    this.timers.push(setInterval(() => this.refreshInvites(), 10_000));
  }

  dispose(): void {
    this.pgnImport = false;
    for (const t of this.timers) clearInterval(t);
  }

  private storageKey(): string { return `matchmaking.${player()?.userId ?? "guest"}`; }

  private refresh(): void {
    gameInfo().then(async (info) => {
      this.me = info.me;
      this.replaysEnabled = info.replaysEnabled;
      if (info.replaysEnabled) replays.list({ limit: 10 }).then((r) => { this.recent = r; }, () => { /* none shown */ });
      achievements.list().then((a) => { this.achievements = a; }, () => { /* none shown */ });
      if (info.leaderboardId) {
        leaderboards.entries(info.leaderboardId, { friendsOnly: true, pageSize: 10 })
          .then((p) => { this.friendRatings = p.items; }, () => { /* none shown */ });
      }
    }, (e) => toast(errorText(e), true));
    this.refreshGames();
    // Fetched ahead: the clipboard takes text only during the press itself.
    inviteLink().then((l) => { this.link = l; }, () => { /* no share button */ });
  }

  private refreshGames(): void {
    sessions.list().then((list) => {
      for (const s of list) for (const p of s.players) loadName(p.userId);
      this.games = list.filter((s) => s.status === "active").sort((a, b) =>
        Number(b.myTurn) - Number(a.myTurn) || (a.deadline ?? Infinity) - (b.deadline ?? Infinity));
    }, () => { /* keep the last list */ });
  }

  private refreshInvites(): void {
    sessions.invites().then((r) => {
      this.incoming = r.incoming.filter((i) => i.status === "pending" || !i.status);
      this.outgoing = r.outgoing.filter((i) => i.status === "pending");
    }, () => { /* keep the last list */ });
  }

  // -- Matchmaking -------------------------------------------------------------------
  private async resumeSearch(): Promise<void> {
    const saved = storage.getJson(this.storageKey()) as { startedAt?: number; control?: TimeControlKey } | null;
    if (!saved) return;
    try {
      const t = await matchmaking.ticket();
      if (t && t.status === "queued") {
        if (saved.control && CONTROLS.includes(saved.control)) this.control = saved.control;
        this.searchingSince = saved.startedAt ?? Date.now();
        this.poll();
      }
      else storage.remove(this.storageKey());
    } catch { storage.remove(this.storageKey()); }
  }

  private async startSearch(): Promise<void> {
    try {
      const t = await matchmaking.enqueue(this.control === "default" ? [] : [this.control]);
      if (t.status === "matched" && t.sessionId) { sfx("matchFound"); nav.table(t.sessionId); return; }
      this.searchingSince = Date.now();
      storage.setJson(this.storageKey(), { startedAt: this.searchingSince, control: this.control });
      this.poll();
    } catch (e) {
      toast(T("Cannot queue: {error}", { error: errorText(e) }), true);
    }
  }

  private poll(): void {
    const tick = async () => {
      if (this.searchingSince == null) return;
      try {
        const t = await matchmaking.ticket();
        if (this.searchingSince == null) return;
        if (t?.status === "matched" && t.sessionId) {
          this.stopSearch(false);
          sfx("matchFound");
          nav.table(t.sessionId);
          return;
        }
        if (!t || t.status !== "queued") { this.stopSearch(false); return; }
      } catch { /* try again */ }
      this.timers.push(setTimeout(tick, 3000));
    };
    this.timers.push(setTimeout(tick, 3000));
  }

  private stopSearch(cancel: boolean): void {
    this.searchingSince = null;
    storage.remove(this.storageKey());
    if (cancel) matchmaking.cancel().catch(() => { /* already gone */ });
  }

  private async playHal(): Promise<void> {
    this.stopSearch(true);
    try { nav.table(await sessions.practice()); }
    catch (e) { toast(errorText(e), true); }
  }

  // -- Frame ---------------------------------------------------------------------------
  // The browser client's club room: a top bar, then a centred page (at most
  // 1116 logical pixels) of framed panels — main column and a 320-pixel side
  // column, stacked on a narrow window. Behind it the starfield (main.ts) or,
  // signed out, the key art.
  update(): void {
    const { width, height, scale, safeArea } = frame();
    const p = player();
    if (!p) drawKeyArt();
    topBar(p ? this.me?.elo ?? null : null);
    const top = safeArea.top + (TOP_BAR + 22) * scale;
    const avail = (width - safeArea.left - safeArea.right) / scale - 44;
    const cw = Math.min(1116, avail);
    const x0 = safeArea.left + ((width - safeArea.left - safeArea.right) / scale - cw) / 2 * scale;
    const h = height - top - safeArea.bottom - 8 * scale;
    if (!p) {
      const w = Math.min(460, cw);
      scrollPanel("club-guest", { x: x0 + (cw - w) / 2 * scale, y: top + Math.min(60, height / scale * 0.06) * scale, width: (w + 12) * scale, height: h }, () => this.guest(w));
      this.howToDialog();
      this.pgnDialog();
      this.botDialog();
      return;
    }
    const wide = cw >= 760;
    const mainW = wide ? cw - 320 - 22 : cw;
    scrollPanel("club-main", { x: x0, y: top, width: (mainW + 20) * scale, height: h }, () => {
      ui.column("club", () => {
        this.playPanel(mainW);
        this.myGames(mainW);
        this.invitations(mainW);
        if (!wide) this.sidePanel(mainW);
      }, { spacing: 18 });
    });
    if (wide) {
      const side = { x: x0 + (mainW + 22) * scale, y: top, width: (320 + 20) * scale, height: h };
      scrollPanel("club-side-scroll", side, () => ui.column("club-side", () => this.sidePanel(320), { spacing: 18 }));
    }
    this.friendDialog();
    this.howToDialog();
    this.pgnDialog();
    this.botDialog();
  }

  private botDialog(): void {
    if (!this.botPicker) return;
    const { width, height, scale } = frame();
    const available = Math.min(425, width / scale - 66);
    const open = ui.dialog("practice-opponents", T("Practice opponents"), true, () => {
      ui.scrollArea("practice-bots", { width: available, height: Math.min(360, height / scale - 185) }, () => {
        ui.column("bot-list", () => {
          for (const bot of PRACTICE_BOTS) {
            framedPanel(`bot-card-${bot}`, available - 14, () => {
              if (primaryButton(`play-bot-${bot}`, botName(bot), { wide: true })) nav.practice(false, undefined, bot);
              ui.paragraph(botDescription(bot), available - 46, { size: 13.5, tone: "muted" });
            }, 6);
          }
        }, { spacing: 10 });
      });
    });
    if (!open) this.botPicker = false;
  }

  private openPgn(source: string): void {
    try { nav.replay(readPgn(source, rules)); }
    catch { this.pgnError = true; }
  }

  private pgnDialog(): void {
    if (!this.pgnImport) return;
    const { width, scale } = frame();
    const open = ui.dialog("import-pgn", T("Open PGN"), true, () => {
      const input = "pgn-source";
      this.pgnDraft = ui.textField(input, this.pgnDraft, { maxChars: 64000, width: Math.min(460, width / scale - 72), placeholder: T("Paste PGN") });
      if (this.pgnError) ui.paragraph(T("Could not read a legal game from this PGN."), Math.min(460, width / scale - 72));
      ui.row("pgn-import-actions", () => {
        if (ui.id("open-replay").button(T("Open replay"), { disabled: !this.pgnDraft.trim() }) || ui.submitted(input)) this.openPgn(this.pgnDraft);
        if (ui.id("open-pgn-file").button(T("Choose file"))) {
          void files.open({ accept: [".pgn", ".txt"] }).then(file => {
            if (!file || !this.pgnImport) return;
            if (file.bytes.length > MAX_PGN_SIZE) this.pgnError = true;
            else this.openPgn(new TextDecoder().decode(file.bytes));
          }).catch(() => { this.pgnError = true; });
        }
      }, { spacing: 8 });
    });
    if (!open) { this.pgnImport = false; this.pgnDraft = ""; this.pgnError = false; }
  }

  /** The rules in five lines, for players new to chess. */
  private howToDialog(): void {
    if (!this.howTo) return;
    const { width, height, scale } = frame();
    const w = Math.min(460, width / scale - 64);
    const open = ui.dialog("how-to-play", T("How to play"), true, () => {
      ui.scrollArea("how-to-scroll", { width: w, height: Math.min(470, height / scale - 200) }, () => {
        ui.column("how-to-text", () => {
          for (const line of HOW_TO) ui.paragraph(T(line), w - 16);
        }, { spacing: 10 });
      });
      if (ui.id("how-to-ok").button(T("Got it"))) this.howTo = false;
    });
    if (!open) this.howTo = false;
  }

  /** Signed out: the "Take a seat" card over the key art (.auth-card). */
  private guest(w: number): void {
    const inner = w - 56;
    framedPanel("landing", w, () => {
      ui.label(T("Take a seat"), { font: __l10nFont("serif"), size: 28, weight: "600" });
      if (hasKeptPractice()) {
        if (primaryButton("resume-practice", T("Resume practice"), { wide: true })) nav.practice(true);
        if (modeButton("play-local", T("Play"))) nav.practice(false);
      } else {
        if (primaryButton("play-local", T("Play"), { wide: true })) nav.practice(false);
      }
      ui.style(__l10nStyle("hint")).label(T("Practice against hal right now — no sign-in needed."));
      if (modeButton("play-puzzles", T("Puzzles"))) nav.puzzles();
      if (modeButton("practice-960-guest", T("Chess960"))) nav.practice(false, Math.floor(Math.random() * 960));
      if (modeButton("guest-events", T("Chess events"))) nav.events();
      ui.row("landing-more", () => {
        if (smallButton("bots-landing", T("Practice opponents"))) this.botPicker = true;
        if (smallButton("how-to", T("How to play"))) this.howTo = true;
      }, { spacing: 8, justify: "center", width: inner, wrap: true });
      divider("landing-or", T("or sign in to the club"), inner);
      if (modeButton("sign-in", T("starhermit.signIn"))) {
        requestSignIn().then((pl) => { if (pl) nav.club(); }, (e) => toast(errorText(e), true));
      }
      ui.row("landing-tools", () => {
        if (smallButton("pgn-landing", T("Open PGN"))) this.pgnImport = true;
        if (smallButton("landing-explorer", T("Opening explorer"))) nav.analytics("explorer");
        if (smallButton("landing-insights", T("Insights"))) nav.analytics("insights");
        if (smallButton("landing-study", T("Studies"))) nav.study();
      }, { spacing: 7, justify: "center", width: inner, wrap: true });
    }, 11, true);
  }

  private playPanel(w: number): void {
    ui.column("play", () => {
      if (this.searchingSince == null) {
        this.control = CONTROLS[ui.id("time-control").style(__l10nStyle({ maxWidth: w })).select(T("Time control"), CONTROLS.indexOf(this.control), CONTROLS.map(controlLabel))] ?? "default";
        ui.row("play-row", () => {
          if (primaryButton("play-online", T("Play"), { big: true, disabled: this.busy })) {
            this.busy = true;
            this.startSearch().finally(() => { this.busy = false; });
          }
          if (w >= 560) note(T("Matched by rating against another club member"));
          spacer("play-gap");
          if (ui.id("practice").button(T("Practice vs hal"))) nav.practice(false);
        }, { spacing: 14, align: "center", width: w });
      } else {
        ui.row("search-row", () => {
          ui.label(T("Looking for an opponent…"), { font: __l10nFont("serif"), color: PALETTE.muted });
          if (ui.id("cancel-search").button(T("Cancel"))) this.stopSearch(true);
          const waited = (Date.now() - this.searchingSince!) / 1000;
          if (this.control === "default" && waited >= HAL_AFTER_S && primaryButton("play-hal", T("Play against hal"))) this.playHal();
        }, { spacing: 14, align: "center" });
        note(controlLabel(this.control));
      }
      ui.row("play-row-2", () => {
        if (hasKeptPractice() && smallButton("resume-practice", T("Resume practice"))) nav.practice(true);
        if (smallButton("how-to", T("How to play"))) this.howTo = true;
      }, { spacing: 8 });
      if (smallButton("practice-960-club", T("Practice Chess960"))) nav.practice(false, Math.floor(Math.random() * 960));
      if (smallButton("play-puzzles", T("Puzzles"))) nav.puzzles();
      if (smallButton("chess-events", T("Chess events"))) nav.events();
      this.analyticsLinks("play", w);
    }, { spacing: 10, width: w });
    if (smallButton("pgn-play", T("Open PGN"))) this.pgnImport = true;
    if (smallButton("bots-play", T("Practice opponents"))) this.botPicker = true;
  }

  private analyticsLinks(key: string, width: number): void {
    ui.row(`${key}-analytics`, () => {
      if (smallButton(`${key}-explorer`, T("Opening explorer"))) nav.analytics("explorer");
      if (smallButton(`${key}-insights`, T("Insights"))) nav.analytics("insights");
      if (smallButton(`${key}-study`, T("Studies"))) nav.study();
    }, { spacing: 7, width, wrap: true });
  }

  /** A panel's header: the title, and a note or buttons at the end (on a
   * row of their own when the panel is narrower than `below`). */
  private header(id: string, title: string, inner: number, after?: () => void, below = 0): void {
    if (after && inner < below) {
      panelTitle(title);
      ui.row(id, after, { spacing: 8 });
      return;
    }
    ui.row(id, () => {
      panelTitle(title);
      if (after) { spacer(`${id}-gap`); after(); }
    }, { spacing: 12, align: "center", width: inner });
  }

  private myGames(w: number): void {
    const inner = w - 32;
    framedPanel("my-games", w, () => {
      this.header("games-head", T("My games"), inner, () => note(T("{n} of {cap} seats", { n: this.games.length, cap: 20 })));
      if (!this.games.length) ui.label(T("No games in progress."), { font: __l10nFont("serif"), color: PALETTE.faint });
      const narrow = w < 520;
      for (const g of this.games) {
        const opp = g.players.find((x) => x.userId !== player()?.userId);
        const left = g.deadline ? g.deadline - platformNow() : null;
        const urgent = left != null && left < HOUR_MS && g.myTurn;
        card(`game-card-${g.sessionId}`, inner, () => {
          if (cardButton(`game-${g.sessionId}`, short(opp ? nameOf(opp.userId) : "hal"))) nav.table(g.sessionId);
          if (left != null && !narrow) ui.label(T("{time} left", { time: fmtLeft(left) }), { size: 13, color: urgent ? PALETTE.danger : PALETTE.muted });
          spacer(`game-gap-${g.sessionId}`);
          pill(`pill-${g.sessionId}`, g.myTurn ? T("your move") : T("their move"), g.myTurn);
        });
      }
    });
  }

  private invitations(w: number): void {
    const inner = w - 32;
    framedPanel("invites", w, () => {
      this.header("invites-head", T("Invitations"), inner, () => {
        if (this.link && smallButton("share-link", T("Share invite link"))) {
          try { clipboard.writeText(this.link); toast(T("starhermit.inviteCopied")); }
          catch { toast(T("starhermit.inviteLink", { link: this.link })); }
        }
        if (smallButton("invite-friend", T("starhermit.invite"))) {
          friends.list().then((f) => { this.friendPicker = f; }, (e) => toast(T("Could not load friends: {error}", { error: errorText(e) }), true));
        }
      }, 420);
      for (const inv of this.incoming) {
        card(`inv-${inv.inviteId}`, inner, () => {
          ui.label(short(nameOf(inv.from)), { font: __l10nFont("serif"), size: 16 });
          ui.label(T("invites you to a game"), { size: 13, color: PALETTE.muted });
          spacer(`inv-gap-${inv.inviteId}`);
          if (primaryButton(`acc-${inv.inviteId}`, T("Accept"))) {
            sessions.acceptInvite(inv.inviteId).then((sid) => nav.table(sid), (e) => toast(errorText(e), true));
          }
          if (smallButton(`dec-${inv.inviteId}`, T("Decline"))) {
            sessions.declineInvite(inv.inviteId).then(() => this.refreshInvites(), (e) => toast(errorText(e), true));
          }
        });
      }
      for (const inv of this.outgoing) {
        card(`out-${inv.inviteId}`, inner, () => {
          ui.label(short(nameOf(inv.to)), { font: __l10nFont("serif"), size: 16 });
          ui.label(T("invited — waiting"), { size: 13, color: PALETTE.muted });
        });
      }
    });
  }

  private sidePanel(w: number): void {
    const inner = w - 32;
    framedPanel("rating", w, () => {
      panelTitle(T("My rating"));
      const m = this.me;
      ui.label(m?.elo != null ? String(m.elo) : "—", { font: __l10nFont("serif"), size: 34, color: PALETTE.brass });
      ui.label(T("{wins} won · {losses} lost · {draws} drawn", { wins: m?.wins ?? 0, losses: m?.losses ?? 0, draws: m?.draws ?? 0 }), { font: __l10nFont("serif"), size: 14, color: PALETTE.muted });
    }, 4);
    // Locked secret achievements stay hidden, as the platform keeps them.
    const shown = this.achievements.filter((a) => a.unlocked || !a.secret);
    if (shown.length) {
      framedPanel("achievements", w, () => {
        const n = this.achievements.filter((a) => a.unlocked).length;
        this.header("ach-head", T("Achievements"), inner, () => note(T("{n} of {total} unlocked", { n, total: this.achievements.length })));
        for (const a of shown) {
          const t = achievementText(a);
          ui.row(`ach-${a.key}`, () => {
            ui.column(`ach-mark-${a.key}`, () => ui.label(a.unlocked ? "✓" : "○", { color: a.unlocked ? PALETTE.brass : PALETTE.faint }), { width: 14 });
            ui.column(`ach-text-${a.key}`, () => {
              ui.label(t.name, { font: __l10nFont("serif"), size: 15, color: a.unlocked ? PALETTE.ink : PALETTE.muted });
              ui.paragraph(t.description, inner - 28, { size: 12.5 });
            }, { spacing: 1 });
          }, { spacing: 8 });
        }
      }, 8);
    }
    if (this.friendRatings.length) {
      framedPanel("friends", w, () => {
        panelTitle(T("Friends table"));
        for (const e of this.friendRatings) {
          const me = e.userId === player()?.userId;
          ui.row(`lb-${e.userId}`, () => {
            ui.column(`lb-rank-${e.userId}`, () => ui.label(String(e.rank), { size: 14, color: PALETTE.faint }), { width: 30 });
            ui.column(`lb-name-${e.userId}`, () => ui.label(short(nameOf(e.userId), 22), { size: 14, color: me ? PALETTE.brassHi : PALETTE.ink }), { width: inner - 100 });
            ui.column(`lb-score-${e.userId}`, () => ui.label(String(e.score), { font: __l10nFont("serif"), size: 14, color: PALETTE.brass }), { width: 60, align: "end" });
          }, { spacing: 4, width: inner });
        }
      }, 6);
    }
    if (this.replaysEnabled) {
      framedPanel("recent", w, () => {
        panelTitle(T("Recent games"));
        if (!this.recent.length) ui.label(T("No finished games yet."), { font: __l10nFont("serif"), color: PALETTE.faint });
        const narrow = frame().width / frame().scale < 560;
        const me = player()?.userId ?? "";
        for (const r of this.recent) {
          const opp = r.players.find((x) => x.userId !== me);
          const res = r.result as { kind?: string; reason?: string; white?: string; eloBefore?: Record<string, number>; eloAfter?: Record<string, number> } | null;
          if (res?.kind === "event") {
            card(`recent-${r.sessionId}`, inner, () => {
              if (cardButton(`event-standings-${r.sessionId}`, T("Chess event standings"))) nav.events(r.sessionId, true);
            });
            continue;
          }
          const myColor = res?.white === me ? "white" : "black";
          const outcome = !res?.kind ? "" : res.kind === "draw" ? T("Drawn")
            : res.kind === "white" || res.kind === "black" ? (res.kind === myColor ? T("Won") : T("Lost")) : T("Abandoned");
          const delta = res?.eloBefore?.[me] != null && res.eloAfter?.[me] != null ? res.eloAfter[me]! - res.eloBefore[me]! : null;
          card(`recent-${r.sessionId}`, inner, () => {
            if (cardButton(`replay-${r.sessionId}`, short(opp ? nameOf(opp.userId) : "hal", 14))) nav.replay(r.sessionId);
            // A narrow window leaves the reason to the replay itself.
            ui.label([outcome, narrow ? "" : reasonText(res?.reason)].filter(Boolean).join(" · "), { size: 12.5, color: PALETTE.muted });
            if (delta) { spacer(`recent-gap-${r.sessionId}`); ui.label(`${delta > 0 ? "+" : ""}${delta}`, { size: 12.5, color: delta > 0 ? PALETTE.ok : PALETTE.danger }); }
          }, true);
        }
      }, 8);
    }
  }

  private friendDialog(): void {
    if (!this.friendPicker) return;
    const list = this.friendPicker;
    // The list scrolls inside a fixed width so long names and long lists fit
    // the window (the dialog does not grow to its widest button).
    const { height, scale } = frame();
    const listH = Math.min(list.length * 37, height / scale - 220);
    const open = ui.dialog("friend-picker", T("starhermit.invite"), true, () => {
      if (!list.length) ui.label(T("No friends yet."), { tone: "muted" });
      else ui.scrollArea("friend-scroll", { width: 320, height: Math.max(listH, 80) }, () => {
        ui.column("friend-list", () => {
          for (const f of list) {
            if (ui.id(`friend-${f.userId}`).button(`${f.online ? "● " : "○ "}${short(nameOf(f.userId), 24)}`)) {
              this.friendPicker = null;
              sessions.invite(f.userId).then(() => { toast(T("Invitation sent.")); this.refreshInvites(); },
                (e) => toast(T("Could not invite: {error}", { error: errorText(e) }), true));
            }
          }
        }, { spacing: 6 });
      });
      if (ui.id("friend-cancel").button(T("Cancel"))) this.friendPicker = null;
    });
    if (!open) this.friendPicker = null;
  }
}
