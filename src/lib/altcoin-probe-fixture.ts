import type { ProbeSnapshot } from "@/lib/altcoin-probe-types";

const HOUR_MS = 3_600_000;
// Anchor on 2026-12-09 14:00 UTC+8 (06:00 UTC).
const BASE_MS = Date.parse("2026-12-09T06:00:00Z");

function buildSeries(endMs: number, closes: number[]): [number, number][] {
  const startMs = endMs - (closes.length - 1) * HOUR_MS;
  return closes.map((price, index) => [startMs + index * HOUR_MS, price]);
}

const edenCloses = [
  0.088, 0.089, 0.091, 0.09, 0.093, 0.095, 0.098, 0.101,
  0.104, 0.109, 0.114, 0.118, 0.121, 0.119, 0.124, 0.127,
  0.125, 0.122, 0.119, 0.116, 0.113, 0.111, 0.108, 0.105,
  0.103, 0.101, 0.1,
];

const zetaCloses = [
  0.244, 0.246, 0.245, 0.243, 0.241, 0.239, 0.24, 0.238,
  0.236, 0.234, 0.231, 0.229, 0.227, 0.226, 0.224, 0.222,
  0.22, 0.219, 0.218, 0.217, 0.216, 0.216, 0.215, 0.214,
  0.215,
];

const enaCloses = [
  0.532, 0.535, 0.538, 0.536, 0.541, 0.545, 0.548, 0.553,
  0.559, 0.562, 0.568, 0.574, 0.579, 0.583, 0.588, 0.594,
  0.598, 0.604, 0.609, 0.612, 0.616, 0.619, 0.617, 0.621,
  0.624,
];

/**
 * Temporary UI fixture matching ProbeSnapshot until /api/altcoin-probe is wired.
 */
export const ALTCOIN_PROBE_FIXTURE: ProbeSnapshot = {
  generatedAtMs: BASE_MS,
  dayVerdict:
    "今日异动分化：EDEN 项目方双多签与 ZETA 大户合计向交易所转入约 1240 万美元筹码，短线抛压集中在 KuCoin 与 Coinbase；ENA 出现名人关联地址逆势分批买入并提币，后续优先盯紧 EDEN 归集余量与 ZETA 买盘承接。",
  cases: [
    {
      id: `EDEN-${BASE_MS - 12 * HOUR_MS}`,
      symbol: "EDEN",
      chain: "ethereum",
      contract: "0x1559fa1b8f28238fd5d76d9f434ad86fd20d1559",
      openedAtMs: BASE_MS - 12 * HOUR_MS,
      updatedAtMs: BASE_MS - 15 * 60_000,
      trigger: "exit",
      change24hPct: -11.4,
      price: 0.1,
      tag: "项目方充值",
      headline: "两个 3/4 多签 2 小时内打进 KuCoin 4720 万枚，拆成 6 笔归集",
      detail: "多签 0xac76 / 0x3b91 经中转 0x8679 分发至 6 个个人充值地址，现价较转出起点已回撤 19.3%",
      amountTokens: 47_200_000,
      amountUsd: 4_720_000,
      amountTone: "sell",
      stats: [
        { label: "累计充入交易所", value: "4720 万枚", sub: "占流通盘约 4.72%", tone: "down" },
        { label: "折合市值", value: "$472 万", sub: "约等于 24h 现货成交 38%", tone: "warn" },
        { label: "归集笔数", value: "6 个地址", sub: "120 分钟内分批进 KuCoin 20", tone: "info" },
        { label: "多签剩余余额", value: "1.18 亿枚", sub: "仍具备继续转出能力", tone: "warn" },
      ],
      path: [
        {
          fromMs: BASE_MS - 8 * HOUR_MS,
          toMs: BASE_MS - 8 * HOUR_MS,
          from: "项目多签 0xac76 (3/4)",
          to: "中转地址 0x8679",
          amount: 26_000_000,
          amountText: "2600 万",
          highlight: false,
        },
        {
          fromMs: BASE_MS - 7 * HOUR_MS - 20 * 60_000,
          toMs: BASE_MS - 7 * HOUR_MS - 20 * 60_000,
          from: "项目多签 0x3b91 (3/4)",
          to: "中转地址 0x8679",
          amount: 21_200_000,
          amountText: "2120 万",
          highlight: false,
        },
        {
          fromMs: BASE_MS - 7 * HOUR_MS,
          toMs: BASE_MS - 6 * HOUR_MS - 15 * 60_000,
          from: "中转地址 0x8679",
          to: "6 个充值地址",
          amount: 47_200_000,
          amountText: "724 — 907 万 / 笔",
          highlight: false,
        },
        {
          fromMs: BASE_MS - 6 * HOUR_MS,
          toMs: BASE_MS - 5 * HOUR_MS - 10 * 60_000,
          from: "6 个充值地址",
          to: "KuCoin 20 (热钱包)",
          amount: 47_200_000,
          amountText: "4720 万",
          highlight: true,
        },
      ],
      derivatives: {
        oiChange24hPct: -14.2,
        retailLongShort: 1.86,
        topLongShort: 0.74,
        hlPosition: "Top 空单净增 $185 万",
      },
      why: [
        "两个 **3/4 Safe 多签** 共享 2 名签名人，且历史上与项目方财库合约有直接分发记录。",
        "中转地址在 **2 小时内拆分为 6 笔** 724–907 万枚转入历史只向 **KuCoin 20** 归集的个人充值地址，属于典型分段出货路径。",
        "归集前后永续 **OI 24h 下降 14.2%**、大户多空比跌至 **0.74**，说明主力先在合约端降杠杆或开空对冲。",
      ],
      next: [
        "重点跟踪两个多签剩余 **1.18 亿枚** 是否继续向中转 0x8679 或新中转地址转移。",
        "观察 KuCoin 盘口卖压消化速度：若 **0.095 美元** 支撑失守且散户多空比维持高位，谨防二次下探。",
        "若 24 小时内无新增充币且资金费率转负至 **-0.03%** 以下，再评估空头回补节奏。",
      ],
      verdict: "项目方关联多签明确分批进所，短线以规避接飞刀为主，等待归集停止信号。",
      verdictSource: "minimax",
      priceSeries: buildSeries(BASE_MS, edenCloses),
      markers: [
        { atMs: BASE_MS - 8 * HOUR_MS, amount: 26_000_000, text: "多签转出 2600 万" },
        { atMs: BASE_MS - 7 * HOUR_MS, amount: 21_200_000, text: "二号多签 2120 万" },
        { atMs: BASE_MS - 6 * HOUR_MS, amount: 47_200_000, text: "归集进 KuCoin 4720 万" },
      ],
      sources: ["Safe 多签探测", "Etherscan", "标签库 (KuCoin 20)", "Binance 合约"],
    },
    {
      id: `ZETA-${BASE_MS - 18 * HOUR_MS}`,
      symbol: "ZETA",
      chain: "ethereum",
      contract: "0xf091867ec603a6628ed83d274e835539d82e9cc8",
      openedAtMs: BASE_MS - 18 * HOUR_MS,
      updatedAtMs: BASE_MS - 35 * 60_000,
      trigger: "gain24h",
      change24hPct: -8.6,
      price: 0.215,
      tag: "大户充值",
      headline: "前十持仓大户分 3 批向 Coinbase 充入 3573 万枚，疑似兑现早期筹码",
      detail: "地址 0x9c4e 沉睡 114 天后首次大额异动，全部经同一 Coinbase Prime 充值通道转入",
      amountTokens: 35_730_000,
      amountUsd: 7_681_950,
      amountTone: "sell",
      stats: [
        { label: "充入 Coinbase", value: "3573 万枚", sub: "占该地址原持仓 78%", tone: "down" },
        { label: "折合价值", value: "$768 万", sub: "均价约 $0.221 区间", tone: "warn" },
        { label: "沉睡周期", value: "114 天", sub: "此前来自早期解锁分配", tone: "info" },
        { label: "地址剩余", value: "1008 万枚", sub: "仍在原冷钱包未动", tone: "info" },
      ],
      path: [
        {
          fromMs: BASE_MS - 15 * HOUR_MS,
          toMs: BASE_MS - 15 * HOUR_MS,
          from: "大户 0x9c4e",
          to: "Coinbase 充值 0x41a2",
          amount: 11_500_000,
          amountText: "1150 万",
          highlight: false,
        },
        {
          fromMs: BASE_MS - 11 * HOUR_MS,
          toMs: BASE_MS - 10 * HOUR_MS,
          from: "大户 0x9c4e",
          to: "Coinbase 充值 0x41a2",
          amount: 24_230_000,
          amountText: "2423 万",
          highlight: false,
        },
        {
          fromMs: BASE_MS - 10 * HOUR_MS + 15 * 60_000,
          toMs: BASE_MS - 9 * HOUR_MS,
          from: "Coinbase 充值 0x41a2",
          to: "Coinbase Prime 热钱包",
          amount: 35_730_000,
          amountText: "3573 万",
          highlight: true,
        },
      ],
      derivatives: {
        oiChange24hPct: -6.4,
        retailLongShort: 1.54,
        topLongShort: 0.91,
        hlPosition: null,
      },
      why: [
        "地址 0x9c4e 属于 **前十非交易所持仓**，沉睡近 4 个月后连续 3 笔大额转入 Coinbase Prime。",
        "充值后现货成交量放大但价格持续走低，显示买盘以 **被动挂单承接** 为主，缺乏主动拉升意愿。",
        "合约持仓小幅收缩 **-6.4%**，暂未出现极端轧空迹象，属于现货主导的抛压释放。",
      ],
      next: [
        "盯紧原地址剩余 **1008 万枚** 是否在美盘时段继续清仓式转入 Coinbase。",
        "关注 **0.205 美元** 一线密集成交区承接，若放量跌破则下看前低。",
        "等待 Coinbase 净流入回落至日常均值后再观察右侧企稳。",
      ],
      verdict: "规则模板判定：单一大户集中进所且已转出 78% 仓位，短线承压。",
      verdictSource: "rule",
      priceSeries: buildSeries(BASE_MS, zetaCloses),
      markers: [
        { atMs: BASE_MS - 15 * HOUR_MS, amount: 11_500_000, text: "首笔进所 1150 万" },
        { atMs: BASE_MS - 10 * HOUR_MS, amount: 24_230_000, text: "追加进所 2423 万" },
      ],
      sources: ["Etherscan", "标签库 (Coinbase Prime)", "Binance 合约"],
    },
    {
      id: `ENA-${BASE_MS - 16 * HOUR_MS}`,
      symbol: "ENA",
      chain: "ethereum",
      contract: "0x57e114b691db790c35207b2e685d4a43181e6061",
      openedAtMs: BASE_MS - 16 * HOUR_MS,
      updatedAtMs: BASE_MS - 10 * 60_000,
      trigger: "running",
      change24hPct: 14.8,
      price: 0.624,
      tag: "名人买入",
      headline: "Arthur Hayes 关联地址 6 小时内分批买入并提出 1250 万枚 ENA",
      detail: "经 Wintermute OTC 与 Binance 热钱包连续提出，成本区间 $0.562 – $0.608，已转入质押地址",
      amountTokens: 12_500_000,
      amountUsd: 7_750_000,
      amountTone: "buy",
      stats: [
        { label: "累计买入提出", value: "1250 万枚", sub: "6 小时内分 4 笔完成", tone: "up" },
        { label: "折合价值", value: "$775 万", sub: "估算均价 $0.584", tone: "up" },
        { label: "当前浮盈", value: "+6.8%", sub: "筹码已进入质押锁仓", tone: "up" },
        { label: "24h OI 变化", value: "+21.5%", sub: "大户同步增持多头", tone: "info" },
      ],
      path: [
        {
          fromMs: BASE_MS - 14 * HOUR_MS,
          toMs: BASE_MS - 12 * HOUR_MS,
          from: "Wintermute OTC",
          to: "Arthur Hayes 0x7a16",
          amount: 5_200_000,
          amountText: "520 万",
          highlight: false,
        },
        {
          fromMs: BASE_MS - 10 * HOUR_MS,
          toMs: BASE_MS - 8 * HOUR_MS,
          from: "Binance 14 (热钱包)",
          to: "Arthur Hayes 0x7a16",
          amount: 7_300_000,
          amountText: "730 万",
          highlight: true,
        },
        {
          fromMs: BASE_MS - 6 * HOUR_MS,
          toMs: BASE_MS - 5 * HOUR_MS,
          from: "Arthur Hayes 0x7a16",
          to: "Ethena Staking 合约",
          amount: 10_000_000,
          amountText: "1000 万",
          highlight: false,
        },
      ],
      derivatives: {
        oiChange24hPct: 21.5,
        retailLongShort: 0.88,
        topLongShort: 1.62,
        hlPosition: "Top 多单净增 $310 万",
      },
      why: [
        "目标地址被标签库与公开签名记录交叉确认为 **Arthur Hayes 关联钱包**，历史建仓后常伴随社媒催化。",
        "此次采用 **OTC + Binance 提币** 组合建仓，随后将其中 **1000 万枚转入质押合约**，短期抛压意愿低。",
        "衍生品端 **OI 24h 增幅 +21.5%** 且大户多空比升至 **1.62**，散户反而偏空（0.88），筹码结构偏健康。",
      ],
      next: [
        "跟踪该地址后续是否继续从 **Binance / Wintermute** 补仓，或出现公开文章提及。",
        "留意价格回踩 **$0.585 – $0.595** 建仓成本带时的现货买盘强度。",
        "若资金费率快速拉升至 **+0.05%** 以上且散户追多，需警惕短线情绪过热回撤。",
      ],
      verdict: "名人真金白银提币质押叠加合约多头共振，属于偏强跟进样本，留意回踩成本区。",
      verdictSource: "minimax",
      priceSeries: buildSeries(BASE_MS, enaCloses),
      markers: [
        { atMs: BASE_MS - 14 * HOUR_MS, amount: 5_200_000, text: "OTC 买入 520 万" },
        { atMs: BASE_MS - 9 * HOUR_MS, amount: 7_300_000, text: "Binance 提币 730 万" },
        { atMs: BASE_MS - 6 * HOUR_MS, amount: 10_000_000, text: "质押锁仓 1000 万" },
      ],
      sources: ["标签库 (Arthur Hayes)", "Arkham 公开实体", "Etherscan", "Hyperliquid"],
    },
  ],
  calendar: [
    { atMs: Date.parse("2026-12-10T19:00:00Z"), text: "FOMC 利率决议与点阵图公布，高波动窗口注意山寨合约杠杆" },
    { atMs: Date.parse("2026-12-11T13:30:00Z"), text: "美国 CPI 数据发布，关注高 Beta 山寨资金费率切换" },
    { atMs: Date.parse("2026-12-14T00:00:00Z"), text: "EDEN 生态激励解锁 1850 万枚（约占流通 1.85%）" },
  ],
  errors: [],
};
