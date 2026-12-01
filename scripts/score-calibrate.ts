/**
 * 打分模型数据驱动校准（Task 64）
 * 复跑：bun run scripts/score-calibrate.ts（BASE_URL 可覆盖）
 *
 * 回答的问题：Task 61 的双因子手工权重（概念 5/4/1 + 形态 2.5/2.5/2.5/2/1.5）
 * 排序力偏弱（Task 62 检验：回踩语境 ρ=0.16，2026-12-01 批次甚至 ρ=-0.06）——
 * 用入场模拟的回测收益数据，对 8 个打分子项做消融实验 + 权重网格寻优，
 * 找出「总分与未来收益秩相关最大化」的校准权重，让「荐」排序更贴近真实赢面。
 *
 * 方法（诚实分层，同 strategy-optimizer 口径）：
 * - 样本 = 当日候选池全量个股的 9 类入场模拟（src/lib/entry-sim，无未来信息）；
 *   收益终点 = 最新一根 K 线（右删失）。
 * - 主目标语境 = 回踩入场（dip10/15/20/25 首触日，Task 62 结论「最大赢面在深回踩」）；
 *   holdout 对照 = 追涨语境（next1）——校准权重在追涨语境不应明显恶化。
 * - 消融：每个因子原始分（breakdown，未加权）vs 区间收益的 Spearman + 分组均涨差。
 * - 网格：因子乘数 ∈ {0.5, 1.5, 2}（1=不变），最多 3 个因子偏离默认——限制搜索
 *   空间防过拟合；scale 把校准后满分线性拉回 21 分刻度（9 分底线/★评级无需改动）。
 * - 采用判据（三条同时满足才 adopted，否则诚实保留默认权重）：
 *   ① 回踩语境 ρ 提升 ≥ 0.10；② next1 holdout ρ 不低于默认 −0.05；
 *   ③ 校准后「荐」名单的回踩收益 ≥ 默认名单（名单质量不降）。
 * - 局限：单期横截面 + 同股多入场点非独立 + 右删失；结论为历史对照参考而非收益保证。
 *
 * 落盘：.cache/score-calibration.json（运行时）+ data/score-calibration.json（入库兜底）；
 * route 在 adopted 且 7 天内时应用 best.multipliers×scale 打分。
 */
import fs from "node:fs";
import path from "node:path";
import {
  scoreStocks,
  fullScoreOf,
  RECOMMEND_FULL_SCORE,
  RECOMMEND_FACTOR_LABELS,
  DEFAULT_MULTIPLIERS,
  type RecommendStockInput,
  type RecommendBreakdown,
  type RecommendFactorKey,
  type RecommendMultipliers,
  type ForecastConceptLite,
} from "../src/lib/stock-recommend-score";
import { loadForecastSnapshot } from "../src/lib/concept-forecast";
import { entriesFor, ENTRY_LABELS } from "../src/lib/entry-sim";

const BASE = process.env.BASE_URL || "http://localhost:3000";
const GRID_STEPS = [0.5, 1.5, 2];        // 乘数档位（1=不变）
const MAX_CHANGED = 3;                    // 最多 3 个因子偏离默认（防过拟合）
const MIN_RHO_GAIN = 0.10;                // 采用判据①
const HOLDOUT_TOLERANCE = -0.05;          // 采用判据②（next1 ρ 允许的最大回退）
const RHO_MIN_N = 8;                      // Spearman 最低样本量

// ── 基础工具 ────────────────────────────────────────────
const mean = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);
const pearson = (xs: number[], ys: number[]) => {
  const n = Math.min(xs.length, ys.length);
  if (n < 3) return NaN;
  const mx = mean(xs), my = mean(ys);
  let num = 0, dx = 0, dy = 0;
  for (let i = 0; i < n; i++) { const a = xs[i] - mx, b = ys[i] - my; num += a * b; dx += a * a; dy += b * b; }
  return dx && dy ? num / Math.sqrt(dx * dy) : NaN;
};
function spearman(xs: number[], ys: number[]): number {
  const n = Math.min(xs.length, ys.length);
  if (n < RHO_MIN_N) return NaN;
  const rank = (a: number[]) => {
    const idx = a.map((v, i) => [v, i] as [number, number]).sort((x, y) => y[0] - x[0]);
    const r = new Array<number>(a.length).fill(0);
    idx.forEach(([, i], k) => { r[i] = k + 1; });
    return r;
  };
  return pearson(rank(xs.slice(0, n)), rank(ys.slice(0, n)));
}
const fmtRho = (v: number) => (Number.isFinite(v) ? v.toFixed(2) : "--");
const fmtPct = (v: number, d = 1) => (Number.isFinite(v) ? `${v >= 0 ? "+" : ""}${v.toFixed(d)}%` : "--");
const todayKey = () => {
  const now = new Date();
  const c = new Date(now.toLocaleString("en-US", { timeZone: "Asia/Shanghai" }));
  return `${c.getFullYear()}-${String(c.getMonth() + 1).padStart(2, "0")}-${String(c.getDate()).padStart(2, "0")}`;
};

const FACTOR_KEYS = Object.keys(DEFAULT_MULTIPLIERS) as RecommendFactorKey[];
const DIP_KEYS = new Set(["dip10", "dip15", "dip20", "dip25"]);

// ── 样本构建 ────────────────────────────────────────────

interface CalSample {
  symbol: string; name: string; entry: string;
  ret: number; daysAtEntry: number;
  breakdown: RecommendBreakdown;
}

interface StockProfile {
  symbol: string; name: string;
  breakdown: RecommendBreakdown;
  dipRets: number[];  // 该股所有回踩入场样本收益（回踩语境收益画像）
  next1Ret: number | null;
}

// ── 网格生成：乘数 ∈ {0.5,1.5,2}，最多 MAX_CHANGED 个因子偏离 1 ──

function genCombos(): RecommendMultipliers[] {
  const out: RecommendMultipliers[] = [{}]; // 默认（全 1）
  const n = FACTOR_KEYS.length;
  for (let k = 1; k <= MAX_CHANGED; k++) {
    const idxCombos: number[][] = [];
    const pick = (start: number, cur: number[]) => {
      if (cur.length === k) { idxCombos.push([...cur]); return; }
      for (let i = start; i < n; i++) pick(i + 1, [...cur, i]);
    };
    pick(0, []);
    for (const idxs of idxCombos) {
      const stepCombos: number[][] = [];
      const steps = (cur: number[]) => {
        if (cur.length === k) { stepCombos.push([...cur]); return; }
        for (const v of GRID_STEPS) steps([...cur, v]);
      };
      steps([]);
      for (const vals of stepCombos) {
        const m: RecommendMultipliers = {};
        idxs.forEach((fi, i) => { m[FACTOR_KEYS[fi]] = vals[i]; });
        out.push(m);
      }
    }
  }
  return out;
}

function totalOf(b: RecommendBreakdown, m: RecommendMultipliers, scale: number): number {
  return FACTOR_KEYS.reduce((acc, f) => acc + b[f] * (m[f] ?? 1) * scale, 0);
}

// ── 组合评估 ────────────────────────────────────────────

interface ComboEval {
  multipliers: RecommendMultipliers;
  scale: number;
  rhoDip: number | null;        // 回踩语境：校准总分 vs 收益 Spearman
  rhoNext1: number | null;      // holdout
  listSyms: string[];           // 「荐」名单（Top10 且 ≥9，21 分刻度）
  listAvgDipRet: number;        // 名单内股票回踩收益均涨（名单质量）
  listN: number;
}

function evalCombo(
  m: RecommendMultipliers,
  scale: number,
  samples: CalSample[],
  profiles: StockProfile[],
): ComboEval {
  const scaleT = (s: CalSample) => ({ t: totalOf(s.breakdown, m, scale), ret: s.ret });
  const dipArr = samples.filter(s => DIP_KEYS.has(s.entry)).map(scaleT);
  const next1Arr = samples.filter(s => s.entry === "next1").map(scaleT);
  const rhoD = spearman(dipArr.map(x => x.t), dipArr.map(x => x.ret));
  const rhoN = spearman(next1Arr.map(x => x.t), next1Arr.map(x => x.ret));
  // 「荐」名单：池内按校准总分降序 Top10 且 ≥9（scale 已把满分拉回 21）
  const ranked = profiles
    .map(p => ({ p, t: totalOf(p.breakdown, m, scale) }))
    .sort((a, b) => b.t - a.t);
  const list = ranked.filter((x, i) => i < 10 && x.t >= 9).map(x => x.p);
  const dipAll = list.flatMap(p => p.dipRets);
  return {
    multipliers: m,
    scale,
    rhoDip: Number.isFinite(rhoD) ? rhoD : null,
    rhoNext1: Number.isFinite(rhoN) ? rhoN : null,
    listSyms: list.map(p => p.symbol),
    listAvgDipRet: dipAll.length ? mean(dipAll) : NaN,
    listN: list.length,
  };
}

// ── 主流程 ─────────────────────────────────────────────

interface ScoreCalibration {
  generatedOn: string;
  asOf: string;
  poolDate: string;
  sampleStocks: number;
  sampleRows: number;
  dipRows: number;
  ablation: {
    factor: RecommendFactorKey; label: string;
    rhoDip: number | null; rhoNext1: number | null;
    avgRetNonzero: number; avgRetZero: number;
    nNonzero: number; nZero: number;
  }[];
  default: { rhoDip: number | null; rhoNext1: number | null; listAvgDipRet: number; listN: number };
  best: {
    multipliers: Required<RecommendMultipliers>;
    scale: number;
    rhoDip: number | null; rhoNext1: number | null;
    listAvgDipRet: number; listN: number;
    listJaccard: number;
    changed: { factor: RecommendFactorKey; from: number; to: number }[];
  } | null;
  adopted: boolean;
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
    console.error("无预测热点快照——先跑 scripts/hot-concept-forecast.ts 或等 hot-concepts API 自动刷新");
    process.exit(1);
  }
  const fcList: ForecastConceptLite[] = snap.topConcepts;
  const stocks = data.stocks;

  // 1) 打分（默认权重）→ 每股 breakdown
  const scored = scoreStocks(stocks, fcList);
  const profiles: StockProfile[] = [];
  for (const r of scored) {
    const s = r.input;
    const bars = s.klineSummary ?? [];
    const emap = entriesFor(s);
    const breakdown = r.score.breakdown;
    if (!emap || !bars.length || !breakdown) continue;
    const lastClose = bars[bars.length - 1].close;
    const p: StockProfile = { symbol: s.symbol, name: s.name, breakdown, dipRets: [], next1Ret: null };
    for (const [key, e] of emap) {
      const ret = lastClose > 0 ? (lastClose / e.close - 1) * 100 : 0;
      if (DIP_KEYS.has(key)) p.dipRets.push(ret);
      if (key === "next1") p.next1Ret = ret;
    }
    profiles.push(p);
  }

  // 2) 入场模拟样本（关联 breakdown）
  const samples: CalSample[] = [];
  const lastDateCount = new Map<string, number>();
  for (const r of scored) {
    const s = r.input;
    const bars = s.klineSummary ?? [];
    const emap = entriesFor(s);
    if (!emap || !bars.length || !r.score.breakdown) continue;
    const lastClose = bars[bars.length - 1].close;
    const lastDate = bars[bars.length - 1].date;
    lastDateCount.set(lastDate, (lastDateCount.get(lastDate) ?? 0) + 1);
    for (const [key, e] of emap) {
      samples.push({
        symbol: s.symbol, name: s.name, entry: key,
        ret: lastClose > 0 ? (lastClose / e.close - 1) * 100 : 0,
        daysAtEntry: e.days,
        breakdown: r.score.breakdown,
      });
    }
  }
  let asOf = ""; let maxCnt = 0;
  for (const [d, c] of lastDateCount) if (c > maxCnt) { maxCnt = c; asOf = d; }
  const dipSamples = samples.filter(s => DIP_KEYS.has(s.entry));
  const next1Samples = samples.filter(s => s.entry === "next1");

  console.log(`== 1. 口径 ==`);
  console.log(`候选池 ${stocks.length} 只（打分完成）· 入场样本 ${samples.length} 条（回踩语境 ${dipSamples.length} / 追涨对照 ${next1Samples.length}）· 收益终点 ${asOf}`);
  console.log(`预测热点快照 ${snap.generatedOn}：${fcList.slice(0, 5).map(f => f.name).join("/")}`);
  console.log(`主目标=回踩语境总分↔收益 Spearman 最大化；holdout=追涨语境（next1）不恶化；网格乘数 ${GRID_STEPS.join("/")} × 最多 ${MAX_CHANGED} 因子偏离\n`);

  if (dipSamples.length < RHO_MIN_N) {
    console.error(`回踩样本不足（${dipSamples.length} < ${RHO_MIN_N}），今日无法校准——保留默认权重`);
    process.exit(1);
  }

  // 3) 消融实验：因子原始分 vs 收益（分组+Spearman）
  console.log(`== 2. 子项消融（回踩语境 n=${dipSamples.length}） ==`);
  const ablation: ScoreCalibration["ablation"] = [];
  for (const f of FACTOR_KEYS) {
    const xs = dipSamples.map(s => s.breakdown[f]);
    const ys = dipSamples.map(s => s.ret);
    const rho = spearman(xs, ys);
    const nz = dipSamples.filter(s => s.breakdown[f] > 0);
    const z = dipSamples.filter(s => s.breakdown[f] === 0);
    const row = {
      factor: f,
      label: RECOMMEND_FACTOR_LABELS[f],
      rhoDip: Number.isFinite(rho) ? Math.round(rho * 100) / 100 : null,
      rhoNext1: (() => {
        const r = spearman(next1Samples.map(s => s.breakdown[f]), next1Samples.map(s => s.ret));
        return Number.isFinite(r) ? Math.round(r * 100) / 100 : null;
      })(),
      avgRetNonzero: nz.length ? mean(nz.map(s => s.ret)) : NaN,
      avgRetZero: z.length ? mean(z.map(s => s.ret)) : NaN,
      nNonzero: nz.length,
      nZero: z.length,
    };
    ablation.push(row);
    const spread = Number.isFinite(row.avgRetNonzero) && Number.isFinite(row.avgRetZero) ? row.avgRetNonzero - row.avgRetZero : NaN;
    console.log(`${row.label.padEnd(6, "　")} ρ回踩=${fmtRho(rho)} ρ追涨=${fmtRho(row.rhoNext1 ?? NaN)} | 有信号组 n=${String(row.nNonzero).padStart(3)} 均${fmtPct(row.avgRetNonzero)} vs 无信号组 n=${String(row.nZero).padStart(3)} 均${fmtPct(row.avgRetZero)} → 差 ${fmtPct(spread)}`);
  }

  // 4) 默认权重基准
  const defScale = 1;
  const defEval = evalCombo({}, defScale, samples, profiles);
  console.log(`\n== 3. 默认权重基准 ==`);
  console.log(`ρ回踩=${fmtRho(defEval.rhoDip ?? NaN)} ρ追涨=${fmtRho(defEval.rhoNext1 ?? NaN)} | 荐名单 n=${defEval.listN} 名单回踩均涨 ${fmtPct(defEval.listAvgDipRet)}（${defEval.listSyms.length} 只有回踩样本口径）`);
  console.log(`默认荐：${scored.filter(r => r.score.rank <= 10 && r.score.total >= 9).map(r => `${r.input.name}(${r.score.total})`).join(" ") || "无"}`);

  // 5) 网格寻优
  const combos = genCombos();
  console.log(`\n== 4. 网格寻优（${combos.length} 组合） ==`);
  const evals: ComboEval[] = [];
  for (const m of combos) {
    const full = fullScoreOf(m);
    if (!(full > 0)) continue;
    const scale = RECOMMEND_FULL_SCORE / full; // 满分拉回 21 分刻度
    evals.push(evalCombo(m, scale, samples, profiles));
  }
  // 主排序：回踩 ρ 降序（null 沉底）；并列看名单回踩收益
  const byRho = evals
    .filter(e => e.rhoDip !== null)
    .sort((a, b) => (b.rhoDip! - a.rhoDip!) || ((b.listAvgDipRet || -999) - (a.listAvgDipRet || -999)));
  console.log(`回踩 ρ Top8：`);
  byRho.slice(0, 8).forEach((e, i) => {
    const changed = FACTOR_KEYS.filter(f => (e.multipliers[f] ?? 1) !== 1)
      .map(f => `${RECOMMEND_FACTOR_LABELS[f]}×${e.multipliers[f]}`).join(" ");
    console.log(`#${i + 1} ρ=${fmtRho(e.rhoDip!)} ρ追涨=${fmtRho(e.rhoNext1 ?? NaN)} 名单均涨${fmtPct(e.listAvgDipRet)} | ${changed || "（默认）"}`);
  });

  // 6) 采用判据（三条同时满足）
  const defRho = defEval.rhoDip ?? NaN;
  const adoptedEval = byRho.find(e => {
    const gain = (e.rhoDip ?? NaN) - defRho;
    if (!(gain >= MIN_RHO_GAIN)) return false;                                  // ① 排序力提升
    const hold = (e.rhoNext1 ?? 0) >= (defEval.rhoNext1 ?? 0) + HOLDOUT_TOLERANCE; // ② holdout 不恶化
    if (!hold) return false;
    const listOk = !(e.listAvgDipRet < defEval.listAvgDipRet);                   // ③ 名单质量不降
    return listOk;
  }) ?? null;

  let out: ScoreCalibration;
  if (adoptedEval) {
    const changed = FACTOR_KEYS
      .filter(f => (adoptedEval.multipliers[f] ?? 1) !== 1)
      .map(f => ({ factor: f, from: 1, to: adoptedEval.multipliers[f] as number }));
    const jaccard = (() => {
      const a = new Set(defEval.listSyms), b = new Set(adoptedEval.listSyms);
      const inter = [...b].filter(x => a.has(x)).length;
      const uni = new Set([...a, ...b]).size;
      return uni ? inter / uni : 0;
    })();
    console.log(`\n== 5. 校准结论：采用 ✓ ==`);
    console.log(`最优组合：${changed.map(c => `${RECOMMEND_FACTOR_LABELS[c.factor]} ×${c.to}`).join("、") || "默认"}（scale=${adoptedEval.scale.toFixed(3)}）`);
    console.log(`ρ回踩 ${fmtRho(defEval.rhoDip ?? NaN)} → ${fmtRho(adoptedEval.rhoDip)}（+${((adoptedEval.rhoDip ?? 0) - defRho).toFixed(2)}）| ρ追涨 ${fmtRho(defEval.rhoNext1 ?? NaN)} → ${fmtRho(adoptedEval.rhoNext1 ?? NaN)} | 名单回踩均涨 ${fmtPct(defEval.listAvgDipRet)} → ${fmtPct(adoptedEval.listAvgDipRet)} | 名单 Jaccard=${jaccard.toFixed(2)}`);
    console.log(`采用后荐名单：${adoptedEval.listSyms.join(" ")}`);
    out = {
      generatedOn: todayKey(),
      asOf,
      poolDate: data.date,
      sampleStocks: stocks.length,
      sampleRows: samples.length,
      dipRows: dipSamples.length,
      ablation,
      default: { rhoDip: defEval.rhoDip, rhoNext1: defEval.rhoNext1, listAvgDipRet: defEval.listAvgDipRet, listN: defEval.listN },
      best: {
        multipliers: { ...DEFAULT_MULTIPLIERS, ...adoptedEval.multipliers },
        scale: Math.round(adoptedEval.scale * 1000) / 1000,
        rhoDip: adoptedEval.rhoDip,
        rhoNext1: adoptedEval.rhoNext1,
        listAvgDipRet: adoptedEval.listAvgDipRet,
        listN: adoptedEval.listN,
        listJaccard: Math.round(jaccard * 100) / 100,
        changed,
      },
      adopted: true,
      note: `网格寻优（乘数 ${GRID_STEPS.join("/")}，≤${MAX_CHANGED} 因子偏离，scale 满分重标定回 ${RECOMMEND_FULL_SCORE} 刻度）；采用判据：回踩 ρ 提升≥${MIN_RHO_GAIN} + 追涨 holdout 不恶化 + 荐名单回踩收益不降。收益=入场价→最新K线（右删失）；单期横截面+同股多入场点非独立+小样本过拟合风险，每周复跑滚动验证；历史对照参考而非收益保证。`,
    };
  } else {
    const bestRho = byRho[0]?.rhoDip ?? null;
    console.log(`\n== 5. 校准结论：未采用（诚实降级） ==`);
    console.log(`最高 ρ=${fmtRho(bestRho ?? NaN)} vs 默认 ${fmtRho(defRho)}——未同时满足采用判据（ρ提升≥${MIN_RHO_GAIN}/holdout 不恶化/名单收益不降），保留默认权重`);
    out = {
      generatedOn: todayKey(),
      asOf,
      poolDate: data.date,
      sampleStocks: stocks.length,
      sampleRows: samples.length,
      dipRows: dipSamples.length,
      ablation,
      default: { rhoDip: defEval.rhoDip, rhoNext1: defEval.rhoNext1, listAvgDipRet: defEval.listAvgDipRet, listN: defEval.listN },
      best: null,
      adopted: false,
      note: `网格寻优未找到同时满足「ρ提升≥${MIN_RHO_GAIN}+holdout 不恶化+名单收益不降」的组合——诚实保留默认手工权重；消融数据落盘供持续观察。样本局限：单期横截面、同股多入场点非独立、收益右删失。每周复跑滚动验证。`,
    };
  }

  for (const p of [
    path.join(process.cwd(), ".cache", "score-calibration.json"),
    path.join(process.cwd(), "data", "score-calibration.json"),
  ]) {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(out, null, 1), "utf8");
  }
  console.log(`\n[已落盘] .cache/score-calibration.json（运行时）+ data/score-calibration.json（入库兜底，adopted=${out.adopted}）`);
}

main().catch(e => { console.error(e); process.exit(1); });
