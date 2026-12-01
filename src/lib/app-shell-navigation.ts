// Mobile bottom bar: four primary destinations plus a "更多" sheet for the rest.
const MOBILE_PRIMARY_KEYS = ["signals", "alerts", "news", "holding"] as const;

export function primaryMobileNavItems<T extends { key: string }>(
  items: readonly T[],
) {
  return items.filter((item) =>
    (MOBILE_PRIMARY_KEYS as readonly string[]).includes(item.key),
  );
}

/** Destinations reachable from the mobile "更多" sheet, in shell order. */
export function overflowMobileNavItems<T extends { key: string }>(
  items: readonly T[],
) {
  return items.filter(
    (item) => !(MOBILE_PRIMARY_KEYS as readonly string[]).includes(item.key),
  );
}
