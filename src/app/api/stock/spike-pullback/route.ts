/**
 * 冲高回落选股 API（Task 67 二期落地）
 *
 * 池定义：近 10 个交易日内「盘中最高涨幅 ≥8% 后回落」且事件日收盘未封板的股票。
 * 与涨停回踩池（/api/stock/limit-up-pullback，封板→回踩）互补，族群拆分：
 *   - 炸板/触板回落（盘中触及涨停价但未封住）：一期 scripts/zhaban-validate.ts 已验证
 *     胜率/收益与涨停回落池相当，且深回踩样本是涨停池给不了的（Task 65 池子缩水互补）
 *   - 纯冲高（主板 8%~板下 / 创科 8%~19% 未触板）：强势池(QSPool) 候选 + K 线核验
 *
 * 池源（候选生成器，真正的「≥8% 冲高 + 未封板 + 已回落」由 K 线逐股核验）：
 *   - getTopicZBPool 炸板池（触板未封住）
 *   - getTopicQSPool 强势池（未封板强势股，2026-11-30 实测 266 只/日，其中 103 只
 *     纯强势；⚠ sort 必须 zdp:desc，fbt:asc 返回空池——见 pullback-pipeline.ts 注释）
 *
 * 口径（与一期验证脚本 scripts/zhaban-validate.ts 完全一致）：
 *   - 事件锚 = 事件日盘中最高价（回踩幅度/回踩进度均相对锚计算）
 *   - 冲高核验 = (high/前收 - 1) ≥ 8%（全板块统一 8%，用户口径；非主板差异化阈值）
 *   - 封板排除 = 事件日收盘 ≥ 精确涨停价（round2(前收×1.1/1.2)）→ 属涨停回踩池，本池剔除
 *   - 回落门槛 = 回踩进度 approachPct ≥ 30%（回吐 ≥30% 起冲涨幅，与涨停回踩池一致）
 *   - 收益/价格口径 = K 线最新收盘（盘中含形成中 bar = 实时价，与涨停回踩 route 相同）
 *   - 事件时效 = 事件日以来 ≥1 个交易日（T-1 口径，与涨停回踩 route 一致）
 *
 * 打分：scoreStocks 复用（概念分 + 形态分），anchorDate 指向事件日让量能因子在
 * 「事件日收盘 <9.8%」的炸板/冲高样本上正常生效（见 stock-recommend-score.ts）。
 * 注意：Task 64 校准权重基于涨停池样本拟合，冲高回落池属新族群，校准迁移是近似——
 * 后续可用 score-calibrate 对本池复跑（worklog Task 67 已记）。
 */
import { NextRequest, NextResponse } from "next/server";
import {
  fetchTradeDates,
  fetchZBPool,
  fetchQSPool,
  fetchDailyKline,
  fetchRealtimeQuotes,
  getConceptBoardCodes,
  getIndustryBoardCodes,
  resolveStockAllConcepts,
  type KLineDay,
} from "@/lib/pullback-pipeline";
import { loadForecastSnapshot, snapshotFresh } from "@/lib/concept-forecast";
import { scoreStocks, isRecommended, type RecommendScore } from "@/lib/stock-recommend-score";
import {
  loadStrategyBest,
  loadScoreCalibration,
  type RecommendStrategyMeta,
  type RecommendCalibrationMeta,
} from "@/lib/recommend-meta";

export const dynamic = "force-dynamic";

// ── Server-side Cache（与涨停回踩 route 同策略）──────────
const cache = new Map<string, { data: SpikeResult; timestamp: number; ttl: number }>();
const CACHE_TTL_FULL = 10 * 60 * 1000;
const CACHE_TTL_EMPTY = 60 * 1000;

// Task 69: 历史高位双口径判定（与涨停回踩 route Task 68 同规则，双池统一口径）：
// K 线窗口 250 交易日（≈一年），满足其一即「处于历史高位区」（前端默认排除）：
//   ① 现价距窗口最高点回撤 ≤15%（贴近历史天价）；
//   ② 现价较窗口最低点涨幅 ≥60%（本轮翻倍级行情仍处高位）。
const KLINE_WINDOW = 250;
const HIGH_ZONE_THRESHOLD_PCT = 15;
const HIGH_ZONE_GAIN_FROM_LOW_PCT = 60;

function getTodayKey(): string {
  const now = new Date();
  const china = new Date(now.toLocaleString("en-US", { timeZone: "Asia/Shanghai" }));
  return `${china.getFullYear()}-${String(china.getMonth() + 1).padStart(2, "0")}-${String(china.getDate()).padStart(2, "0")}`;
}

// ── Types ──────────────────────────────────────────────

interface SpikeStock {
  symbol: string;
  name: string;
  // 事件锚信息（锚 = 事件日盘中最高价；字段名沿用涨停回踩口径，便于打分引擎与前端组件复用）
  limitUpDate: string;      // 事件日（冲高回落发生日）= 打分 anchorDate
  limitUpClose: number;     // 锚价 = 事件日盘中最高价（前端按「冲高点」展示）
  preLimitUpClose: number;  // 事件日前收盘（冲高起点）
  limitUpPct: number;       // 冲高幅度%（盘中最高/前收 - 1）
  // 当前信息
  currentPrice: number;
  currentChangePct: number;
  // 回落分析（相对锚）
  pullbackPct: number;      // 从冲高点回落幅度(%)
  approachPct: number;      // 回踩进度：回吐掉起冲涨幅的比例(0~100%，≥30 才入池)
  daysSinceLimitUp: number; // 距事件日交易日数（沿用字段名，前端按「距冲高」展示）
  maxPullbackPct: number;   // 事件后最大回落幅度(%)
  maxPullbackDate: string;
  // 冲高回落专属
  touchedBoard: boolean;    // true=炸板/触板回落（盘中触及涨停价未封住）；false=纯冲高未触板
  // K线摘要（事件日前 2 根起）
  klineSummary: KLineDay[];
  // 事件前均线结构（2=MA5>MA10>MA20 多头 1=MA10>MA20 0=其他，与涨停回踩同义）
  preTrend?: number;
  // Task 69: 历史高位双口径判定（近一年窗口，与涨停回踩 route 同规则）
  yearHigh?: number;              // 近一年最高价（K 线窗口内最高价）
  yearLow?: number;               // 近一年最低价（本轮起涨前低点）
  distFromYearHighPct?: number;   // 现价距近一年最高点回撤幅度(%)，越小越接近高位
  gainFromYearLowPct?: number;    // 现价较近一年最低点涨幅(%)，越大行情越处高位
  atHighZone?: boolean;           // 处于历史高位区（距高点 ≤15% 或 较低点 ≥60%）
  // 基本面（行情富化阶段填充）
  turnover: number;
  marketCap: number;
  volumeRatio: number;
  sector?: string;
  concept?: string;
  concepts?: string[];      // 最贴切概念前 6（展示/评分用，口径与涨停回踩一致）
  allConcepts?: string[];   // 全量概念族归属（热点概念筛选/池内命中统计用，避免 top6 截断漏归属）
  // 「荐」标记打分
  recommendScore?: RecommendScore;
  recommended?: boolean;
}

interface SpikeResult {
  success: boolean;
  date: string;
  stocks: SpikeStock[];
  summary: {
    totalScanned: number;       // 去重候选总数（ZB+QS 池源）
    totalPullback: number;      // 最终入池数
    poolWindow?: string;        // 池源统计窗口（如「2026-11-18~11-30」）
    poolDayCounts?: { date: string; zb: number; qs: number }[]; // 逐日炸板/强势家数
    notPulledBack?: number;     // 仍在冲高点上方未回落（无回落买点）
    sealedSkipped?: number;     // 最近事件已封板 → 属涨停回踩池，剔除
    noSpike?: number;           // K 线核验无 ≥8% 冲高（强势池口径宽于 8% 冲高）
    insufficientApproach?: number; // 已回落但回吐 <30% 起冲涨幅（回踩不足）
    klineFailed?: number;       // K线拉取失败数（数据源降级可见化）
    budgetTruncated?: boolean;  // K线分析预算用尽截断（候选未全部核验）
  };
  timestamp: string;
  cached?: boolean;
  error?: string;
  recommendMeta?: {
    from: string;
    dataWindow: string;
    topConcepts: string[];
    recommendedCount: number;
    strategy?: RecommendStrategyMeta;
    calibration?: RecommendCalibrationMeta;
  };
}

// ── helpers ────────────────────────────────────────────

/** 板块涨停因子：688/30 → 20% 板，其余 → 10% 板（与涨停回踩 route 同规则；北交所/B股不入池） */
function boardFactor(code: string): number {
  return code.startsWith("688") || code.startsWith("30") ? 1.2 : 1.1;
}

/** 精确涨停价（前收 × 板因子，四舍五入到分）；收盘 ≥ 涨停价-半分即视为封板 */
function limitPriceOf(preclose: number, code: string): number {
  return Math.round(preclose * boardFactor(code) * 100) / 100;
}

/** 盘中冲高幅度%（最高价/前收 - 1） */
function spikePctOf(high: number, preclose: number): number {
  return preclose > 0 ? (high / preclose - 1) * 100 : 0;
}

/** 触板判定（盘中最高进入涨停价邻域）：主板 ≥9.7% / 创科 ≥19.7%（涨停价四舍五入使
 *  触板幅度落在 ~9.8~10.1 / ~19.8~20.1 区间，9.7/19.7 为保守下界；9.7~9.8 的高价股
 *  差一档不到板的极端情形会被标成「触板」，仅影响来源标签不影响入选） */
function touchedBoardOf(spike: number, code: string): boolean {
  return spike >= (boardFactor(code) > 1.1 ? 19.7 : 9.7);
}

// ── Main handler ──────────────────────────────────────
export async function GET(request: NextRequest) {
  const forceRefresh = request.nextUrl.searchParams.get("refresh") === "1";
  const cacheKey = `spike-pullback-${getTodayKey()}`;
  const cached = cache.get(cacheKey);
  if (!forceRefresh && cached && Date.now() - cached.timestamp < cached.ttl) {
    return NextResponse.json({ ...cached.data, cached: true });
  }
  if (forceRefresh) {
    cache.delete(cacheKey);
  }

  const storeAndReturn = (data: SpikeResult, ttlOverride?: number) => {
    cache.set(cacheKey, {
      data,
      timestamp: Date.now(),
      ttl: ttlOverride ?? (data.success && data.stocks.length > 0 ? CACHE_TTL_FULL : CACHE_TTL_EMPTY),
    });
    return NextResponse.json(data);
  };

  const failResult = (error: string): SpikeResult => ({
    success: false,
    date: getTodayKey(),
    stocks: [],
    summary: { totalScanned: 0, totalPullback: 0 },
    timestamp: new Date().toISOString(),
    error,
  });

  try {
    // Step 1: 交易日历（新浪指数日K，最近 11 根）
    const tradeDates = await fetchTradeDates();
    if (tradeDates.length < 2) {
      return storeAndReturn(failResult("交易日历获取失败（新浪接口不可用），请稍后刷新重试"));
    }

    // Step 2: 池源候选——炸板池 + 强势池逐日抓取（剔除今日，最近 10 个交易日）。
    // 事件日为今日的股票不可能满足 daysSince ≥ 1（T-1 口径），故今日池不查。
    // 日期倒序迭代 + Map 首见保留 = 最近事件优先，预算截断时优先保住近期候选。
    const todayCN = getTodayKey();
    const poolDates = tradeDates.filter(d => d !== todayCN).slice(-10);
    const poolDatesSet = new Set(poolDates);
    const candidates = new Map<string, { code: string; name: string }>();
    const POOL_CONCURRENCY = 3;
    let poolDaysOk = 0;
    const poolDayCounts: { date: string; zb: number; qs: number }[] = [];

    for (let i = 0; i < poolDates.length; i += POOL_CONCURRENCY) {
      // 倒序批次：从最近的日期开始抓
      const batch = poolDates.slice(i, i + POOL_CONCURRENCY).reverse();
      const results = await Promise.allSettled(
        batch.map(d => Promise.all([
          fetchZBPool(d.replaceAll("-", "")),
          fetchQSPool(d.replaceAll("-", "")),
        ]))
      );
      for (let j = 0; j < batch.length; j++) {
        const r = results[j];
        if (r.status !== "fulfilled") continue;
        poolDaysOk++;
        const [zb, qs] = r.value;
        poolDayCounts.push({ date: batch[j], zb: zb.length, qs: qs.length });
        for (const c of [...zb, ...qs]) {
          if (!candidates.has(c.code)) candidates.set(c.code, { code: c.code, name: c.name });
        }
      }
    }

    if (poolDaysOk === 0) {
      return storeAndReturn(failResult("炸板/强势股池数据源暂时不可用（东财接口拦截），请稍后刷新重试"));
    }

    // Step 3: 逐候选 K 线核验（新浪主源 + 东财兜底；预算截断保最近事件）
    const candList = Array.from(candidates.values());
    const spikeStocks: SpikeStock[] = [];
    let klineOk = 0;
    let klineFailed = 0;
    let cntNotPulledBack = 0;     // 仍在冲高点上方
    let cntSealed = 0;            // 最近事件已封板 → 涨停回踩池领地
    let cntNoSpike = 0;           // 窗口内无 ≥8% 冲高（强势池口径宽）
    let cntInsufficient = 0;      // 回踩进度 <30%
    let budgetTruncated = false;

    const BATCH_SIZE = 40;
    const TOTAL_BUDGET_MS = 55_000;
    const startTime = Date.now();

    for (let i = 0; i < candList.length; i += BATCH_SIZE) {
      if (Date.now() - startTime > TOTAL_BUDGET_MS) { budgetTruncated = true; break; }
      const batch = candList.slice(i, i + BATCH_SIZE);
      // 40 根起步：事件日前需 ≥20 根算 MA5/10/20 preTrend（与涨停回踩 route 一致）；
      // Task 69: 窗口扩到 250 交易日（近一年），历史高位双口径判定需要 52 周高低点。
      // 请求次数不变（仍一股一次），多出的历史只用于 yearHigh/yearLow，klineSummary 口径不变。
      const klineResults = await Promise.allSettled(batch.map(s => fetchDailyKline(s.code, KLINE_WINDOW)));

      for (let j = 0; j < batch.length; j++) {
        const cand = batch[j];
        const kr = klineResults[j];
        if (kr.status !== "fulfilled" || kr.value.length < 5) { klineFailed++; continue; }
        const kline = kr.value;
        klineOk++;

        // 从最新往前找「窗口内最近一个 ≥8% 冲高日」（跨日取最近事件，与一期脚本一致）
        let evIdx = -1;
        let spike = 0;
        for (let k = kline.length - 1; k >= 1; k--) {
          if (!poolDatesSet.has(kline[k].date)) continue;
          const sp = spikePctOf(kline[k].high, kline[k - 1].close);
          if (sp >= 8) { evIdx = k; spike = sp; break; }
        }
        if (evIdx < 1) { cntNoSpike++; continue; }

        // 封板排除：事件日收盘触及精确涨停价 → 属涨停回踩池（双池互斥不重叠）
        const preSpikeClose = kline[evIdx - 1].close;
        if (preSpikeClose < 2) { cntNoSpike++; continue; } // 仙股剔除（与涨停池同精神）
        const evBar = kline[evIdx];
        if (evBar.close >= limitPriceOf(preSpikeClose, cand.code) - 0.005) { cntSealed++; continue; }

        const anchor = evBar.high; // 事件锚 = 盘中最高价
        const latestDay = kline[kline.length - 1];
        const currentPrice = latestDay.close;

        // 必须已从冲高点回落
        if (currentPrice >= anchor) { cntNotPulledBack++; continue; }

        const pullbackPct = ((anchor - currentPrice) / anchor) * 100;
        const totalRise = anchor - preSpikeClose;
        const currentDrop = anchor - currentPrice;
        const approachPct = totalRise > 0 ? Math.min((currentDrop / totalRise) * 100, 100) : 0;
        if (approachPct < 30) { cntInsufficient++; continue; }

        const daysSince = kline.length - 1 - evIdx;
        if (daysSince < 1) continue; // T-1 口径（与涨停回踩 route 一致）

        // 事件后最大回落（相对锚）
        let maxPullbackPct = 0;
        let maxPullbackDate = "";
        for (let k = evIdx + 1; k < kline.length; k++) {
          const pb = ((anchor - kline[k].close) / anchor) * 100;
          if (pb > maxPullbackPct) { maxPullbackPct = pb; maxPullbackDate = kline[k].date; }
        }

        // K 线摘要（事件日前 2 根起）
        const klineSummary = kline.slice(Math.max(0, evIdx - 2)).map(d => ({
          date: d.date, open: d.open, close: d.close, high: d.high, low: d.low,
          volume: d.volume, changePct: d.changePct,
        }));

        // 事件前均线结构（与涨停回踩 Task 40 同义）
        const before = kline.slice(0, evIdx).map(d => d.close);
        let preTrend: number | undefined;
        if (before.length >= 20) {
          const ma = (n: number) => before.slice(-n).reduce((a, b) => a + b, 0) / n;
          const ma5 = ma(5), ma10 = ma(10), ma20 = ma(20);
          preTrend = ma5 > ma10 && ma10 > ma20 ? 2 : ma10 > ma20 ? 1 : 0;
        }

        // Task 69: 近一年最高/最低价（全窗口 high/low 口径；距高点/较低点幅度在行情富化后统一计算）
        let yearHigh = 0;
        let yearLow = Infinity;
        for (const d of kline) {
          if (d.high > yearHigh) yearHigh = d.high;
          if (d.low > 0 && d.low < yearLow) yearLow = d.low;
        }

        spikeStocks.push({
          symbol: cand.code,
          name: cand.name,
          limitUpDate: evBar.date,
          limitUpClose: anchor,
          preLimitUpClose: preSpikeClose,
          limitUpPct: spike,
          currentPrice,
          currentChangePct: latestDay.changePct,
          pullbackPct,
          approachPct,
          daysSinceLimitUp: daysSince,
          maxPullbackPct,
          maxPullbackDate,
          touchedBoard: touchedBoardOf(spike, cand.code),
          klineSummary,
          preTrend,
          yearHigh: yearHigh > 0 ? yearHigh : undefined,
          yearLow: yearLow !== Infinity && yearLow > 0 ? yearLow : undefined,
          turnover: 0,
          marketCap: 0,
          volumeRatio: 0,
        });
      }
    }

    // 全部 K 线失败且有候选 → 数据源故障而非「无结果」
    if (klineOk === 0 && klineFailed > 0) {
      return storeAndReturn(failResult("K线数据源暂时不可用（新浪+东财均失败），请稍后刷新重试"));
    }

    // Step 4: 实时行情富化（价格/换手/市值/量比/板块）——与涨停回踩 route 同策略：
    // 部分批次被限流 → 定向补抓（最多 2 轮）；富化率 <70% 只短缓存 60s。
    let quotesEnriched = 0;
    if (spikeStocks.length > 0) {
      let quotes = await fetchRealtimeQuotes(spikeStocks.map(s => s.symbol));
      for (let pass = 0; pass < 2; pass++) {
        const missing = spikeStocks.filter(s => !quotes.has(s.symbol)).map(s => s.symbol);
        if (missing.length === 0) break;
        await new Promise(r => setTimeout(r, 1200));
        const patch = await fetchRealtimeQuotes(missing);
        if (patch.size === 0) break;
        for (const [k, v] of patch) quotes.set(k, v);
      }
      for (const stock of spikeStocks) {
        const q = quotes.get(stock.symbol);
        if (q) {
          quotesEnriched++;
          stock.currentPrice = q.price || stock.currentPrice;
          stock.currentChangePct = q.changePct || stock.currentChangePct;
          stock.turnover = q.turnover;
          stock.marketCap = q.marketCap;
          stock.volumeRatio = q.volumeRatio;
          stock.sector = q.sector || stock.sector || "";
          // 实时价重算回落指标（相对锚）
          const totalRise = stock.limitUpClose - stock.preLimitUpClose;
          const currentDrop = stock.limitUpClose - stock.currentPrice;
          stock.approachPct = totalRise > 0 ? Math.min((currentDrop / totalRise) * 100, 100) : 0;
          stock.pullbackPct = ((stock.limitUpClose - stock.currentPrice) / stock.limitUpClose) * 100;
        }
      }
    }

    // Task 69: 历史高位双口径判定——行情富化后用最终现价统一计算，与涨停回踩 route 同规则。
    // ① 距一年最高点回撤 ≤15%；② 较一年最低点涨幅 ≥60%，满足其一即高位区（前端默认排除）。
    // 不复权口径：窗口内大比例除权时名义高低点可能失真，与池内其余指标同口径接受（已知局限）。
    for (const stock of spikeStocks) {
      if (stock.yearHigh && stock.yearHigh > 0) {
        const dist = ((stock.yearHigh - stock.currentPrice) / stock.yearHigh) * 100;
        stock.distFromYearHighPct = Math.max(0, dist);
      }
      if (stock.yearLow && stock.yearLow > 0) {
        stock.gainFromYearLowPct = ((stock.currentPrice - stock.yearLow) / stock.yearLow) * 100;
      }
      const nearHigh = stock.distFromYearHighPct !== undefined && stock.distFromYearHighPct <= HIGH_ZONE_THRESHOLD_PCT;
      const bigRun = stock.gainFromYearLowPct !== undefined && stock.gainFromYearLowPct >= HIGH_ZONE_GAIN_FROM_LOW_PCT;
      if (stock.distFromYearHighPct !== undefined || stock.gainFromYearLowPct !== undefined) {
        stock.atHighZone = nearHigh || bigRun;
      }
    }

    // Step 4.5: 概念板块（slist 单股接口，风格/资金标签剔除后取今日动量最强概念）——同涨停回踩
    try {
      const [conceptCodes, industryCodes] = await Promise.all([
        getConceptBoardCodes(),
        getIndustryBoardCodes(),
      ]);
      const useConcepts = conceptCodes.size > 0 ? conceptCodes : null;
      const useIndustries = industryCodes.size > 0 ? industryCodes : null;
      const CONCEPT_CONCURRENCY = 12;
      const CONCEPT_BUDGET_MS = 30_000;
      const CONCEPT_BATCH_DELAY_MS = 150;
      const conceptT0 = Date.now();
      for (let i = 0; i < spikeStocks.length; i += CONCEPT_CONCURRENCY) {
        if (Date.now() - conceptT0 > CONCEPT_BUDGET_MS) break;
        const batch = spikeStocks.slice(i, i + CONCEPT_CONCURRENCY);
        const results = await Promise.allSettled(
          batch.map(s => resolveStockAllConcepts(s.symbol, useConcepts, s.sector, useIndustries))
        );
        for (let j = 0; j < batch.length; j++) {
          const r = results[j];
          if (r.status === "fulfilled" && r.value.length > 0) {
            batch[j].allConcepts = r.value;
            batch[j].concepts = r.value.slice(0, 6); // 展示/评分口径不变
            batch[j].concept = r.value[0];
          }
        }
        if (i + CONCEPT_CONCURRENCY < spikeStocks.length) {
          await new Promise(r2 => setTimeout(r2, CONCEPT_BATCH_DELAY_MS));
        }
      }
    } catch {
      // 概念获取失败 → 概念列显示 --，不影响主流程
    }

    // Step 5: 排序（回踩进度最深优先，与涨停回踩一致）
    spikeStocks.sort((a, b) => b.approachPct - a.approachPct);

    // Step 5.5: 「荐」标记打分（预测热点快照 × 形态双因子；anchorDate 让量能因子生效）
    let recommendMeta: SpikeResult["recommendMeta"];
    try {
      const snap = loadForecastSnapshot();
      if (snap && snapshotFresh(snap)) {
        const cal = loadScoreCalibration();
        // KBarLite.volume 必填而 KLineDay.volume 可选 → 打分输入按 symbol 归一化副本
        // （荐标回写用 symbol 查找原对象，副本不影响主数据）
        const scored = scoreStocks(
          spikeStocks.map(s => ({
            ...s,
            anchorDate: s.limitUpDate,
            klineSummary: s.klineSummary.map(b => ({ ...b, volume: b.volume ?? 0 })),
          })),
          snap.topConcepts,
          cal ? { multipliers: cal.tuning.multipliers, scale: cal.tuning.scale } : undefined,
        );
        let recCount = 0;
        for (const r of scored) {
          const target = spikeStocks.find(s => s.symbol === r.input.symbol);
          if (!target) continue;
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
        const sb = loadStrategyBest();
        if (sb) recommendMeta.strategy = sb;
        if (cal) recommendMeta.calibration = cal.meta;
      }
    } catch (e) {
      console.error("spike recommend scoring failed:", e);
    }

    const result: SpikeResult = {
      success: true,
      date: getTodayKey(),
      stocks: spikeStocks,
      summary: {
        totalScanned: candList.length,
        totalPullback: spikeStocks.length,
        poolWindow: poolDates.length ? `${poolDates[0]}~${poolDates[poolDates.length - 1]}` : "",
        poolDayCounts: poolDayCounts.sort((a, b) => a.date.localeCompare(b.date)),
        notPulledBack: cntNotPulledBack,
        sealedSkipped: cntSealed,
        noSpike: cntNoSpike,
        insufficientApproach: cntInsufficient,
        klineFailed,
        budgetTruncated,
      },
      timestamp: new Date().toISOString(),
      recommendMeta,
    };

    const degraded = quotesEnriched < spikeStocks.length * 0.7;
    return storeAndReturn(result, degraded ? CACHE_TTL_EMPTY : undefined);
  } catch (error: any) {
    console.error("Spike pullback analysis error:", error);
    return storeAndReturn(failResult(error?.message || "冲高回落分析失败"));
  }
}
