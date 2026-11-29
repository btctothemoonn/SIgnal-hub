import { xVideoUrl } from "../../../../lib/feed-media.ts";

async function streamVideo(request: Request) {
  const source = xVideoUrl(new URL(request.url).searchParams.get("src"));
  if (!source) return new Response(null, { status: 400 });
  const range = request.headers.get("range");
  if (range && !/^bytes=(?:\d+-\d*|-\d+)$/.test(range)) return new Response(null, { status: 416 });

  // Limit connection setup while allowing a slow viewer to finish a valid stream.
  const connect = new AbortController();
  const timer = setTimeout(() => connect.abort(), 12_000);
  try {
    const upstream = await fetch(source, {
      method: request.method,
      headers: range ? { Range: range, "Accept-Encoding": "identity" } : { "Accept-Encoding": "identity" },
      redirect: "error",
      signal: AbortSignal.any([request.signal, connect.signal]),
      cache: "no-store",
    });
    if (upstream.status === 416) {
      await upstream.body?.cancel();
      const size = upstream.headers.get("content-range");
      return new Response(null, { status: 416, headers: size ? { "Content-Range": size } : {} });
    }
    if (![200, 206].includes(upstream.status) ||
      !/^video\/mp4(?:\s*;|$)/i.test(upstream.headers.get("content-type") ?? "")) {
      await upstream.body?.cancel();
      return new Response(null, { status: 502 });
    }
    const headers = new Headers({ "Cache-Control": "private, max-age=3600", "X-Content-Type-Options": "nosniff" });
    for (const key of ["accept-ranges", "content-range", "content-length", "content-type", "last-modified", "etag"]) {
      const value = upstream.headers.get(key);
      if (value) headers.set(key, value);
    }
    return new Response(upstream.body, { status: upstream.status, headers });
  } catch {
    return new Response(null, { status: 502 });
  } finally {
    clearTimeout(timer);
  }
}

export { streamVideo as GET, streamVideo as HEAD };
