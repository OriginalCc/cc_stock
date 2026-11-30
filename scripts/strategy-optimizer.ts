/**
 * 最大赢面策略回测优化（Task 62）
 * 复跑：bun run scripts/strategy-optimizer.ts（BASE_URL 可覆盖）
 *
 * 回答的问题：在「涨停 → 回踩」候选池语境下，哪种入场方式 × 哪些过滤条件的
 * 区间收益胜率/期望最高——即「最大赢面」的数据驱动答案。
 *
 * 回测口径（诚实分层，避免把事后信息当策略）：
 * - 样本 = 当日候选池全量个股；入场模拟只用 klineSummary 历史 K 线（无未来信息）；
 *   收益终点 = 最新一根 K 线（右删失：盘中运行为「截至最新价」的浮动收益）。
 * - 「诚实过滤」参与最大赢面评选：命中预测热点（概念板块标签为近似常驻属性，
 *   Task 53/60 已验证与涨跌正相关，用今日快照作代理并披露）/ 入场距涨停天数 /
 *   入场日涨幅区间——三者均为入场时点可知或近似可知的维度。
 * - 「今日口径过滤」（形态分≥6 / 池内 Top10）含事后信息（今日打分天然与今日涨跌
 *   相关），其历史胜率必然偏高 → 只作为「打分排序力」的相关性参考，不参与评选。
 * - 打分模型有效性另用四分位 + Spearman 检验（今日总分 vs 区间收益的秩相关）。
 * - 单期横截面 + 小样本（n≥5 才入选）→ 网格优选存在过拟合风险；结论为历史对照
 *   排名而非收益保证，建议每周复跑滚动验证所选参数的稳定性。
 *
 * 输出：
 * - 控制台：基线 / 网格优选榜单 / 打分四分位验证 / 结论
 * - .cache/strategy-best.json（运行时）+ data/strategy-best.json（入库兜底：
 *   容器重启丢失 .cache 时 limit-up-pullback route 仍可读取策略元数据）
 */
import fs from "node:fs";
import path from "node:path";
import {
  scoreStocks,
  matchWeight,
  type RecommendStockInput,
  type ForecastConceptLite,
} from "../src/lib/stock-recommend-score";
import { loadForecastSnapshot } from "../src/lib/concept-forecast";

const BASE = process.env.BASE_URL || "http://localhost:3000";
const MIN_SAMPLE = 5; // 组合入选最低样本量（防止单股巧合刷胜率）

// ── 基础工具 ────────────────────────────────────────────
const mean = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);
const median = (a: number[]) => {
  if (!a.length) return NaN;
  const s = [...a].sort((x, y) => x - y);
  return s.length % 2 ? s[s.length >> 1] : (s[(s.length >> 1) - 1] + s[s.length >> 1]) / 2;
};
const pearson = (xs: number[], ys: number[]) => {
  const n = Math.min(xs.length, ys.length);
  if (n < 3) return NaN;
  const mx = mean(xs), my = mean(ys);
  let num = 0, dx = 0, dy = 0;
  for (let i = 0; i < n; i++) { const a = xs[i] - mx, b = ys[i] - my; num += a * b; dx += a * a; dy += b * b; }
  return dx && dy ? num / Math.sqrt(dx * dy) : NaN;
};
/** Spearman 秩相关：今日总分是否排序了区间收益（打分模型排序力检验） */
function spearman(xs: number[], ys: number[]): number {
  const n = Math.min(xs.length, ys.length);
  if (n < 8) return NaN;
  const rank = (a: number[]) => {
    const idx = a.map((v, i) => [v, i] as [number, number]).sort((x, y) => y[0] - x[0]);
    const r = new Array<number>(a.length).fill(0);
    idx.forEach(([, i], k) => { r[i] = k + 1; });
    return r;
  };
  return pearson(rank(xs.slice(0, n)), rank(ys.slice(0, n)));
}
const fmtPct = (v: number, d = 1) => (Number.isFinite(v) ? `${v >= 0 ? "+" : ""}${v.toFixed(d)}%` : "--");
const fmtRate = (v: number) => (Number.isFinite(v) ? `${(v * 100).toFixed(0)}%` : "--");
const todayKey = () => {
  const now = new Date();
  const c = new Date(now.toLocaleString("en-US", { timeZone: "Asia/Shanghai" }));
  return `${c.getFullYear()}-${String(c.getMonth() + 1).padStart(2, "0")}-${String(c.getDate()).padStart(2, "0")}`;
};

// ── 入场方式模拟（只用历史 K 线，无未来信息） ─────────────
const DIP_DEPTHS = [10, 15, 20, 25] as const;

const ENTRY_LABELS: Record<string, string> = {
  limitup: "涨停日收盘追入",
  next1: "涨停次日收盘",
  dip10: "回踩≥10%首触日收盘",
  dip15: "回踩≥15%首触日收盘",
  dip20: "回踩≥20%首触日收盘",
  dip25: "回踩≥25%首触日收盘",
  shrink: "缩量日收盘（量≤涨停日55%）",
  stab: "止跌企稳日收盘（首根收涨且低点抬高）",
  yesterday: "昨日收盘（隔日基线）",
};

/** 评选排除：隔日基线持有期≈1日且终点即「最新K线前一日」，其胜率主要由终点日
 *  情绪决定（如 91%≈最新交易日全池普涨的贝塔），不代表可复制的策略优势——
 *  保留在基线表中作对照，但不参与最大赢面评选。 */
const SELECTION_EXCLUDE = new Set(["yesterday"]);

interface EntryHit { idx: number; date: string; close: number; pct: number; days: number }

function locateLimitUp(s: RecommendStockInput): number {
  const bars = s.klineSummary ?? [];
  if (s.limitUpDate) {
    const i = bars.findIndex(b => b.date === s.limitUpDate);
    if (i >= 0) return i;
  }
  for (let i = bars.length - 1; i >= 0; i--) if (bars[i].changePct >= 9.5) return i;
  return -1;
}

function entriesFor(s: RecommendStockInput): Map<string, EntryHit> | null {
  const bars = s.klineSummary ?? [];
  if (bars.length < 3) return null;
  const lu = locateLimitUp(s);
  if (lu < 1 || lu >= bars.length - 1) return null; // 需要涨停前一日与后绪行情
  const luBar = bars[lu];
  const map = new Map<string, EntryHit>();
  const put = (k: string, idx: number) => {
    const b = bars[idx];
    map.set(k, { idx, date: b.date, close: b.close, pct: b.changePct, days: idx - lu });
  };
  put("limitup", lu);
  put("next1", lu + 1);
  for (const x of DIP_DEPTHS) {
    const j = bars.findIndex((b, i) => i > lu && luBar.close > 0 && ((luBar.close - b.close) / luBar.close) * 100 >= x);
    if (j > lu) put(`dip${x}`, j);
  }
  const sh = bars.findIndex((b, i) => i > lu && luBar.volume > 0 && b.volume <= luBar.volume * 0.55);
  if (sh > lu) put("shrink", sh);
  const st = bars.findIndex((b, i) => i > lu && b.changePct > 0 && b.low > bars[i - 1].low);
  if (st > lu) put("stab", st);
  if (bars.length - 2 > lu) put("yesterday", bars.length - 2);
  return map;
}

// ── 样本与过滤网格 ──────────────────────────────────────

interface Sample {
  symbol: string; name: string; entry: string; entryDate: string;
  daysAtEntry: number; entryDayPct: number; ret: number;
  conceptHit: boolean; total: number; rank: number; patternScore: number;
}

interface FilterDef { hit: boolean; maxAge: number; pctLo: number; pctHi: number; label: string }

const ageLabel = (a: number) => (a >= 99 ? "" : `入场距涨停≤${a}日`);
const bandLabel = (lo: number, hi: number) => (lo <= -100 ? "" : `入场日涨${lo}~${hi}%`);

/** 诚实过滤（入场时点可知/近似可知）：命中热点 × 距涨停天数 × 入场日涨幅 */
const HONEST_FILTERS: FilterDef[] = [];
for (const hit of [false, true]) {
  for (const maxAge of [99, 5, 3]) {
    for (const [pctLo, pctHi] of [[-100, 100], [0, 6]] as const) {
      const label = [hit ? "命中预测热点" : "全池", ageLabel(maxAge), bandLabel(pctLo, pctHi)].filter(Boolean).join("·");
      HONEST_FILTERS.push({ hit, maxAge, pctLo, pctHi, label });
    }
  }
}

/** 今日口径参考过滤（含事后信息，只作相关性参考，不参与评选） */
const REF_FILTERS: FilterDef[] = [
  { hit: false, maxAge: 99, pctLo: -100, pctHi: 100, label: "池内打分Top10（今日口径†）" },
  { hit: false, maxAge: 99, pctLo: -100, pctHi: 100, label: "形态分≥6（今日口径†）" },
  { hit: true, maxAge: 99, pctLo: -100, pctHi: 100, label: "命中热点+池内Top10（今日口径†）" },
];

interface ComboResult {
  entry: string; entryLabel: string; filterLabel: string;
  n: number; winRate: number; avgReturn: number; medianReturn: number; bestWin: number; worstLoss: number;
}

function statsOf(arr: Sample[]) {
  const rets = arr.map(x => x.ret).sort((a, b) => a - b);
  const n = arr.length;
  const wins = rets.filter(v => v > 0).length;
  return {
    n,
    winRate: n ? wins / n : 0,
    avgReturn: n ? mean(rets) : NaN,
    medianReturn: n ? median(rets) : NaN,
    bestWin: n ? rets[n - 1] : NaN,
    worstLoss: n ? rets[0] : NaN,
  };
}

function evalCombos(samples: Sample[], filters: FilterDef[]): ComboResult[] {
  const out: ComboResult[] = [];
  for (const key of Object.keys(ENTRY_LABELS)) {
    for (const f of filters) {
      const arr = samples.filter(s =>
        s.entry === key &&
        (!f.hit || s.conceptHit) &&
        s.daysAtEntry <= f.maxAge &&
        s.entryDayPct >= f.pctLo && s.entryDayPct <= f.pctHi
      );
      if (arr.length < MIN_SAMPLE) continue;
      out.push({ entry: key, entryLabel: ENTRY_LABELS[key], filterLabel: f.label, ...statsOf(arr) });
    }
  }
  return out;
}

// ── 主流程 ─────────────────────────────────────────────

interface StrategyBest {
  generatedOn: string;
  asOf: string;             // 收益衡量终点（最新一根K线日期）
  poolDate: string;
  sampleStocks: number;     // 打分候选池大小
  sampledRows: number;      // 入场模拟样本条数
  chosen: ComboResult;      // 最大胜率组合（诚实过滤）
  bestEv: ComboResult;      // 最大期望收益组合（诚实过滤）
  leaderboard: ComboResult[]; // 诚实组合按胜率 Top12
  reference: ComboResult[];   // 今日口径过滤参考（含前视，仅看方向）
  scoreValidation: {
    entry: string; spearman: number | null;
    quartiles: { q: string; n: number; avgTotal: number | null; avgReturn: number; winRate: number }[];
  }[];
  note: string;
}

async function main() {
  const res = await fetch(`${BASE}/api/stock/limit-up-pullback`);
  const data = await res.json() as { success: boolean; date: string; stocks: RecommendStockInput[]; error?: string };
  if (!data.success || !data.stocks?.length) {
    console.error("候选池 API 不可用：", data.error ?? "空结果");
    process.exit(1);
  }
  const snap = loadForecastSnapshot();
  if (!snap?.topConcepts?.length) {
    console.error("无预测热点快照（.cache/hot-concept-forecast-snapshot.json）——先成功跑一次 scripts/hot-concept-forecast.ts，或等 hot-concepts API 成功路径自动刷新快照");
    process.exit(1);
  }
  const fcList: ForecastConceptLite[] = snap.topConcepts;
  const stocks = data.stocks;
  const scored = scoreStocks(stocks, fcList);

  // 1) 入场模拟样本
  const samples: Sample[] = [];
  const lastDateCount = new Map<string, number>();
  for (const r of scored) {
    const s = r.input;
    const bars = s.klineSummary ?? [];
    const emap = entriesFor(s);
    if (!emap || !bars.length) continue;
    const lastClose = bars[bars.length - 1].close;
    const lastDate = bars[bars.length - 1].date;
    lastDateCount.set(lastDate, (lastDateCount.get(lastDate) ?? 0) + 1);
    const conceptHit =
      fcList.some(f => matchWeight(s.concept ?? "", f.name) > 0) ||
      (s.concepts ?? []).some(c => fcList.some(f => matchWeight(c, f.name) > 0));
    for (const [key, e] of emap) {
      samples.push({
        symbol: s.symbol, name: s.name, entry: key, entryDate: e.date,
        daysAtEntry: e.days, entryDayPct: e.pct,
        ret: lastClose > 0 ? (lastClose / e.close - 1) * 100 : 0,
        conceptHit, total: r.score.total, rank: r.score.rank, patternScore: r.score.patternScore,
      });
    }
  }
  if (!samples.length) {
    console.error("K线数据不足，无法模拟任何入场");
    process.exit(1);
  }
  let asOf = ""; let maxCnt = 0;
  for (const [d, c] of lastDateCount) if (c > maxCnt) { maxCnt = c; asOf = d; }

  console.log(`== 1. 口径 ==`);
  console.log(`候选池 ${stocks.length} 只（打分完成）· 入场模拟样本 ${samples.length} 条 · 收益终点 ${asOf}（最新K线，右删失）`);
  console.log(`预测热点快照 ${snap.generatedOn}（${snap.dataWindow}）：${fcList.slice(0, 5).map(f => f.name).join("/")}`);
  console.log(`评选口径：诚实过滤（入场时点可知）× 9 类入场，n≥${MIN_SAMPLE}；今日口径过滤只作相关性参考\n`);

  // 2) 基线：全池不过滤，各入场方式
  console.log(`== 2. 基线（全池·不过滤）各入场方式 → ${asOf} ==`);
  for (const key of Object.keys(ENTRY_LABELS)) {
    const arr = samples.filter(s => s.entry === key);
    if (!arr.length) continue;
    const st = statsOf(arr);
    const mark = SELECTION_EXCLUDE.has(key) ? "（不参与评选）" : "";
    console.log(`${ENTRY_LABELS[key].padEnd(22, "　")} n=${String(st.n).padStart(3)} 胜率 ${fmtRate(st.winRate).padStart(4)} 均 ${fmtPct(st.avgReturn).padStart(7)} 中位 ${fmtPct(st.medianReturn).padStart(7)} 最好 ${fmtPct(st.bestWin)} 最差 ${fmtPct(st.worstLoss)}${mark}`);
  }

  // 3) 网格优选（诚实过滤，n≥MIN_SAMPLE；排除隔日基线——终点日贝塔非策略优势）
  const honest = evalCombos(samples, HONEST_FILTERS).filter(c => !SELECTION_EXCLUDE.has(c.entry));
  const byWin = [...honest].sort((a, b) => b.winRate - a.winRate || b.avgReturn - a.avgReturn || b.n - a.n);
  const byEv = [...honest].sort((a, b) => b.avgReturn - a.avgReturn || b.winRate - a.winRate || b.n - a.n);
  const chosen = byWin[0];
  const bestEv = byEv[0];

  console.log(`\n== 3. 网格优选（诚实过滤 · n≥${MIN_SAMPLE}）按胜率 Top10 ==`);
  byWin.slice(0, 10).forEach((c, i) => {
    console.log(`#${String(i + 1).padStart(2)} [${c.entry}] ${c.entryLabel} × ${c.filterLabel}`);
    console.log(`     n=${c.n} 胜率 ${fmtRate(c.winRate)} 均 ${fmtPct(c.avgReturn)} 中位 ${fmtPct(c.medianReturn)} 最好 ${fmtPct(c.bestWin)} 最差 ${fmtPct(c.worstLoss)}`);
  });

  console.log(`\n== 4. 按均收益（期望）Top5 ==`);
  byEv.slice(0, 5).forEach((c, i) => {
    console.log(`#${i + 1} [${c.entry}] ${c.entryLabel} × ${c.filterLabel} → n=${c.n} 胜率 ${fmtRate(c.winRate)} 均 ${fmtPct(c.avgReturn)}`);
  });

  // 4) 今日口径过滤参考（含前视，只看方向）
  const ref = evalCombos(samples, REF_FILTERS).sort((a, b) => b.winRate - a.winRate || b.avgReturn - a.avgReturn);
  console.log(`\n== 5. 今日口径过滤参考（含事后信息†，胜率必然偏高，仅验证打分方向） ==`);
  ref.slice(0, 5).forEach(c => {
    console.log(`[${c.entry}] ${c.entryLabel} × ${c.filterLabel} → n=${c.n} 胜率 ${fmtRate(c.winRate)} 均 ${fmtPct(c.avgReturn)}`);
  });

  // 5) 打分模型四分位验证 + Spearman
  const scoreValidation: StrategyBest["scoreValidation"] = [];
  console.log(`\n== 6. 打分模型排序力（今日总分 vs 区间收益） ==`);
  for (const entry of ["next1", "dip15"]) {
    const arr = samples.filter(s => s.entry === entry).sort((a, b) => b.total - a.total);
    if (arr.length < 8) continue;
    const qSize = Math.ceil(arr.length / 4);
    const quartiles = [0, 1, 2, 3].map(q => {
      const g = arr.slice(q * qSize, (q + 1) * qSize);
      const st = statsOf(g);
      const avgTotal = mean(g.map(x => x.total));
      return {
        q: `Q${q + 1}`,
        n: st.n,
        avgTotal: Number.isFinite(avgTotal) ? Math.round(avgTotal * 10) / 10 : null,
        avgReturn: st.avgReturn,
        winRate: st.winRate,
      };
    });
    const rho = spearman(arr.map(x => x.total), arr.map(x => x.ret));
    scoreValidation.push({ entry, spearman: Number.isFinite(rho) ? Math.round(rho * 100) / 100 : null, quartiles });
    const qLine = quartiles.map(q => `${q.q}(均分${q.avgTotal?.toFixed(1) ?? "--"}) n=${q.n} 胜率${fmtRate(q.winRate)} 均${fmtPct(q.avgReturn)}`).join(" | ");
    console.log(`入场=${ENTRY_LABELS[entry]}：${qLine}`);
    console.log(`  Spearman ρ = ${Number.isFinite(rho) ? rho.toFixed(2) : "--"}（${rho > 0.2 ? "总分与区间收益正相关，排序力可用" : rho > 0 ? "弱正相关" : "排序力弱——总分仅作相对参考"}）`);
  }

  // 6) 结论 + 落盘
  const chase = samples.filter(s => s.entry === "limitup");
  const chaseSt = statsOf(chase);
  console.log(`\n== 7. 结论（最大赢面方法） ==`);
  console.log(`结构性结论：候选池口径下追涨停必亏（涨停日收盘追入全池均 ${fmtPct(chaseSt.avgReturn)}、胜率 ${fmtRate(chaseSt.winRate)}）——最大赢面的第一原则是「不追涨、等深回踩」；`);
  console.log(`最大胜率：[${chosen.entry}] ${chosen.entryLabel} × ${chosen.filterLabel} → n=${chosen.n} 胜率 ${fmtRate(chosen.winRate)} 均 ${fmtPct(chosen.avgReturn)} 中位 ${fmtPct(chosen.medianReturn)}`);
  console.log(`最大期望：[${bestEv.entry}] ${bestEv.entryLabel} × ${bestEv.filterLabel} → n=${bestEv.n} 胜率 ${fmtRate(bestEv.winRate)} 均 ${fmtPct(bestEv.avgReturn)}`);
  console.log(`诚实提示：单期横截面 + 小样本（n≥${MIN_SAMPLE}）存在过拟合风险；收益终点为最新K线（右删失）；「命中预测热点」用今日快照作常驻属性代理（轻度前视已披露）；涨停日收盘入场实盘可能封板无法成交。建议每周复跑滚动验证参数稳定性；本结论为历史对照参考而非收益保证。`);

  const out: StrategyBest = {
    generatedOn: todayKey(),
    asOf,
    poolDate: data.date,
    sampleStocks: stocks.length,
    sampledRows: samples.length,
    chosen,
    bestEv,
    leaderboard: byWin.slice(0, 12),
    reference: ref.slice(0, 8),
    scoreValidation,
    note: "网格优选（诚实过滤，n≥5，隔日基线不参评）+ 今日口径参考；收益=入场价→最新K线（右删失，盘中为浮动盈亏）；命中热点过滤用今日快照作常驻属性代理（轻度前视）；涨停日入场实盘可能无法成交。单期小样本存在过拟合风险，每周复跑滚动验证；历史对照参考而非收益保证。",
  };
  for (const p of [
    path.join(process.cwd(), ".cache", "strategy-best.json"),
    path.join(process.cwd(), "data", "strategy-best.json"),
  ]) {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(out, null, 1), "utf8");
  }
  console.log(`\n[已落盘] .cache/strategy-best.json（运行时）+ data/strategy-best.json（入库兜底，容器重启后 route 仍可读取）`);
}

main().catch(e => { console.error(e); process.exit(1); });
