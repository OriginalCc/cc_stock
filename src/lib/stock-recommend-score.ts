/**
 * 个股上涨概率打分（「荐」标记引擎，脚本与 limit-up-pullback route 共用）
 *
 * 双因子模型（Task 60/61）：
 * - 概念分 0-10：个股概念命中预测热点（src/lib/concept-forecast 的 Top10）
 *   主概念权重最高（Task 53 主概念领先效应），次概念合计上限 +4，同主题聚集 +1
 *   （Task 53：主题聚集度与成分股表现正相关 r≈0.47-0.72）
 * - 形态分 0-11：涨停回踩语境——回撤位置 / 止跌企稳 / 缩量回踩+放量回升 /
 *   涨停时效 / 当日涨幅；量能特征从 klineSummary 自算（盘前 volumeRatio 字段不可靠）
 *
 * 匹配三层：精确=1.0 / 双向包含=0.6 / 分词词根重叠=0.6（复用 Task 55/56
 * extractConceptTokens + 词根词典：华为概念→华为欧拉、5G→F5G、AI应用→物理AI 等
 * 同族概念靠共享词根命中；vocab=候选池概念全集 + 预测概念名）
 *
 * 「荐」规则（recommended）：候选池内总分排名前 10 且总分 ≥ 9（≥★★★）。
 * 相对排名 + 绝对底线双闸门：热点契合度差的批次（总分普遍低）也会自然少荐。
 *
 * Task 64 校准扩展：
 * - 8 个打分子项拆为可独立加权的因子（RecommendFactorKey），scoreStocks 接受
 *   RecommendTuning（因子乘数 + 总分重标定 scale），默认全 1/1 = 现行手工分值，
 *   行为逐比特不变——scripts/score-calibrate.ts 用回测数据寻优后经 route 应用。
 * - scale 把「校准后满分」线性重标定回 21 分刻度（Σ max_i × k_i × scale = 21），
 *   9 分底线 / ★ 评级 / 前端展示无需改动；线性缩放不改排序只改绝对分值。
 * - breakdown（未乘系数的原始子项分）随 RecommendScore 输出，供消融与解释。
 */
import { extractConceptTokens } from "./concept-tokens";
import { classifyConcept, getConceptCategory } from "./concept-categories";

export interface ForecastConceptLite {
  name: string;
  label: string;
  score: number;
  reason: string;
}

/** 打分输入：limit-up-pullback 响应 stock 的最小结构（结构化类型，调用方对象可直接传入） */
export interface RecommendStockInput {
  symbol: string;
  name: string;
  currentChangePct: number;
  pullbackPct: number;
  daysSinceLimitUp: number;
  limitUpDate?: string;    // 脚本输出行显示用；route 打分不依赖
  anchorDate?: string;     // 事件锚日（Task 67 冲高回落池）：事件 bar 无 ≥9.8% 收盘涨幅时
                           // （主板炸板通常收在 +6% 左右），量能因子用该日期定位事件 bar；
                           // 涨停回踩池不传此字段，行为不变
  concept?: string;
  concepts?: string[];
  klineSummary: KBarLite[];
}

export interface KBarLite {
  date: string; open: number; close: number; high: number; low: number; volume: number; changePct: number;
}

export interface RecommendScore {
  rank: number;          // 候选池内总分排名（1 起）
  total: number;
  conceptScore: number;
  patternScore: number;
  grade: string;         // ★★★★
  hits: string[];        // 命中热点映射（"光刻胶→光刻机"）
  reasons: string[];     // 信号明细（解释性）
  breakdown?: RecommendBreakdown; // 子项原始分（未乘系数/未重标定，Task 64 消融与解释用）
}

export interface RecommendScored {
  input: RecommendStockInput;
  score: RecommendScore;
}

// ── Task 64：因子乘数与校准参数 ─────────────────────────

/** 8 个打分子项（因子）：main/sub/theme=概念因子，其余=形态因子 */
export type RecommendFactorKey =
  | "main" | "sub" | "theme"          // 概念：主概念命中 / 次概念命中 / 同主题聚集
  | "pullback" | "stab" | "volume"    // 形态：回撤位置 / 止跌企稳 / 缩量回踩+放量回升
  | "recency" | "entry";              // 形态：涨停时效 / 当日介入区

export const RECOMMEND_FACTOR_LABELS: Record<RecommendFactorKey, string> = {
  main: "主概念命中", sub: "次概念命中", theme: "同主题聚集",
  pullback: "回撤位置", stab: "止跌企稳", volume: "量能结构",
  recency: "涨停时效", entry: "当日介入区",
};

/** 因子乘数（省略 = 1.0 = 现行分值）；0 = 该因子不参与打分 */
export type RecommendMultipliers = Partial<Record<RecommendFactorKey, number>>;

export const DEFAULT_MULTIPLIERS: Required<RecommendMultipliers> = {
  main: 1, sub: 1, theme: 1, pullback: 1, stab: 1, volume: 1, recency: 1, entry: 1,
};

/** 打分校准参数（scripts/score-calibrate.ts 寻优产出，route 应用） */
export interface RecommendTuning {
  multipliers?: RecommendMultipliers; // 因子乘数
  scale?: number;                     // 总分线性重标定（把校准后满分拉回 21 分刻度）
}

/** 子项原始分（未乘系数/未重标定）——消融实验与打分解释的中间量 */
export interface RecommendBreakdown {
  main: number; sub: number; theme: number;
  pullback: number; stab: number; volume: number; recency: number; entry: number;
}

const FULL_SCORE_PARTS: RecommendBreakdown = {
  main: 5, sub: 4, theme: 1, pullback: 2.5, stab: 2.5, volume: 2.5, recency: 2, entry: 1.5,
};
/** 现行满分刻度（21 = 概念 10 + 形态 11），scale 重标定的锚 */
export const RECOMMEND_FULL_SCORE = 21;

// ── 匹配引擎 ───────────────────────────────────────────

let TOKEN_VOCAB: string[] = [];
const tokenCache = new Map<string, string[]>();

/** 初始化分词 vocab（候选池概念全集 + 预测概念名）；每次批量打分前调用一次 */
export function initTokenVocab(names: string[]): void {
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

/** 概念名匹配权重：精确=1.0；双向包含=0.6；分词词根重叠=0.6 */
export function matchWeight(c: string, p: string): number {
  if (!c || !p) return 0;
  if (c === p) return 1;
  if (c.includes(p) || p.includes(c)) return 0.6;
  const a = tokensOf(c), b = tokensOf(p);
  if (a.length && b.length && a.some(t => b.includes(t))) return 0.6;
  return 0;
}

// ── 概念分（0-10） ──────────────────────────────────────

interface ConceptParts { main: number; sub: number; theme: number }

function conceptScoreOf(
  s: RecommendStockInput,
  fcList: ForecastConceptLite[],
  m: Required<RecommendMultipliers>,
): { score: number; hits: string[]; reasons: string[]; parts: ConceptParts } {
  const concept = s.concept ?? "";
  const concepts = s.concepts ?? [];
  const parts: ConceptParts = { main: 0, sub: 0, theme: 0 };
  const hits: string[] = [];
  const reasons: string[] = [];
  // 主概念：按预测名次顺序取第一个命中
  for (let i = 0; i < fcList.length; i++) {
    const w = matchWeight(concept, fcList[i].name);
    if (w > 0) {
      const raw = (i < 5 ? 5 : 3.5) * w;
      parts.main = raw;
      const pts = raw * m.main;
      if (pts > 0) {
        hits.push(fcList[i].name);
        reasons.push(`主概念「${concept}」=预测第${i + 1}名${fcList[i].label}${w < 1 ? "模糊" : ""} +${pts.toFixed(1)}`);
      }
      break;
    }
  }
  // 次概念：每个概念取第一个命中的预测（原始分上限 +4）
  let sub = 0;
  const catHits = new Map<string, number>();
  for (const c of concepts) {
    if (c === concept) continue;
    for (let i = 0; i < fcList.length; i++) {
      const w = matchWeight(c, fcList[i].name);
      if (w > 0) {
        sub += (i < 5 ? 2 : 1.2) * w;
        if (m.sub > 0) hits.push(`${c.replace(/概念$/, "")}→${fcList[i].name}`);
        const cid = classifyConcept(fcList[i].name);
        catHits.set(cid, (catHits.get(cid) ?? 0) + 1);
        break;
      }
    }
  }
  parts.sub = Math.min(sub, 4);
  const subPts = parts.sub * m.sub;
  if (subPts > 0) reasons.push(`次概念命中预测榜 +${subPts.toFixed(1)}（上限${(4 * m.sub).toFixed(1)}）`);
  // 同主题聚集加分（Task 53：主题聚集度与成分股表现正相关）
  const maxMass = Math.max(0, ...catHits.values());
  if (maxMass >= 2) {
    parts.theme = 1;
    const topCat = [...catHits.entries()].find(([, n]) => n === maxMass)![0];
    const themePts = 1 * m.theme;
    if (themePts > 0) reasons.push(`${getConceptCategory(topCat).name}同主题${maxMass}个命中 +${themePts.toFixed(1)}`);
  }
  const score = parts.main * m.main + parts.sub * m.sub + parts.theme * m.theme;
  return { score, hits, reasons, parts };
}

// ── 形态分（0-11） ──────────────────────────────────────

const mean = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);

interface PatternParts { pullback: number; stab: number; volume: number; recency: number; entry: number }

function patternScoreOf(
  s: RecommendStockInput,
  m: Required<RecommendMultipliers>,
): { score: number; reasons: string[]; parts: PatternParts } {
  const bars = s.klineSummary ?? [];
  const reasons: string[] = [];
  const parts: PatternParts = { pullback: 0, stab: 0, volume: 0, recency: 0, entry: 0 };
  if (bars.length < 4) return { score: 0, reasons: ["K线数据不足"], parts };
  // 事件 bar 定位：涨停语境按收盘涨幅 ≥9.8%；冲高回落语境（anchorDate）按事件日定位——
  // 主板炸板股事件日收盘常仅 +4~7%，无 ≥9.8% bar，否则量能因子整段静默失效。
  const anchorBar = s.anchorDate ? bars.find(b => b.date === s.anchorDate) : null;
  const limitBar = bars.find(b => b.changePct >= 9.8) ?? anchorBar ?? null;
  // A 回撤位置：距涨停价 10~28% 为健康回踩区
  const pb = s.pullbackPct;
  if (pb >= 10 && pb <= 28) { parts.pullback = 2.5; reasons.push(`回撤${pb.toFixed(0)}%健康区 +${(2.5 * m.pullback).toFixed(1)}`); }
  else if (pb > 28 && pb <= 35) { parts.pullback = 1.5; reasons.push(`回撤${pb.toFixed(0)}%偏深 +${(1.5 * m.pullback).toFixed(1)}`); }
  else if (pb < 10) { parts.pullback = 1; reasons.push(`回撤仅${pb.toFixed(0)}%高位强势 +${(1 * m.pullback).toFixed(1)}`); }
  else { reasons.push(`回撤${pb.toFixed(0)}%破位区 +0`); }
  // B 止跌企稳：末日收涨 / 最近两日 low 抬高
  const last = bars[bars.length - 1], prev = bars[bars.length - 2];
  let stabRaw = 0;
  if (last.changePct > 0) stabRaw += 1.5;
  if (last.low > prev.low) stabRaw += 1;
  parts.stab = stabRaw;
  if (stabRaw > 0) {
    reasons.push(`企稳信号+${(stabRaw * m.stab).toFixed(1)}（${last.changePct > 0 ? "末日收涨" : ""}${last.changePct > 0 && last.low > prev.low ? "/" : ""}${last.low > prev.low ? "低点抬高" : ""}）`);
  } else {
    reasons.push("未见止跌信号 +0");
  }
  // C 量能：缩量回踩 + 放量回升（经典买点结构）
  if (limitBar) {
    const pbAvgVol = mean(bars.slice(bars.indexOf(limitBar) + 1).map(b => b.volume));
    const recent5Vol = mean(bars.slice(-6, -1).map(b => b.volume));
    const todayVsAvg = recent5Vol > 0 ? last.volume / recent5Vol : 0;
    const shrink = pbAvgVol > 0 && pbAvgVol < limitBar.volume * 0.6;
    if (todayVsAvg >= 1.2 && shrink) { parts.volume = 2.5; reasons.push(`缩量回踩+放量回升（今日量=${todayVsAvg.toFixed(1)}×5日均量）+${(2.5 * m.volume).toFixed(1)}`); }
    else if (todayVsAvg >= 1.2) { parts.volume = 1.2; reasons.push(`今日放量${todayVsAvg.toFixed(1)}×均量 +${(1.2 * m.volume).toFixed(1)}`); }
    else if (shrink) { parts.volume = 1; reasons.push(`回踩缩量但今日未放量 +${(1 * m.volume).toFixed(1)}`); }
    else if (todayVsAvg < 0.5) { parts.volume = 0.3; reasons.push(`明显缩量 +${(0.3 * m.volume).toFixed(1)}`); }
    else reasons.push("量能中性 +0");
  }
  // D 涨停时效
  const d = s.daysSinceLimitUp;
  if (d <= 8) { parts.recency = 2; reasons.push(`涨停后${d}日时效佳 +${(2 * m.recency).toFixed(1)}`); }
  else if (d <= 12) { parts.recency = 1.2; reasons.push(`涨停后${d}日 +${(1.2 * m.recency).toFixed(1)}`); }
  else { parts.recency = 0.5; reasons.push(`涨停后${d}日形态衰减 +${(0.5 * m.recency).toFixed(1)}`); }
  // E 当日涨幅：0~6% 为合理介入区
  const chg = s.currentChangePct;
  if (chg >= 0 && chg <= 6) { parts.entry = 1.5; reasons.push(`当日+${chg.toFixed(1)}%介入区 +${(1.5 * m.entry).toFixed(1)}`); }
  else if (chg > 6) { parts.entry = 0.8; reasons.push(`当日+${chg.toFixed(1)}%追高偏贵 +${(0.8 * m.entry).toFixed(1)}`); }
  else { parts.entry = 0.5; reasons.push(`当日${chg.toFixed(1)}% +${(0.5 * m.entry).toFixed(1)}`); }
  const score = parts.pullback * m.pullback + parts.stab * m.stab + parts.volume * m.volume
    + parts.recency * m.recency + parts.entry * m.entry;
  return { score, reasons, parts };
}

export function gradeOf(total: number): string {
  if (total >= 15) return "★★★★★";
  if (total >= 12) return "★★★★";
  if (total >= 9) return "★★★";
  return "★★";
}

// ── 批量打分 ───────────────────────────────────────────

export const RECOMMEND_MIN_TOTAL = 9;   // 总分底线（≥★★★）
export const RECOMMEND_TOP_N = 10;      // 候选池内总分排名上限

/** 批量打分 + 排名；内部自动初始化分词 vocab。
 *  tuning（Task 64）：因子乘数 + scale 重标定，默认缺省 = 现行手工分值（行为不变）。 */
export function scoreStocks(
  stocks: RecommendStockInput[],
  fcList: ForecastConceptLite[],
  tuning?: RecommendTuning,
): RecommendScored[] {
  const m: Required<RecommendMultipliers> = { ...DEFAULT_MULTIPLIERS, ...(tuning?.multipliers ?? {}) };
  const scale = tuning?.scale ?? 1;
  // scale 摊进各因子有效权重：Σ max_i × k_i × scale = RECOMMEND_FULL_SCORE（21 分刻度不变）
  const eff: Required<RecommendMultipliers> = { ...m };
  if (scale !== 1) {
    for (const k of Object.keys(eff) as RecommendFactorKey[]) eff[k] = m[k] * scale;
  }
  initTokenVocab([
    ...stocks.flatMap(s => s.concepts ?? []),
    ...fcList.map(f => f.name),
  ]);
  const scored = stocks.map(s => {
    const c = conceptScoreOf(s, fcList, eff);
    const p = patternScoreOf(s, eff);
    const breakdown: RecommendBreakdown = {
      main: c.parts.main, sub: c.parts.sub, theme: c.parts.theme,
      pullback: p.parts.pullback, stab: p.parts.stab, volume: p.parts.volume,
      recency: p.parts.recency, entry: p.parts.entry,
    };
    return {
      input: s,
      score: {
        rank: 0,
        total: Math.round((c.score + p.score) * 10) / 10,
        conceptScore: Math.round(c.score * 10) / 10,
        patternScore: Math.round(p.score * 10) / 10,
        grade: "",
        hits: c.hits,
        reasons: [...c.reasons, ...p.reasons],
        breakdown,
      } as RecommendScore,
    };
  }).sort((a, b) => b.score.total - a.score.total || b.score.conceptScore - a.score.conceptScore);
  scored.forEach((r, i) => {
    r.score.rank = i + 1;
    r.score.grade = gradeOf(r.score.total);
  });
  return scored;
}

/** 「荐」判定：候选池内 Top N 且总分达底线 */
export function isRecommended(score: RecommendScore): boolean {
  return score.rank <= RECOMMEND_TOP_N && score.total >= RECOMMEND_MIN_TOTAL;
}

/** 校准乘数下的满分（重标定前）——校准脚本据此计算 scale */
export function fullScoreOf(m: RecommendMultipliers): number {
  const eff = { ...DEFAULT_MULTIPLIERS, ...m };
  return (Object.keys(FULL_SCORE_PARTS) as RecommendFactorKey[])
    .reduce((acc, k) => acc + FULL_SCORE_PARTS[k] * eff[k], 0);
}

/** 校准参数 → scale（把满分拉回 21 分刻度；乘数全 1 时 = 1） */
export function scaleOf(m: RecommendMultipliers): number {
  return RECOMMEND_FULL_SCORE / fullScoreOf(m);
}
