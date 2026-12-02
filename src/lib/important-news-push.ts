import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { DailyBriefItem, DailyBriefSnapshot } from "./daily-investment-brief.ts";
import { createImportantPushOutbox } from "./important-push-outbox.ts";
import { IMPORTANT_PUSH_RULE_VERSION, isFreshPushTime } from "./important-push-policy.ts";
import type { EnvLike, PushEvent } from "./important-push-types.ts";

export type SourceTimeBasis = "publication" | "discovery" | "fallback";
export type ValidatedNewsSource = { sourceId: string; canonicalUrl: string; source: string; publishedAt: string | null; timeBasis: SourceTimeBasis };
export const IMPORTANT_NEWS_CATEGORIES = ["已公布的重大政策决定", "系统性市场或基础设施风险", "已证实的重大安全事故", "关键公司的重大正式公告"] as const;
export type PushAssessment = { exceptional: boolean; category: (typeof IMPORTANT_NEWS_CATEGORIES)[number] | null; severity: number; fact: string; impact: string; candidateIndexes: number[] };
// Only 重磅 news pushes: severity 5 on the scale below, at most one per edition and three per 24h.
export const NEWS_PUSH_BLOCKBUSTER_SEVERITY = 5;
export const NEWS_PUSH_MAX_PER_EDITION = 1;
export const NEWS_PUSH_MAX_PER_DAY = 3;
const DAY_MS = 86_400_000;
// Not-yet-happened or unconfirmed wording never qualifies, whatever the model says.
const SPECULATIVE_NEWS = /即将|预计|有望|或将|可能会|传闻|据悉|知情人士|酝酿|考虑/;
export function isSpeculativeNews(text: string) { return SPECULATIVE_NEWS.test(text); }
export function blockbusterNewsRules(pushedTitles: string[]) {
  const pushed = pushedTitles.length ? pushedTitles.map(title => `  - ${title}`).join("\n") : "  （暂无）";
  return `重磅判定（severity 1-5，只有 5 才 exceptional=true 并推送，宁缺毋滥，大多数时候应为空）：
- 5 = 重磅：当天会改变全球资产定价或整个加密市场的已发生事实，限以下几类：
  · 美联储、欧央行、日本央行、中国人民银行的利率决议（尤其超预期）或紧急政策；美国政府正式落地的大规模关税、制裁、出口管制
  · 主要大国之间爆发战争或军事冲突重大升级；影响全球能源或航运的封锁
  · 系统性金融风险：大型银行、券商或头部交易所倒闭或暂停提现，主流稳定币脱锚，单次 1 亿美元以上的加密资产被盗
  · 加密行业里程碑：美国监管或立法对 BTC、ETH、稳定币的重大正式决定；主要经济体宣布加密储备或禁令
  · 全球市值前十公司的重大超预期财报、500 亿美元以上并购、CEO 突发更替
- 4 = 重要但影响局限于单一国家、行业或公司，例如非七国集团国家的选举、区域性并购、单个工厂投资。
- 3 及以下 = 普通新闻。
- 一律不是 5：自然灾害和事故（除非直接冲击全球市场基础设施）；非七国集团国家的选举和政局；“即将、预计、可能”等尚未发生的事项；评论、预测、传言；与下列已推送事件属于同一事件或其后续报道。
- 已推送的重磅事件：
${pushed}`;
}
export const NEWS_PUSH_FRESH_MS = 12 * 60 * 60_000;
export const NEWS_PUSH_QUEUE_MS = 60 * 60_000;

export function isDailyBriefNewsPushEnabled(env: EnvLike = process.env) {
  return /^(1|true|on|yes)$/i.test(env.DAILY_BRIEF_NEWS_PUSH_ENABLED?.trim() ?? "");
}

export function normalizePushAssessment(value: unknown): PushAssessment | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const input = value as Record<string, unknown>;
  const text = (value: unknown) => typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, 240) : "";
  const category = IMPORTANT_NEWS_CATEGORIES.find(category => category === input.category) ?? null;
  const indexes = Array.isArray(input.candidateIndexes) && input.candidateIndexes.length <= 4 && input.candidateIndexes.length > 0 &&
    input.candidateIndexes.every(index => typeof index === "number" && Number.isInteger(index) && index > 0)
    ? [...new Set(input.candidateIndexes as number[])] : [];
  const fact = text(input.fact), impact = text(input.impact);
  const severity = typeof input.severity === "number" && Number.isInteger(input.severity) && input.severity >= 1 && input.severity <= 5 ? input.severity : 0;
  return { exceptional: input.exceptional === true && severity >= NEWS_PUSH_BLOCKBUSTER_SEVERITY && !isSpeculativeNews(fact) &&
    Boolean(category && fact && impact && indexes.length), category, severity, fact, impact, candidateIndexes: indexes };
}
export function newsPublicationTimeBasis(value: unknown): SourceTimeBasis {
  if (typeof value === "number") {
    const time = value < 10_000_000_000 ? value * 1000 : value;
    return Number.isFinite(time) && time > 0 && time <= 8.64e15 ? "publication" : "fallback";
  }
  if (typeof value !== "string" || !value.trim() || !Number.isFinite(Date.parse(value))) return "fallback";
  const hasClock = /\d{1,2}:\d{2}/.test(value);
  const hasTimezone = /(?:Z|GMT|UTC|[+-]\d{2}:?\d{2})\s*$/i.test(value.trim());
  return hasClock && hasTimezone ? "publication" : "discovery";
}
export function canonicalNewsPushUrl(value: string): string | null {
  try {
    const url = new URL(value);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.port) return null;
    url.hash = "";
    for (const key of [...url.searchParams.keys()]) if (/^utm_|^(fbclid|gclid)$/i.test(key)) url.searchParams.delete(key);
    url.searchParams.sort();
    url.pathname = url.pathname.replace(/\/+$/, "") || "/";
    return url.toString();
  } catch { return null; }
}
export function normalizedNewsPushTitle(title: string) {
  return title.normalize("NFKC").toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
}
export function isTrustedNewsPushUrl(value: string, domains: string[]): boolean {
  const canonical = canonicalNewsPushUrl(value);
  if (!canonical) return false;
  const host = new URL(canonical).hostname;
  return domains.some(domain => host === domain || host.endsWith(`.${domain}`));
}
export function qualifyImportantNews(input: { item: DailyBriefItem; generatedAt: string }, nowMs: number): PushEvent | null {
  const { item, generatedAt } = input;
  const assessment = normalizePushAssessment(item.pushAssessment);
  if (item.importance !== "high" || !assessment?.exceptional || isSpeculativeNews(item.title) || !item.pushAssessedAt ||
      !isFreshPushTime(generatedAt, nowMs, NEWS_PUSH_FRESH_MS) ||
      !isFreshPushTime(item.pushAssessedAt, nowMs, NEWS_PUSH_FRESH_MS)) return null;
  const sources = item.validatedSources ?? [];
  const publications = sources.filter(source => source.timeBasis === "publication" && source.publishedAt &&
    isFreshPushTime(source.publishedAt, nowMs, NEWS_PUSH_FRESH_MS) && source.sourceId && canonicalNewsPushUrl(source.canonicalUrl));
  if (!publications.length) return null;
  const urls = [...new Set(sources.map(source => canonicalNewsPushUrl(source.canonicalUrl)).filter((url): url is string => Boolean(url)))].sort();
  const id = `news:${createHash("sha256").update(urls.join("\n")).digest("hex").slice(0, 32)}`;
  const expiresAtMs = Date.parse(item.pushAssessedAt) + NEWS_PUSH_QUEUE_MS;
  if (expiresAtMs <= nowMs) return null;
  return { id, source: "news", episodeId: id, stage: "exceptional_news", priority: 1,
    title: item.title.slice(0, 120), body: `${assessment.fact} ${assessment.impact}`.slice(0, 320),
    target: `/intel?push=${encodeURIComponent(id)}#news-push-${encodeURIComponent(id)}`, occurredAt: item.pushAssessedAt,
    expiresAt: new Date(expiresAtMs).toISOString(),
    sourcePublishedAt: new Date(Math.min(...publications.map(source => Date.parse(source.publishedAt!)))).toISOString(),
    ruleVersion: IMPORTANT_PUSH_RULE_VERSION, evidence: urls };
}
export function createImportantNewsPushStore(db: DatabaseSync) {
  const outbox = createImportantPushOutbox(db);
  db.exec(`CREATE TABLE IF NOT EXISTS important_news_push_identity (event_id TEXT PRIMARY KEY, evidence_json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS important_news_push_alias (alias TEXT PRIMARY KEY, event_id TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS important_news_push_edition (generated_at TEXT PRIMARY KEY, snapshot_json TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS important_news_identity_time ON important_news_push_identity(json_extract(evidence_json, '$.generatedAt'));
    CREATE INDEX IF NOT EXISTS important_news_alias_event ON important_news_push_alias(event_id);`);
  function appendGeneratedBrief(snapshot: DailyBriefSnapshot, nowMs: number, pushEnabled = true): { events: PushEvent[]; snapshot: DailyBriefSnapshot } {
    if (!snapshot.success || snapshot.status !== "generated" || snapshot.error || !snapshot.generatedAt || !snapshot.brief) return { events: [], snapshot };
    const result = structuredClone(snapshot);
    const events: PushEvent[] = [];
    db.exec("SAVEPOINT important_news_generated;");
    try {
      // Expire the edition and its aliases together, without resetting delivery cursors.
      const cutoff = new Date(nowMs - 90 * 86_400_000).toISOString();
      db.prepare(`DELETE FROM important_news_push_alias WHERE event_id IN (
        SELECT event_id FROM important_news_push_identity WHERE json_extract(evidence_json, '$.generatedAt') < ?)`).run(cutoff);
      db.prepare("DELETE FROM important_news_push_identity WHERE json_extract(evidence_json, '$.generatedAt') < ?").run(cutoff);
      db.prepare("DELETE FROM important_news_push_edition WHERE generated_at < ?").run(cutoff);
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='daily_brief_cache'").get()) {
        db.prepare("DELETE FROM daily_brief_cache WHERE date_key < ?").run(cutoff.slice(0, 10));
      }
      let dayCount = recentIdentities(nowMs).length;
      // Retained earlier editions carry their own assessment timestamp and cannot become new events.
      const qualified = (pushEnabled ? result.brief!.items : [])
        .filter(item => item.pushAssessedAt === snapshot.generatedAt)
        .map(item => ({ item, event: qualifyImportantNews({ item, generatedAt: snapshot.generatedAt! }, nowMs) }))
        .filter((entry): entry is { item: DailyBriefItem; event: PushEvent } => entry.event !== null)
        .sort((a, b) => a.item.rank - b.item.rank);
      for (const { item, event } of qualified) {
        const aliases = [...event.evidence.map(url => `url:${url}`), `title:${normalizedNewsPushTitle(item.title)}`];
        let existingId: string | null = null;
        for (const alias of aliases) {
          const match = db.prepare("SELECT event_id FROM important_news_push_alias WHERE alias=?").get(alias);
          if (match) { existingId = String(match.event_id); break; }
        }
        // Over the caps: leave the item unpushed and unaliased, so a later edition may still pick it up.
        if (!existingId && (events.length >= NEWS_PUSH_MAX_PER_EDITION || dayCount >= NEWS_PUSH_MAX_PER_DAY)) continue;
        item.pushEventId = existingId ?? event.id;
        if (!existingId) {
          dayCount++;
          db.prepare("INSERT INTO important_news_push_identity(event_id,evidence_json) VALUES (?,?)").run(event.id, JSON.stringify({ item, generatedAt: snapshot.generatedAt }));
          outbox.appendEvent(event); events.push(event);
        }
        for (const alias of aliases) db.prepare("INSERT OR IGNORE INTO important_news_push_alias(alias,event_id) VALUES (?,?)").run(alias, item.pushEventId);
      }
      if (events.length) db.prepare('INSERT OR IGNORE INTO important_news_push_edition(generated_at,snapshot_json) VALUES (?,?)')
        .run(snapshot.generatedAt, JSON.stringify(result));
      db.exec("RELEASE important_news_generated;");
      return { events, snapshot: result };
    } catch (error) {
      db.exec("ROLLBACK TO important_news_generated; RELEASE important_news_generated;");
      throw error;
    }
  }
  function recentIdentities(nowMs: number) {
    return db.prepare("SELECT evidence_json FROM important_news_push_identity WHERE json_extract(evidence_json, '$.generatedAt') >= ? ORDER BY json_extract(evidence_json, '$.generatedAt')")
      .all(new Date(nowMs - DAY_MS).toISOString()).map(row => JSON.parse(String(row.evidence_json)) as { item: DailyBriefItem; generatedAt: string });
  }
  /** Titles pushed in the last 24h, so the classifier can drop follow-ups of the same event. */
  function recentPushedTitles(nowMs: number) { return recentIdentities(nowMs).map(entry => entry.item.title); }
  function readEvidence(eventId: string): { item: DailyBriefItem; generatedAt: string } | null {
    const row = db.prepare("SELECT evidence_json FROM important_news_push_identity WHERE event_id=?").get(eventId);
    return row ? JSON.parse(String(row.evidence_json)) as { item: DailyBriefItem; generatedAt: string } : null;
  }
  function readSnapshot(eventId: string): DailyBriefSnapshot | null {
    const evidence = readEvidence(eventId);
    if (!evidence) return null;
    const row = db.prepare('SELECT snapshot_json FROM important_news_push_edition WHERE generated_at=?').get(evidence.generatedAt);
    return row ? JSON.parse(String(row.snapshot_json)) as DailyBriefSnapshot : null;
  }
  return { appendGeneratedBrief, recentPushedTitles, readAfter: outbox.readAfter, readEvidence, readSnapshot, getBaseline: () => ({ lastSequence: outbox.getBaseline().lastSequence }) };
}
