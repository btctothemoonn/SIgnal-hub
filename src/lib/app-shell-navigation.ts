// Mobile bottom bar: all destinations are shown directly in one compact row.
export function primaryMobileNavItems<T extends { key: string }>(
  items: readonly T[],
) {
  return [...items];
}

/** No overflow sheet: every destination is directly reachable from the bottom bar. */
export function overflowMobileNavItems<T extends { key: string }>(
  items: readonly T[],
): T[] {
  return items.slice(0, 0);
}
