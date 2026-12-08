import { localizedDrawOptions as __l10nDrawOptions } from "./l10n/font.js";
// The board: squares, markers, piece-glide animations, drag-and-drop preview,
// captured material bars, eval bar, arrows, and hit-testing.
import { frame, preferences } from "starhermit:engine";
import * as draw from "starhermit:draw";
import { OffscreenCanvas, Path2D, type ImageBitmap } from "starhermit:canvas";
import { rules, type Color } from "./rules.js";

export const PALETTE = {
  bg: "#171310", panel: "#201a15", panel2: "#29211a", line: "#3a2f24", ink: "#ece1cc",
  muted: "#a4926f", faint: "#6f6250", brass: "#c8a35f", brassHi: "#e2c17e",
  light: "#d5bd92", dark: "#7c5a3e", ok: "#8caf78", danger: "#c9674f",
};

const PLINTH = "M11 34.5h23l1.5 4h-26z";
interface Art { fill: string[]; dot?: [number, number, number][]; line?: string[]; lineColor?: boolean }
const ART: Record<string, Art> = {
  p: { fill: ["M22.5 7.6a5.4 5.4 0 0 1 3.8 9.2c-.7 1.2-.6 2.3.2 3.8 1.8 3.9 4.2 8.6 4.2 13.9"
    + "h-16.4c0-5.3 2.4-10 4.2-13.9.8-1.5.9-2.6.2-3.8a5.4 5.4 0 0 1 3.8-9.2z"] },
  r: { fill: ["M11 10h5v3.2h4.2V10h4.6v3.2H29V10h5v6.5l-2.8 2.5v11.5l2.3 4h-22l2.3-4V19L11 16.5z"] },
  n: {
    fill: ["M14 34.5C14.4 30.1 15.5 27.1 17.6 24.7 15.5 24.5 12.6 23.9 11.1 22.4"
      + " 10 21.3 10.3 19.8 11.6 17.9 13.3 15.5 15.6 13.7 17.6 11.5 19.2 10.4 20.4 9 20.8 7.2"
      + "L23 9.4 25 4.6 26.3 9.6C28.8 11.2 30.5 13.5 31.2 16.8 31.8 19.8 32.1 23.6 32.1 27.6"
      + "L32.1 34.5Z"],
    dot: [[15.6, 17.3, 1.2]],
    lineColor: true,
  },
  b: {
    fill: ["M22.5 4.6a2.6 2.6 0 0 1 1.9 4.4c3.4 2.6 5.9 6.9 5.9 11.1 0 3.4-2.1 5.9-3.9 7.6"
      + "-1 1-1.6 1.8-1.9 2.8h4l2.7 4h-17.4l2.7-4h4c-.3-1-.9-1.8-1.9-2.8-1.8-1.7-3.9-4.2-3.9-7.6"
      + " 0-4.2 2.5-8.5 5.9-11.1a2.6 2.6 0 0 1 1.9-4.4z"],
    line: ["M19.5 19.5L25.2 13.4"],
  },
  q: {
    fill: ["M10.5 11.5L13.5 17.5 16.5 8.5 19.5 17.5 22.5 6.5 25.5 17.5 28.5 8.5 31.5 17.5"
      + " 34.5 11.5 33.8 21.5C34.3 26 33 29.5 31.8 32L32.5 34.5H12.5L13.2 32C12 29.5 10.7 26"
      + " 11.2 21.5Z"],
    dot: [[10.5, 11.5, 2.2], [16.5, 8.5, 2.2], [22.5, 6.5, 2.4], [28.5, 8.5, 2.2], [34.5, 11.5, 2.2]],
  },
  k: {
    fill: ["M21 3.5h3v3.5h3.5v3H24v4h-3v-4h-3.5v-3H21z",
      "M22.5 12.5c-4.3 0-7.5 2.8-7.5 6.4 0 2 .9 3.6 2 5-3.2-1.6-7.5-1-7.5 2.8 0 3 3.3 5 6.5 5.8"
      + "l-1.5 2h16l-1.5-2c3.2-.8 6.5-2.8 6.5-5.8 0-3.8-4.3-4.4-7.5-2.8 1.1-1.4 2-3 2-5"
      + " 0-3.6-3.2-6.4-7.5-6.4z"],
  },
};

// Keep a small multi-size cache so board pieces and mini captured-piece icons
// never thrash each other.
const caches = new Map<number, Map<string, ImageBitmap>>();

/** A board character's piece ('Q' white, 'q' black) at `size` pixels. */
export function pieceImage(ch: string, size: number): ImageBitmap {
  size = Math.max(8, Math.round(size));
  let bucket = caches.get(size);
  if (!bucket) {
    if (caches.size >= 4) {
      const oldest = caches.keys().next().value!;
      for (const b of caches.get(oldest)!.values()) b.close();
      caches.delete(oldest);
    }
    bucket = new Map();
    caches.set(size, bucket);
  }
  let img = bucket.get(ch);
  if (img) return img;
  const white = ch === ch.toUpperCase();
  const body = white ? "#f6ecd8" : "#26190f";
  const outline = white ? "#2a1c10" : "#e7dbc0";
  const art = ART[ch.toLowerCase()]!;
  const canvas = new OffscreenCanvas(size, size);
  const ctx = canvas.getContext("2d");
  ctx.scale(size / 45, size / 45);
  ctx.shadowColor = white ? "rgba(0,0,0,0.45)" : "rgba(0,0,0,0.35)";
  ctx.shadowOffsetY = 1;
  ctx.shadowBlur = 1;
  ctx.fillStyle = body;
  ctx.strokeStyle = outline;
  ctx.lineWidth = 1.5;
  ctx.lineJoin = "round";
  const shape = (p: Path2D, fill: string | null, width: number) => {
    if (fill) { ctx.fillStyle = fill; ctx.fill(p); }
    if (width) { ctx.lineWidth = width; ctx.stroke(p); }
  };
  for (const d of [...art.fill, PLINTH]) shape(new Path2D(d), body, 1.5);
  for (const [cx, cy, r] of art.dot ?? []) {
    const p = new Path2D();
    p.arc(cx, cy, r, 0, Math.PI * 2);
    if (art.lineColor) shape(p, outline, 0); else shape(p, body, 1.5);
  }
  for (const d of art.line ?? []) shape(new Path2D(d), null, 1.3);
  img = canvas.transferToImageBitmap();
  bucket.set(ch, img);
  return img;
}

export interface Rect { x: number; y: number; width: number; height: number }

export interface DragVisual {
  readonly from: number;
  readonly piece: string;
  readonly x: number;
  readonly y: number;
  readonly over: number;
}

export interface BoardArrow {
  readonly from: number;
  readonly to: number;
  readonly color?: string;
}

export interface BoardFlash {
  readonly kind: "ok" | "danger";
  readonly alpha: number;
}

export interface BoardView {
  readonly board: string;
  readonly flipped: boolean;
  readonly selected?: number;
  readonly dests?: readonly { to: number; cap: boolean; castle?: boolean }[];
  readonly last?: { from: number; to: number } | null;
  readonly check?: number;
  /** The keyboard/gamepad focus square, drawn as a ring. */
  readonly focus?: number | null;
  /** Active drag-and-drop piece preview. */
  readonly drag?: DragVisual | null;
  /** Optional arrows drawn over the board (best-move hint or study arrows). */
  readonly arrows?: readonly BoardArrow[];
  /** Optional transient border glow (puzzle solve/miss feedback). */
  readonly flash?: BoardFlash | null;
  /** Disables automatic slide animation for a frame (e.g. instant jump). */
  readonly noAnim?: boolean;
}

// -- Automatic smooth piece-slide animator ------------------------------------
interface Glide {
  piece: string;
  from: number;
  to: number;
}
interface BoardAnim {
  prevBoard: string;
  prevLastKey: string;
  glides: Glide[];
  captureAt: number;
  start: number;
}
const GLIDE_DURATION = 0.17;
const CAPTURE_DURATION = 0.28;
let animState: BoardAnim | null = null;

/** Clears cached animation state when switching screens or loading a new board. */
export function resetBoardAnim(): void { animState = null; }

function syncAnim(v: BoardView, now: number): BoardAnim | null {
  const lastKey = v.last ? `${v.last.from}-${v.last.to}` : "";
  if (v.noAnim || preferences().reducedMotion) {
    animState = { prevBoard: v.board, prevLastKey: lastKey, glides: [], captureAt: -1, start: -1 };
    return null;
  }
  if (!animState) {
    animState = { prevBoard: v.board, prevLastKey: lastKey, glides: [], captureAt: -1, start: -1 };
    return null;
  }
  if (v.board !== animState.prevBoard) {
    const prev = animState.prevBoard;
    let diffs = 0;
    for (let i = 0; i < 64; i++) if (prev[i] !== v.board[i]) diffs++;
    const glides: Glide[] = [];
    let captureAt = -1;
    // Animate single-move transitions (2-4 changed squares: normal, capture, ep, castling).
    if (diffs >= 2 && diffs <= 4 && v.last && lastKey && lastKey !== animState.prevLastKey) {
      const { from, to } = v.last;
      const moved = v.board[to];
      if (moved && moved !== "." && from !== to) {
        glides.push({ piece: moved, from, to });
        const wasOpp = prev[to] !== "." && rules.pieceColor(prev[to]!) !== rules.pieceColor(moved);
        // En passant capture: pawn moved diagonally to an empty square and removed an adjacent pawn.
        const epCap = moved.toLowerCase() === "p" && (from % 8) !== (to % 8) && prev[to] === ".";
        if (wasOpp || epCap) captureAt = to;
        // Castling: detect a rook that moved on the same rank.
        if (moved.toLowerCase() === "k") {
          const rookCh = moved === "K" ? "R" : "r";
          const rank = Math.floor(from / 8);
          let rFrom = -1, rTo = -1;
          for (let f = 0; f < 8; f++) {
            const sq = rank * 8 + f;
            if (sq === from || sq === to) continue;
            if (prev[sq] === rookCh && v.board[sq] !== rookCh) rFrom = sq;
            if (prev[sq] !== rookCh && v.board[sq] === rookCh) rTo = sq;
          }
          if (rFrom >= 0 && rTo >= 0) glides.push({ piece: rookCh, from: rFrom, to: rTo });
        }
      }
    }
    animState = {
      prevBoard: v.board,
      prevLastKey: lastKey,
      glides,
      captureAt,
      start: glides.length ? now : -1,
    };
  }
  return animState.start >= 0 && now - animState.start < Math.max(GLIDE_DURATION, CAPTURE_DURATION) ? animState : null;
}

/** Where square `i` is drawn. */
export function squareRect(rect: Rect, flipped: boolean, i: number): Rect {
  const s = rect.width / 8;
  const file = i % 8, rank = (i - file) / 8;
  const col = flipped ? 7 - file : file;
  const row = flipped ? rank : 7 - rank;
  return { x: rect.x + col * s, y: rect.y + row * s, width: s, height: s };
}

/** The square under a window point, or -1. */
export function squareAt(rect: Rect, flipped: boolean, x: number, y: number): number {
  const s = rect.width / 8;
  const col = Math.floor((x - rect.x) / s), row = Math.floor((y - rect.y) / s);
  if (col < 0 || col > 7 || row < 0 || row > 7) return -1;
  const file = flipped ? 7 - col : col;
  const rank = flipped ? row : 7 - row;
  return rank * 8 + file;
}

function drawBoardArrow(rect: Rect, flipped: boolean, from: number, to: number, color: string): void {
  if (from === to || from < 0 || to < 0) return;
  const a = squareRect(rect, flipped, from), b = squareRect(rect, flipped, to);
  const x = a.x + a.width / 2, y = a.y + a.height / 2;
  const endX = b.x + b.width / 2, endY = b.y + b.height / 2;
  const dx = endX - x, dy = endY - y;
  const len = Math.hypot(dx, dy);
  if (len < 1) return;
  const ux = dx / len, uy = dy / len;
  const unit = rect.width / 8;
  const tipX = endX - ux * unit * 0.14, tipY = endY - uy * unit * 0.14;
  const jointX = tipX - ux * unit * 0.28, jointY = tipY - uy * unit * 0.28;
  const w = unit * 0.12;
  draw.line(x, y, tipX, tipY, color, w);
  draw.line(jointX - uy * unit * 0.17, jointY + ux * unit * 0.17, tipX, tipY, color, w);
  draw.line(jointX + uy * unit * 0.17, jointY - ux * unit * 0.17, tipX, tipY, color, w);
}

export function drawBoard(rect: Rect, v: BoardView, scale: number): void {
  const now = frame().time;
  const anim = syncAnim(v, now);
  const glideElapsed = anim ? now - anim.start : 99;
  const gliding = anim && glideElapsed < GLIDE_DURATION ? anim.glides : [];
  const hiddenDest = new Set<number>(gliding.map((g) => g.to));

  draw.rect(rect.x - 4 * scale, rect.y - 4 * scale, rect.width + 8 * scale, rect.height + 8 * scale, PALETTE.line);
  const coordSize = Math.max(9.5, rect.width / 8 * 0.17);
  for (let i = 0; i < 64; i++) {
    const c = squareRect(rect, v.flipped, i);
    const file = i % 8, rank = (i - file) / 8;
    const light = (file + rank) % 2 === 1;
    draw.rect(c.x, c.y, c.width, c.height, light ? PALETTE.light : PALETTE.dark);
    if (v.last && (v.last.from === i || v.last.to === i)) {
      // Distinct, unmistakable warm-gold highlight on both light and dark squares.
      draw.rect(c.x, c.y, c.width, c.height, light ? [0.76, 0.58, 0.15, 0.48] : [0.89, 0.72, 0.28, 0.44]);
      if (v.last.to === i) draw.strokeRect(c.x + scale, c.y + scale, c.width - 2 * scale, c.height - 2 * scale, "rgba(255,232,166,0.55)", 1.5 * scale);
    }
    if (v.check === i) draw.roundRect(c.x, c.y, c.width, c.height, c.width / 2, [0.82, 0.28, 0.22, 0.82]);
    if (v.selected === i) draw.strokeRect(c.x + scale, c.y + scale, c.width - 2 * scale, c.height - 2 * scale, PALETTE.brassHi, 3 * scale);
    if (v.drag && v.drag.over === i && v.dests?.some((d) => d.to === i)) {
      draw.rect(c.x, c.y, c.width, c.height, [0.89, 0.76, 0.49, 0.34]);
      draw.strokeRect(c.x + 1.5 * scale, c.y + 1.5 * scale, c.width - 3 * scale, c.height - 3 * scale, PALETTE.brassHi, 2.5 * scale);
    }
    const coordColor = light ? "rgba(28,21,14,0.72)" : "rgba(246,236,216,0.72)";
    const bottomRow = v.flipped ? rank === 7 : rank === 0;
    const leftCol = v.flipped ? file === 7 : file === 0;
    if (bottomRow) draw.text("abcdefgh"[file]!, c.x + c.width * 0.95, c.y + c.height * 0.96 - coordSize, __l10nDrawOptions({ size: coordSize, weight: "600", color: coordColor, align: "end" }));
    if (leftCol) draw.text(String(rank + 1), c.x + c.width * 0.06, c.y + c.height * 0.04, __l10nDrawOptions({ size: coordSize, weight: "600", color: coordColor }));
    const p = v.board[i]!;
    const draggedFromHere = v.drag && v.drag.from === i;
    if (p !== "." && !hiddenDest.has(i) && !draggedFromHere) {
      draw.image(pieceImage(p, c.width), c.x, c.y, c.width, c.height);
    }
  }
  // Subtle capture impact ring
  if (anim && anim.captureAt >= 0 && glideElapsed < CAPTURE_DURATION) {
    const t = Math.min(1, glideElapsed / CAPTURE_DURATION);
    const c = squareRect(rect, v.flipped, anim.captureAt);
    const cx = c.x + c.width / 2, cy = c.y + c.height / 2;
    const r = c.width * (0.24 + 0.28 * t);
    const a = (1 - t) * 0.72;
    draw.strokeRoundRect(cx - r, cy - r, r * 2, r * 2, r, [0.89, 0.76, 0.49, a], 3 * scale);
  }
  // Smoothly gliding pieces (cubic ease-out)
  if (gliding.length) {
    const t = Math.min(1, glideElapsed / GLIDE_DURATION);
    const ease = 1 - (1 - t) * (1 - t) * (1 - t);
    for (const g of gliding) {
      const a = squareRect(rect, v.flipped, g.from);
      const b = squareRect(rect, v.flipped, g.to);
      const x = a.x + (b.x - a.x) * ease;
      const y = a.y + (b.y - a.y) * ease;
      draw.image(pieceImage(g.piece, a.width), x, y, a.width, a.height);
    }
  }
  for (const d of v.dests ?? []) {
    const c = squareRect(rect, v.flipped, d.to);
    const cx = c.x + c.width / 2, cy = c.y + c.height / 2;
    if (d.castle) {
      const inset = c.width * 0.09;
      draw.strokeRect(c.x + inset, c.y + inset, c.width - 2 * inset, c.height - 2 * inset, PALETTE.brassHi, 3 * scale);
    } else if (d.cap) {
      const r = c.width * 0.44;
      draw.strokeRoundRect(cx - r, cy - r, r * 2, r * 2, r, "rgba(28,21,14,0.48)", 3.5 * scale);
    } else {
      const r = c.width * 0.14;
      draw.roundRect(cx - r, cy - r, r * 2, r * 2, r, "rgba(28,21,14,0.42)");
    }
  }
  for (const arrow of v.arrows ?? []) {
    drawBoardArrow(rect, v.flipped, arrow.from, arrow.to, arrow.color ?? "rgba(140,175,120,0.85)");
  }
  if (v.focus != null && v.focus >= 0) {
    const c = squareRect(rect, v.flipped, v.focus);
    draw.strokeRect(c.x + 2 * scale, c.y + 2 * scale, c.width - 4 * scale, c.height - 4 * scale, PALETTE.brassHi, 2.5 * scale);
  }
  // Lifted dragged piece under pointer/finger
  if (v.drag) {
    const s = (rect.width / 8) * 1.12;
    draw.image(pieceImage(v.drag.piece, s), v.drag.x - s / 2, v.drag.y - s / 2, s, s);
  }
  // Transient board flash (e.g. puzzle solved / missed)
  if (v.flash && v.flash.alpha > 0.01) {
    const col: [number, number, number, number] = v.flash.kind === "ok"
      ? [0.55, 0.69, 0.47, v.flash.alpha]
      : [0.79, 0.4, 0.31, v.flash.alpha];
    draw.strokeRect(rect.x - 4 * scale, rect.y - 4 * scale, rect.width + 8 * scale, rect.height + 8 * scale, col, 4 * scale);
    draw.rect(rect.x, rect.y, rect.width, rect.height, [col[0], col[1], col[2], v.flash.alpha * 0.14]);
  }
}

// -- Captured pieces & material balance ---------------------------------------
const START_COUNTS: Record<string, number> = { q: 1, r: 2, b: 2, n: 2, p: 8 };
const PIECE_ORDER = ["q", "r", "b", "n", "p"] as const;
const PIECE_VAL: Record<string, number> = { q: 9, r: 5, b: 3, n: 3, p: 1 };

export interface MaterialSummary {
  /** Black pieces captured by White (drawn on White's bar as lowercase 'q','r',...). */
  whiteCaptured: string[];
  /** White pieces captured by Black (drawn on Black's bar as uppercase 'Q','R',...). */
  blackCaptured: string[];
  /** White material minus Black material (>0 means White is ahead). */
  diff: number;
}

export function materialSummary(board: string): MaterialSummary {
  const counts: Record<string, number> = {};
  let whiteVal = 0, blackVal = 0;
  for (let i = 0; i < 64; i++) {
    const ch = board[i]!;
    if (ch === ".") continue;
    counts[ch] = (counts[ch] ?? 0) + 1;
    const v = PIECE_VAL[ch.toLowerCase()] ?? 0;
    if (ch === ch.toUpperCase()) whiteVal += v; else blackVal += v;
  }
  const whiteCaptured: string[] = [];
  const blackCaptured: string[] = [];
  for (const kind of PIECE_ORDER) {
    const max = START_COUNTS[kind]!;
    const missingBlack = Math.max(0, max - (counts[kind] ?? 0));
    for (let i = 0; i < missingBlack; i++) whiteCaptured.push(kind);
    const missingWhite = Math.max(0, max - (counts[kind.toUpperCase()] ?? 0));
    for (let i = 0; i < missingWhite; i++) blackCaptured.push(kind.toUpperCase());
  }
  return { whiteCaptured, blackCaptured, diff: whiteVal - blackVal };
}

/** Draws captured opponent piece silhouettes and material advantage (`+3`) for `side`. */
export function drawCapturedBar(
  board: string,
  side: Color,
  rightX: number,
  y: number,
  maxWidth: number,
  scale: number,
): void {
  if (maxWidth < 28 * scale) return;
  const mat = materialSummary(board);
  const list = side === "white" ? mat.whiteCaptured : mat.blackCaptured;
  const adv = side === "white" ? mat.diff : -mat.diff;
  if (!list.length && adv <= 0) return;
  const icon = Math.round(16 * scale);
  const step = Math.round(11 * scale);
  const advText = adv > 0 ? `+${adv}` : "";
  const advW = advText ? 26 * scale : 0;
  const maxIcons = Math.max(0, Math.floor((maxWidth - advW - 4 * scale) / step));
  const shown = list.slice(0, maxIcons);
  const iconsW = shown.length ? (shown.length - 1) * step + icon : 0;
  let x = rightX - advW - iconsW;
  for (let i = 0; i < shown.length; i++) {
    draw.image(pieceImage(shown[i]!, icon), x + i * step, y, icon, icon);
  }
  if (advText) {
    draw.text(advText, rightX, y + 1 * scale, __l10nDrawOptions({
      align: "end", size: 13 * scale, weight: "700", color: PALETTE.brassHi,
    }));
  }
}

/** Sleek vertical evaluation bar tucked right next to the board during Review. */
export function drawEvalBar(boardRect: Rect, whiteCp: number, flipped: boolean, scale: number): void {
  const barW = Math.max(8, Math.round(10 * scale));
  const x = boardRect.x - barW - 7 * scale;
  if (x < 2) return;
  const h = boardRect.height;
  // Sigmoid maps centipawns smoothly to [0.04, 0.96]; mates clamp cleanly.
  const whiteShare = whiteCp >= 20000 ? 0.98 : whiteCp <= -20000 ? 0.02 : 0.04 + 0.92 / (1 + Math.exp(-whiteCp / 320));
  const whiteH = Math.round(h * whiteShare);
  draw.rect(x - 1, boardRect.y - 1, barW + 2, h + 2, PALETTE.line);
  // Dark side base
  draw.rect(x, boardRect.y, barW, h, "#2d231b");
  // White side fill (bottom when unflipped, top when flipped)
  const wy = flipped ? boardRect.y : boardRect.y + (h - whiteH);
  draw.rect(x, wy, barW, whiteH, "#ece1cc");
  // Center equal mark
  draw.rect(x, boardRect.y + h / 2 - 1, barW, 2, PALETTE.brass);
}

/** Moves the focus square by board-relative steps (as the player sees it). */
export function moveFocus(focus: number, flipped: boolean, dCol: number, dRow: number): number {
  const file = focus % 8, rank = (focus - file) / 8;
  const df = flipped ? -dCol : dCol, dr = flipped ? dRow : -dRow;
  const f = Math.min(7, Math.max(0, file + df)), r = Math.min(7, Math.max(0, rank + dr));
  return r * 8 + f;
}

/** The square name a screen reader or label uses, e.g. "e4". */
export function squareName(i: number): string { return rules.algebraic(i); }

export function sideOf(p: string): Color | null { return rules.pieceColor(p); }
