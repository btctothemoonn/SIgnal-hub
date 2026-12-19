"use client";

import { useState } from "react";
import { LockKeyhole, LockKeyholeOpen, ShieldCheck, X } from "lucide-react";
import { formatNewsPrice, formatNewsMoney, tradeAmountPresets, tradeAvailable } from "@/lib/news-terminal-client";
import type {
  NewsMarket,
  TradeRequest,
  TradeStatus,
  TradeVenue,
} from "@/lib/news-terminal-types";
import styles from "./news-terminal.module.css";

const unlockTime = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hour12: false,
});

export type OrderDraft = {
  notional: number;
  leverage: number;
  type: "market" | "limit";
  limitPrice: string;
  stopLoss: string;
  takeProfit: string;
};

function formatLimitInput(price: number) {
  if (!Number.isFinite(price) || price <= 0) return "";
  if (price >= 1000) return price.toFixed(2);
  if (price >= 1) return price.toFixed(4);
  return price.toPrecision(5);
}

export function NewsTradePanel({
  symbol,
  venue,
  market,
  status,
  draft,
  setDraft,
  busy,
  confirmation,
  onOrder,
  onUnlock,
  onLock,
}: {
  symbol: string;
  venue: TradeVenue;
  market: NewsMarket | null;
  status: TradeStatus | null;
  draft: OrderDraft;
  setDraft: (draft: OrderDraft) => void;
  busy: boolean;
  confirmation: string | null;
  onOrder: (side: "buy" | "sell") => void;
  onUnlock: (pin: string) => Promise<void>;
  onLock: () => void;
}) {
  const [pin, setPin] = useState("");
  const account = status?.accounts.find((account) => account.venue === venue);
  const currency = venue === "binance" ? "USDT" : "USDC";
  // Hyperliquid xyz has its own margin: show and check the target dex's balance, not the sum.
  const dex = venue === "hyperliquid" && market?.pair?.includes(":") ? market.pair.split(":")[0] : "";
  const available = tradeAvailable(account, venue, market?.pair);
  const orderLimit = status?.limits.maxOrderNotional;
  const overLimit = orderLimit != null && draft.notional > orderLimit;
  const { fixed, percentages, capped } = tradeAmountPresets(
    orderLimit ?? 0, available, draft.leverage,
  );
  const estimatedMargin = draft.leverage > 0 ? draft.notional / draft.leverage : draft.notional;
  const marginInsufficient =
    available != null &&
    Number.isFinite(estimatedMargin) &&
    estimatedMargin > available;
  const canSubmit =
    !busy &&
    draft.notional > 0 &&
    !overLimit &&
    !marginInsufficient &&
    status?.enabled &&
    status.mode === "live" &&
    status.unlocked &&
    account?.connected &&
    !account.openBlocked &&
    market?.pair &&
    market.tradable &&
    market.symbol === symbol &&
    market.venue === venue &&
    !market.error;
  return (
    <div className={styles.tradeForm} data-news-trade-form>
      <div className={styles.accountBalance}>
        <span>{dex ? `可用保证金（${dex}）` : "可用保证金"}</span>
        <strong>
          {formatNewsPrice(available)}{" "}
          <small>{currency}</small>
        </strong>
      </div>
      <div className={styles.orderMode} role="group" aria-label="订单类型">
        {(["market", "limit"] as const).map((type) => (
          <button
            key={type}
            aria-pressed={draft.type === type}
            onClick={() => setDraft({ ...draft, type })}
          >
            {type === "market" ? "市价" : "限价"}
          </button>
        ))}
      </div>
      <label className={`${styles.field} ${styles.notionalField}`}>
        名义价值
        <span className={overLimit || draft.notional <= 0 ? styles.negative : undefined}>
          {draft.notional <= 0
            ? "请输入大于 0 的金额"
            : orderLimit != null
              ? `${overLimit ? "已超出" : ""}单笔上限 ${orderLimit} ${currency}`
              : currency}
        </span>
        <input
          aria-label="下单名义价值"
          aria-invalid={overLimit || draft.notional <= 0}
          type="number"
          min="1"
          max={orderLimit}
          value={draft.notional}
          onChange={(event) =>
            setDraft({ ...draft, notional: Number(event.target.value) })
          }
        />
      </label>
      {percentages.length > 0 && (
        <div className={styles.tradePresets}>
          {fixed.length > 0 && (
            <div className={styles.amountPresets}>
              {fixed.map(amount => (
                <button
                  key={amount}
                  type="button"
                  aria-pressed={draft.notional === amount}
                  onClick={() => setDraft({ ...draft, notional: amount })}
                >
                  {amount}
                </button>
              ))}
            </div>
          )}
          <p>{capped ? "按单笔上限" : "按可用保证金 × 杠杆"}计算，金额向下取整</p>
          <div className={styles.amountPresets} role="group" aria-label="按单笔可用额度快选">
            {percentages.map(({ percent, amount }) => (
              <button
                key={percent}
                type="button"
                aria-pressed={draft.notional === amount}
                onClick={() => setDraft({ ...draft, notional: amount })}
              >
                {amount}
                <small>{percent}%</small>
              </button>
            ))}
          </div>
        </div>
      )}
      {draft.type === "limit" ? (
        <>
          <label className={styles.field}>
            限价
            <input
              aria-label="限价"
              type="number"
              min="0"
              step="any"
              value={draft.limitPrice}
              onChange={(event) =>
                setDraft({ ...draft, limitPrice: event.target.value })
              }
            />
          </label>
          {market?.price != null && market.price > 0 ? (
            <div className={styles.amountPresets} aria-label="限价快填">
              {(
                [
                  [-0.005, "-0.5%"],
                  [0, "当前价"],
                  [0.005, "+0.5%"],
                ] as const
              ).map(([offset, label]) => (
                <button
                  key={label}
                  type="button"
                  onClick={() =>
                    setDraft({
                      ...draft,
                      limitPrice: formatLimitInput(market.price! * (1 + offset)),
                    })
                  }
                >
                  {label}
                </button>
              ))}
            </div>
          ) : null}
        </>
      ) : null}
      <div className={styles.leverageRow}>
        <label>
          杠杆{" "}
          <select
            aria-label="杠杆"
            value={draft.leverage}
            onChange={(event) =>
              setDraft({ ...draft, leverage: Number(event.target.value) })
            }
          >
            {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
              .filter((v) => v <= (status?.limits.maxLeverage || 5))
              .map((value) => (
                <option key={value} value={value}>
                  {value}×
                </option>
              ))}
          </select>
        </label>
        <span>逐仓</span>
      </div>
      <div className={styles.protectionFields}>
        <label className={styles.field}>
          止损 %
          <input
            aria-label="止损百分比"
            type="number"
            step=".1"
            min=".1"
            max="50"
            placeholder="可选"
            value={draft.stopLoss}
            onChange={(event) =>
              setDraft({ ...draft, stopLoss: event.target.value })
            }
          />
        </label>
        <label className={styles.field}>
          止盈 %
          <input
            aria-label="止盈百分比"
            type="number"
            step=".1"
            min=".1"
            max="99"
            placeholder="可选"
            value={draft.takeProfit}
            onChange={(event) =>
              setDraft({ ...draft, takeProfit: event.target.value })
            }
          />
        </label>
      </div>
      {(() => {
        const refPrice =
          draft.type === "limit" && Number(draft.limitPrice) > 0
            ? Number(draft.limitPrice)
            : market?.price ?? null;
        const slPct = Number(draft.stopLoss);
        const tpPct = Number(draft.takeProfit);
        const hasSl = Number.isFinite(slPct) && slPct > 0;
        const hasTp = Number.isFinite(tpPct) && tpPct > 0;
        if (!refPrice || refPrice <= 0 || (!hasSl && !hasTp)) return null;
        return (
          <div className={styles.orderEstimate}>
            <span>触发参考</span>
            <span>
              {hasSl
                ? `止损 多 ${formatNewsPrice(refPrice * (1 - slPct / 100))} / 空 ${formatNewsPrice(refPrice * (1 + slPct / 100))}`
                : ""}
              {hasSl && hasTp ? " · " : ""}
              {hasTp
                ? `止盈 多 ${formatNewsPrice(refPrice * (1 + tpPct / 100))} / 空 ${formatNewsPrice(refPrice * (1 - tpPct / 100))}`
                : ""}
            </span>
          </div>
        );
      })()}
      <div className={styles.orderEstimate}>
        <span>预计保证金</span>
        <span className={marginInsufficient ? styles.negative : undefined}>
          {formatNewsPrice(estimatedMargin)}{" "}
          {currency}
          {marginInsufficient ? "（余额不足）" : ""}
        </span>
      </div>
      <div className={styles.sideButtons}>
        <button
          className={styles.longButton}
          disabled={!canSubmit}
          onClick={() => onOrder("buy")}
        >
          {busy ? "提交中" : confirmation === "buy" ? "确认开多" : "开多"}
        </button>
        <button
          className={styles.shortButton}
          disabled={!canSubmit}
          onClick={() => onOrder("sell")}
        >
          {busy ? "提交中" : confirmation === "sell" ? "确认开空" : "开空"}
        </button>
      </div>
      {status?.enabled && status.mode === "live" ? <div className={styles.tradeGate}>
        {!status?.unlocked ? (
          <form
            onSubmit={async (event) => {
              event.preventDefault();
              try {
                await onUnlock(pin);
                setPin("");
              } catch {
                /* The parent displays the error. */
              }
            }}
          >
            <label htmlFor="trade-pin">
              <LockKeyhole size={13} />
              交易解锁
            </label>
            <div>
              <input
                id="trade-pin"
                aria-label="交易 PIN"
                type="password"
                inputMode="numeric"
                autoComplete="off"
                placeholder="交易 PIN"
                value={pin}
                maxLength={128}
                onChange={(event) => setPin(event.target.value)}
              />
              <button
                disabled={busy || !pin || !status?.csrfToken}
                type="submit"
              >
                解锁
              </button>
            </div>
          </form>
        ) : (
          <div className={styles.unlockStatus}>
            <LockKeyholeOpen size={13} />
            已解锁
            {status.unlockExpiresAt && (
              <time dateTime={new Date(status.unlockExpiresAt).toISOString()} title="北京时间">
                解锁至 {unlockTime.format(status.unlockExpiresAt).replace("/", "-")}
              </time>
            )}
            <button onClick={onLock} disabled={busy}>
              <LockKeyhole size={13} />
              锁定
            </button>
          </div>
        )}
      </div> : null}
      <p className={styles.gateReason}>
        {status?.mode === "readonly" && account?.configured
          ? "账户只读"
          : !status?.enabled
            ? "交易服务未启用"
            : !account?.configured
              ? "当前账户待配置"
              : !account.connected
                ? "账户连接中断"
                : account.openBlocked
                  ? account.openBlocked
                : !market?.pair
                  ? "当前账户暂无此合约"
                  : !market.tradable
                    ? "此合约暂仅支持看盘"
                    : !status.unlocked
                    ? "输入交易 PIN 后可下单"
                    : `单笔上限 ${status.limits.maxOrderNotional} · 滑点 ${status.limits.slippagePct}%`}
      </p>
      <div className={styles.riskFootnote}>
        <ShieldCheck size={13} />
        <span>
          单币 {formatNewsMoney(status?.limits.maxSymbolNotional)} · 总仓{" "}
          {formatNewsMoney(status?.limits.maxTotalNotional)} · 日亏{" "}
          {formatNewsMoney(status?.limits.maxDailyLoss)}
        </span>
      </div>
      {account?.error ? (
        <p className={styles.errorText}>{account.error}</p>
      ) : null}
    </div>
  );
}

export function NewsPositions({
  status,
  venue,
  onShowChart,
  busy,
  confirmationKey,
  getOrderKey,
  onOrder,
  onCancel,
  onCloseAll,
}: {
  status: TradeStatus | null;
  venue: TradeVenue;
  onShowChart: (symbol: string) => void;
  busy: boolean;
  confirmationKey?: string | null;
  getOrderKey?: (order: Partial<TradeRequest>) => string;
  onOrder: (order: Partial<TradeRequest>) => void;
  onCancel: (symbol: string, id: string) => void;
  onCloseAll: () => void;
}) {
  const [tab, setTab] = useState("positions");
  const [confirmClose, setConfirmClose] = useState(false);
  const account = status?.accounts.find((account) => account.venue === venue);
  const positions = account?.positions || [];
  const orders = account?.orders || [];
  const fills = status?.fills?.filter(fill => fill.venue === venue) || [];
  const logs = status?.logs.filter(log => log.venue === venue) || [];
  const canTrade = Boolean(
    status?.enabled &&
    status.unlocked &&
    status.mode === "live" &&
    account?.connected &&
    !busy,
  );
  return (
    <section className={styles.positions} data-news-positions>
      <div className={styles.positionToolbar}>
        <div
          className={styles.positionTabs}
          role="tablist"
          aria-label="账户记录"
        >
          {[
            ["positions", `持仓 ${positions.length}`],
            ["orders", `挂单 ${orders.length}`],
            ["fills", "成交"],
            ["logs", "日志"],
          ].map(([key, label]) => (
            <button
              key={key}
              role="tab"
              aria-selected={tab === key}
              onClick={() => setTab(key)}
            >
              {label}
            </button>
          ))}
        </div>
        <button
          disabled={!canTrade || (!positions.length && !orders.length)}
          className={styles.closeAll}
          onClick={() => setConfirmClose(true)}
        >
          全部平仓
        </button>
      </div>
      {tab === "positions" ? (
        positions.length ? (
          <div className={styles.tableScroll}>
            <table>
              <thead>
                <tr>
                  <th>合约 / 方向</th>
                  <th>名义价值</th>
                  <th>入场 / 标记</th>
                  <th>未实现盈亏</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {positions.map((position) => (
                  <tr key={`${position.symbol}-${position.side}`}>
                    <td>
                      <button
                        type="button"
                        className={styles.positionChart}
                        title={`查看 ${position.symbol} K 线`}
                        onClick={() => onShowChart(position.symbol)}
                      >
                        <strong>{position.symbol}</strong>
                        <span className={position.side === "long" ? styles.positive : styles.negative}>
                          {position.side === "long" ? "多" : "空"} {position.leverage}×
                        </span>
                        <span className="sr-only">查看 K 线</span>
                      </button>
                    </td>
                    <td>{formatNewsMoney(position.notional)}</td>
                    <td>
                      {formatNewsPrice(position.entryPrice)}
                      <br />
                      <small>{formatNewsPrice(position.markPrice)}</small>
                    </td>
                    <td
                      className={
                        position.unrealizedPnl >= 0
                          ? styles.positive
                          : styles.negative
                      }
                    >
                      {position.unrealizedPnl >= 0 ? "+" : ""}
                      {formatNewsPrice(position.unrealizedPnl)}
                    </td>
                    <td>
                      <div className={styles.rowActions}>
                        {(() => {
                          const halfOrder: Partial<TradeRequest> = {
                            symbol: position.symbol,
                            side: position.side === "long" ? "sell" : "buy",
                            type: "market",
                            reduceOnly: true,
                            closeFraction: 0.5,
                            notional: position.notional / 2,
                            leverage: position.leverage,
                          };
                          const fullOrder: Partial<TradeRequest> = {
                            symbol: position.symbol,
                            side: position.side === "long" ? "sell" : "buy",
                            type: "market",
                            reduceOnly: true,
                            closeFraction: 1,
                            notional: position.notional,
                            leverage: position.leverage,
                          };
                          const confirmingHalf = Boolean(confirmationKey && getOrderKey && confirmationKey === getOrderKey(halfOrder));
                          const confirmingFull = Boolean(confirmationKey && getOrderKey && confirmationKey === getOrderKey(fullOrder));
                          return (
                            <>
                              <button
                                disabled={!canTrade}
                                className={confirmingHalf ? styles.negative : undefined}
                                onClick={() => onOrder(halfOrder)}
                              >
                                {confirmingHalf ? "确认平一半" : "平一半"}
                              </button>
                              <button
                                disabled={!canTrade}
                                className={confirmingFull ? styles.negative : undefined}
                                onClick={() => onOrder(fullOrder)}
                              >
                                {confirmingFull ? "确认平仓" : "平仓"}
                              </button>
                            </>
                          );
                        })()}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className={styles.emptySmall}>当前账户暂无持仓</div>
        )
      ) : null}
      {tab === "orders" ? (
        orders.length ? (
          <div className={styles.tableScroll}>
            <table>
              <thead>
                <tr>
                  <th>合约</th>
                  <th>方向 / 类型</th>
                  <th>价格 / 数量</th>
                  <th>状态</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {orders.map((order) => (
                  <tr key={order.id}>
                    <td>{order.symbol}</td>
                    <td>
                      {order.side} / {order.type}
                    </td>
                    <td>
                      {formatNewsPrice(order.price)} /{" "}
                      {formatNewsPrice(order.size)}
                    </td>
                    <td>{order.status}</td>
                    <td>
                      <button
                        disabled={!canTrade}
                        aria-label={`撤销 ${order.symbol} 挂单`}
                        title="撤单"
                        className={styles.iconButton}
                        onClick={() => onCancel(order.symbol, order.id)}
                      >
                        <X size={14} />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className={styles.emptySmall}>
            {!status?.enabled && account?.configured ? "只读接入仅显示余额和持仓" : "暂无挂单"}
          </div>
        )
      ) : null}
      {tab === "fills" ? (
        fills.length ? <div className={styles.tableScroll}>
          <table>
            <thead><tr><th>时间</th><th>合约 / 方向</th><th>成交均价</th><th>数量</th></tr></thead>
            <tbody>{fills.map(fill => <tr key={fill.id}>
              <td>{new Date(fill.createdAt).toLocaleTimeString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false })}</td>
              <td>{fill.symbol} <span className={fill.side === "buy" ? styles.positive : styles.negative}>{fill.side === "buy" ? "买" : "卖"}</span></td>
              <td>{formatNewsPrice(fill.price)}</td>
              <td>{formatNewsPrice(fill.size)}</td>
            </tr>)}</tbody>
          </table>
        </div> : <div className={styles.emptySmall}>暂无本站成交</div>
      ) : null}
      {tab === "logs" ? (
        <div className={styles.tradeLogs}>
          {logs.length ? (
            logs.map((log) => (
              <div key={log.id}>
                <time>
                  {new Date(log.createdAt).toLocaleTimeString("zh-CN", {
                    timeZone: "Asia/Shanghai",
                    hour12: false,
                  })}
                </time>
                <strong>{log.symbol}</strong>
                <span>{log.message}</span>
                <small>{log.status}</small>
              </div>
            ))
          ) : (
            <div className={styles.emptySmall}>暂无交易记录</div>
          )}
        </div>
      ) : null}
      {account?.updatedAt ? (
        <div className={styles.accountUpdated}>
          账户同步{" "}
          {new Date(account.updatedAt).toLocaleTimeString("zh-CN", {
            hour12: false,
            timeZone: "Asia/Shanghai",
          })}
        </div>
      ) : null}
      {confirmClose ? (
        <div className={styles.modalBackdrop}>
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="close-all-title"
            className={styles.confirmDialog}
          >
            <h3 id="close-all-title">
              平掉{venue === "binance" ? "币安" : "Hyperliquid"}全部持仓？
            </h3>
            <p>将撤销当前账户全部挂单，并平掉 {positions.length} 个持仓。</p>
            <div>
              <button onClick={() => setConfirmClose(false)}>取消</button>
              <button
                className={styles.shortButton}
                disabled={!canTrade}
                onClick={() => {
                  setConfirmClose(false);
                  onCloseAll();
                }}
              >
                确认全部平仓
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}
