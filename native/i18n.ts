// Localization for the native client: the browser's tables (assets/strings.json,
// keyed by the English source string), in the locale the
// engine's strings follow; account lines are the engine's `starhermit.*`.
import {files, preferences, strings} from "starhermit:engine";

// Locale tables are split per language. Only the player's fallback chain is
// parsed and kept (en-US first, so it remains the default). Other locales stay
// in the package until the language changes.
const __stringLocales = new Set<string>();
let __stringsBusy = false;
let __stringsWatching = false;
function loadGameStrings(dir: string): void {
  if (__stringsBusy) return;
  __stringsBusy = true;
  try {
    let tag = "en";
    try {
      const language = preferences().language;
      if (language) tag = language;
    } catch { /* preferences are not ready while the module is still loading */ }
    const want = stringLocalesFor(tag);
    const ordered = [...want.filter((locale) => locale === "en-US"), ...want.filter((locale) => locale !== "en-US")];
    const batch: { [locale: string]: unknown } = {};
    for (const locale of ordered) {
      if (__stringLocales.has(locale)) continue;
      const path = `${dir}/${locale}.json`;
      if (!files.exists(path)) continue;
      const table = files.readJson(path);
      if (!table || typeof table !== "object" || Array.isArray(table)) continue;
      batch[locale] = table;
    }
    const added = Object.keys(batch);
    if (added.length) {
      strings.load(batch);
      for (const locale of added) __stringLocales.add(locale);
    }
  } finally {
    __stringsBusy = false;
  }
  if (!__stringsWatching) {
    __stringsWatching = true;
    strings.onChange(() => loadGameStrings(dir));
  }
}
function stringLocalesFor(tag: string): string[] {
  const out: string[] = [];
  const add = (locale: string): void => { if (locale && !out.includes(locale)) out.push(locale); };
  const bits = tag.replace(/_/g, "-").split("-").filter(Boolean);
  const language = (bits[0] || "en").toLowerCase();
  const regionBit = bits.slice(1).find((part) => /^[A-Za-z]{2}$/.test(part) || /^\d{3}$/.test(part));
  const region = regionBit ? (/^\d{3}$/.test(regionBit) ? regionBit : regionBit.toUpperCase()) : "";
  add(region ? `${language}-${region}` : language);
  if (bits.length > 2) {
    add(bits.map((part, index) => index === 0 ? language : (/^[A-Za-z]{2}$/.test(part) ? part.toUpperCase() : part)).join("-"));
  }
  if (language === "en" && region && region !== "US" && region !== "CA") add("en-001");
  if (language === "en" && region && region !== "US") add("en-GB");
  if (language === "es" && region !== "ES") add("es-419");
  if (language === "es") add("es-ES");
  if (language === "fr") add("fr-FR");
  if (language === "fr" && region === "CA") add("fr-CA");
  if (language === "de") add("de-DE");
  if (language === "pt" && region !== "BR") add("pt-PT");
  if (language === "pt") add("pt-BR");
  if (language === "it") add("it-IT");
  if (language === "nl") add("nl-NL");
  if (language === "ja") add("ja-JP");
  if (language === "zh") {
    const traditional = region === "HK" || region === "TW" || region === "MO";
    add(traditional ? "zh-HK" : "zh-CN");
    if (!traditional) add("zh-SG");
  }
  if (language === "yue") add("yue-HK");
  if (language === "ru") add("ru-FI");
  add(language);
  add("en-US");
  return out;
}
import * as ui from "starhermit:ui";

loadGameStrings("assets/l10n/strings");
strings.defaultLocale = "en-US";
ui.setLanguage(strings.locale);
strings.onChange((locale) => ui.setLanguage(locale));

/** Translates an English source string; `{name}` placeholders come from `vars`. */
export function T(key: string, vars?: Record<string, string | number>): string { return strings.t(key, vars); }

/** Why a game ended, e.g. "by checkmate". */
export function reasonText(reason: string | undefined): string {
  const reasons: Record<string, string> = {
    "checkmate": "by checkmate", "stalemate": "by stalemate",
    "threefold-repetition": "by threefold repetition", "fifty-move-rule": "by the fifty-move rule",
    "insufficient-material": "insufficient material", "resignation": "by resignation",
    "agreement": "by agreement", "timeout": "on time", "timeout-no-moves": "no moves were played",
    "abandoned": "abandoned", "players_left": "a player left",
  };
  return reason && reasons[reason] ? T(reasons[reason]!) : (reason ?? "");
}

/** "3h 12m" / "12m" for a time span in milliseconds. */
export function fmtLeft(ms: number): string {
  const m = Math.max(0, Math.floor(ms / 60000));
  const h = Math.floor(m / 60);
  return h > 0 ? `${h}h ${m % 60}m` : `${m}m`;
}

export function colorName(color: string): string { return color === "black" ? T("black") : T("white"); }

// -- Screen-reader speech ---------------------------------------------------------
// translated:
const PIECE_NAMES = {
  K: "King", Q: "Queen", R: "Rook", B: "Bishop", N: "Knight",
};

/** A SAN move in words for a screen reader: "Knight takes e5, check". */
export function spokenMove(san: string): string {
  let s = san, tail = "";
  if (s.endsWith("#")) { s = s.slice(0, -1); tail = `, ${T("checkmate")}`; }
  else if (s.endsWith("+")) { s = s.slice(0, -1); tail = `, ${T("check")}`; }
  if (s.startsWith("O-O-O")) return T("long castling") + tail;
  if (s.startsWith("O-O")) return T("short castling") + tail;
  let promo = "";
  const eq = s.indexOf("=");
  if (eq >= 0) {
    const p = s[eq + 1] as keyof typeof PIECE_NAMES;
    promo = ` ${T("promotes to {piece}", { piece: T(PIECE_NAMES[p] ?? "Queen") })}`;
    s = s.slice(0, eq);
  }
  const first = s[0] as keyof typeof PIECE_NAMES;
  const piece = PIECE_NAMES[first] ? `${T(PIECE_NAMES[first])} ` : "";
  if (piece) s = s.slice(1);
  const words = s.split("x").join(` ${T("takes")} `);
  return `${piece}${words}${promo}${tail}`;
}

/** What a board square holds, for a screen reader: "e4, white pawn". */
export function spokenSquare(square: string, piece: string): string {
  if (piece === ".") return T("{square}, empty", { square });
  const names: Record<string, string> = { p: "pawn", n: "knight", b: "bishop", r: "rook", q: "queen", k: "king" };
  const color = piece === piece.toUpperCase() ? "white" : "black";
  return T(`{square}, ${color} ${names[piece.toLowerCase()]}`, { square });
}

// -- Achievements -------------------------------------------------------------------
// The platform lists achievements in the language server.js declares them in
// (English); these are the same texts for T().
// translated:
const ACHIEVEMENT_TEXT: Record<string, { name: string; description: string }> = {
  "first-win": { name: "First win", description: "Win a game." },
  "beat-hal": { name: "Beat hal", description: "Win a rated game against hal." },
  "checkmate": { name: "Checkmate", description: "Win a game by checkmate." },
  "promotion": { name: "Promoted", description: "Promote a pawn." },
  "en-passant": { name: "En passant", description: "Capture a pawn en passant." },
  "regular": { name: "Club regular", description: "Finish ten games." },
  "streak-3": { name: "On a roll", description: "Win three games in a row." },
  "rating-1400": { name: "Rising", description: "Reach a rating of 1400." },
  "fools-mate": { name: "Fool's mate", description: "Checkmate in two moves." },
};

/** An achievement's name and description in the player's language. */
export function achievementText(a: { key: string; name: string; description?: string }): { name: string; description: string } {
  const t = ACHIEVEMENT_TEXT[a.key];
  return t ? { name: T(t.name), description: T(t.description) } : { name: a.name, description: a.description ?? "" };
}

