export class FetchTimeoutError extends Error {
  constructor(message = "请求超时，请检查网络后重试") {
    super(message);
    this.name = "FetchTimeoutError";
  }
}

/**
 * Fetch wrapper with an explicit abort timeout that still forwards an outer AbortSignal.
 * Throws FetchTimeoutError only when the timeout fires (not when the outer signal aborts).
 */
export async function fetchWithTimeout(
  input: RequestInfo | URL,
  init: RequestInit & { timeoutMs?: number; timeoutMessage?: string } = {},
): Promise<Response> {
  const { timeoutMs, timeoutMessage, signal: outerSignal, ...rest } = init;
  if (!timeoutMs || timeoutMs <= 0) {
    return fetch(input, { ...rest, signal: outerSignal });
  }
  const controller = new AbortController();
  let timedOut = false;
  const onOuterAbort = () => controller.abort();
  if (outerSignal) {
    if (outerSignal.aborted) {
      controller.abort();
    } else {
      outerSignal.addEventListener("abort", onOuterAbort, { once: true });
    }
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    return await fetch(input, { ...rest, signal: controller.signal });
  } catch (error) {
    if (timedOut && !outerSignal?.aborted) {
      throw new FetchTimeoutError(timeoutMessage);
    }
    throw error;
  } finally {
    clearTimeout(timer);
    outerSignal?.removeEventListener("abort", onOuterAbort);
  }
}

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
