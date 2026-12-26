/**
 * Map raw browser/network/HTTP error messages to concise Chinese copy so
 * trader-facing UI never leaks raw English strings like "Failed to fetch".
 */
export function friendlyFetchError(
  error: unknown,
  fallback = "暂时无法更新，请检查网络后重试",
): string {
  const raw =
    typeof error === "string"
      ? error.trim()
      : error instanceof Error
        ? error.message.trim()
        : "";
  if (!raw) return fallback;
  if (
    /failed to fetch|fetch failed|load failed|networkerror|network request failed|econnrefused|enotfound|etimedout|err_network|err_internet_disconnected|the internet connection appears to be offline|unexpected end of json|unexpected token/i.test(
      raw,
    )
  ) {
    return fallback;
  }
  if (/^hynix (?:premium|funding) HTTP \d+/i.test(raw) || /^HTTP \d+$/i.test(raw)) {
    return fallback;
  }
  // Keep already-Chinese messages intact; replace purely ASCII technical errors.
  if (!/[\u4e00-\u9fff]/.test(raw)) {
    return fallback;
  }
  return raw;
}
