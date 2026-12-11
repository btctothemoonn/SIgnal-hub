/** Normalize user input for symbol/ticker search (trim, drop leading $/#, lowercase). */
export function normalizeSymbolQuery(raw: string): string {
  return raw.trim().replace(/^[$#]+/, "").toLowerCase();
}

/**
 * Case-insensitive match against one or more symbol / name / alias strings.
 * Also handles users typing a `USDT` suffix (e.g. `STRKUSDT`) when the item stores base `STRK`.
 */
export function matchesSymbolQuery(
  query: string,
  candidates: readonly (string | null | undefined)[],
): boolean {
  const needle = normalizeSymbolQuery(query);
  if (!needle) return true;
  const baseNeedle = needle.endsWith("usdt") && needle.length > 4 ? needle.slice(0, -4) : null;
  for (const raw of candidates) {
    if (!raw) continue;
    const text = raw.trim().toLowerCase();
    if (!text) continue;
    if (text.includes(needle)) return true;
    if (baseNeedle && text.includes(baseNeedle)) return true;
  }
  return false;
}
