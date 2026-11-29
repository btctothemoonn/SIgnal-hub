export function isMediaPage(url: string) {
  return /^https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\//i.test(url);
}

export function playableMediaUrl(value: unknown): string | undefined {
  return typeof value === "string" && /^https:\/\/[^\s?#]+\.mp4(?:[?#]|$)/i.test(value) ? value : undefined;
}

export function xVideoUrl(value: string | null): URL | null {
  if (!value || value.length > 2048 || !URL.canParse(value)) return null;
  const url = new URL(value);
  if (!["https://video.twimg.com", "https://video-s.twimg.com"].includes(url.origin)
    || url.username || url.password || url.hash
    || !/^\/(amplify_video|ext_tw_video|tweet_video)\/[\w/-]+\.mp4$/.test(url.pathname)) return null;
  return url;
}

function videoIdentity(value: string) {
  if (!URL.canParse(value)) return null;
  const url = new URL(value);
  if (url.origin !== "https://pbs.twimg.com" && !xVideoUrl(value)) return null;
  const id = url.pathname.match(/^\/(amplify_video|ext_tw_video)(?:_thumb)?\/(\d+)\//);
  if (id) return id[1] + "/" + id[2];
  return url.pathname.match(/^\/tweet_video(?:_thumb)?\/([\w-]+)\./)?.[1] ?? null;
}

function xGifFromPoster(preview: string) {
  const match = preview.match(/^https:\/\/pbs\.twimg\.com\/tweet_video_thumb\/([\w-]+)\.(?:jpg|png|webp)(?:[?#]|$)/i);
  return match ? `https://video.twimg.com/tweet_video/${match[1]}.mp4` : undefined;
}

type Attachment = { kind?: string; previewUrl: string; playbackUrl?: string };

export function groupFeedMedia<T extends Attachment>(media: T[]) {
  const groups = new Map<string, { media: T; urls: string[] }>();
  for (const entry of media) {
    const src = playableMediaUrl(entry.playbackUrl) ?? playableMediaUrl(entry.previewUrl)
      ?? (entry.kind === "gif" || entry.kind === "video" ? xGifFromPoster(entry.previewUrl) : undefined);
    if (!src && isMediaPage(entry.previewUrl)) continue;
    const key = videoIdentity(src ?? entry.previewUrl) ?? entry.previewUrl;
    const group = groups.get(key) ?? { media: entry, urls: [] as string[] };
    if (src && !group.urls.includes(src)) group.urls.push(src);
    if (playableMediaUrl(group.media.previewUrl) && !playableMediaUrl(entry.previewUrl) && !isMediaPage(entry.previewUrl)) {
      group.media = entry;
    }
    groups.set(key, group);
  }
  if (!groups.size && media.length) return [{ media: media[0], urls: [] }];
  return [...groups.values()];
}

export function readPlaybackUrl(item: Record<string, unknown>): string | undefined {
  const info = (item.video_info ?? item.videoInfo) as Record<string, unknown> | undefined;
  const variants = info?.variants ?? item.variants ?? item.videoVariants;
  if (Array.isArray(variants)) {
    const best = variants.filter(variant => playableMediaUrl(variant?.url))
      .sort((left, right) => Number(right.bitrate || 0) - Number(left.bitrate || 0))[0];
    if (best) return best.url;
  }
  return [item.playbackUrl, item.videoUrl, item.video_url, item.url, item.previewUrl].map(playableMediaUrl).find(Boolean);
}
