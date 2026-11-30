/**
 * 热点概念 × 个股涨跌关系 + 未来几天热点预测 + 个股上涨概率打分
 * （复跑：bun run scripts/hot-concept-forecast.ts，BASE_URL 可覆盖）
 *
 * 数据源（本地 dev server API）：
 * - /api/stock/hot-concepts?days=8  近 8 个交易日每日涨幅前 8 的概念板块 + 频次统计
 *   （东财限流时 API 自动降级为缓存快照；连缓存也没有时脚本回退读取上次预测快照）
 * - /api/stock/limit-up-pullback    涨停回踩候选池（个股 top6 贴切概念 + 日 K 摘要）
 *
 * 分析内容：
 * A. 热点概念与个股涨跌关系
 *    A1 命中今日热点 / 仅命中往日热点 / 未命中 → 今日涨跌对比
 *    A2 按大类主题（concept-categories）分组：主题聚集度 ↔ 成分股表现
 *    A3 主概念（concepts[0]）领先效应
 *    A' 快照模式下：按「上次预测热点概念」对候选池分组对比（降级时仍可回答关系问题）
 * B. 未来几天热点预测（动量信号模型）
 *    B1 走前回测（walk-forward）：用第 d 天前的历史信号预测第 d 天起 3 日窗口 Top8，
 *       与「昨天榜单原样照搬」朴素基线对比 → 模型是否有增量信息
 *    B2 全窗口信号给出未来 1-3 天预测 Top10（延续/新兴/轮动回归 + 信号依据）
 *       + 主题大类展望；成功运行后自动持久化预测快照（.cache/，限流日回退用）
 * C. 个股上涨概率打分（概念信号 × 回踩形态）
 *    概念分（0-10）：主概念/次概念命中预测热点（前 5 名加权）+ 同主题聚集加分
 *    形态分（0-11）：回撤位置 / 止跌企稳 / 缩量回踩+放量回升 / 涨停时效 / 当日涨幅
 *    总分排序输出 Top12，评级 ★~★★★★★（相对排序，非保证收益）
 *
 * 信号（全部来自榜单本身，无未来信息）：
 *   streak 连续上榜天数 / recency 距最近上榜 / rankTrend 名次改善 / pctMomentum 涨幅加速 /
 *   amtMomentum 成交额趋势 / volRatio 最新量比 / isNew 近 2 日首次上榜 /
 *   catMass 同大类当日同榜概念数（主题聚集）/ totalGain 期累计涨幅（frequency 字段）
 */
import fs from "node:fs";
import path from "node:path";
import { classifyConcept, getConceptCategory } from "../src/lib/concept-categories";
import { extractConceptTokens } from "../src/lib/concept-tokens";

interface HotItem { code: string; name: string; changePercent: number; amountYi: number; volRatio: number | null; rank: number }
interface HotDay { date: string; weekday: string; isToday: boolean; items: HotItem[] }
interface Freq { code: string; name: string; count: number; bestRank: number; totalGain: number | null; days: string[] }
interface HotResp { success: boolean; perDay: HotDay[]; frequency: Freq[]; meta?: { degraded?: boolean; complete?: boolean } }
interface KBar { date: string; open: number; close: number; high: number; low: number; volume: number; changePct: number }
interface Stock {
  symbol: string; name: string; currentChangePct: number; approachPct: number; maxPullbackPct: number;
  volumeRatio: number; concepts: string[]; concept: string;
  pullbackPct: number; daysSinceLimitUp: number; klineSummary: KBar[];
}

const BASE = process.env.BASE_URL || "http://localhost:3000";
const SNAPSHOT_PATH = path.join(process.cwd(), ".cache", "hot-concept-forecast-snapshot.json");
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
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
const fmt = (v: number, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : "--");
const halfMean = (arr: number[], takeSecond: boolean) => {
  const h = Math.ceil(arr.length / 2);
  return mean(takeSecond ? arr.slice(arr.length - h) : arr.slice(0, h));
};

// ── 预测快照（成功运行时持久化；东财限流连缓存也没有时回退使用） ──────────

interface SnapshotConcept { name: string; label: string; score: number; reason: string }
interface ForecastSnapshot {
  generatedOn: string;          // 快照生成日（交易日，北京时间）
  note: string;
  dataWindow: string;
  topConcepts: SnapshotConcept[];
  themes: { name: string; summary: string }[];
}

function loadSnapshot(): ForecastSnapshot | null {
  try {
    if (!fs.existsSync(SNAPSHOT_PATH)) return null;
    const raw = JSON.parse(fs.readFileSync(SNAPSHOT_PATH, "utf8")) as ForecastSnapshot;
    if (!raw?.topConcepts?.length) return null;
    return raw;
  } catch (e) {
    console.error("预测快照读取失败：", e);
    return null;
  }
}

function saveSnapshot(s: ForecastSnapshot) {
  try {
    fs.mkdirSync(path.dirname(SNAPSHOT_PATH), { recursive: true });
    fs.writeFileSync(SNAPSHOT_PATH, JSON.stringify(s, null, 1), "utf8");
    console.log(`\n[快照已持久化] ${SNAPSHOT_PATH}（下次限流降级时回退使用）`);
  } catch (e) {
    console.error("预测快照写入失败：", e);
  }
}

// ── 榜单 → 概念出场记录 ─────────────────────────────────
interface App { di: number; rank: number; pct: number; amt: number; vol: number | null }
type ConceptLog = Map<string, { code: string; catId: string; apps: App[] }>;

function buildLog(perDay: HotDay[]): ConceptLog {
  const log: ConceptLog = new Map();
  perDay.forEach((d, di) => {
    for (const it of d.items) {
      const e = log.get(it.name) ?? { code: it.code, catId: classifyConcept(it.name), apps: [] };
      e.apps.push({ di, rank: it.rank, pct: it.changePercent, amt: it.amountYi, vol: it.volRatio });
      log.set(it.name, e);
    }
  });
  return log;
}

interface Signal {
  name: string; catId: string; streak: number; recency: number; isNew: boolean;
  lastPct: number; lastRank: number; lastVol: number | null;
  rankTrend: number; pctMom: number; amtMom: number; catMass: number; totalGain: number | null; daysOn: number;
}

/** 只用 di < until 的出场记录计算信号（回测时 until=d，预测时 until=窗口末） */
function signalOf(e: { catId: string; apps: App[] }, name: string, until: number, log: ConceptLog, freq: Map<string, Freq>): Signal {
  const apps = e.apps.filter(a => a.di < until);
  const last = apps[apps.length - 1];
  let streak = 0;
  for (let i = apps.length - 1; i >= 0; i--) {
    if (i === apps.length - 1 || apps[i + 1].di - apps[i].di === 1) streak++; else break;
  }
  const diList = apps.map(a => a.di);
  const pcts = apps.map(a => a.pct);
  const amts = apps.map(a => a.amt);
  const ranks = apps.map(a => a.rank);
  // 同大类当日同榜概念数（主题聚集度，取最近一个上榜日）
  const siblings = [...log.values()].filter(x =>
    x.catId === e.catId && x.apps.some(a => a.di === last.di)
  ).length;
  return {
    name, catId: e.catId,
    streak,
    recency: until - 1 - last.di,
    isNew: (until - 1 - Math.min(...diList)) <= 1,
    lastPct: last.pct, lastRank: last.rank, lastVol: last.vol,
    rankTrend: ranks.length >= 2 ? halfMean(ranks, false) - halfMean(ranks, true) : 0, // >0 名次改善
    pctMom: pcts.length >= 2 ? halfMean(pcts, true) - halfMean(pcts, false) : 0,
    amtMom: amts.length >= 2 ? halfMean(amts, true) - halfMean(amts, false) : 0,
    catMass: siblings,
    totalGain: freq.get(name)?.totalGain ?? null,
    daysOn: apps.length,
  };
}

/** 动量评分：可解释加权（权重固定，靠 B1 回测检验有效性） */
function score(s: Signal): number {
  // 连榜强度随断榜时间衰减：昨日仍连榜才计入大部分强度，断榜 2 日以上只剩 15%
  const streakDecay = s.recency === 0 ? 1 : s.recency === 1 ? 0.5 : 0.15;
  return (
    1.6 * Math.min(s.streak, 4) * streakDecay +
    (s.recency === 0 ? 2.0 : s.recency === 1 ? 1.0 : 0) +
    1.2 * clamp((9 - s.lastRank) / 8, 0, 1) + // 昨日名次越高，延续概率越大（回测中最强单一信号）
    1.2 * clamp(s.lastPct / 8, 0, 1) +
    0.6 * (s.lastVol != null ? clamp(s.lastVol / 2, 0, 1) : 0) +
    0.5 * clamp(s.rankTrend / 2, -0.3, 0.8) +
    0.4 * clamp(s.amtMom / 100, -0.2, 0.6) +
    0.3 * Math.min(s.catMass, 6) +
    (s.isNew ? 0.5 : 0) +
    0.5 * (s.totalGain != null ? clamp(s.totalGain / 15, 0, 1) : 0)
  );
}

function labelOf(s: Signal): string {
  if (s.recency <= 1 && s.streak >= 2) return "延续型";
  if (s.isNew && s.lastPct >= 2) return "新兴型";
  if (s.recency >= 2 && s.catMass >= 2) return "轮动回归";
  return "观察";
}

function reasonOf(s: Signal): string {
  const parts: string[] = [];
  if (s.streak >= 2) parts.push(s.recency <= 1 ? `连续${s.streak}日在榜` : `曾连续${s.streak}日在榜`);
  if (s.recency === 0) parts.push("今日在榜");
  else if (s.recency === 1) parts.push("昨日掉榜");
  else parts.push(`已断榜${s.recency}日`);
  parts.push(`末次${s.lastPct > 0 ? "+" : ""}${s.lastPct.toFixed(2)}%`);
  if (s.lastVol != null && s.lastVol >= 1.2) parts.push(`量比${s.lastVol}`);
  if (s.rankTrend > 0.5) parts.push("名次走高");
  if (s.isNew) parts.push("新上榜");
  if (s.catMass >= 2) parts.push(`${getConceptCategory(s.catId).name}同族${s.catMass}个在榜`);
  if (s.totalGain != null && s.totalGain > 5) parts.push(`期累计+${s.totalGain.toFixed(1)}%`);
  return parts.join(" · ");
}

// ── C. 个股上涨概率打分 ─────────────────────────────────

/** 概念名匹配：精确=1.0；双向包含=0.6；分词词根重叠（Task 55/56 词典，如「华为概念」↔「华为欧拉」共享「华为」）=0.6 */
let TOKEN_VOCAB: string[] = [];
const tokenCache = new Map<string, string[]>();
function initTokenVocab(names: string[]) {
  TOKEN_VOCAB = [...new Set(names)];
  tokenCache.clear();
}
function tokensOf(name: string): string[] {
  if (!name) return [];
  let t = tokenCache.get(name);
  if (!t) {
    t = extractConceptTokens(name, TOKEN_VOCAB);
    tokenCache.set(name, t);
  }
  return t;
}
function matchWeight(c: string, p: string): number {
  if (!c || !p) return 0;
  if (c === p) return 1;
  if (c.includes(p) || p.includes(c)) return 0.6;
  const a = tokensOf(c), b = tokensOf(p);
  if (a.length && b.length && a.some(t => b.includes(t))) return 0.6;
  return 0;
}

interface ForecastConcept { name: string; label: string; score: number; reason: string }

interface ScoredStock {
  s: Stock; conceptScore: number; patternScore: number; total: number;
  hits: string[]; reasons: string[];
}

/** 概念分（0-10）：主概念命中预测热点权重最高（Task 53 主概念领先效应），次概念上限 4，同主题聚集 +1 */
function conceptScoreOf(s: Stock, fcList: ForecastConcept[]): { score: number; hits: string[]; reasons: string[] } {
  const concept = s.concept ?? "";
  const concepts = s.concepts ?? [];
  let sc = 0;
  const hits: string[] = [];
  const reasons: string[] = [];
  // 主概念：按预测名次顺序取第一个命中
  for (let i = 0; i < fcList.length; i++) {
    const w = matchWeight(concept, fcList[i].name);
    if (w > 0) {
      const pts = (i < 5 ? 5 : 3.5) * w;
      sc += pts;
      hits.push(fcList[i].name);
      reasons.push(`主概念「${concept}」=预测第${i + 1}名${fcList[i].label}${w < 1 ? "模糊" : ""} +${pts.toFixed(1)}`);
      break;
    }
  }
  // 次概念：每个概念取第一个命中的预测（上限 +4）
  let sub = 0;
  const catHits = new Map<string, number>();
  for (const c of concepts) {
    if (c === concept) continue;
    for (let i = 0; i < fcList.length; i++) {
      const w = matchWeight(c, fcList[i].name);
      if (w > 0) {
        const pts = (i < 5 ? 2 : 1.2) * w;
        sub += pts;
        hits.push(`${c.replace(/概念$/, "")}→${fcList[i].name}`);
        const cid = classifyConcept(fcList[i].name);
        catHits.set(cid, (catHits.get(cid) ?? 0) + 1);
        break;
      }
    }
  }
  sub = Math.min(sub, 4);
  sc += sub;
  if (sub > 0) reasons.push(`次概念命中预测榜 +${sub.toFixed(1)}（上限4）`);
  // 同主题聚集加分（Task 53：主题聚集度与成分股表现正相关）
  const maxMass = Math.max(0, ...catHits.values());
  if (maxMass >= 2) { sc += 1; reasons.push(`${getConceptCategory([...catHits.entries()].find(([, n]) => n === maxMass)![0]).name}同主题${maxMass}个命中 +1`); }
  return { score: sc, hits, reasons };
}

/** 形态分（0-11）：涨停回踩语境，从 klineSummary 自算量能/企稳（盘前 volumeRatio 字段不可靠） */
function patternScoreOf(s: Stock): { score: number; reasons: string[] } {
  const bars = s.klineSummary ?? [];
  const reasons: string[] = [];
  if (bars.length < 4) return { score: 0, reasons: ["K线数据不足"] };
  const li = bars.findIndex(b => b.changePct >= 9.8);
  const limitBar = li >= 0 ? bars[li] : null;
  let sc = 0;
  // A 回撤位置：距涨停价 10~28% 为健康回踩区
  const pb = s.pullbackPct;
  if (pb >= 10 && pb <= 28) { sc += 2.5; reasons.push(`回撤${pb.toFixed(0)}%健康区 +2.5`); }
  else if (pb > 28 && pb <= 35) { sc += 1.5; reasons.push(`回撤${pb.toFixed(0)}%偏深 +1.5`); }
  else if (pb < 10) { sc += 1; reasons.push(`回撤仅${pb.toFixed(0)}%高位强势 +1`); }
  else { reasons.push(`回撤${pb.toFixed(0)}%破位区 +0`); }
  // B 止跌企稳：末日收涨 / 最近两日 low 抬高
  const last = bars[bars.length - 1], prev = bars[bars.length - 2];
  let stab = 0;
  if (last.changePct > 0) { stab += 1.5; }
  if (last.low > prev.low) { stab += 1; }
  if (stab > 0) { sc += stab; reasons.push(`企稳信号+${stab.toFixed(1)}（${last.changePct > 0 ? "末日收涨" : ""}${last.changePct > 0 && last.low > prev.low ? "/" : ""}${last.low > prev.low ? "低点抬高" : ""}）`); }
  else reasons.push("未见止跌信号 +0");
  // C 量能：缩量回踩 + 放量回升（经典买点结构）
  if (limitBar) {
    const pullbackBars = bars.slice(bars.indexOf(limitBar) + 1);
    const pbAvgVol = pullbackBars.length ? mean(pullbackBars.map(b => b.volume)) : 0;
    const recent5Vol = mean(bars.slice(-6, -1).map(b => b.volume));
    const todayVsAvg = recent5Vol > 0 ? last.volume / recent5Vol : 0;
    const shrink = pbAvgVol > 0 && pbAvgVol < limitBar.volume * 0.6;
    if (todayVsAvg >= 1.2 && shrink) { sc += 2.5; reasons.push(`缩量回踩+放量回升（今日量=${todayVsAvg.toFixed(1)}×5日均量）+2.5`); }
    else if (todayVsAvg >= 1.2) { sc += 1.2; reasons.push(`今日放量${todayVsAvg.toFixed(1)}×均量 +1.2`); }
    else if (shrink) { sc += 1; reasons.push("回踩缩量但今日未放量 +1"); }
    else if (todayVsAvg < 0.5) { sc += 0.3; reasons.push("明显缩量 +0.3"); }
    else reasons.push("量能中性 +0");
  }
  // D 涨停时效
  const d = s.daysSinceLimitUp;
  if (d <= 8) { sc += 2; reasons.push(`涨停后${d}日时效佳 +2`); }
  else if (d <= 12) { sc += 1.2; reasons.push(`涨停后${d}日 +1.2`); }
  else { sc += 0.5; reasons.push(`涨停后${d}日形态衰减 +0.5`); }
  // E 当日涨幅：0~6% 为合理介入区
  const chg = s.currentChangePct;
  if (chg >= 0 && chg <= 6) { sc += 1.5; reasons.push(`当日+${chg.toFixed(1)}%介入区 +1.5`); }
  else if (chg > 6) { sc += 0.8; reasons.push(`当日+${chg.toFixed(1)}%追高偏贵 +0.8`); }
  else { sc += 0.5; reasons.push(`当日${chg.toFixed(1)}% +0.5`); }
  return { score: sc, reasons };
}

function gradeOf(total: number): string {
  if (total >= 15) return "★★★★★";
  if (total >= 12) return "★★★★";
  if (total >= 9) return "★★★";
  return "★★";
}

function rankStocks(stocks: Stock[], fcList: ForecastConcept[]): ScoredStock[] {
  return stocks.map(s => {
    const c = conceptScoreOf(s, fcList);
    const p = patternScoreOf(s);
    return { s, conceptScore: c.score, patternScore: p.score, total: c.score + p.score, hits: c.hits, reasons: [...c.reasons, ...p.reasons] };
  }).sort((a, b) => b.total - a.total || b.conceptScore - a.conceptScore);
}

function printStockRanking(ranked: ScoredStock[], fcList: ForecastConcept[]) {
  console.log(`\n== C. 个股上涨概率打分（概念信号 0-10 × 回踩形态 0-11，Top12） ==`);
  console.log(`预测热点榜：${fcList.slice(0, 5).map((f, i) => `${i + 1}.${f.name}`).join(" ")}（前5名主概念命中+5）`);
  const withConcept = ranked.filter(r => r.conceptScore > 0);
  if (withConcept.length < 3) {
    console.log(`[提示] 本批次候选池 ${ranked.length} 只中仅 ${withConcept.length} 只与预测热点概念族重叠——当前回踩候选池与主线热点明显脱节（低位补涨股 ≠ 主线强势股），排序主要由回踩形态驱动；热点主线股如需参与，建议等其出现回踩企稳后再对照本榜。`);
  }
  for (const r of ranked.slice(0, 12)) {
    const s = r.s;
    console.log(`${gradeOf(r.total)} ${r.total.toFixed(1)}分（概念${r.conceptScore.toFixed(1)}/形态${r.patternScore.toFixed(1)}）| ${s.name} ${s.symbol} | 涨停${s.limitUpDate ?? ""}后回撤${s.pullbackPct.toFixed(0)}% 当日${s.currentChangePct > 0 ? "+" : ""}${s.currentChangePct.toFixed(1)}%`);
    if (r.conceptScore > 0 && r.hits.length) console.log(`     命中热点：${[...new Set(r.hits)].join(" / ")}`);
    console.log(`     ${r.reasons.join(" · ")}`);
  }
  console.log(`\n提示：总分为「概念热度 × 回踩形态」相对排序（命中预测热点的成分股历史上跑赢未命中 1~2.5pct），非收益保证；涨停回踩语境下建议结合分时与大盘情绪择时。`);
}

async function main() {
  const [hotRes, stockRes] = await Promise.all([
    fetch(`${BASE}/api/stock/hot-concepts?days=8`).then(r => r.json() as Promise<HotResp>),
    fetch(`${BASE}/api/stock/limit-up-pullback`).then(r => r.json() as Promise<{ stocks: Stock[] }>),
  ]);
  const perDay = hotRes.perDay ?? [];
  const stocks: Stock[] = stockRes.stocks ?? [];
  if (!stocks.length) {
    console.error("候选池为空，无法分析");
    process.exit(1);
  }
  const degraded = perDay.length < 4;
  let snapshot: ForecastSnapshot | null = null;
  if (degraded) {
    snapshot = loadSnapshot();
    if (!snapshot) {
      console.error("数据不足且无回退快照：", { days: perDay.length, stocks: stocks.length });
      process.exit(1);
    }
    console.log(`[降级] 热点榜单数据源限流 → 回退使用上次预测快照（${snapshot.generatedOn} 生成，${snapshot.note}）`);
  }

  if (!degraded) {
    const log = buildLog(perDay);
    const freqMap = new Map(hotRes.frequency.map(f => [f.name, f]));
    const has = (s: Stock, set: Set<string>) => (s.concepts ?? []).some(c => set.has(c));
    console.log(`数据窗口：${perDay.length} 个交易日（${perDay[0].date} ~ ${perDay[perDay.length - 1].date}）· 候选池 ${stocks.length} 只 · 榜单概念 ${log.size} 个${hotRes.meta?.degraded ? " · [数据源限流降级=缓存快照]" : ""}`);

    // ══ A. 热点概念与个股涨跌关系 ══════════════════════════
    const today = perDay[perDay.length - 1];
    const todayHot = new Set(today.items.map(i => i.name));
    const pastHot = new Set(perDay.slice(0, -1).flatMap(d => d.items.map(i => i.name)));
    const hotAll = new Set([...todayHot, ...pastHot]);

    console.log(`\n== A1. 成分股 vs 非成分股（今日涨跌%） ==`);
    const grp = (f: (s: Stock) => boolean) => stocks.filter(f);
    const show = (g: Stock[], label: string) => {
      const chg = g.map(s => s.currentChangePct);
      console.log(`${label.padEnd(12, "　")} n=${String(g.length).padStart(3)} | 均涨 ${fmt(mean(chg)).padStart(6)}% | 中位 ${fmt(median(chg)).padStart(6)}% | 胜率 ${fmt(chg.filter(v => v > 0).length / (chg.length || 1) * 100, 0)}%`);
      return chg;
    };
    show(grp(s => has(s, todayHot)), "命中今日热点");
    show(grp(s => !has(s, todayHot) && has(s, pastHot)), "仅往日热点");
    show(grp(s => !has(s, hotAll)), "未命中热点");

    // A2 按大类主题
    console.log(`\n== A2. 大类主题聚集度 ↔ 成分股表现（今日榜单按归类引擎聚合） ==`);
    const catRows: { cat: string; mass: number; concepts: string[]; n: number; avg: number; win: number }[] = [];
    const byCat = new Map<string, string[]>();
    today.items.forEach(it => {
      const cid = classifyConcept(it.name);
      byCat.set(cid, [...(byCat.get(cid) ?? []), it.name]);
    });
    for (const [cid, names] of [...byCat.entries()].sort((a, b) => b[1].length - a[1].length)) {
      const cons = stocks.filter(s => names.some(n => (s.concepts ?? []).includes(n)));
      if (!cons.length) continue;
      const chg = cons.map(s => s.currentChangePct);
      catRows.push({
        cat: getConceptCategory(cid).name, mass: names.length, concepts: names,
        n: cons.length, avg: mean(chg), win: chg.filter(v => v > 0).length / chg.length,
      });
    }
    for (const r of catRows) {
      console.log(`${r.cat.padEnd(8, "　")} 榜上${r.mass}个概念（${r.concepts.slice(0, 3).join("/")}${r.concepts.length > 3 ? "…" : ""}）| 成分股 n=${String(r.n).padStart(3)} 均涨 ${fmt(r.avg).padStart(6)}% 胜率 ${fmt(r.win * 100, 0)}%`);
    }
    const corr = pearson(catRows.map(r => r.mass), catRows.map(r => r.avg));
    console.log(`>>> 主题聚集度（榜上概念数）vs 成分股均涨相关性：r = ${fmt(corr)}（>0 说明主题成建制上榜时成分股更强）`);

    // A3 主概念领先效应
    console.log(`\n== A3. 主概念（第 1 贴切概念）命中今日热点 ==`);
    show(grp(s => todayHot.has(s.concept ?? "")), "主概念即热点");
    show(grp(s => !todayHot.has(s.concept ?? "") && has(s, todayHot)), "仅次概念命中");

    // ══ B1. 走前回测（目标：预测第 d 天起 3 日窗口内会出现的热点，与「未来几天」对齐） ══
    console.log(`\n== B1. 预测模型走前回测（截至第 d 天信号 → 未来 3 日窗口上榜命中，Top8） ==`);
    const dts = perDay.length;
    let hitSum = 0, naiveSum = 0, btDays = 0;
    const perDayHits: string[] = [];
    for (let d = 3; d + 3 <= dts; d++) {
      const win = new Set(perDay.slice(d, d + 3).flatMap(x => x.items.map(i => i.name)));
      const preds = [...log.entries()]
        .filter(([, e]) => e.apps.some(a => a.di < d))
        .map(([name, e]) => {
          const s = signalOf(e, name, d, log, freqMap);
          return { name, sc: score(s) };
        })
        .sort((a, b) => b.sc - a.sc)
        .slice(0, 8);
      const hit = preds.filter(p => win.has(p.name)).length;
      const naiveNames = new Set(perDay[d - 1].items.map(i => i.name));
      const naive = [...naiveNames].filter(n => win.has(n)).length;
      hitSum += hit; naiveSum += naive; btDays++;
      perDayHits.push(`${perDay[d].date.slice(5)} 起的 3 日窗口：命中 ${hit}/8（基线 ${naive}/8）`);
    }
    for (const l of perDayHits) console.log("  " + l);
    console.log(`>>> 模型 3 日窗口命中率 ${fmt(hitSum / (btDays * 8) * 100, 0)}% vs 朴素基线（照搬昨日榜） ${fmt(naiveSum / (btDays * 8) * 100, 0)}% → ${hitSum > naiveSum ? "模型有增量信息" : "模型与基线相当，预测仅作关注方向"}（样本仅 ${btDays} 个窗口，仅供参考）`);

    // ══ B2. 未来 1-3 天预测 ═════════════════════════════════
    console.log(`\n== B2. 未来 1-3 天热点预测（全窗口信号，Top10 概念） ==`);
    const d = dts;
    const ranked = [...log.entries()]
      .map(([name, e]) => ({ name, e, s: signalOf(e, name, d, log, freqMap), sc: score(signalOf(e, name, d, log, freqMap)) }))
      .sort((a, b) => b.sc - a.sc);
    for (const r of ranked.slice(0, 10)) {
      console.log(`${labelOf(r.s).padEnd(4, "　")} ${fmt(r.sc, 1).padStart(5)} 分 | ${r.name.padEnd(10, "　")} ${reasonOf(r.s)}`);
    }
    console.log(`\n-- 主题大类展望（同族聚集+延续信号汇总） --`);
    const themeMap = new Map<string, { mass: number; streakSum: number; best: string[] }>();
    for (const r of ranked.slice(0, 14)) {
      const t = themeMap.get(r.s.catId) ?? { mass: 0, streakSum: 0, best: [] };
      t.mass += r.s.recency === 0 ? 1 : 0;
      t.streakSum += r.s.streak;
      if (t.best.length < 3) t.best.push(r.name);
      themeMap.set(r.s.catId, t);
    }
    const themeEntries = [...themeMap.entries()].sort((a, b) => b.streakSum - a.streakSum).slice(0, 5);
    for (const [cid, t] of themeEntries) {
      console.log(`${getConceptCategory(cid).name.padEnd(8, "　")} 今日在榜 ${t.mass} 个 · 延续强度 ${t.streakSum} · 代表概念：${t.best.join("/")}`);
    }

    // 持久化预测快照（下次限流降级回退用）
    saveSnapshot({
      generatedOn: today.date,
      note: "全窗口动量信号预测（hot-concept-forecast.ts 成功运行时自动保存）",
      dataWindow: `${perDay[0].date} ~ ${today.date}（${perDay.length} 个交易日）`,
      topConcepts: ranked.slice(0, 10).map(r => ({ name: r.name, label: labelOf(r.s), score: Math.round(r.sc * 10) / 10, reason: reasonOf(r.s) })),
      themes: themeEntries.map(([cid, t]) => ({ name: getConceptCategory(cid).name, summary: `今日在榜${t.mass}个 · 延续强度${t.streakSum} · ${t.best.join("/")}` })),
    });

    // ══ C. 个股上涨概率打分 ═════════════════════════════════
    const fcList: ForecastConcept[] = ranked.slice(0, 10).map(r => ({ name: r.name, label: labelOf(r.s), score: Math.round(r.sc * 10) / 10, reason: reasonOf(r.s) }));
    initTokenVocab([...stocks.flatMap(s => s.concepts ?? []), ...fcList.map(f => f.name)]);
    printStockRanking(rankStocks(stocks, fcList), fcList);
    return;
  }

  // ══ 降级快照模式 ═══════════════════════════════════════
  const fcList: ForecastConcept[] = snapshot!.topConcepts;
  initTokenVocab([...stocks.flatMap(s => s.concepts ?? []), ...fcList.map(f => f.name)]);
  console.log(`\n== B'. 上次预测快照（${snapshot!.generatedOn} 生成 · 数据窗口 ${snapshot!.dataWindow}） ==`);
  console.log(`-- 未来 1-3 天热点预测 Top10 --`);
  for (const f of fcList) {
    console.log(`${f.label.padEnd(4, "　")} ${f.score.toFixed(1).padStart(5)} 分 | ${f.name.padEnd(10, "　")} ${f.reason}`);
  }
  console.log(`\n-- 主题大类展望 --`);
  for (const t of snapshot!.themes) console.log(`${t.name.padEnd(8, "　")} ${t.summary}`);

  // A'. 候选池按「命中预测热点」分组对比（降级时仍可回答关系问题）
  console.log(`\n== A'. 候选池按「命中预测热点概念」分组（当日涨跌%） ==`);
  const hitFc = (s: Stock) =>
    fcList.some(f => matchWeight(s.concept ?? "", f.name) > 0) ||
    (s.concepts ?? []).some(c => fcList.some(f => matchWeight(c, f.name) > 0));
  const g1 = stocks.filter(hitFc);
  const g0 = stocks.filter(s => !hitFc(s));
  const showG = (g: Stock[], label: string) => {
    const chg = g.map(s => s.currentChangePct);
    console.log(`${label.padEnd(12, "　")} n=${String(g.length).padStart(3)} | 均涨 ${fmt(mean(chg)).padStart(6)}% | 中位 ${fmt(median(chg)).padStart(6)}% | 胜率 ${fmt(chg.filter(v => v > 0).length / (chg.length || 1) * 100, 0)}%`);
  };
  showG(g1, "命中预测热点");
  showG(g0, "未命中");

  // C. 个股上涨概率打分
  printStockRanking(rankStocks(stocks, fcList), fcList);
}

main().catch(e => { console.error(e); process.exit(1); });
