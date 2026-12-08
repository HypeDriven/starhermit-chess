// Single-game PGN interchange. All moves, including moves from a FEN setup,
// are resolved against the same rules and notation used during play.
import type { Color, GameState, LoggedMove, rules as sharedRules } from "./rules.js";

type Rules = typeof sharedRules;
type Result = "1-0" | "0-1" | "1/2-1/2" | "*";
const resultTokens: readonly string[] = ["1-0", "0-1", "1/2-1/2", "*"];
const castleKeys = ["K", "Q", "k", "q"] as const;

export interface PgnGame {
  white: string;
  black: string;
  result: Result;
  moves: readonly LoggedMove[];
  date?: string;
  initial?: GameState;
}

export function pgnResult(kind?: string): Result {
  return kind === "white" ? "1-0" : kind === "black" ? "0-1" : kind === "draw" ? "1/2-1/2" : "*";
}

export const MAX_PGN_SIZE = 256 * 1024;

function unescapeTag(value: string): string {
  return value.replace(/\\(["\\])/g, "$1");
}

function escapeTag(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/["\\]/g, "\\$&");
}

function basicSan(san: string): string {
  return san.replace(/0/g, "O").replace(/[+#?!]+$/, "");
}

export function gameFromFen(fen: string, rules: Rules, chess960 = false): GameState {
  const bad = () => new Error("Invalid FEN");
  const [placement, side, rights, ep, half, full, extra] = fen.trim().split(/\s+/);
  if (extra !== undefined || !placement || (side !== "w" && side !== "b")
    || !rights || !ep || !/^\d+$/.test(half ?? "") || !/^[1-9]\d*$/.test(full ?? "")) throw bad();
  const halfmoveClock = Number(half), fullmove = Number(full);
  if (!Number.isSafeInteger(halfmoveClock) || !Number.isSafeInteger(fullmove)) throw bad();
  const ranks = placement.split("/");
  const expanded = ranks.map(rank => rank.replace(/[1-8]/g, digit => ".".repeat(Number(digit))));
  if (expanded.length !== 8 || expanded.some(rank => !/^[prnbqkPRNBQK.]{8}$/.test(rank))) throw bad();
  const board = expanded.reverse().join("");
  if ((board.match(/K/g) ?? []).length !== 1 || (board.match(/k/g) ?? []).length !== 1
    || /[pP]/.test(board.slice(0, 8) + board.slice(56))) throw bad();
  const turn: Color = side === "w" ? "white" : "black";
  if (rules.inCheck(board, turn === "white" ? "black" : "white")) throw bad();

  const castling = { K: false, Q: false, k: false, q: false };
  const castlingRooks = { K: -1, Q: -1, k: -1, q: -1 };
  if (rights !== "-") {
    if (!(chess960 ? /^[KQkqA-Ha-h]+$/ : /^[KQkq]+$/).test(rights)) throw bad();
    for (const right of rights) {
      const white = right === right.toUpperCase();
      const home = white ? 0 : 56;
      const king = board.indexOf(white ? "K" : "k");
      const rook = white ? "R" : "r";
      if (king < home || king > home + 7 || (!chess960 && king !== home + 4)) throw bad();
      const symbol = right.toUpperCase();
      let square = home + "ABCDEFGH".indexOf(symbol);
      if (symbol === "K" || symbol === "Q") {
        square = home + (symbol === "K" ? 7 : 0);
        const delta = symbol === "K" ? -1 : 1;
        while (chess960 && square !== king && board[square] !== rook) square += delta;
      }
      if (square === king || board[square] !== rook) throw bad();
      const key = white ? (square > king ? "K" : "Q") : (square > king ? "k" : "q");
      if (castling[key]) throw bad();
      castling[key] = true;
      castlingRooks[key] = square;
    }
  }

  const epSquare = ep === "-" ? -1 : rules.parseSquare(ep);
  if (ep !== "-" && (epSquare < 0 || ep[1] !== (side === "w" ? "6" : "3")
    || board[epSquare] !== "." || board[epSquare + (side === "w" ? -8 : 8)] !== (side === "w" ? "p" : "P"))) throw bad();
  const game = Object.assign(rules.newGameState(), {
    board, turn, castling, epSquare, halfmoveClock, fullmove, positionCounts: {} as Record<string, number>,
    ...(chess960 ? { variant: "chess960" as const, castlingRooks } : {}),
  });
  game.positionCounts[rules.positionKey(game)] = 1;
  return game;
}

export function gameFen(g: GameState): string {
  const ranks: string[] = [];
  for (let rank = 7; rank >= 0; --rank) {
    ranks.push(g.board.slice(rank * 8, rank * 8 + 8).replace(/\.+/g, empty => String(empty.length)));
  }
  const rights = castleKeys.filter(key => g.castling[key]).map(key => {
    const index = g.castlingRooks?.[key];
    if (index === undefined || index < 0) return key;
    const file = "abcdefgh"[index % 8]!;
    return key === key.toUpperCase() ? file.toUpperCase() : file;
  });
  return [ranks.join("/"), g.turn === "white" ? "w" : "b", rights.join("") || "-",
    g.epSquare < 0 ? "-" : "abcdefgh"[g.epSquare % 8] + String(1 + Math.floor(g.epSquare / 8)),
    g.halfmoveClock, g.fullmove].join(" ");
}

/** Reads the main line of the first game, including SAN with comments and variations. */
export function readPgn(source: string, rules: Rules): PgnGame {
  if (!source.trim() || source.length > MAX_PGN_SIZE) throw new Error("Invalid PGN size");
  const tags = new Map<string, string>();
  const probe = /\s*(?:%[^\r\n]*(?:\r?\n|$)\s*)*\[\s*([A-Za-z][A-Za-z0-9_]*)\s+"((?:[^"\\]|\\.)*)"\s*\]/y;
  let start = 0;
  for (let tag = probe.exec(source); tag; tag = probe.exec(source)) {
    tags.set(tag[1]!, unescapeTag(tag[2]!));
    start = probe.lastIndex;
  }
  const variant = tags.get("Variant");
  const chess960 = !!variant && /^(?:fischer[ -]?random|chess[ -]?960)$/i.test(variant);
  if (variant && !chess960 && !/^(?:standard|chess)$/i.test(variant)) throw new Error("Unknown variant");
  const fen = tags.get("FEN");
  if ((chess960 || tags.get("SetUp") === "1") && !fen) throw new Error("Missing setup");
  const initial = fen ? gameFromFen(fen, rules, chess960) : undefined;
  const game = fen ? gameFromFen(fen, rules, chess960) : rules.newGameState();
  let end: Result | undefined;
  let variations = 0;
  const tokens = /\{[^}]*\}|[;%][^\r\n]*|[()]|\$\d+|\d+\.+|[^\s(){};%$]+/g;
  for (const match of source.slice(start).matchAll(tokens)) {
    const token = match[0];
    if (token === "(") { variations++; continue; }
    if (token === ")") {
      if (!variations) throw new Error("Unexpected variation ending");
      variations--;
      continue;
    }
    if (variations || /^[{;%$]/.test(token) || /^\d+\.+$/.test(token) || /^e\.?p\.?$/i.test(token)) continue;
    if (resultTokens.includes(token)) { end = token as Result; break; }
    if (game.moves.length >= 1024) throw new Error("Game too long");
    const san = basicSan(token);
    const choices = rules.allLegalMoves(game).filter(move => rules.sanFor(game, move, false, false) === san);
    if (choices.length !== 1) throw new Error("Illegal PGN move: " + token.slice(0, 28));
    const move = choices[0]!;
    const played = rules.makeMove(game, { from: rules.algebraic(move.from), to: rules.algebraic(move.to), promo: move.promo ?? null }, 0);
    if (!played.ok) throw new Error("Illegal PGN move");
  }
  const declared = tags.get("Result");
  if (variations || (!end && !game.moves.length) || (declared && !resultTokens.includes(declared))
    || (end && declared && end !== declared)) throw new Error("Invalid PGN result");
  const date = tags.get("Date");
  return {
    white: tags.get("White") || "?", black: tags.get("Black") || "?", moves: game.moves,
    result: end ?? declared as Result ?? "*",
    ...(date ? { date } : {}), ...(initial ? { initial } : {}),
  };
}

export function writePgn(g: PgnGame): string {
  const date = g.date ?? (g.moves[0]?.at ? new Date(g.moves[0].at).toISOString().slice(0, 10).replace(/-/g, ".") : "????.??.??");
  const tags = [
    ["Event", "StarHermit Chess"], ["Site", "?"], ["Date", date], ["Round", "?"],
    ["White", g.white || "?"], ["Black", g.black || "?"], ["Result", g.result],
  ];
  if (g.initial) {
    tags.push(["SetUp", "1"], ["FEN", gameFen(g.initial)]);
    if (g.initial.variant === "chess960" || g.initial.start960 !== undefined) tags.push(["Variant", "Chess960"]);
  }
  let turn = g.initial?.turn ?? "white", fullmove = g.initial?.fullmove ?? 1;
  const tokens: string[] = [];
  for (const [ply, move] of g.moves.entries()) {
    if (turn === "white" || ply === 0) tokens.push(`${fullmove}${turn === "white" ? "." : "..."}`);
    tokens.push(move.san);
    if (turn === "black") fullmove++;
    turn = turn === "white" ? "black" : "white";
  }
  tokens.push(g.result);
  const lines: string[] = [];
  let line = "";
  for (const token of tokens) {
    if (line && line.length + token.length + 1 > 78) { lines.push(line); line = ""; }
    line = line ? line + " " + token : token;
  }
  if (line) lines.push(line);
  return tags.map(([key, value]) => `[${key} "${escapeTag(value!)}"]`).join("\n") + "\n\n" + lines.join("\n") + "\n";
}
