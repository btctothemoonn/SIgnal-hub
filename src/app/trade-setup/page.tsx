// TEMPORARY: one-shot Binance trader key entry. Delete after setup.
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { setupEnabled } from '@/lib/trader-key-setup';
import { KeySetupForm } from './key-setup-form';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: '交易 API 设置 | Signal Hub', robots: { index: false } };

export default function TradeSetupPage() {
  if (!setupEnabled()) notFound();
  return (
    <main className="min-h-screen bg-background px-4 py-8 text-foreground sm:px-6">
      <section className="mx-auto w-full max-w-md rounded-xl bg-workspace-surface p-6 sm:p-7">
        <h1 className="text-lg font-bold">新闻交易 · 币安小号 API</h1>
        <p className="mt-2 text-sm text-muted">
          一次性入口：提交后先向币安验证，通过才保存；保存后这个入口会被关闭。只开「读取 + U 本位合约」，IP 白名单 43.128.146.48。
        </p>
        <KeySetupForm />
      </section>
    </main>
  );
}
