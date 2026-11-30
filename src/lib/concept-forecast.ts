/**
 * 热点概念预测信号模型（脚本 scripts/hot-concept-forecast.ts 与 API route 共用）
 *
 * 输入：/api/stock/hot-concepts 的 perDay（每日 Top8 概念板块）+ frequency（期频次统计）
 * 输出：未来 1-3 天热点预测 Top10（延续型/新兴型/轮动回归 + 信号依据）+ 主题大类展望
 *
 * 信号（全部来自榜单本身，无未来信息）：
 *   streak 连续上榜天数 / recency 距最近上榜 / rankTrend 名次改善 / pctMomentum 涨幅加速 /
 *   amtMomentum 成交额趋势 / volRatio 最新量比 / isNew 近 2 日首次上榜 /
 *   catMass 同大类当日同榜概念数（主题聚集）/ totalGain 期累计涨幅
 *
 * 预测快照持久化：.cache/hot-concept-forecast-snapshot.json——成功运行时写入，
 * 东财限流且磁盘缓存为空时降级回退使用（脚本与 route 共用同一路径/格式）。
 */
import fs from "node:fs";
import path from "node:path";
import { classifyConcept, getConceptCategory } from "./concept-categories";

// ── 数据结构（与 /api/stock/hot-concepts 响应对齐） ──────────

export interface HotItem { code: string; name: string; changePercent: number; amountYi: number; volRatio: number | null; rank: number }
export interface HotDay { date: string; weekday: string; isToday: boolean; items: HotItem[] }
export interface Freq { code: string; name: string; count: number; bestRank: number; totalGain: number | null; days: string[] }

export interface ForecastConcept {
  name: string;
  label: string;   // 延续型 / 新兴型 / 轮动回归 / 观察
  score: number;
  reason: string;
}

export interface ForecastTheme { name: string; summary: string }

export interface ForecastSnapshot {
  generatedOn: string;          // 快照生成日（交易日，北京时间）
  note: string;
  dataWindow: string;
  topConcepts: ForecastConcept[];
  themes: ForecastTheme[];
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const halfMean = (arr: number[], takeSecond: boolean) => {
  const h = Math.ceil(arr.length / 2);
  const half = takeSecond ? arr.slice(arr.length - h) : arr.slice(0, h);
  return half.length ? half.reduce((x, y) => x + y, 0) / half.length : NaN;
};

// ── 榜单 → 概念出场记录 ─────────────────────────────────

export interface App { di: number; rank: number; pct: number; amt: number; vol: number | null }
export type ConceptLog = Map<string, { code: string; catId: string; apps: App[] }>;

export function buildLog(perDay: HotDay[]): ConceptLog {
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

export interface Signal {
  name: string; catId: string; streak: number; recency: number; isNew: boolean;
  lastPct: number; lastRank: number; lastVol: number | null;
  rankTrend: number; pctMom: number; amtMom: number; catMass: number; totalGain: number | null; daysOn: number;
}

/** 只用 di < until 的出场记录计算信号（回测时 until=d，预测时 until=窗口末） */
export function signalOf(e: { catId: string; apps: App[] }, name: string, until: number, log: ConceptLog, freq: Map<string, Freq>): Signal {
  const apps = e.apps.filter(a => a.di < until);
  if (!apps.length) throw new Error(`signalOf: no appearances before day ${until} for ${name}`);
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

/** 动量评分：可解释加权（权重固定，靠走前回测检验有效性——与「照搬昨日榜」基线相当） */
export function score(s: Signal): number {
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

export function labelOf(s: Signal): string {
  if (s.recency <= 1 && s.streak >= 2) return "延续型";
  if (s.isNew && s.lastPct >= 2) return "新兴型";
  if (s.recency >= 2 && s.catMass >= 2) return "轮动回归";
  return "观察";
}

export function reasonOf(s: Signal): string {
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

// ── 预测构建（B2：全窗口信号 Top10 + 主题展望） ──────────────

export interface ForecastResult {
  topConcepts: ForecastConcept[];
  themes: ForecastTheme[];
}

export function buildForecast(perDay: HotDay[], frequency: Freq[]): ForecastResult {
  const log = buildLog(perDay);
  const freqMap = new Map(frequency.map(f => [f.name, f]));
  const d = perDay.length;
  const ranked = [...log.entries()]
    .map(([name, e]) => {
      const s = signalOf(e, name, d, log, freqMap);
      return { name, s, sc: score(s) };
    })
    .sort((a, b) => b.sc - a.sc);
  const topConcepts: ForecastConcept[] = ranked.slice(0, 10).map(r => ({
    name: r.name, label: labelOf(r.s), score: Math.round(r.sc * 10) / 10, reason: reasonOf(r.s),
  }));
  // 主题大类展望（同族聚集+延续信号汇总）
  const themeMap = new Map<string, { mass: number; streakSum: number; best: string[] }>();
  for (const r of ranked.slice(0, 14)) {
    const t = themeMap.get(r.s.catId) ?? { mass: 0, streakSum: 0, best: [] };
    t.mass += r.s.recency === 0 ? 1 : 0;
    t.streakSum += r.s.streak;
    if (t.best.length < 3) t.best.push(r.name);
    themeMap.set(r.s.catId, t);
  }
  const themes: ForecastTheme[] = [...themeMap.entries()]
    .sort((a, b) => b[1].streakSum - a[1].streakSum)
    .slice(0, 5)
    .map(([cid, t]) => ({
      name: getConceptCategory(cid).name,
      summary: `今日在榜${t.mass}个 · 延续强度${t.streakSum} · ${t.best.join("/")}`,
    }));
  return { topConcepts, themes };
}

// ── 预测快照读写（脚本与 route 共用） ────────────────────────

export function snapshotAbsPath(): string {
  return path.join(process.cwd(), ".cache", "hot-concept-forecast-snapshot.json");
}

export function loadForecastSnapshot(): ForecastSnapshot | null {
  try {
    const p = snapshotAbsPath();
    if (!fs.existsSync(p)) return null;
    const raw = JSON.parse(fs.readFileSync(p, "utf8")) as ForecastSnapshot;
    if (!raw?.topConcepts?.length) return null;
    return raw;
  } catch {
    return null;
  }
}

export function saveForecastSnapshot(s: ForecastSnapshot): void {
  try {
    const p = snapshotAbsPath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(s, null, 1), "utf8");
  } catch (e) {
    console.error("forecast snapshot save failed:", e);
  }
}

/** 快照时效检查：generatedOn 距今天数（自然日）≤ maxAgeDays 才有效 */
export function snapshotFresh(s: ForecastSnapshot, now: Date = new Date(), maxAgeDays = 7): boolean {
  const gen = new Date(`${s.generatedOn}T12:00:00+08:00`).getTime();
  if (!Number.isFinite(gen)) return false;
  return (now.getTime() - gen) / 86_400_000 <= maxAgeDays;
}
