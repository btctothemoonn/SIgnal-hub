// Mobile bottom bar: all destinations are shown directly in one compact row.
export function primaryMobileNavItems<T extends { key: string }>(
  items: readonly T[],
) {
  return [...items];
}
