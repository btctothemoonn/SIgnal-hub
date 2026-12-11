'use client';
// TEMPORARY: one-shot Binance trader key entry. Delete after setup.
import { useState, type FormEvent } from 'react';

type Result = { ok: true; keyTail: string; accountMode: 'standard' | 'portfolio'; usdtBalance: number | null; usdtAvailable: number | null; warnings: string[] } | { ok: false; error: string };
const input = 'h-11 rounded-md border border-workspace-line-strong bg-workspace-surface-raised px-3 font-mono text-sm text-foreground outline-none focus:border-accent/60';

export function KeySetupForm() {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget, data = new FormData(form);
    if (data.get('pin') !== data.get('pin2')) { setResult({ ok: false, error: '两次 PIN 不一致' }); return; }
    setBusy(true); setResult(null);
    try {
      const response = await fetch('/api/trade/key-setup', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiKey: data.get('apiKey'), apiSecret: data.get('apiSecret'), pin: data.get('pin') }) });
      const value = await response.json().catch(() => ({ ok: false, error: `HTTP ${response.status}` })) as Result;
      setResult(value);
      if (value.ok) form.reset();
    } catch { setResult({ ok: false, error: '网络错误' }); }
    finally { setBusy(false); }
  }

  if (result?.ok) {
    return (
      <div className="mt-5 space-y-2 rounded-md border border-workspace-line-strong p-4 text-sm">
        <p className="font-bold text-success">验证通过，已保存（Key 尾号 {result.keyTail}）</p>
        <p>{result.accountMode === 'portfolio' ? '统一账户权益（USD）' : '合约 USDT 余额'} {result.usdtBalance ?? '—'}，可用 {result.usdtAvailable ?? '—'}</p>
        {result.warnings.map(w => <p key={w} className="text-danger">⚠ {w}</p>)}
        <p className="text-muted">告诉 Claude「填好了」，它会把密钥移进交易服务并关闭这个入口。</p>
      </div>
    );
  }
  return (
    <form onSubmit={submit} className="mt-5 flex flex-col gap-3" autoComplete="off">
      <label className="flex flex-col gap-1 text-xs font-semibold text-muted">API Key（公钥）
        <input name="apiKey" required autoComplete="off" spellCheck={false} className={input} /></label>
      <label className="flex flex-col gap-1 text-xs font-semibold text-muted">Secret Key（私钥）
        <input name="apiSecret" type="password" required autoComplete="new-password" className={input} /></label>
      <label className="flex flex-col gap-1 text-xs font-semibold text-muted">下单 PIN（6–12 位数字，网页下单前解锁用）
        <input name="pin" type="password" inputMode="numeric" pattern="\d{6,12}" required autoComplete="new-password" className={input} /></label>
      <label className="flex flex-col gap-1 text-xs font-semibold text-muted">再输一次 PIN
        <input name="pin2" type="password" inputMode="numeric" pattern="\d{6,12}" required autoComplete="new-password" className={input} /></label>
      {result && !result.ok ? <p className="rounded-md border border-danger/25 bg-danger-soft px-3 py-2 text-sm whitespace-pre-line text-danger">{result.error}</p> : null}
      <button type="submit" disabled={busy} className="mt-1 h-11 rounded-full bg-brand text-sm font-extrabold text-brand-contrast disabled:opacity-60">
        {busy ? '正在向币安验证…' : '验证并保存'}
      </button>
    </form>
  );
}
