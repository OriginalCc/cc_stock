import { NextRequest, NextResponse } from "next/server";
import fs from "node:fs";
import path from "node:path";
import {
  fetchTradeDates,
  fetchZTPool,
  fetchDailyKline,
  fetchRealtimeQuotes,
  getConceptBoardCodes,
  getIndustryBoardCodes,
  resolveStockConcepts,
  type KLineDay,
  type PoolCandidate,
} from "@/lib/pullback-pipeline";
import { loadForecastSnapshot, snapshotFresh, type ForecastSnapshot } from "@/lib/concept-forecast";
import {
  scoreStocks,
  isRecommended,
  RECOMMEND_FACTOR_LABELS,
  type RecommendScore,
  type RecommendMultipliers,
} from "@/lib/stock-recommend-score";

export const dynamic = "force-dynamic";

// ── Server-side Cache ───────────────────────────────────
// Per-entry TTL: full results live 10 min; empty/failed results only 60 s so a
// transient data-source outage never sticks as "no data" for 10 minutes.
const cache = new Map<string, { data: PullbackResult; timestamp: number; ttl: number }>();
const CACHE_TTL_FULL = 10 * 60 * 1000;
const CACHE_TTL_EMPTY = 60 * 1000;

function getTodayKey(): string {
  const now = new Date();
  const china = new Date(now.toLocaleString("en-US", { timeZone: "Asia/Shanghai" }));
  return `${china.getFullYear()}-${String(china.getMonth() + 1).padStart(2, "0")}-${String(china.getDate()).padStart(2, "0")}`;
}

// ── Types ──────────────────────────────────────────────

interface PullbackResult {
  success: boolean;
  date: string;
  stocks: PullbackStock[];
  summary: {
    totalScanned: number;
    totalPullback: number;
    // Task 65：池子健康度（回答「为什么候选池变小」——把过滤统计与市场阶段透明化）
    poolWindow?: string;        // 涨停池统计窗口说明（如「2026-11-17~11-30」）
    poolDayCounts?: { date: string; count: number }[]; // 逐日涨停家数（识别涨停潮）
    notPulledBack?: number;     // 仍在涨停收盘价上方未回落（强势股，无回踩买点）
    insufficientApproach?: number; // 已回落但回吐 <30% 起涨涨幅（回踩不足）
    klineFailed?: number;       // K线拉取失败数（数据源降级可见化）
  };
  timestamp: string;
  cached?: boolean;
  error?: string;
  recommendMeta?: {        // 「荐」标记依据（预测热点快照，Task 61）
    from: string;          // 快照生成日（=数据窗口末交易日）
    dataWindow: string;    // 快照数据窗口说明
    topConcepts: string[]; // 预测热点 Top10 名称
    recommendedCount: number;
    strategy?: RecommendStrategyMeta; // 最大赢面回测（Task 62，strategy-optimizer.ts 产出）
    calibration?: RecommendCalibrationMeta; // 打分模型校准（Task 64，score-calibrate.ts 产出）
  };
}

/** 打分模型校准元数据（scripts/score-calibrate.ts 网格寻优落盘，Task 64） */
export interface RecommendCalibrationMeta {
  generatedOn: string;   // 校准运行日
  asOf: string;          // 收益衡量终点
  adopted: boolean;      // 是否采用校准权重（三条判据全过才 true）
  changedFactors: { factor: string; label: string; to: number }[]; // 被调权重因子
  defaultRhoDip: number | null;  // 默认权重回踩语境 Spearman
  bestRhoDip: number | null;     // 校准后回踩语境 Spearman
  defaultListAvgDipRet: number;  // 默认荐名单回踩均涨
  bestListAvgDipRet: number;     // 校准后荐名单回踩均涨
  dipRows: number;       // 回踩语境样本数
  ablation: {            // 子项消融摘要（前端动态渲染发现）
    factor: string; label: string;
    rhoDip: number | null;       // 回踩语境 Spearman
    avgRetNonzero: number;       // 有信号组均涨
    avgRetZero: number;          // 无信号组均涨
    nNonzero: number; nZero: number;
  }[];
  note: string;
}

/** 最大赢面策略元数据（scripts/strategy-optimizer.ts 网格优选落盘，Task 62） */
export interface RecommendStrategyMeta {
  entry: string;           // 入场方式 key（dip20/shrink/...，前端据此给出逐股买点提示）
  entryLabel: string;      // 入场方式文案
  filterLabel: string;     // 过滤条件文案
  generatedOn: string;     // 回测生成日
  asOf: string;            // 收益衡量终点（最新K线日期，K线口径滞后实时一天）
  stats: {
    n: number;
    winRate: number;       // 0-1
    avgReturn: number;     // %
    medianReturn: number;  // %
  };
  note: string;
}

/** 读最大赢面策略落盘（.cache 运行时优先，data/ 入库兜底——容器重启后仍可用）；
 *  generatedOn 距今 > 7 天视为过期（回测口径随池轮动，陈旧参数不再展示） */
function loadStrategyBest(): RecommendStrategyMeta | null {
  for (const p of [
    path.join(process.cwd(), ".cache", "strategy-best.json"),
    path.join(process.cwd(), "data", "strategy-best.json"),
  ]) {
    try {
      if (!fs.existsSync(p)) continue;
      const j = JSON.parse(fs.readFileSync(p, "utf8")) as {
        generatedOn?: string; asOf?: string; note?: string;
        chosen?: { entry: string; entryLabel: string; filterLabel: string; n: number; winRate: number; avgReturn: number; medianReturn: number };
      };
      if (!j?.chosen || typeof j.chosen.winRate !== "number" || !j.generatedOn) continue;
      const gen = new Date(`${j.generatedOn}T12:00:00+08:00`).getTime();
      if (!Number.isFinite(gen) || (Date.now() - gen) / 86_400_000 > 7) continue;
      return {
        entry: j.chosen.entry,
        entryLabel: j.chosen.entryLabel,
        filterLabel: j.chosen.filterLabel,
        generatedOn: j.generatedOn,
        asOf: j.asOf ?? "",
        stats: {
          n: j.chosen.n ?? 0,
          winRate: j.chosen.winRate,
          avgReturn: j.chosen.avgReturn,
          medianReturn: j.chosen.medianReturn,
        },
        note: j.note ?? "",
      };
    } catch {
      // 单文件损坏不影响另一个路径的尝试
    }
  }
  return null;
}

/** 读打分模型校准落盘（.cache 优先 / data 兑底，Task 64）；
 *  仅返回 adopted=true 且 7 天内的校准——否则返回 null（用默认手工权重）。
 *  校准脚本未跑/未通过判据时不影响打分主流程。 */
function loadScoreCalibration(): {
  tuning: { multipliers: RecommendMultipliers; scale: number };
  meta: RecommendCalibrationMeta;
} | null {
  for (const p of [
    path.join(process.cwd(), ".cache", "score-calibration.json"),
    path.join(process.cwd(), "data", "score-calibration.json"),
  ]) {
    try {
      if (!fs.existsSync(p)) continue;
      const j = JSON.parse(fs.readFileSync(p, "utf8")) as {
        generatedOn?: string; asOf?: string; adopted?: boolean; note?: string; dipRows?: number;
        ablation?: { factor: string; rhoDip: number | null }[];
        default?: { rhoDip: number | null; listAvgDipRet: number };
        best?: {
          multipliers?: RecommendMultipliers; scale?: number;
          rhoDip: number | null; listAvgDipRet: number;
          changed?: { factor: string; from: number; to: number }[];
        };
      };
      if (!j?.adopted || !j.best?.multipliers || !j.generatedOn) continue;
      const gen = new Date(`${j.generatedOn}T12:00:00+08:00`).getTime();
      if (!Number.isFinite(gen) || (Date.now() - gen) / 86_400_000 > 7) continue;
      const scale = typeof j.best.scale === "number" && j.best.scale > 0 ? j.best.scale : 1;
      return {
        tuning: { multipliers: j.best.multipliers, scale },
        meta: {
          generatedOn: j.generatedOn,
          asOf: j.asOf ?? "",
          adopted: true,
          changedFactors: (j.best.changed ?? []).map(c => ({
            factor: c.factor,
            label: RECOMMEND_FACTOR_LABELS[c.factor as keyof typeof RECOMMEND_FACTOR_LABELS] ?? c.factor,
            to: c.to,
          })),
          defaultRhoDip: j.default?.rhoDip ?? null,
          bestRhoDip: j.best.rhoDip ?? null,
          defaultListAvgDipRet: j.default?.listAvgDipRet ?? NaN,
          bestListAvgDipRet: j.best.listAvgDipRet ?? NaN,
          dipRows: j.dipRows ?? 0,
          ablation: (j.ablation ?? []).map(a => ({
            factor: a.factor,
            label: RECOMMEND_FACTOR_LABELS[a.factor as keyof typeof RECOMMEND_FACTOR_LABELS] ?? a.factor,
            rhoDip: a.rhoDip,
            avgRetNonzero: a.avgRetNonzero,
            avgRetZero: a.avgRetZero,
            nNonzero: a.nNonzero,
            nZero: a.nZero,
          })),
          note: j.note ?? "",
        },
      };
    } catch {
      // 单文件损坏不影响另一个路径的尝试
    }
  }
  return null;
}

interface PullbackStock {
  symbol: string;
  name: string;
  // 涨停日信息
  limitUpDate: string;      // 涨停日期
  limitUpClose: number;     // 涨停日收盘价
  preLimitUpClose: number;  // 涨停前一交易日收盘价（起涨点）
  limitUpPct: number;       // 涨停日涨幅
  // 当前信息
  currentPrice: number;     // 当前价
  currentChangePct: number; // 当前涨跌幅
  // 回踩分析
  pullbackPct: number;      // 从涨停价回落的幅度(%)
  approachPct: number;      // 接近起涨点的程度(0%=还在涨停价, 100%=完全回到起涨点)
  daysSinceLimitUp: number; // 距涨停日过去几个交易日
  maxPullbackPct: number;   // 涨停后最大回撤幅度(%)
  maxPullbackDate: string;  // 最大回撤日期
  // K线摘要
  klineSummary: KLineDay[];
  // 基本面
  turnover: number;         // 换手率
  marketCap: number;        // 总市值(亿)
  volumeRatio: number;      // 量比
  // 板块（行情富化阶段填充，数据源不可用时缺省 → 前端显示 --）
  sector?: string;          // 所属行业板块（东财 f100）
  concept?: string;         // 最贴切概念（slist 概念族，动量最强，= concepts[0]）
  concepts?: string[];      // 最贴切概念前 3（按今日板块涨幅降序，风格标签已剔除）
  preTrend?: number;        // 涨停前均线结构：2=MA5>MA10>MA20 多头 1=MA10>MA20 0=其他（Task 40）
  // 个股上涨概率打分（Task 61「荐」标记）：概念命中预测热点 × 回踩形态双因子
  recommendScore?: RecommendScore;
  recommended?: boolean;   // 候选池内 Top10 且总分≥9 → 「荐」
}

// ── Main handler ──────────────────────────────────────
export async function GET(request: NextRequest) {
  const forceRefresh = request.nextUrl.searchParams.get("refresh") === "1";
  const cacheKey = `pullback-${getTodayKey()}`;
  const cached = cache.get(cacheKey);
  if (!forceRefresh && cached && Date.now() - cached.timestamp < cached.ttl) {
    return NextResponse.json({ ...cached.data, cached: true });
  }
  // If forceRefresh, invalidate the stale cache entry so a fresh result gets stored
  if (forceRefresh) {
    cache.delete(cacheKey);
  }

  const storeAndReturn = (data: PullbackResult, ttlOverride?: number) => {
    cache.set(cacheKey, {
      data,
      timestamp: Date.now(),
      ttl: ttlOverride ?? (data.success && data.stocks.length > 0 ? CACHE_TTL_FULL : CACHE_TTL_EMPTY),
    });
    return NextResponse.json(data);
  };

  const failResult = (error: string): PullbackResult => ({
    success: false,
    date: getTodayKey(),
    stocks: [],
    summary: { totalScanned: 0, totalPullback: 0 },
    timestamp: new Date().toISOString(),
    error,
  });

  try {
    // Step 1: trading calendar (last 11 trading days from Sina index kline)
    const tradeDates = await fetchTradeDates();
    if (tradeDates.length < 2) {
      return storeAndReturn(failResult("交易日历获取失败（新浪接口不可用），请稍后刷新重试"));
    }

    // Step 2: 涨停股池 per day, most recent first, excluding today.
    // A stock whose most-recent seal was TODAY can never satisfy
    // daysSinceLimitUp >= 1, so its pool is not queried.
    // Task 65 fix: 按真实今日过滤（日历最新 bar 盘中时是昨日——旧的 slice(0,-1)
    // 会把昨日池整池误杀：如 2026-12-01 盘中日历只到 11-30，221 只 11-30 涨停股
    // 全部漏掉，而它们今天正是第 1 个回踩交易日）。
    const todayCN = getTodayKey();
    const poolDates = tradeDates.filter(d => d !== todayCN).slice(-10);
    const candidates = new Map<string, PoolCandidate>(); // insertion order: most recent seal first
    const POOL_CONCURRENCY = 3;
    let poolDaysOk = 0;
    const poolDayCounts: { date: string; count: number }[] = []; // Task 65：逐日涨停家数

    for (let i = 0; i < poolDates.length; i += POOL_CONCURRENCY) {
      const batch = poolDates.slice(i, i + POOL_CONCURRENCY).reverse();
      const results = await Promise.allSettled(batch.map(d => fetchZTPool(d.replaceAll("-", ""))));
      for (let j = 0; j < batch.length; j++) {
        const r = results[j];
        if (r.status !== "fulfilled") continue;
        poolDaysOk++;
        poolDayCounts.push({ date: batch[j], count: r.value.length });
        for (const c of r.value) {
          if (!candidates.has(c.code)) candidates.set(c.code, { ...c, poolDate: batch[j] });
        }
      }
    }

    if (poolDaysOk === 0) {
      return storeAndReturn(failResult("涨停股池数据源暂时不可用（东财接口拦截），请稍后刷新重试"));
    }

    // Step 3: per-candidate K-line analysis (Sina primary, EM fallback).
    // K-line fetch failures are tracked so a total outage is reported as an
    // error instead of silently returning "0 results".
    const candList = Array.from(candidates.values());
    const pullbackStocks: PullbackStock[] = [];
    let klineOk = 0;
    let klineFailed = 0;
    // Task 65：过滤原因计数（池子健康度）
    let cntNotPulledBack = 0;    // 仍在涨停收盘价上方（强势未回落）
    let cntInsufficient = 0;     // 已回落但回踩 <30% 起涨涨幅
    const BATCH_SIZE = 30;
    const TOTAL_BUDGET_MS = 45_000;
    const startTime = Date.now();

    for (let i = 0; i < candList.length; i += BATCH_SIZE) {
      if (Date.now() - startTime > TOTAL_BUDGET_MS) break;
      const batch = candList.slice(i, i + BATCH_SIZE);
      // Task 40: 40 个交易日（原 15）——涨停日往前需 ≥20 根 K 线计算 MA5/MA10/MA20 趋势结构
      const klineResults = await Promise.allSettled(
        batch.map(s => fetchDailyKline(s.code, 40))
      );

      for (let j = 0; j < batch.length; j++) {
        const stock = batch[j];
        const klineResult = klineResults[j];

        if (klineResult.status !== "fulfilled" || klineResult.value.length < 5) {
          klineFailed++;
          continue;
        }
        const kline = klineResult.value;
        klineOk++;

        // Locate the sealed limit-up day (by date) in the kline
        const targetIdx = kline.findIndex(d => d.date === stock.poolDate);
        if (targetIdx < 1) continue;

        // Sanity-check the limit-up itself from closes (board-aware threshold)
        const prevClose = kline[targetIdx - 1].close;
        const limitUpDay = kline[targetIdx];
        const pct = prevClose > 0 ? ((limitUpDay.close - prevClose) / prevClose) * 100 : 0;
        const code = stock.code;
        let threshold = 9.5; // main board: 10%, with tolerance
        if (code.startsWith("688") || code.startsWith("30")) threshold = 19.5; // STAR/ChiNext: 20%
        if (pct < threshold) continue;

        const limitUpClose = limitUpDay.close;
        const preLimitUpClose = prevClose;

        // Penny-stock exclusion (same spirit as the old f18 pre-filter)
        if (preLimitUpClose < 2) continue;

        // Current price (latest K-line day)
        const latestDay = kline[kline.length - 1];
        const currentPrice = latestDay.close;

        // Must have declined from limit-up close
        if (currentPrice >= limitUpClose) { cntNotPulledBack++; continue; }

        // Calculate pullback metrics
        const pullbackPct = ((limitUpClose - currentPrice) / limitUpClose) * 100;
        const totalRise = limitUpClose - preLimitUpClose;
        const currentDrop = limitUpClose - currentPrice;
        const approachPct = totalRise > 0 ? Math.min((currentDrop / totalRise) * 100, 100) : 0;

        // Only include stocks that have pulled back at least 30% toward pre-limit-up price
        if (approachPct < 30) { cntInsufficient++; continue; }

        // Calculate days since limit-up
        const daysSinceLimitUp = kline.length - 1 - targetIdx;
        if (daysSinceLimitUp < 1) continue;

        // Calculate max pullback since limit-up
        let maxPullbackPct = 0;
        let maxPullbackDate = "";
        for (let k = targetIdx + 1; k < kline.length; k++) {
          const pb = ((limitUpClose - kline[k].close) / limitUpClose) * 100;
          if (pb > maxPullbackPct) {
            maxPullbackPct = pb;
            maxPullbackDate = kline[k].date;
          }
        }

        // Build K-line summary (from 2 days before limit-up to now)
        const summaryStart = Math.max(0, targetIdx - 2);
        const klineSummary = kline.slice(summaryStart).map(d => ({
          date: d.date,
          open: d.open,
          close: d.close,
          high: d.high,
          low: d.low,
          volume: d.volume,
          changePct: d.changePct,
        }));

        // Task 40: 涨停前均线结构（趋势首板回踩可靠性 > 超跌反抽）
        // 用涨停日之前的完整 K 线算 MA5/MA10/MA20：多头排列=2，MA10>MA20=1，其他=0
        const before = kline.slice(0, targetIdx).map(d => d.close);
        let preTrend: number | undefined;
        if (before.length >= 20) {
          const ma = (n: number) => before.slice(-n).reduce((a, b) => a + b, 0) / n;
          const ma5 = ma(5), ma10 = ma(10), ma20 = ma(20);
          preTrend = ma5 > ma10 && ma10 > ma20 ? 2 : ma10 > ma20 ? 1 : 0;
        }

        pullbackStocks.push({
          symbol: stock.code,
          name: stock.name,
          limitUpDate: limitUpDay.date,
          limitUpClose,
          preLimitUpClose,
          limitUpPct: pct,
          currentPrice,
          currentChangePct: latestDay.changePct,
          pullbackPct,
          approachPct,
          daysSinceLimitUp,
          maxPullbackPct,
          maxPullbackDate,
          klineSummary,
          preTrend,
          turnover: 0,
          marketCap: 0,
          volumeRatio: 0,
        });
      }
    }

    // All K-lines failed while candidates existed → data-source outage, not "no results"
    if (klineOk === 0 && klineFailed > 0) {
      return storeAndReturn(failResult("K线数据源暂时不可用（新浪+东财均失败），请稍后刷新重试"));
    }

    // Step 4: Fetch real-time quotes for enriched data
    // 行情富化失败会导致 板块/换手率/市值/量比 全空，因此：
    // 1) 部分批次被限流失败 → 定向补抓缺失者（最多 2 轮）；
    // 2) 富化率 < 70% 视为降级结果，只短缓存（60s），下次请求自动重算。
    let quotesEnriched = 0;
    if (pullbackStocks.length > 0) {
      const allSymbols = pullbackStocks.map(s => s.symbol);
      let quotes = await fetchRealtimeQuotes(allSymbols);
      // 定向补抓：仅对未拿到行情的股票重试（整批被限流的典型场景是首批失败）
      for (let pass = 0; pass < 2; pass++) {
        const missingSymbols = pullbackStocks
          .filter(s => !quotes.has(s.symbol))
          .map(s => s.symbol);
        if (missingSymbols.length === 0) break;
        await new Promise(r => setTimeout(r, 1200));
        const patch = await fetchRealtimeQuotes(missingSymbols);
        if (patch.size === 0) break; // 补抓也无数据，避免无谓等待
        for (const [k, v] of patch) quotes.set(k, v);
      }
      for (const stock of pullbackStocks) {
        const q = quotes.get(stock.symbol);
        if (q) {
          quotesEnriched++;
          stock.currentPrice = q.price || stock.currentPrice;
          stock.currentChangePct = q.changePct || stock.currentChangePct;
          stock.turnover = q.turnover;
          stock.marketCap = q.marketCap;
          stock.volumeRatio = q.volumeRatio;
          stock.sector = q.sector || stock.sector || "";
          // Recalculate with real-time price
          const totalRise = stock.limitUpClose - stock.preLimitUpClose;
          const currentDrop = stock.limitUpClose - stock.currentPrice;
          stock.approachPct = totalRise > 0 ? Math.min((currentDrop / totalRise) * 100, 100) : 0;
          stock.pullbackPct = ((stock.limitUpClose - stock.currentPrice) / stock.limitUpClose) * 100;
        }
      }
    }

    // Step 4.5: 概念板块（slist 单股接口 × 批量 25；风格/资金标签过滤后取今日动量最强概念）
    // 独立降级：概念获取失败只影响「概念」列显示 --，不影响选股主流程；
    // 概念全集（t:3）抓取失败时传 null，走名称启发式降级模式，概念列仍尽量有值
    try {
      const [conceptCodes, industryCodes] = await Promise.all([
        getConceptBoardCodes(),   // t:3 全集（限流/失败时为空集）
        getIndustryBoardCodes(),  // t:2 行业全集（体小抗限流，降级模式排除行业用）
      ]);
      const useConcepts = conceptCodes.size > 0 ? conceptCodes : null;
      const useIndustries = industryCodes.size > 0 ? industryCodes : null;
      // slist 是单股接口：低并发+批间隔，避免触发 EM 突发限流；概念结果模块级缓存 30 分钟
      const CONCEPT_CONCURRENCY = 12;
      const CONCEPT_BUDGET_MS = 30_000;
      const CONCEPT_BATCH_DELAY_MS = 150;
      const conceptT0 = Date.now();
      for (let i = 0; i < pullbackStocks.length; i += CONCEPT_CONCURRENCY) {
        if (Date.now() - conceptT0 > CONCEPT_BUDGET_MS) break;
        const batch = pullbackStocks.slice(i, i + CONCEPT_CONCURRENCY);
        const results = await Promise.allSettled(
          batch.map(s => resolveStockConcepts(s.symbol, useConcepts, s.sector, useIndustries))
        );
        for (let j = 0; j < batch.length; j++) {
          const r = results[j];
          if (r.status === "fulfilled" && r.value.length > 0) {
            batch[j].concepts = r.value;
            batch[j].concept = r.value[0];
          }
        }
        if (i + CONCEPT_CONCURRENCY < pullbackStocks.length) {
          await new Promise(r2 => setTimeout(r2, CONCEPT_BATCH_DELAY_MS));
        }
      }
    } catch {
      // 概念板块获取失败 → 概念列显示 --，其余字段不受影响
    }

    // Step 5: Sort by approachPct descending (most pullback first)
    pullbackStocks.sort((a, b) => b.approachPct - a.approachPct);

    // Step 5.5: 个股上涨概率打分（Task 61「荐」标记）
    // 数据源：预测热点快照（hot-concepts API 成功路径/脚本自动维护，限流降级日回退）；
    // 时效：generatedOn 距今 > 7 天视为过期（轮动市隔周热点可能完全换血）；
    // 失败/无快照只影响「荐」标记，不影响选股主流程。
    let recommendMeta: PullbackResult["recommendMeta"];
    try {
      const snap = loadForecastSnapshot();
      if (snap && snapshotFresh(snap)) {
        // Task 64：打分模型校准（score-calibrate.ts 网格寻优 adopted 且 7 天内 → 应用校准权重，
        // 否则用默认手工权重）；scale 已把满分重标定回 21 刻度，9 分底线/★评级不变。
        const cal = loadScoreCalibration();
        const scored = scoreStocks(
          pullbackStocks,
          snap.topConcepts,
          cal ? { multipliers: cal.tuning.multipliers, scale: cal.tuning.scale } : undefined,
        );
        let recCount = 0;
        for (const r of scored) {
          const target = r.input as PullbackStock;
          const rec = isRecommended(r.score);
          if (rec) recCount++;
          target.recommendScore = r.score;
          target.recommended = rec;
        }
        recommendMeta = {
          from: snap.generatedOn,
          dataWindow: snap.dataWindow,
          topConcepts: snap.topConcepts.map(c => c.name),
          recommendedCount: recCount,
        };
        // Task 62：最大赢面回测元数据（脚本落盘，.cache 优先 / data 兜底，7 天时效）
        const sb = loadStrategyBest();
        if (sb) recommendMeta.strategy = sb;
        // Task 64：打分校准元数据（adopted 时注入，前端说明区动态展示）
        if (cal) recommendMeta.calibration = cal.meta;
      }
    } catch (e) {
      console.error("recommend scoring failed:", e);
    }

    const result: PullbackResult = {
      success: true,
      date: getTodayKey(),
      stocks: pullbackStocks,
      summary: {
        totalScanned: candList.length,
        totalPullback: pullbackStocks.length,
        // Task 65：池子健康度——把「为什么候选池变小」透明化（过滤统计 + 逐日涨停家数）
        poolWindow: poolDates.length ? `${poolDates[0]}~${poolDates[poolDates.length - 1]}` : "",
        poolDayCounts: poolDayCounts.sort((a, b) => a.date.localeCompare(b.date)),
        notPulledBack: cntNotPulledBack,
        insufficientApproach: cntInsufficient,
        klineFailed,
      },
      timestamp: new Date().toISOString(),
      recommendMeta,
    };

    // 行情富化率 < 70%（含完全失败）→ 只短缓存 60s，
    // 避免部分降级数据（板块/换手/市值/量比缺失）在完整 TTL（10 分钟）内持续占据"最新结果"。
    const degraded = quotesEnriched < pullbackStocks.length * 0.7;
    return storeAndReturn(result, degraded ? CACHE_TTL_EMPTY : undefined);
  } catch (error: any) {
    console.error("Limit-up pullback analysis error:", error);
    return storeAndReturn(failResult(error?.message || "涨停回踩分析失败"));
  }
}
