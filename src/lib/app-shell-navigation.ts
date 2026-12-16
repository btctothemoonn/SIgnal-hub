export const MOBILE_PRIMARY_NAV_KEYS = [
  "signals",
  "alerts",
  "news",
  "holding",
] as const;

const mobilePrimaryKeySet = new Set<string>(MOBILE_PRIMARY_NAV_KEYS);

// Mobile bottom bar: 4 primary tabs + a "更多" sheet holding the remaining 4 destinations.
export function primaryMobileNavItems<T extends { key: string }>(
  items: readonly T[],
): T[] {
  return items.filter((item) => mobilePrimaryKeySet.has(item.key));
}

export function secondaryMobileNavItems<T extends { key: string }>(
  items: readonly T[],
): T[] {
  return items.filter((item) => !mobilePrimaryKeySet.has(item.key));
}
