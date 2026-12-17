import { apewireChannelRef } from "../src/lib/apewire-news.ts";
import { flushApeWirePush, ingestApeWireMessage, writeApeWireStatus } from "../src/lib/apewire-news-push.ts";
import { openEqnNewsStore } from "../src/lib/eqn-news-store.ts";

const pickString = (value) => typeof value === "string" ? value : "";
const messageNumber = (value) => typeof value === "number" && Number.isFinite(value) ? value : 0;
const messageText = (message) => pickString(message?.message) || pickString(message?.text) || pickString(message?.rawText);
function normalizeId(value) {
  if (value === null || value === undefined) return "";
  const raw = typeof value === "object" && typeof value.toString === "function" ? value.toString() : String(value);
  return raw.replace(/^-100/, "");
}

// ApeWire (t.me/apewirenewsCN): its own route from Telegram straight into the news store and push outbox.
// The account must follow the channel for realtime updates; this worker never joins channels by itself.
export function createApeWireReader(client, { log = () => {}, store = openEqnNewsStore(), ref = apewireChannelRef(), pushPath, env, now } = {}) {
  let target = null;
  const status = (patch) => {
    try { writeApeWireStatus(store, { channel: ref, ...patch }, now?.()); } catch (error) { log("apewire_status_failed", { error: String(error) }); }
  };
  const toMessage = (message) => ({
    channelId: target.channel.channelId,
    username: target.channel.username,
    messageId: messageNumber(message?.id),
    text: messageText(message),
    date: typeof message?.date === "number" ? message.date * 1000 : 0,
  });
  function ingest(message, origin) {
    if (!target || message?.className !== "Message") return;
    try {
      const result = ingestApeWireMessage(store, toMessage(message), { path: pushPath, env, now: now?.() });
      if (result.id && (origin !== "history" || result.stored)) {
        log("apewire_message", { origin, id: result.id, stored: result.stored, push: result.decision });
      }
    } catch (error) {
      log("apewire_ingest_failed", { origin, messageId: message?.id, error: String(error) });
      status({ error: `入库失败：${String(error).slice(0, 300)}` });
    }
  }
  async function sync() {
    try {
      const entity = await client.getEntity(ref);
      const username = pickString(entity?.username).replace(/^@+/, "") || ref;
      target = {
        entity,
        channel: { ref: username.toLowerCase(), username, channelId: normalizeId(entity?.id), title: pickString(entity?.title) || username, lastMessageAt: null },
      };
      // "left" is set when the logged-in account does not follow the channel.
      const joined = typeof entity?.left === "boolean" ? !entity.left : null;
      const messages = Array.from(await client.getMessages(entity, { limit: 20 }))
        .filter((message) => message?.className === "Message")
        .sort((a, b) => messageNumber(a.id) - messageNumber(b.id));
      for (const message of messages) ingest(message, "history");
      const newest = messages.at(-1);
      status({
        readable: true, joined,
        ...(newest ? { lastMessageId: messageNumber(newest.id), lastMessageAt: messageNumber(newest.date) * 1000 } : {}),
        error: joined === false ? `未关注 @${username}：收不到实时更新，只能靠轮询补漏` : null,
      });
      log("apewire_synced", { ref, joined, messages: messages.length });
    } catch (error) {
      status({ readable: false, error: `读取 @${ref} 失败：${String(error).slice(0, 300)}` });
      log("apewire_sync_failed", { ref, error: String(error) });
    }
  }
  return {
    sync,
    ingest,
    target: () => target,
    matches: (message) => Boolean(target) && normalizeId(message?.peerId?.channelId || message?.chatId) === target.channel.channelId,
    fail: (error) => status({ error }),
    flush() {
      try {
        const event = flushApeWirePush(store, { path: pushPath, env, now: now?.() });
        if (event) log("apewire_push_merged", { id: event.id, items: event.evidence.length });
      } catch (error) { log("apewire_push_flush_failed", { error: String(error) }); }
    },
    close: () => store.close(),
  };
}
