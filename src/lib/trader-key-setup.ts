// TEMPORARY one-shot entry for the trader's Binance sub-account key. Removed after setup.
// The web process only verifies the key and drops it in a 0600 file; an operator moves it
// into the root-owned trader.env and deletes the file. Nothing here logs or echoes secrets.
import { createHmac, randomBytes, scrypt } from 'node:crypto';
import { mkdir, writeFile, access } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { ADMIN_SESSION_COOKIE, verifyAdminSessionToken } from './admin-auth.ts';

type Env = Record<string, string | undefined>;
type Fetch = typeof fetch;
export class SetupError extends Error { constructor(message: string, public status = 400) { super(message); } }

export const SETUP_FILE = () => resolve(process.cwd(), '.signal-hub', 'trader-key-setup.json');
export const setupEnabled = (env: Env = process.env) => env.TRADER_KEY_SETUP_ENABLED === 'true';

function cookie(request: Request, name: string): string {
  const hit = (request.headers.get('cookie') || '').split(';').map(p => p.trim()).filter(p => p.startsWith(name + '='));
  return hit.length === 1 ? hit[0].slice(name.length + 1) : '';
}

export function guard(request: Request, env: Env = process.env): void {
  if (!setupEnabled(env)) throw new SetupError('Not found', 404);
  if (!verifyAdminSessionToken(cookie(request, ADMIN_SESSION_COOKIE), env)) throw new SetupError('请先登录', 401);
  const origin = request.headers.get('origin');
  let host = '';
  try { host = origin ? new URL(origin).host : ''; } catch { /* rejected below */ }
  const site = request.headers.get('sec-fetch-site');
  if (!host || host !== request.headers.get('host') || (site && site !== 'same-origin')) throw new SetupError('Same origin required', 403);
}

async function signedGet(fetcher: Fetch, base: string, path: string, key: string, secret: string) {
  const query = `recvWindow=5000&timestamp=${Date.now()}`;
  const signature = createHmac('sha256', secret).update(query).digest('hex');
  let response: Response;
  try {
    response = await fetcher(`${base}${path}?${query}&signature=${signature}`, {
      headers: { 'X-MBX-APIKEY': key }, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(10000) });
  } catch { throw new SetupError('连不上币安，稍后再试', 502); }
  const data = await response.json().catch(() => null) as Record<string, unknown> | null;
  if (!response.ok) {
    const msg = typeof data?.msg === 'string' ? data.msg.slice(0, 160) : `HTTP ${response.status}`;
    throw new SetupError(`币安拒绝：${msg}${data?.code !== undefined ? `（${String(data.code)}）` : ''}`, 400);
  }
  return data;
}

export type AccountMode = 'standard' | 'portfolio';
export type SetupResult = { ok: true; keyTail: string; accountMode: AccountMode; usdtBalance: number | null; usdtAvailable: number | null; warnings: string[] };

export async function verifyKey(key: string, secret: string, fetcher: Fetch = fetch): Promise<Omit<SetupResult, 'ok' | 'keyTail'>> {
  const num = (v: unknown) => (v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
  let accountMode: AccountMode = 'standard', usdtBalance: number | null = null, usdtAvailable: number | null = null;
  try {
    const balances = await signedGet(fetcher, 'https://fapi.binance.com', '/fapi/v2/balance', key, secret) as unknown;
    const usdt = Array.isArray(balances) ? balances.find(b => b?.asset === 'USDT') : null;
    usdtBalance = num(usdt?.balance); usdtAvailable = num(usdt?.availableBalance);
  } catch (error) {
    if (!(error instanceof SetupError) || error.status !== 400) throw error;
    // Portfolio Margin (unified) accounts reject fapi; their UM endpoints live on papi.
    try {
      const account = await signedGet(fetcher, 'https://papi.binance.com', '/papi/v1/account', key, secret);
      accountMode = 'portfolio'; usdtBalance = num(account?.accountEquity); usdtAvailable = num(account?.totalAvailableBalance);
    } catch {
      throw new SetupError(`${error.message}\n诊断（服务器 IP 43.128.146.48 发出）：\n${await diagnose(key, secret, fetcher)}`);
    }
  }
  const warnings: string[] = [];
  let r: Record<string, unknown> | null = null;
  try { r = await signedGet(fetcher, 'https://api.binance.com', '/sapi/v1/account/apiRestrictions', key, secret); }
  catch { warnings.push('读不到这个 key 的权限设置，请在币安后台自己确认：没开提现、划转、现货交易'); }
  if (r) {
    const bad: string[] = [];
    if (r.enableWithdrawals) bad.push('提现');
    if (r.enableInternalTransfer) bad.push('内部划转');
    if (r.permitsUniversalTransfer) bad.push('万向划转');
    if (r.enableSpotAndMarginTrading) bad.push('现货/杠杆交易');
    if (bad.length) throw new SetupError(`这个 key 开了「${bad.join('、')}」权限，请关掉后再提交`);
    if (!r.ipRestrict) throw new SetupError('这个 key 没设 IP 白名单，请只允许 43.128.146.48');
    if (accountMode === 'standard' && !r.enableFutures) throw new SetupError('这个 key 没开「合约」权限');
    if (accountMode === 'portfolio' && r.enablePortfolioMarginTrading === false) {
      warnings.push('这个 key 没开「统一账户交易」权限：只读能用，下单会被币安拒绝');
    }
  }
  try {
    const dual = accountMode === 'portfolio'
      ? await signedGet(fetcher, 'https://papi.binance.com', '/papi/v1/um/positionSide/dual', key, secret)
      : await signedGet(fetcher, 'https://fapi.binance.com', '/fapi/v1/positionSide/dual', key, secret);
    if (dual?.dualSidePosition === true) warnings.push('合约现在是「双向持仓」，交易服务要求「单向持仓」，请在币安合约设置里改掉');
  } catch { warnings.push('读不到持仓模式，请确认合约是「单向持仓」'); }
  return { accountMode, usdtBalance, usdtAvailable, warnings };
}

async function diagnose(key: string, secret: string, fetcher: Fetch): Promise<string> {
  const probe = async (label: string, base: string, path: string, show?: (d: Record<string, unknown> | null) => string) => {
    try { const d = await signedGet(fetcher, base, path, key, secret); return `· ${label}：通过${show ? '，' + show(d) : ''}`; }
    catch (error) { return `· ${label}：${error instanceof Error ? error.message : '失败'}`; }
  };
  const yes = (v: unknown) => (v ? '开' : '关');
  return (await Promise.all([
    probe('现货账户', 'https://api.binance.com', '/api/v3/account', d => `账户类型 ${String(d?.accountType ?? '?')}`),
    probe('Key 权限', 'https://api.binance.com', '/sapi/v1/account/apiRestrictions', d =>
      `IP 白名单 ${yes(d?.ipRestrict)}、合约 ${yes(d?.enableFutures)}、统一账户交易 ${yes(d?.enablePortfolioMarginTrading)}、读取 ${yes(d?.enableReading)}`),
    probe('统一账户（papi）', 'https://papi.binance.com', '/papi/v1/balance'),
  ])).join('\n');
}

function hashPin(pin: string): Promise<string> {
  const salt = randomBytes(16).toString('hex');
  return new Promise((ok, fail) => scrypt(pin, salt, 32, { N: 16384, r: 8, p: 1 },
    (error, out) => error ? fail(error) : ok(`scrypt$${salt}$${out.toString('hex')}`)));
}

export async function handleKeySetup(request: Request, options: { env?: Env; fetch?: Fetch; file?: string } = {}): Promise<SetupResult> {
  const env = options.env || process.env, file = options.file || SETUP_FILE();
  guard(request, env);
  const text = await request.text();
  if (text.length > 4096) throw new SetupError('Request too large', 413);
  let body: Record<string, unknown>;
  try { body = JSON.parse(text); } catch { throw new SetupError('Invalid JSON'); }
  const key = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
  const secret = typeof body.apiSecret === 'string' ? body.apiSecret.trim() : '';
  const pin = typeof body.pin === 'string' ? body.pin : '';
  if (!/^[A-Za-z0-9]{32,128}$/.test(key) || !/^[A-Za-z0-9]{32,128}$/.test(secret)) throw new SetupError('API Key / Secret 格式不对（应为 64 位字母数字）');
  if (key === secret) throw new SetupError('Key 和 Secret 填成一样了');
  if (!/^\d{6,12}$/.test(pin)) throw new SetupError('下单 PIN 要 6–12 位数字');
  if (await access(file).then(() => true, () => false)) throw new SetupError('已经提交过一次，等 Claude 处理完再说', 409);
  const checked = await verifyKey(key, secret, options.fetch);
  const record = JSON.stringify({ apiKey: key, apiSecret: secret, accountMode: checked.accountMode, pinHash: await hashPin(pin), savedAt: new Date().toISOString() });
  await mkdir(dirname(file), { recursive: true });
  try { await writeFile(file, record, { flag: 'wx', mode: 0o600 }); }
  catch { throw new SetupError('已经提交过一次，等 Claude 处理完再说', 409); }
  return { ok: true, keyTail: key.slice(-4), ...checked };
}
