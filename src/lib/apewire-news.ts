import { createHash } from "node:crypto";
import { inferEqnNewsCoins, scoreEqnNews } from "./eqn-news-core.ts";
import type { EqnRecord } from "./eqn-news-core.ts";

// ApeWire's Chinese Telegram channel goes to the news terminal only: it never enters
// the Telegram signal pipeline (homepage feed) or the homepage AI summary.
export const APEWIRE_SOURCE = "apewire";
export const APEWIRE_SOURCE_NAME = "ApeWire";
export const APEWIRE_DEFAULT_CHANNEL = "apewirenewsCN";
export const APEWIRE_ID_PATTERN = /^ape:\d{1,20}:\d{1,12}$/;
export const APEWIRE_STATUS_KEY = "apewireStatus";
/** The reader re-reads the channel every syncIntervalMs; health turns stale after three missed passes (at least 15 minutes). */
export const apewireStatusStaleMs = (syncIntervalMs: number | null | undefined) => Math.max(15 * 60_000, 3 * (Number(syncIntervalMs) || 5 * 60_000));
type Env = Record<string, string | undefined>;
const off = (value: string | undefined) => ["0", "false", "no", "off"].includes(value?.trim().toLowerCase() ?? "");

export function apewireChannelRef(env: Env = process.env) {
  const raw = env.APEWIRE_CHANNEL?.trim().replace(/^https?:\/\/t\.me\//i, "").replace(/^@+/, "").replace(/\/.*$/, "");
  return raw && /^[A-Za-z][A-Za-z0-9_]{3,31}$/.test(raw) ? raw : APEWIRE_DEFAULT_CHANNEL;
}
export const apewireNewsEnabled = (env: Env = process.env) => !off(env.APEWIRE_NEWS_ENABLED);
export const apewireItemId = (channelId: string | number, messageId: number) => `ape:${String(channelId).replace(/^-100/, "")}:${messageId}`;
export const apewireMessageUrl = (username: string, messageId: number) => `https://t.me/${username}/${messageId}`;

export type ApeWireMessage = { channelId: string; username: string; messageId: number; text: string; date: number };
/** One part of the ApeWire path. An error stays until that same part succeeds again. */
export type ApeWireStatusPart = { ok: boolean; at: number | null; error: string | null; errorAt: number | null };
export type ApeWireStatus = {
  /** Reader heartbeat: written on every sync attempt, success or not. */
  updatedAt: number;
  channel: string;
  channelId: string | null;
  /** null when Telegram did not say whether the account follows the channel. */
  joined: boolean | null;
  syncIntervalMs: number | null;
  lastMessageId: number | null;
  lastMessageAt: number | null;
  read: ApeWireStatusPart;
  ingest: ApeWireStatusPart;
  push: ApeWireStatusPart;
};

const FOOTER = /^@apewirenews\w*$/i;
const TICKERS_ONLY = /^(?:\$[A-Za-z][A-Za-z0-9._]{0,14}\s*)+$/;
export function splitApeWireText(text: string) {
  const lines = text.replace(/\r/g, "").split("\n").map((line) => line.trim()).filter((line) => line && !FOOTER.test(line));
  const headline = lines.find((line) => !TICKERS_ONLY.test(line)) ?? lines[0] ?? "";
  return { title: headline.replace(/^[*•\s]+/, "").slice(0, 300).trim(), original: lines.join("\n").slice(0, 16000) };
}

export function normalizeApeWireMessage(message: ApeWireMessage, receivedAt = Date.now()): EqnRecord | null {
  if (!Number.isSafeInteger(message.messageId) || message.messageId <= 0 || !/^\d{1,20}$/.test(String(message.channelId).replace(/^-100/, ""))) return null;
  if (!Number.isSafeInteger(message.date) || message.date <= 0) return null;
  const { title, original } = splitApeWireText(message.text || "");
  if (!title) return null;
  const id = apewireItemId(message.channelId, message.messageId);
  const url = apewireMessageUrl(message.username || APEWIRE_DEFAULT_CHANNEL, message.messageId);
  const item: EqnRecord = {
    id, no: null, publishedAt: message.date, receivedAt: Math.max(receivedAt, 0), channels: [], kind: "news",
    source: APEWIRE_SOURCE, sourceName: APEWIRE_SOURCE_NAME, title, original, url, images: [],
    coins: inferEqnNewsCoins(title, original), digest: [], score: 0, origin: "tg",
    identity: createHash("sha256").update(id).digest("hex"), sourceUrl: url, detail: true,
  };
  item.score = scoreEqnNews(item);
  return item;
}
