import { localizedDrawOptions as __l10nDrawOptions } from "./l10n/font.js";
// What every screen shares: the router, toasts, the theme and a name cache.
import { frame } from "starhermit:engine";
import * as draw from "starhermit:draw";
import * as ui from "starhermit:ui";
import { player, profile, type PlatformError } from "starhermit:platform";
import { PALETTE, resetBoardAnim } from "./board.js";
import { T } from "./i18n.js";
import type { PgnGame } from "./pgn.js";
import type { PracticeBot } from "./bots.js";

export interface Screen {
  /** Once a frame: lay out widgets and draw. */
  update(): void;
  /** A press on the window (pointer or touch) not taken by a widget. */
  press?(x: number, y: number): void;
  /** Pointer or touch moved while dragging from a board press. */
  drag?(x: number, y: number): void;
  /** Pointer or touch released after a board press. */
  release?(x: number, y: number): void;
  /** A press (pointer or touch) on a widget. */
  widgetPress?(): void;
  /** One of the manifest's actions was pressed. */
  action?(name: string): void;
  /** A key press (KeyboardEvent.code), for keys that are not actions. */
  key?(code: string): void;
  dispose?(): void;
}

let current: Screen | null = null;
export function show(next: Screen): void {
  current?.dispose?.();
  resetBoardAnim();
  current = next;
}
export function screen(): Screen | null { return current; }

/** Opens a screen by name; main.ts fills these in (screens never import each other). */
export const nav = {
  club(): void { /* set by main.ts */ },
  /** A platform session. */
  table(_sessionId: string): void { /* set by main.ts */ },
  /** Offline practice against hal: a new game, or the one kept on the device. */
  practice(_resume: boolean, _start960?: number, _bot?: PracticeBot): void { /* set by main.ts */ },
  puzzles(): void { /* set by main.ts */ },
  events(_sessionId?: string, _archived?: boolean): void { /* set by main.ts */ },
  endgames(): void { /* set by main.ts */ },
  study(): void { /* set by main.ts */ },
  analytics(_page: "explorer" | "insights"): void { /* set by main.ts */ },
  replay(_source: string | PgnGame): void { /* set by main.ts */ },
};

// -- Toasts -------------------------------------------------------------------
const toasts: { text: string; until: number; danger: boolean }[] = [];
export function toast(text: string, danger = false): void {
  toasts.push({ text, until: frame().time + 4.2, danger });
  if (toasts.length > 4) toasts.shift();
}
export function drawToasts(): void {
  const { width, height, time, scale } = frame();
  while (toasts.length && toasts[0]!.until < time) toasts.shift();
  let y = height - 24 * scale;
  const size = 15 * scale;
  for (let i = toasts.length - 1; i >= 0; i--) {
    const t = toasts[i]!;
    const m = draw.measureText(t.text, __l10nDrawOptions({ size, maxWidth: Math.min(width - 48 * scale, 560 * scale) }));
    const w = m.width + 32 * scale, h = m.height + 18 * scale;
    y -= h;
    draw.roundRect((width - w) / 2, y, w, h, 6 * scale, t.danger ? PALETTE.danger : PALETTE.panel2);
    draw.text(t.text, width / 2, y + 9 * scale, __l10nDrawOptions({ size, color: PALETTE.ink, align: "center", maxWidth: m.width + 1 }));
    y -= 8 * scale;
  }
}

/** A platform failure as a short line for a toast. */
export function errorText(e: unknown): string {
  const pe = e as Partial<PlatformError>;
  if (pe && pe.name === "PlatformError") return pe.message || pe.kind || "error";
  return String((e as Error)?.message ?? e);
}


// -- Names ----------------------------------------------------------------------
// Names come from profiles (the nickname, else "Player 1234abcd"); usernames
// are account handles, never shown.
const names = new Map<string, string>();
const asked = new Set<string>();
/** The platform's AI seat (its profile says "The House"); the script plays it as hal. */
const AI_USER_ID = "00000000-0000-4000-8000-00000000a1a1";
/** A player's display name; `fallback` ("Player 1234abcd" by default) until it loads. */
export function nameOf(userId: string | null | undefined, fallback?: string): string {
  if (!userId) return fallback ?? "?";
  const me = player();
  if (me && me.userId === userId) return me.displayName;
  if (userId === AI_USER_ID) return "hal";
  const n = names.get(userId);
  if (n) return n;
  loadName(userId);
  return fallback ?? T("Player {id}", { id: userId.slice(0, 8) });
}
/** A name cut to `max` characters with an ellipsis, for lines that cannot wrap. */
export function short(name: string, max = 20): string {
  const chars = [...name];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : name;
}
/** Starts loading a player's name before it is shown. */
export function loadName(userId: string): void {
  if (asked.has(userId) || userId === AI_USER_ID) return;
  asked.add(userId);
  profile(userId).then((p) => { names.set(userId, p.displayName); }, () => { asked.delete(userId); });
}

/** Lays out `build` in a window rectangle that scrolls when its content is
 * taller, so nothing is cut off on short or narrow windows. */
export function scrollPanel(label: string, rect: { x: number; y: number; width: number; height: number }, build: () => void): void {
  const { scale } = frame();
  ui.area(rect, () => {
    ui.scrollArea(label, { width: Math.max(rect.width / scale - 8, 40), height: Math.max(rect.height / scale - 8, 40) }, build);
  });
}

/** Two-column layout: the board on one side, a panel beside it (or below on a
 * tall window). Rects are window pixels. */
/** Height of the top bar (style.ts `topBar`) in logical pixels. */
export const TOP_BAR = 54;

export function splitLayout(): { board: { x: number; y: number; width: number; height: number }; side: { x: number; y: number; width: number; height: number } } {
  const { width, height, scale, safeArea } = frame();
  const pad = 16 * scale;
  const x0 = safeArea.left + pad, y0 = safeArea.top + TOP_BAR * scale + pad;
  const w = width - safeArea.left - safeArea.right - pad * 2;
  const h = height - safeArea.top - TOP_BAR * scale - safeArea.bottom - pad * 2;
  if (w >= h * 1.25) {
    const gap = pad * 1.5;
    const side = Math.max(320 * scale, Math.min(w * 0.38, 440 * scale));
    const size = Math.min(h - 120 * scale, w - side - gap);
    const total = size + gap + side;
    const bx = x0 + Math.max(0, (w - total) / 2);
    const by = y0 + 56 * scale;
    return {
      board: { x: bx, y: by, width: size, height: size },
      side: { x: bx + size + gap, y: y0, width: side, height: h },
    };
  }
  const size = Math.min(w, h * 0.58);
  const bx = x0 + (w - size) / 2, by = y0 + 56 * scale;
  return {
    board: { x: bx, y: by, width: size, height: size },
    side: { x: x0, y: by + size + pad + 48 * scale, width: w, height: h - (by - y0) - size - pad - 48 * scale },
  };
}

export { T };
