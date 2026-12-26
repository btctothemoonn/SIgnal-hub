// Shared by the holding alert tests: a monitor store fed one scan per minute, and push devices behind a fake sender.
import { createECDH, randomBytes, randomUUID } from 'node:crypto';
import { openHoldingMonitorStore } from './holding-monitor-store.ts';
import { holdingRiskObservations, positionRisk } from './holding-risk.ts';
import { openWebPushStore } from './web-push-store.ts';
import { capturePushBaseline, createHoldingPushSource, runWebPushCycle } from './web-push-worker.ts';

export const T0 = Date.parse('2026-12-26T00:00:00Z');
export const MIN = 60_000;
export const iso = ms => new Date(ms).toISOString();

/** A store fed one scan per minute, the way holding-monitor-worker.mjs builds it. `p.peak: null` = missing. */
export function rig(path = ':memory:', { riskAlerts = true } = {}) {
  let store = openHoldingMonitorStore(path), seen = 0, t = T0;
  const api = {
    get store() { return store; }, get now() { return t; }, set now(value) { t = value; }, riskAlerts,
    reopen() { store.close(); store = openHoldingMonitorStore(path); },
    pushed() { const rows = store.readAfter(seen, 1000); seen = rows.at(-1)?.sequence ?? seen; return rows.map(row => row.event); },
    /** One scan, then one minute passes. Returns the new outbox events. */
    scan(list, options = {}) {
      const observations = [];
      const positions = list.map(({ symbol = 'AUSDT', side = 'LONG', amount = 1, mark = 100, liq = side === 'LONG' ? 50 : 150, peak = 100, trusted = true, error = false }) => {
        const base = { symbol, side, amount: side === 'LONG' ? amount : -amount, markPrice: mark };
        if (error) return { ...base, risk: { failed: true, liquidationPrice: liq } };
        const input = { ...base, liquidationPrice: liq ?? 0, notional: mark, favorablePrice: peak, peakTrusted: trusted };
        const risk = positionRisk(input, 25, 1000);
        observations.push(...holdingRiskObservations({ positions: [{ ...input, risk }], runner: [], equities: [], observedAt: iso(t) }));
        return { ...base, risk: { liquidationPrice: liq, trailPct: 25, trailPrice: risk.trailPrice, trailRoomPct: risk.trailRoomPct, favorablePrice: peak, peakTrusted: trusted } };
      });
      store.applyScan({ account: 'a', observedAt: iso(t), positions, observations, nowMs: t, riskAlerts: api.riskAlerts, accountMode: 'standard', ...options });
      t += MIN;
      return api.pushed();
    },
    fail() { store.fail('持仓读取失败', t, api.riskAlerts); t += MIN; return api.pushed(); },
    close() { store.close(); },
  };
  return api;
}
export const titles = events => events.map(event => event.title.split(' · ').at(-1));
export const using = (run, ...args) => { const r = rig(...args); try { return run(r); } finally { r.close(); } };

const ec = createECDH('prime256v1'); ec.generateKeys();
const keys = { p256dh: ec.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') };
const empty = { readAfter: () => [], getBaseline: () => ({ lastSequence: 0 }), revalidate: () => true };
export async function queue(devices, run) {
  const push = openWebPushStore(':memory:'), r = rig(), sent = [];
  /** A device enrolled now, with the baseline the API records. */
  const enroll = (name, nowMs = r.now) => {
    const device = { deviceId: randomUUID(), deviceKey: randomBytes(32).toString('base64url') };
    push.enrollDevice({ device, subscription: { endpoint: `https://fcm.googleapis.com/${name}`, keys }, nowMs,
      baseline: capturePushBaseline({ getMarketPushBaseline: () => ({ lastSequence: 0, episodes: [] }) }, empty, nowMs, undefined, undefined, createHoldingPushSource(r.store)) });
    return device;
  };
  for (let d = 0; d < devices; d++) push.enrollDevice({ device: { deviceId: randomUUID(), deviceKey: randomBytes(32).toString('base64url') }, subscription: { endpoint: `https://fcm.googleapis.com/d${d}`, keys },
    baseline: { sources: { market: 0, news: 0, holding: 0 }, marketEpisodes: [], enabledAt: iso(T0 - MIN) }, nowMs: T0 - MIN });
  const sender = { send: async (subscription, event, options) => { sent.push({ at: r.now, device: subscription.endpoint, event, options }); return { kind: 'accepted' }; } };
  const cycle = async (at = r.now) => {
    const back = r.now; r.now = at; const from = sent.length;
    const stats = await runWebPushCycle({ pushStore: push, marketSource: empty, newsSource: empty, holdingSource: createHoldingPushSource(r.store), sender, nowMs: at, now: () => at, owner: 'test' });
    r.now = back; return { stats, sent: sent.slice(from) };
  };
  const news = (id, at) => ({ id, symbol: 'AUSDT', kind: `news-${id}`, title: `新闻 ${id}`, body: 'x', occurredAt: iso(at - 1000), important: true });
  try { await run({ r, push, sent, cycle, news, enroll }); } finally { r.close(); push.close(); }
}
