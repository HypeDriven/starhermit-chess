import { T } from "./i18n.js";

export const PRACTICE_BOTS = ["rook", "sage", "ward"] as const;
export type PracticeBot = typeof PRACTICE_BOTS[number];

export function botName(bot: PracticeBot): string {
  if (bot === "rook") return T("Rook · Attacking");
  if (bot === "sage") return T("Sage · Positional");
  return T("Ward · Defensive");
}

export function botDescription(bot: PracticeBot): string {
  if (bot === "rook") return T("Looks ahead up to three plies and sends pieces toward your king.");
  if (bot === "sage") return T("Looks ahead up to three plies and fights for the center.");
  return T("Looks ahead up to three plies and protects its king with pawns.");
}
