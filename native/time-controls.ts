import { serverNow } from "starhermit:platform";
import { T } from "./i18n.js";
import { rules } from "./rules.js";

export type TimeControl = { moveMs?: number; bankMs?: number; incrementMs?: number };

export const CONTROLS = ["default", "daily12", "daily3", "bullet", "blitz", "rapid", "classical", "chess960"] as const;
export type TimeControlKey = typeof CONTROLS[number];

export function platformNow(): number { return serverNow() ?? Date.now(); }

export function controlLabel(key: TimeControlKey): string {
  switch (key) {
    case "daily12": return T("Daily · 12 hours");
    case "daily3": return T("Daily · 3 days");
    case "bullet": return T("Bullet · 1+0");
    case "blitz": return T("Blitz · 3+2");
    case "rapid": return T("Rapid · 10+5");
    case "classical": return T("Classical · 30+0");
    case "chess960": return T("Chess960 · 24 hours");
    default: return T("Daily · 24 hours");
  }
}

export function controlSettings(key: TimeControlKey): TimeControl {
  return rules.timeControls[key] ?? rules.timeControls.default!;
}

export function clockText(ms: number): string {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}
