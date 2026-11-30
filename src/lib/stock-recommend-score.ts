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
}

export interface RecommendScored {
  input: RecommendStockInput;
  score: RecommendScore;
}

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

function conceptScoreOf(s: RecommendStockInput, fcList: ForecastConceptLite[]): { score: number; hits: string[]; reasons: string[] } {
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
  if (maxMass >= 2) {
    sc += 1;
    const topCat = [...catHits.entries()].find(([, n]) => n === maxMass)![0];
    reasons.push(`${getConceptCategory(topCat).name}同主题${maxMass}个命中 +1`);
  }
  return { score: sc, hits, reasons };
}

// ── 形态分（0-11） ──────────────────────────────────────

const mean = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);

function patternScoreOf(s: RecommendStockInput): { score: number; reasons: string[] } {
  const bars = s.klineSummary ?? [];
  const reasons: string[] = [];
  if (bars.length < 4) return { score: 0, reasons: ["K线数据不足"] };
  const limitBar = bars.find(b => b.changePct >= 9.8) ?? null;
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
  if (last.changePct > 0) stab += 1.5;
  if (last.low > prev.low) stab += 1;
  if (stab > 0) {
    sc += stab;
    reasons.push(`企稳信号+${stab.toFixed(1)}（${last.changePct > 0 ? "末日收涨" : ""}${last.changePct > 0 && last.low > prev.low ? "/" : ""}${last.low > prev.low ? "低点抬高" : ""}）`);
  } else {
    reasons.push("未见止跌信号 +0");
  }
  // C 量能：缩量回踩 + 放量回升（经典买点结构）
  if (limitBar) {
    const pbAvgVol = mean(bars.slice(bars.indexOf(limitBar) + 1).map(b => b.volume));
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

export function gradeOf(total: number): string {
  if (total >= 15) return "★★★★★";
  if (total >= 12) return "★★★★";
  if (total >= 9) return "★★★";
  return "★★";
}

// ── 批量打分 ───────────────────────────────────────────

export const RECOMMEND_MIN_TOTAL = 9;   // 总分底线（≥★★★）
export const RECOMMEND_TOP_N = 10;      // 候选池内总分排名上限

/** 批量打分 + 排名；内部自动初始化分词 vocab */
export function scoreStocks(stocks: RecommendStockInput[], fcList: ForecastConceptLite[]): RecommendScored[] {
  initTokenVocab([
    ...stocks.flatMap(s => s.concepts ?? []),
    ...fcList.map(f => f.name),
  ]);
  const scored = stocks.map(s => {
    const c = conceptScoreOf(s, fcList);
    const p = patternScoreOf(s);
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
