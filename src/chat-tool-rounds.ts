/** Normalises the chat tool-round limit. Missing, invalid, or -1 (or any value below 1) means unlimited. */
export function normalizeChatToolRounds(raw: unknown): number {
  const numeric = typeof raw === 'number' ? raw : Number(raw);
  if (raw === undefined || raw === null || raw === '' || !Number.isFinite(numeric) || numeric < 1) return Infinity;
  return Math.round(numeric);
}
