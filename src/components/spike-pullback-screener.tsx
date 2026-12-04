"use client";

/**
 * 冲高回落选股面板（Task 67 二期落地）
 *
 * 池定义：近 10 个交易日内「盘中最高涨幅 ≥8% 后回落」且事件日收盘未封板的股票，
 * 与涨停回踩页（封板→回踩）互补成对：
 *   - 炸板/触板回落 tag（盘中触板未封住）——一期 scripts/zhaban-validate.ts 验证过
 *     胜率与涨停回落池相当且深回踩样本更多
 *   - 纯冲高 tag（主板 8%~板下 / 创科 8%~19% 未触板）——强势池候选 + K 线核验
 *
 * 口径：事件锚 = 事件日盘中最高价；回落深度/回踩进度相对锚计算；回踩进度 ≥30% 才入池。
 * 一期回测结论（scripts/zhaban-validate.ts，2026-11-19~11-30 窗口）：炸板池回踩 ≥10%
 * 首触日收盘入场胜率 89%/均 +7.8%、≥15% 胜率 85%/均 +10.3%，与涨停回落池相当——
 * 面板据此给出档位提示（小样本横截面，仅作参考不构成买入承诺）。
 */
import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import { Slider } from "@/components/ui/slider";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  TrendingDown,
  TrendingUp,
  RefreshCw,
  Loader2,
  AlertCircle,
  ArrowUpDown,
  ArrowUp,
  ArrowDown,
  ChevronDown,
  ChevronUp,
  ChevronRight,
  Activity,
  Filter,
  Download,
  Zap,
  Flame,
  Star,
  X,
  Info,
  Layers,
  Target,
  Clock,
  PieChart,
  SlidersHorizontal,
  RotateCcw,
  type LucideIcon,
} from "lucide-react";
import { cachedFetch, getCachedData, isCacheFresh } from "@/lib/client-cache";
import { HotConceptsPanel } from "@/components/hot-concepts-panel";
import { extractConceptTokens } from "@/lib/concept-tokens";
import { classifyConcept, getConceptCategory } from "@/lib/concept-categories";
import type { RecommendScore } from "@/lib/stock-recommend-score";
import type { RecommendStrategyMeta, RecommendCalibrationMeta } from "@/lib/recommend-meta";

// ── Types (matching /api/stock/spike-pullback response) ──

interface KLineDay {
  date: string;
  open: number;
  close: number;
  high: number;
  low: number;
  changePct: number;
  volume?: number;
}

interface SpikeStock {
  symbol: string;
  name: string;
  limitUpDate: string;      // 事件日（冲高回落发生日）
  limitUpClose: number;     // 冲高点锚 = 事件日盘中最高价
  preLimitUpClose: number;  // 起冲点 = 事件日前收盘
  limitUpPct: number;       // 冲高幅度%
  currentPrice: number;
  currentChangePct: number;
  pullbackPct: number;      // 从冲高点回落幅度%
  approachPct: number;      // 回踩进度%（回吐起冲涨幅比例）
  daysSinceLimitUp: number; // 距事件日交易日数
  maxPullbackPct: number;
  maxPullbackDate: string;
  touchedBoard: boolean;    // true=炸板/触板回落 false=纯冲高
  klineSummary: KLineDay[];
  preTrend?: number;
  // Task 69: 历史高位双口径判定（近一年窗口，服务端计算；与回踩选股页同规则）
  yearHigh?: number;            // 近一年最高价
  yearLow?: number;             // 近一年最低价（本轮起涨前低点）
  distFromYearHighPct?: number; // 现价距近一年最高点回撤(%)，越小越接近高位
  gainFromYearLowPct?: number;  // 现价较近一年最低点涨幅(%)，越大行情越处高位
  atHighZone?: boolean;         // 处于历史高位区（距高点 ≤15% 或 较低点 ≥60%）
  turnover: number;
  marketCap: number;
  volumeRatio: number;
  sector?: string;
  concept?: string;
  concepts?: string[];      // 最贴切概念前 6（展示/评分用）
  allConcepts?: string[];   // 全量概念族归属（热点概念筛选/命中统计用）
  recommendScore?: RecommendScore;
  recommended?: boolean;
}

interface SpikeResult {
  success: boolean;
  date: string;
  stocks: SpikeStock[];
  summary: {
    totalScanned: number;
    totalPullback: number;
    poolWindow?: string;
    poolDayCounts?: { date: string; zb: number; qs: number }[];
    notPulledBack?: number;
    sealedSkipped?: number;
    noSpike?: number;
    insufficientApproach?: number;
    klineFailed?: number;
    budgetTruncated?: boolean;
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

// ── localStorage keys ──────────────────────────────────
const LAST_RESULT_KEY = "spike-pullback-screener-last-result";
const LAST_SEARCH_KEY = "spike-pullback-screener-last-search";
const LAST_PAGE_SIZE_KEY = "spike-pullback-screener-last-page-size";

type KindFilter = "all" | "zb" | "surge";
type SortField = "approachPct" | "pullbackPct" | "daysSince" | "score" | "spikePct" | "changePct" | "recommended";

const SORT_FIELDS: { key: SortField; label: string }[] = [
  { key: "approachPct", label: "回踩进度" },
  { key: "pullbackPct", label: "回落深度" },
  { key: "daysSince", label: "事件新鲜度" },
  { key: "score", label: "荐股评分" },
  { key: "recommended", label: "荐标优先" },
  { key: "spikePct", label: "冲高强度" },
  { key: "changePct", label: "今日涨幅" },
];

const PAGE_SIZE_DEFAULT = 20;

// ── 高级筛选（对齐回踩选股页 FilterPanel，按冲高回落字段适配）──

interface SpikeFilters {
  minApproachPct: number;        // 回踩进度下限, 0-100（0=不限；池源本身 ≥30%）
  maxDaysSinceEvent: number;     // 距事件最大交易日数, 1-10（10=窗口全量）
  minSpikePct: number;           // 冲高幅度下限, 8-30（8=池内全量）
  maxMarketCap: number;          // 市值上限(亿), 0=不限
  minTurnover: number;           // 最小换手率, 0-50
  minVolumeRatio: number;        // 量比下限, 0-10
  excludeST: boolean;            // 排除 ST（池源已剔除，双保险）
  excludeHighZone: boolean;      // Task 69: 排除历史高位区个股（距高点 ≤15% 或 较低点 ≥60%）
  minPrice: number;              // 最低价, 0=不限
  maxPrice: number;              // 最高价, 0=不限
  minTodayChangePct: number;     // 今日涨跌幅下限, -20~20
  maxTodayChangePct: number;     // 今日涨跌幅上限, -20~20
  boardTypes: string[];          // 板块类型 ["10%","20%"]（30% 北交所池源已剔除）
}

const DEFAULT_SPIKE_FILTERS: SpikeFilters = {
  minApproachPct: 0,
  maxDaysSinceEvent: 10,
  minSpikePct: 8,
  maxMarketCap: 0,
  minTurnover: 0,
  minVolumeRatio: 0,
  excludeST: true,
  excludeHighZone: true, // 默认排除历史高位（与回踩选股页统一规则，用户确认双页同遵）
  minPrice: 0,
  maxPrice: 0,
  minTodayChangePct: -20,
  maxTodayChangePct: 20,
  boardTypes: ["10%", "20%"],
};

const SPIKE_FILTERS_KEY = "spike-pullback-screener-filters";
const SPIKE_UI_STATE_KEY = "spike-pullback-screener-ui-state";

/** 板块类型推断：30x 创业板 / 68x 科创板 = 20%，其余主板 = 10%（北交所已在池源剔除） */
function boardTypeOf(symbol: string): "10%" | "20%" {
  return /^(30|68)/.test(symbol) ? "20%" : "10%";
}

/** 个股参与概念筛选的概念名集合（全量概念族 allConcepts 优先，top6/首选兜底） */
function conceptsOf(s: SpikeStock): string[] {
  if (s.allConcepts && s.allConcepts.length > 0) return s.allConcepts;
  if (s.concepts && s.concepts.length > 0) return s.concepts;
  return s.concept ? [s.concept] : [];
}

/** 读取持久化筛选（与默认合并，兼容新增字段；boardTypes 数组兜底） */
function loadSpikeFilters(): SpikeFilters {
  const base: SpikeFilters = { ...DEFAULT_SPIKE_FILTERS, boardTypes: [...DEFAULT_SPIKE_FILTERS.boardTypes] };
  if (typeof window === "undefined") return base;
  try {
    const raw = localStorage.getItem(SPIKE_FILTERS_KEY);
    if (!raw) return base;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return base;
    return {
      ...base,
      ...parsed,
      boardTypes: Array.isArray(parsed.boardTypes)
        ? parsed.boardTypes.map(String)
        : base.boardTypes,
    };
  } catch {
    return base;
  }
}

/** 读取面板 UI 状态 JSON（手风琴开合等） */
function readSpikeUiState(): Record<string, unknown> {
  if (typeof window === "undefined") return {};
  try {
    const raw = localStorage.getItem(SPIKE_UI_STATE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : {};
    }
  } catch {}
  return {};
}

/** 合并写面板 UI 状态（其他键保留） */
function writeSpikeUiState(patch: Record<string, unknown>) {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(SPIKE_UI_STATE_KEY, JSON.stringify({ ...readSpikeUiState(), ...patch }));
  } catch {}
}

// ── Small SVG charts（冲高回落口径：锚=事件日盘中最高价）──

function SpikeSpark({ stock, width = 110, height = 36 }: {
  stock: SpikeStock;
  width?: number;
  height?: number;
}) {
  const kline = stock.klineSummary;
  if (!kline || kline.length < 3) return <span className="text-[10px] text-muted-foreground">无数据</span>;
  const padding = 2;
  const refPrices = [stock.preLimitUpClose, stock.limitUpClose, stock.currentPrice];
  const allPrices = kline.flatMap(d => [d.high, d.low, ...refPrices]);
  const minP = Math.min(...allPrices);
  const maxP = Math.max(...allPrices);
  const range = maxP - minP || 1;
  const toY = (p: number) => padding + (1 - (p - minP) / range) * (height - 2 * padding);
  const toX = (i: number) => padding + (i / (kline.length - 1)) * (width - 2 * padding);
  const evIdx = kline.findIndex(d => d.date.startsWith(stock.limitUpDate));
  const closePath = kline.map((d, i) => `${i === 0 ? "M" : "L"} ${toX(i)} ${toY(d.close)}`).join(" ");
  return (
    <svg width={width} height={height} className="shrink-0 max-w-full" aria-hidden="true">
      {/* 起冲点（灰虚线） */}
      <line x1={padding} y1={toY(stock.preLimitUpClose)} x2={width - padding} y2={toY(stock.preLimitUpClose)}
        stroke="currentColor" strokeWidth="0.5" strokeDasharray="2,2" className="text-muted-foreground/60" />
      {/* 冲高点锚（红虚线） */}
      <line x1={padding} y1={toY(stock.limitUpClose)} x2={width - padding} y2={toY(stock.limitUpClose)}
        stroke="#ef4444" strokeWidth="0.5" strokeDasharray="1,1" opacity="0.5" />
      {/* 当前价（绿实线，浅） */}
      <line x1={padding} y1={toY(stock.currentPrice)} x2={width - padding} y2={toY(stock.currentPrice)}
        stroke="#10b981" strokeWidth="0.5" opacity="0.6" />
      <path d={closePath} fill="none" stroke="#10b981" strokeWidth="1" />
      {evIdx >= 0 && <circle cx={toX(evIdx)} cy={toY(kline[evIdx].high)} r="2" fill="#f59e0b" />}
    </svg>
  );
}

function SpikeCandleChart({ stock }: { stock: SpikeStock }) {
  const kline = stock.klineSummary;
  if (!kline || kline.length < 2) return <span className="text-xs text-muted-foreground">无K线数据</span>;
  const width = 250;
  const height = 130;
  const padX = 6, padY = 6, labelW = 56;
  const plotW = width - 2 * padX - labelW;
  const plotH = height - 2 * padY;
  const evIdx = kline.findIndex(d => d.date.startsWith(stock.limitUpDate));
  const allPrices = kline.flatMap(d => [d.high, d.low, stock.preLimitUpClose, stock.currentPrice, stock.limitUpClose]);
  const minP = Math.min(...allPrices);
  const maxP = Math.max(...allPrices);
  const range = maxP - minP || 1;
  const toY = (p: number) => padY + (1 - (p - minP) / range) * plotH;
  const slot = plotW / kline.length;
  const candleW = Math.max(3, slot * 0.6);
  const rightLabelX = width - padX - 2;
  const plotRightX = width - padX - labelW;
  return (
    <svg width={width} height={height} className="shrink-0 rounded border border-border bg-background" aria-label="事件前后K线">
      <line x1={padX} y1={toY(stock.preLimitUpClose)} x2={plotRightX} y2={toY(stock.preLimitUpClose)}
        stroke="#64748b" strokeWidth="0.8" strokeDasharray="3,2" />
      <text x={rightLabelX} y={toY(stock.preLimitUpClose) - 2} fontSize="7" fill="#64748b" textAnchor="end">
        起冲 {stock.preLimitUpClose.toFixed(2)}
      </text>
      <line x1={padX} y1={toY(stock.limitUpClose)} x2={plotRightX} y2={toY(stock.limitUpClose)}
        stroke="#ef4444" strokeWidth="0.8" strokeDasharray="2,2" opacity="0.7" />
      <text x={rightLabelX} y={toY(stock.limitUpClose) - 2} fontSize="7" fill="#ef4444" textAnchor="end">
        冲高 {stock.limitUpClose.toFixed(2)}
      </text>
      <line x1={padX} y1={toY(stock.currentPrice)} x2={plotRightX} y2={toY(stock.currentPrice)}
        stroke="#10b981" strokeWidth="0.8" opacity="0.8" />
      <text x={rightLabelX} y={toY(stock.currentPrice) + 8} fontSize="7" fill="#10b981" textAnchor="end">
        当前 {stock.currentPrice.toFixed(2)}
      </text>
      {kline.map((d, i) => {
        const cx = padX + slot * i + slot / 2;
        const isUp = d.close >= d.open;
        const color = isUp ? "#ef4444" : "#10b981";
        const bodyTop = toY(Math.max(d.open, d.close));
        const bodyBottom = toY(Math.min(d.open, d.close));
        const bodyH = Math.max(1, bodyBottom - bodyTop);
        const isEvent = i === evIdx;
        return (
          <g key={i}>
            <line x1={cx} y1={toY(d.high)} x2={cx} y2={toY(d.low)} stroke={color} strokeWidth="1" />
            <rect x={cx - candleW / 2} y={bodyTop} width={candleW} height={bodyH}
              fill={color} opacity={isEvent ? 1 : 0.85} stroke={isEvent ? "#f59e0b" : "none"} strokeWidth={isEvent ? 1 : 0} />
          </g>
        );
      })}
      {evIdx >= 0 && (
        <text x={padX + slot * evIdx + slot / 2} y={padY + 8} fontSize="8" fill="#f59e0b" textAnchor="middle">冲高</text>
      )}
    </svg>
  );
}

// ── Shared small pieces ────────────────────────────────

function SummaryCard({ summary, stocks }: { summary: SpikeResult["summary"]; stocks: SpikeStock[] }) {
  const total = stocks.length;
  const zbCount = stocks.filter(s => s.touchedBoard).length;
  const surgeCount = total - zbCount;
  const deepPullback = stocks.filter(s => s.approachPct >= 70).length;
  const dip10Zone = stocks.filter(s => s.pullbackPct >= 10).length;
  const avgApproach = total > 0 ? stocks.reduce((s, st) => s + st.approachPct, 0) / total : 0;
  const recCount = stocks.filter(s => s.recommended).length;

  const cards: { icon: LucideIcon; title: string; value: string; subtitle: string; bg: string; fg: string }[] = [
    {
      icon: Layers,
      title: "池源候选",
      value: String(summary.totalScanned ?? 0),
      subtitle: `炸板+强势池去重（${summary.poolWindow ?? ""}）`,
      bg: "bg-red-500/[0.04] border-red-500/15",
      fg: "text-red-600 dark:text-red-400",
    },
    {
      icon: Filter,
      title: "入池回落股",
      value: String(summary.totalPullback ?? 0),
      subtitle: "冲高≥8%未封板且回踩进度≥30%",
      bg: "bg-emerald-500/[0.04] border-emerald-500/15",
      fg: "text-emerald-600 dark:text-emerald-400",
    },
    {
      icon: Flame,
      title: "炸板/触板",
      value: String(zbCount),
      subtitle: `纯冲高 ${surgeCount} 只`,
      bg: "bg-orange-500/[0.04] border-orange-500/15",
      fg: "text-orange-600 dark:text-orange-400",
    },
    {
      icon: TrendingDown,
      title: "深度回踩",
      value: String(deepPullback),
      subtitle: "回踩进度 ≥70%",
      bg: "bg-orange-500/[0.04] border-orange-500/15",
      fg: "text-orange-600 dark:text-orange-400",
    },
    {
      icon: Activity,
      title: "回落 ≥10% 档",
      value: String(dip10Zone),
      subtitle: `均回踩进度 ${avgApproach.toFixed(0)}%`,
      bg: "bg-yellow-500/[0.04] border-yellow-500/15",
      fg: "text-yellow-600 dark:text-yellow-400",
    },
    {
      icon: Star,
      title: "「荐」标记",
      value: String(recCount),
      subtitle: "评分 Top10 且总分 ≥9（≥★★★）",
      bg: "bg-emerald-500/[0.04] border-emerald-500/15",
      fg: "text-emerald-600 dark:text-emerald-400",
    },
  ];
  return (
    <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
      {cards.map((c, i) => {
        const Icon = c.icon;
        return (
          <div key={i} className={`flex flex-col items-center gap-1 px-4 py-3 rounded-lg border ${c.bg}`}>
            <div className="flex items-center gap-1 text-[11px] text-muted-foreground">
              <Icon className="w-3.5 h-3.5" />
              <span>{c.title}</span>
            </div>
            <span className={`text-xl font-bold font-mono ${c.fg}`}>{c.value}</span>
            <span className="text-[11px] text-muted-foreground text-center">{c.subtitle}</span>
          </div>
        );
      })}
    </div>
  );
}

/** 池子健康度 + 过滤漏斗（Task 65 精神：把「为什么候选池变小」透明化） */
function PoolHealthBar({ summary }: { summary: SpikeResult["summary"] }) {
  const funnel: { label: string; value: number | undefined; hint: string }[] = [
    { label: "池源候选", value: summary.totalScanned, hint: "炸板池+强势池 10 日去重" },
    { label: "无 ≥8% 冲高", value: summary.noSpike, hint: "强势池口径宽于 8% 冲高，K线核验剔除" },
    { label: "已封板剔除", value: summary.sealedSkipped, hint: "最近事件已封板 → 属涨停回踩页" },
    { label: "未回落", value: summary.notPulledBack, hint: "仍在冲高点上方，无回落买点" },
    { label: "回踩不足", value: summary.insufficientApproach, hint: "回吐 <30% 起冲涨幅" },
    { label: "K线失败", value: summary.klineFailed, hint: "新浪+东财均失败" },
  ];
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[11px] text-muted-foreground">
      {funnel.map(f => (
        <TooltipProvider key={f.label} delayDuration={200}>
          <Tooltip>
            <TooltipTrigger asChild>
              <span className="inline-flex items-center gap-1 cursor-help border-b border-dashed border-border">
                {f.label}
                <span className="font-mono text-foreground/80">{f.value ?? "--"}</span>
              </span>
            </TooltipTrigger>
            <TooltipContent className="text-xs max-w-[240px]">{f.hint}</TooltipContent>
          </Tooltip>
        </TooltipProvider>
      ))}
      {summary.budgetTruncated && (
        <span className="inline-flex items-center gap-1 text-orange-600 dark:text-orange-400">
          <AlertCircle className="w-3 h-3" />
          分析预算内截断：远期候选未全部核验，可点刷新重试
        </span>
      )}
    </div>
  );
}

/** 一期回测结论提示（scripts/zhaban-validate.ts，诚实标注小样本） */
function BacktestHint() {
  return (
    <div className="flex items-start gap-2 text-[11px] text-muted-foreground bg-muted/40 border border-border rounded-md px-3 py-2">
      <Info className="w-3.5 h-3.5 mt-0.5 shrink-0" />
      <div>
        一期回测（scripts/zhaban-validate.ts，2026-11-19~11-30 单期窗口）：
        炸板池<b className="text-foreground">回踩 ≥10% 首触日收盘</b>入场胜率 <b className="text-foreground">89%</b> 均 <b className="text-foreground">+7.8%</b>、
        <b className="text-foreground">≥15%</b> 胜率 <b className="text-foreground">85%</b> 均 <b className="text-foreground">+10.3%</b>，与涨停回落池相当；
        追事件日收盘两族皆差——回落买点是等出来的。小样本横截面（右删失），仅作档位参考。
      </div>
    </div>
  );
}

function RecommendMetaCard({ meta }: { meta: NonNullable<SpikeResult["recommendMeta"]> }) {
  const s = meta.strategy;
  const c = meta.calibration;
  return (
    <div className="flex flex-wrap items-start gap-x-6 gap-y-2 text-[11px] text-muted-foreground">
      <span>
        「荐」依据：预测热点快照 <b className="text-foreground">{meta.from}</b>（{meta.dataWindow}），
        预测 Top：<b className="text-foreground">{meta.topConcepts.slice(0, 5).join(" / ")}</b>
        {meta.topConcepts.length > 5 ? " 等" : ""}，本池荐 {meta.recommendedCount} 只
      </span>
      {s && (
        <span>
          最大赢面回测（{s.generatedOn}）：<b className="text-foreground">{s.entryLabel}</b> × {s.filterLabel}，
          n={s.stats.n} 胜率 <b className="text-foreground">{(s.stats.winRate * 100).toFixed(0)}%</b> 均 <b className="text-foreground">{s.stats.avgReturn >= 0 ? "+" : ""}{s.stats.avgReturn.toFixed(1)}%</b>
          {s.entry.startsWith("dip") ? "（涨停池口径，冲高回落池近似参考）" : ""}
        </span>
      )}
      {c && (
        <span>
          打分校准（{c.generatedOn}）已应用：Spearman {c.defaultRhoDip?.toFixed(2) ?? "--"} → <b className="text-foreground">{c.bestRhoDip?.toFixed(2) ?? "--"}</b>，
          调整因子：{c.changedFactors.map(f => `${f.label}×${f.to}`).join("、") || "无"}
        </span>
      )}
    </div>
  );
}

function ScoreStars({ score }: { score?: RecommendScore }) {
  if (!score) return <span className="text-xs text-muted-foreground">--</span>;
  return (
    <TooltipProvider delayDuration={150}>
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="inline-flex flex-col items-start cursor-help">
            <span className="text-[11px] leading-3 tracking-tight text-yellow-600 dark:text-yellow-400">{score.grade}</span>
            <span className="text-[11px] font-mono text-muted-foreground">{score.total.toFixed(1)}分</span>
          </span>
        </TooltipTrigger>
        <TooltipContent className="text-xs max-w-[280px]">
          <div className="font-semibold mb-1">概念{score.conceptScore.toFixed(1)} + 形态{score.patternScore.toFixed(1)}（池内第{score.rank}名）</div>
          {score.reasons.slice(0, 6).map((r, i) => <div key={i}>{r}</div>)}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

/** 表头排序按钮（荐/评分列）：点击未激活字段→降序，再点→切方向；激活态高亮+方向箭头 */
function HeadSortButton({ label, field, sortField, sortAsc, onSort, className = "" }: {
  label: string;
  field: SortField;
  sortField: SortField;
  sortAsc: boolean;
  onSort: (f: SortField) => void;
  className?: string;
}) {
  const active = sortField === field;
  return (
    <button
      type="button"
      onClick={() => onSort(field)}
      className={`inline-flex items-center gap-0.5 text-xs transition-colors ${active ? "text-foreground font-semibold" : "text-muted-foreground/80 hover:text-foreground"} ${className}`}
      title={active ? (sortAsc ? "当前升序，点击切换降序" : "当前降序，点击切换升序") : `按「${label}」排序（默认降序）`}
      aria-label={`按${label}排序`}
    >
      {label}
      {active
        ? (sortAsc ? <ArrowUp className="w-3 h-3" /> : <ArrowDown className="w-3 h-3" />)
        : <ArrowUpDown className="w-3 h-3 opacity-50" />}
    </button>
  );
}

/** 分页页码序列：首尾必留，当前页±1，其余省略（总页数 ≤7 全展示） */
function pageListOf(total: number, current: number): (number | "...")[] {
  if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1);
  const out: (number | "...")[] = [1];
  const lo = Math.max(2, current - 1);
  const hi = Math.min(total - 1, current + 1);
  if (lo > 2) out.push("...");
  for (let p = lo; p <= hi; p++) out.push(p);
  if (hi < total - 1) out.push("...");
  out.push(total);
  return out;
}

function KindBadge({ touchedBoard }: { touchedBoard: boolean }) {
  return touchedBoard ? (
    <Badge variant="outline" className="text-[10px] h-4 px-1 bg-orange-500/10 text-orange-600 dark:text-orange-400 border-orange-500/25">炸板</Badge>
  ) : (
    <Badge variant="outline" className="text-[10px] h-4 px-1 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/25">冲高</Badge>
  );
}

/** 回踩档位提示（对照一期回测 dip10/15 的正收益档） */
function DipZoneBadge({ pullbackPct }: { pullbackPct: number }) {
  if (pullbackPct >= 15) {
    return <Badge variant="outline" className="text-[10px] h-4 px-1 bg-yellow-500/10 text-yellow-600 dark:text-yellow-400 border-yellow-500/25">≥15%档</Badge>;
  }
  if (pullbackPct >= 10) {
    return <Badge variant="outline" className="text-[10px] h-4 px-1 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/25">≥10%档</Badge>;
  }
  return null;
}

function ApproachBar({ pct }: { pct: number }) {
  const clamped = Math.min(Math.max(pct, 0), 100);
  return (
    <div className="flex items-center gap-1.5 min-w-[76px]">
      <div className="h-1.5 flex-1 rounded-full bg-muted overflow-hidden" aria-hidden="true">
        <div className="h-full rounded-full bg-gradient-to-r from-emerald-500 to-yellow-500" style={{ width: `${clamped}%` }} />
      </div>
      <span className="text-xs font-mono tabular-nums w-9 text-right">{pct.toFixed(0)}%</span>
    </div>
  );
}

function LoadingSkeleton() {
  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
        {Array.from({ length: 6 }).map((_, i) => <Skeleton key={i} className="h-20 rounded-lg" />)}
      </div>
      <Skeleton className="h-12 rounded-lg" />
      <Skeleton className="h-96 rounded-lg" />
    </div>
  );
}

// ── 高级筛选：可折叠分组（对齐回踩选股页 FilterGroup）──

function FilterGroup({
  title,
  icon: Icon,
  open,
  onOpenChange,
  count,
  children,
}: {
  title: string;
  icon: LucideIcon;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  count: number;
  children: React.ReactNode;
}) {
  return (
    <Collapsible open={open} onOpenChange={onOpenChange}>
      <CollapsibleTrigger asChild>
        <button className="w-full flex items-center justify-between py-1.5 px-2 hover:bg-muted/40 rounded-md transition-colors">
          <div className="flex items-center gap-2">
            <Icon className="w-3.5 h-3.5 text-primary" />
            <span className="text-xs font-medium">{title}</span>
            {count > 0 && (
              <Badge variant="secondary" className="text-[10px] py-0 px-1.5 bg-primary/10 text-primary">
                {count}
              </Badge>
            )}
          </div>
          {open
            ? <ChevronUp className="w-3.5 h-3.5 text-muted-foreground" />
            : <ChevronDown className="w-3.5 h-3.5 text-muted-foreground" />}
        </button>
      </CollapsibleTrigger>
      <CollapsibleContent className="pt-2">
        {children}
      </CollapsibleContent>
    </Collapsible>
  );
}

// ── 高级筛选面板（复制回踩选股页 FilterPanel，字段按冲高回落适配）──

function SpikeFilterPanel({
  filters,
  setFilters,
  onReset,
  isDefault,
}: {
  filters: SpikeFilters;
  setFilters: (f: SpikeFilters) => void;
  onReset: () => void;
  isDefault: boolean;
}) {
  const toggleBoardType = (type: string) => {
    const current = filters.boardTypes;
    const next = current.includes(type)
      ? current.filter(t => t !== type)
      : [...current, type];
    setFilters({ ...filters, boardTypes: next });
  };

  // 分组手风琴状态（持久化到 UI 状态 JSON，刷新保留布局）
  const savedUi = readSpikeUiState();
  const [coreOpen, setCoreOpen] = useState<boolean>(savedUi.coreOpen !== undefined ? Boolean(savedUi.coreOpen) : true);
  const [basicOpen, setBasicOpen] = useState<boolean>(savedUi.basicOpen !== undefined ? Boolean(savedUi.basicOpen) : false);
  const [priceBoardOpen, setPriceBoardOpen] = useState<boolean>(savedUi.priceBoardOpen !== undefined ? Boolean(savedUi.priceBoardOpen) : false);

  useEffect(() => {
    writeSpikeUiState({ coreOpen, basicOpen, priceBoardOpen });
  }, [coreOpen, basicOpen, priceBoardOpen]);

  // 每组非默认字段计数（组标题旁徽章）
  const coreCount =
    (filters.minApproachPct !== DEFAULT_SPIKE_FILTERS.minApproachPct ? 1 : 0) +
    (filters.maxDaysSinceEvent !== DEFAULT_SPIKE_FILTERS.maxDaysSinceEvent ? 1 : 0) +
    (filters.minSpikePct !== DEFAULT_SPIKE_FILTERS.minSpikePct ? 1 : 0);
  const basicCount =
    (filters.maxMarketCap !== DEFAULT_SPIKE_FILTERS.maxMarketCap ? 1 : 0) +
    (filters.minTurnover !== DEFAULT_SPIKE_FILTERS.minTurnover ? 1 : 0) +
    (filters.minVolumeRatio !== DEFAULT_SPIKE_FILTERS.minVolumeRatio ? 1 : 0) +
    (filters.excludeST !== DEFAULT_SPIKE_FILTERS.excludeST ? 1 : 0) +
    (filters.excludeHighZone !== DEFAULT_SPIKE_FILTERS.excludeHighZone ? 1 : 0);
  const priceBoardCount =
    (filters.minPrice !== DEFAULT_SPIKE_FILTERS.minPrice ? 1 : 0) +
    (filters.maxPrice !== DEFAULT_SPIKE_FILTERS.maxPrice ? 1 : 0) +
    (filters.minTodayChangePct !== DEFAULT_SPIKE_FILTERS.minTodayChangePct ? 1 : 0) +
    (filters.maxTodayChangePct !== DEFAULT_SPIKE_FILTERS.maxTodayChangePct ? 1 : 0) +
    (JSON.stringify(filters.boardTypes) !== JSON.stringify(DEFAULT_SPIKE_FILTERS.boardTypes) ? 1 : 0);

  return (
    <div className="space-y-3">
      {/* 组 1：核心（默认展开） */}
      <FilterGroup title="核心筛选" icon={Target} open={coreOpen} onOpenChange={setCoreOpen} count={coreCount}>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {/* 回踩进度 */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <Label className="text-xs flex items-center gap-1.5">
                <Target className="w-3.5 h-3.5 text-orange-500" />
                回踩进度阈值
                <span className="text-muted-foreground font-normal">(approachPct 最小值)</span>
              </Label>
              <Badge variant="outline" className="text-[11px] py-0 px-1.5 font-mono bg-orange-500/5 border-orange-500/20 text-orange-600 dark:text-orange-400">
                {filters.minApproachPct === 0 ? "不限" : `≥ ${filters.minApproachPct}%`}
              </Badge>
            </div>
            <Slider
              value={[filters.minApproachPct]}
              min={0}
              max={100}
              step={5}
              onValueChange={(v) => setFilters({ ...filters, minApproachPct: v[0] ?? 0 })}
              className="w-full"
            />
            <div className="flex justify-between text-[10px] text-muted-foreground">
              <span>0% (不限)</span>
              <span>100% (回到起冲点)</span>
            </div>
          </div>

          {/* 距事件天数 */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <Label className="text-xs flex items-center gap-1.5">
                <Clock className="w-3.5 h-3.5 text-blue-500" />
                距事件最大天数
                <span className="text-muted-foreground font-normal">(交易日)</span>
              </Label>
              <Badge variant="outline" className="text-[11px] py-0 px-1.5 font-mono bg-blue-500/5 border-blue-500/20 text-blue-600 dark:text-blue-400">
                ≤ {filters.maxDaysSinceEvent} 天
              </Badge>
            </div>
            <Slider
              value={[filters.maxDaysSinceEvent]}
              min={1}
              max={10}
              step={1}
              onValueChange={(v) => setFilters({ ...filters, maxDaysSinceEvent: v[0] ?? 10 })}
              className="w-full"
            />
            <div className="flex justify-between text-[10px] text-muted-foreground">
              <span>1 天（最新）</span>
              <span>10 天（窗口全量）</span>
            </div>
          </div>

          {/* 冲高幅度下限 */}
          <div className="space-y-2 md:col-span-2">
            <div className="flex items-center justify-between">
              <Label className="text-xs flex items-center gap-1.5">
                <TrendingUp className="w-3.5 h-3.5 text-rose-500" />
                冲高幅度下限
                <span className="text-muted-foreground font-normal">(盘中最高/前收, 池内最低 8%)</span>
              </Label>
              <Badge variant="outline" className="text-[11px] py-0 px-1.5 font-mono bg-rose-500/5 border-rose-500/20 text-rose-600 dark:text-rose-400">
                {filters.minSpikePct === 8 ? "不限 (≥8%)" : `≥ ${filters.minSpikePct}%`}
              </Badge>
            </div>
            <Slider
              value={[filters.minSpikePct]}
              min={8}
              max={30}
              step={0.5}
              onValueChange={(v) => setFilters({ ...filters, minSpikePct: v[0] ?? 8 })}
              className="w-full"
            />
            <div className="flex justify-between text-[10px] text-muted-foreground">
              <span>8% (池内全量)</span>
              <span>30%</span>
            </div>
          </div>
        </div>
      </FilterGroup>

      <Separator />

      {/* 组 2：基本面（默认折叠） */}
      <FilterGroup title="基本面筛选" icon={PieChart} open={basicOpen} onOpenChange={setBasicOpen} count={basicCount}>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {/* 市值上限 */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <Label className="text-xs flex items-center gap-1.5">
                <PieChart className="w-3.5 h-3.5 text-purple-500" />
                最大市值上限
                <span className="text-muted-foreground font-normal">(亿)</span>
              </Label>
              <Badge variant="outline" className="text-[11px] py-0 px-1.5 font-mono bg-purple-500/5 border-purple-500/20 text-purple-600 dark:text-purple-400">
                {filters.maxMarketCap === 0 ? "不限" : `≤ ${filters.maxMarketCap} 亿`}
              </Badge>
            </div>
            <Slider
              value={[filters.maxMarketCap]}
              min={0}
              max={10000}
              step={50}
              onValueChange={(v) => setFilters({ ...filters, maxMarketCap: v[0] ?? 0 })}
              className="w-full"
            />
            <div className="flex items-center justify-between gap-2 text-[10px] text-muted-foreground">
              <span>0 (不限)</span>
              <Input
                type="number"
                min={0}
                max={10000}
                value={filters.maxMarketCap}
                onChange={(e) => {
                  const v = Math.max(0, Math.min(10000, Number(e.target.value) || 0));
                  setFilters({ ...filters, maxMarketCap: v });
                }}
                className="h-6 w-20 text-[11px] font-mono"
                aria-label="市值上限数值输入"
              />
              <span>10000 亿</span>
            </div>
          </div>

          {/* 换手率下限 */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <Label className="text-xs flex items-center gap-1.5">
                <Activity className="w-3.5 h-3.5 text-emerald-500" />
                最小换手率
                <span className="text-muted-foreground font-normal">(%)</span>
              </Label>
              <Badge variant="outline" className="text-[11px] py-0 px-1.5 font-mono bg-emerald-500/5 border-emerald-500/20 text-emerald-600 dark:text-emerald-400">
                ≥ {filters.minTurnover.toFixed(1)}%
              </Badge>
            </div>
            <Slider
              value={[filters.minTurnover]}
              min={0}
              max={50}
              step={0.5}
              onValueChange={(v) => setFilters({ ...filters, minTurnover: v[0] ?? 0 })}
              className="w-full"
            />
            <div className="flex justify-between text-[10px] text-muted-foreground">
              <span>0%</span>
              <span>50%</span>
            </div>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mt-4">
          {/* 量比下限 */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <Label className="text-xs flex items-center gap-1.5">
                <Zap className="w-3.5 h-3.5 text-amber-500" />
                量比下限
              </Label>
              <Badge variant="outline" className="text-[11px] py-0 px-1.5 font-mono bg-amber-500/5 border-amber-500/20 text-amber-600 dark:text-amber-400">
                ≥ {filters.minVolumeRatio.toFixed(1)}
              </Badge>
            </div>
            <Slider
              value={[filters.minVolumeRatio]}
              min={0}
              max={10}
              step={0.1}
              onValueChange={(v) => setFilters({ ...filters, minVolumeRatio: v[0] ?? 0 })}
              className="w-full"
            />
            <div className="flex justify-between text-[10px] text-muted-foreground">
              <span>0</span>
              <span>10</span>
            </div>
          </div>

          {/* 排除规则：ST + 历史高位（Task 69，与回踩选股页统一口径） */}
          <div className="space-y-2">
            <Label className="text-xs flex items-center gap-1.5">
              <Filter className="w-3.5 h-3.5 text-rose-500" />
              排除规则
            </Label>
            <div className="flex items-center gap-2 h-[36px] px-3 rounded-md border border-border bg-background">
              <Checkbox
                id="spike-exclude-st"
                checked={filters.excludeST}
                onCheckedChange={(v) => setFilters({ ...filters, excludeST: v === true })}
              />
              <Label htmlFor="spike-exclude-st" className="text-xs cursor-pointer">
                排除 ST / *ST 股票
                <span className="text-[10px] text-muted-foreground ml-1">(池源已剔除，双保险)</span>
              </Label>
            </div>
            <div className="flex items-center gap-2 h-[36px] px-3 rounded-md border border-border bg-background">
              <Checkbox
                id="spike-exclude-high-zone"
                checked={filters.excludeHighZone}
                onCheckedChange={(v) => setFilters({ ...filters, excludeHighZone: v === true })}
              />
              <Label
                htmlFor="spike-exclude-high-zone"
                className="text-xs cursor-pointer"
                title="现价距近一年（250 交易日）最高点回撤 ≤15%，或较近一年最低点涨幅 ≥60%（本轮翻倍级行情仍处高位、获利盘沉重），任一命中即视为处于历史高位区，默认排除——高位接力风险大，回落承接结构弱"
              >
                排除历史高位股（距高点≤15% 或 较低点≥60%）
              </Label>
            </div>
          </div>
        </div>
      </FilterGroup>

      <Separator />

      {/* 组 3：价格与板块（默认折叠） */}
      <FilterGroup title="价格与板块" icon={SlidersHorizontal} open={priceBoardOpen} onOpenChange={setPriceBoardOpen} count={priceBoardCount}>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {/* 价格区间 */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <Label className="text-xs flex items-center gap-1.5">
                <Target className="w-3.5 h-3.5 text-cyan-500" />
                价格区间
                <span className="text-muted-foreground font-normal">(元, 0=不限)</span>
              </Label>
              <Badge variant="outline" className="text-[11px] py-0 px-1.5 font-mono bg-cyan-500/5 border-cyan-500/20 text-cyan-600 dark:text-cyan-400">
                {filters.minPrice === 0 && filters.maxPrice === 0
                  ? "不限"
                  : `${filters.minPrice || 0} ~ ${filters.maxPrice === 0 ? "∞" : filters.maxPrice}`}
              </Badge>
            </div>
            <div className="flex items-center gap-2">
              <Input
                type="number"
                min={0}
                value={filters.minPrice === 0 ? "" : filters.minPrice}
                placeholder="最低"
                onChange={(e) => {
                  const v = Math.max(0, Number(e.target.value) || 0);
                  setFilters({ ...filters, minPrice: v });
                }}
                className="h-7 text-xs font-mono"
                aria-label="最低价格"
              />
              <span className="text-muted-foreground text-xs">~</span>
              <Input
                type="number"
                min={0}
                value={filters.maxPrice === 0 ? "" : filters.maxPrice}
                placeholder="最高"
                onChange={(e) => {
                  const v = Math.max(0, Number(e.target.value) || 0);
                  setFilters({ ...filters, maxPrice: v });
                }}
                className="h-7 text-xs font-mono"
                aria-label="最高价格"
              />
            </div>
          </div>

          {/* 今日涨跌幅区间 */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <Label className="text-xs flex items-center gap-1.5">
                <TrendingUp className="w-3.5 h-3.5 text-rose-500" />
                今日涨跌幅区间
                <span className="text-muted-foreground font-normal">(%)</span>
              </Label>
              <Badge variant="outline" className="text-[11px] py-0 px-1.5 font-mono bg-rose-500/5 border-rose-500/20 text-rose-600 dark:text-rose-400">
                {filters.minTodayChangePct}% ~ {filters.maxTodayChangePct}%
              </Badge>
            </div>
            <Slider
              value={[filters.minTodayChangePct, filters.maxTodayChangePct]}
              min={-20}
              max={20}
              step={0.5}
              onValueChange={(v) =>
                setFilters({
                  ...filters,
                  minTodayChangePct: v[0] ?? -20,
                  maxTodayChangePct: v[1] ?? 20,
                })
              }
              className="w-full"
            />
            <div className="flex items-center justify-between gap-2 text-[10px]">
              <span className="text-muted-foreground">-20%</span>
              <div className="flex gap-1">
                <button
                  onClick={() =>
                    setFilters({
                      ...filters,
                      minTodayChangePct: 0,
                      maxTodayChangePct: 20,
                    })
                  }
                  className="px-1.5 py-0.5 rounded border border-border text-muted-foreground hover:bg-muted text-[10px]"
                >
                  今日反弹
                </button>
                <button
                  onClick={() =>
                    setFilters({
                      ...filters,
                      minTodayChangePct: -20,
                      maxTodayChangePct: 0,
                    })
                  }
                  className="px-1.5 py-0.5 rounded border border-border text-muted-foreground hover:bg-muted text-[10px]"
                >
                  今日下跌
                </button>
              </div>
              <span className="text-muted-foreground">+20%</span>
            </div>
          </div>
        </div>

        <div className="space-y-2 mt-4">
          <Label className="text-xs flex items-center gap-1.5">
            <Layers className="w-3.5 h-3.5 text-violet-500" />
            板块类型
            <span className="text-muted-foreground font-normal">(按代码前缀自动判断)</span>
          </Label>
          <div className="flex flex-wrap items-center gap-3">
            {[
              { type: "10%", label: "主板 (10%)", hint: "60/00 开头" },
              { type: "20%", label: "创业板/科创板 (20%)", hint: "30/688 开头" },
            ].map(({ type, label, hint }) => {
              const checked = filters.boardTypes.includes(type);
              return (
                <div
                  key={type}
                  className={`flex items-center gap-2 h-[34px] px-3 rounded-md border transition-colors ${
                    checked
                      ? "border-violet-500/40 bg-violet-500/5"
                      : "border-border bg-background"
                  }`}
                >
                  <Checkbox
                    id={`spike-board-${type}`}
                    checked={checked}
                    onCheckedChange={() => toggleBoardType(type)}
                  />
                  <Label htmlFor={`spike-board-${type}`} className="text-xs cursor-pointer flex items-center gap-1.5">
                    <span className="font-medium">{label}</span>
                    <span className="text-[10px] text-muted-foreground">{hint}</span>
                  </Label>
                </div>
              );
            })}
            <span className="text-[10px] text-muted-foreground">北交所已在池源剔除</span>
            {filters.boardTypes.length === 0 && (
              <span className="text-[11px] text-amber-600 dark:text-amber-400">
                未选中任何板块，将不显示结果
              </span>
            )}
          </div>
        </div>
      </FilterGroup>

      {/* 重置 */}
      <div className="flex items-center justify-between pt-1">
        <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
          <SlidersHorizontal className="w-3 h-3" />
          <span>筛选条件自动保存到本地，刷新后保留</span>
        </div>
        <Button
          variant="ghost"
          size="sm"
          onClick={onReset}
          disabled={isDefault}
          className="h-7 text-[11px] gap-1"
        >
          <RotateCcw className="w-3 h-3" />
          重置默认
        </Button>
      </div>
    </div>
  );
}

// ── Main component ─────────────────────────────────────

export function SpikePullbackScreener({ onSelectStock }: { onSelectStock?: (symbol: string) => void }) {
  const [result, setResult] = useState<SpikeResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastFetchTime, setLastFetchTime] = useState("");
  const [isFromCache, setIsFromCache] = useState(false);

  const [searchTerm, setSearchTerm] = useState("");
  // 类型筛选默认「炸板」（用户指定：炸板/触板回落是一期回测验证过的主力池，纯冲高按需切换）
  const [kindFilter, setKindFilter] = useState<KindFilter>("zb");
  const [minPullback, setMinPullback] = useState(0);
  const [recommendedOnly, setRecommendedOnly] = useState(false);
  // 概念筛选（两种互斥模式，对齐回踩选股页）：
  // ① 关键词模式 conceptKeyword：面板点击填入完整概念名 / 自由输入模糊词，
  //    概念名包含匹配 + 自动分词扩展，多词空格分隔任一命中
  // ② 归类模式 conceptCategory：面板「热点主题」大类点击（如 医药医疗），
  //    个股任一概念归类命中即入选，比单一概念更宽的整类筛选口径
  const [conceptKeyword, setConceptKeyword] = useState<string | null>(null);
  const [conceptCategory, setConceptCategory] = useState<string | null>(null);
  // 高级筛选（对齐回踩选股页 FilterPanel；筛选条件/面板展开态持久化到本地）
  const [filters, setFilters] = useState<SpikeFilters>(() => loadSpikeFilters());
  const [filtersExpanded, setFiltersExpanded] = useState<boolean>(() => {
    const ui = readSpikeUiState();
    return ui.filtersExpanded !== undefined ? Boolean(ui.filtersExpanded) : false;
  });
  const [sortField, setSortField] = useState<SortField>("approachPct");
  const [sortAsc, setSortAsc] = useState(false);
  const [expandedSymbol, setExpandedSymbol] = useState<string | null>(null);
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState(PAGE_SIZE_DEFAULT);
  const isFirstRender = useRef(true);

  const handleSelectHotConcept = useCallback((c: string | null) => {
    setConceptKeyword(c);
    setConceptCategory(null);
    setCurrentPage(1);
  }, []);
  const handleSelectHotCategory = useCallback((id: string | null) => {
    setConceptCategory(id);
    setConceptKeyword(null);
    setCurrentPage(1);
  }, []);
  const handleConceptKeywordChange = useCallback((v: string) => {
    setConceptKeyword(v || null);
    setConceptCategory(null);
    setCurrentPage(1);
  }, []);

  // 当前激活的归类元信息（null = 未按大类筛选）
  const conceptCategoryInfo = useMemo(
    () => (conceptCategory ? getConceptCategory(conceptCategory) : null),
    [conceptCategory]
  );

  // 关键词分词（空格/竖线/逗号等分隔，任一命中 OR 语义）
  const conceptKeywords = useMemo(
    () => (conceptKeyword ?? "").trim().split(/[\s|/、,，]+/).filter(Boolean),
    [conceptKeyword]
  );

  // 关键词模式下的归类提示：单一关键词命中一个大类时，提示可切换为整类筛选
  // （如输入「医疗」→ 可一键切换到「医药医疗」整类口径；其他/未知类不提示）
  const keywordCategoryHint = useMemo(() => {
    if (conceptKeywords.length !== 1 || conceptCategory) return null;
    const cat = getConceptCategory(classifyConcept(conceptKeywords[0]));
    return cat.id === "other" ? null : cat;
  }, [conceptKeywords, conceptCategory]);

  // 概念词表（候选池全部个股的全量概念族）：数据驱动分词的形态素来源
  const conceptVocab = useMemo(() => {
    const set = new Set<string>();
    for (const s of result?.stocks ?? []) {
      conceptsOf(s).forEach(c => c && set.add(c));
    }
    return [...set];
  }, [result]);

  // 每个关键词的自动分词扩展（如点击「机器人执行器」→ 词根「机器人」），
  // 全名仍是第一优先 token；命中全名或任一词根即入选
  const conceptKeywordTokens = useMemo(
    () =>
      conceptKeywords.map(kw => ({
        kw,
        tokens: extractConceptTokens(kw, conceptVocab),
      })),
    [conceptKeywords, conceptVocab]
  );

  // 展示用词根列表（去重、去掉与关键词本身相同的词根）
  const conceptTokenDisplay = useMemo(
    () =>
      [...new Set(conceptKeywordTokens.flatMap(x => x.tokens))].filter(
        t => !conceptKeywords.includes(t)
      ),
    [conceptKeywordTokens]
  );

  const cacheKey = "spike-pullback-screener";

  // 恢复上次结果与 UI 状态
  useEffect(() => {
    try {
      const saved = localStorage.getItem(LAST_RESULT_KEY);
      if (saved) {
        const parsed = JSON.parse(saved) as SpikeResult;
        if (parsed?.success) { setResult(parsed); setIsFromCache(true); }
      }
      setSearchTerm(localStorage.getItem(LAST_SEARCH_KEY) ?? "");
      setPageSize(Number(localStorage.getItem(LAST_PAGE_SIZE_KEY)) || PAGE_SIZE_DEFAULT);
    } catch {}
  }, []);

  const fetchData = useCallback(async (forceRefresh = false) => {
    const cachedResult = getCachedData<SpikeResult>(cacheKey);
    const hasFreshCache = cachedResult && isCacheFresh(cacheKey, 600_000);
    if (!hasFreshCache || forceRefresh) {
      if (forceRefresh) setRefreshing(true);
      setLoading(true);
    } else {
      setResult(cachedResult);
      setIsFromCache(true);
    }
    setError(null);
    try {
      const data: SpikeResult = await cachedFetch<SpikeResult>(
        cacheKey,
        async () => {
          const res = await fetch(`/api/stock/spike-pullback${forceRefresh ? "?refresh=1" : ""}`);
          if (!res.ok) throw new Error("冲高回落分析失败");
          return res.json();
        },
        forceRefresh ? 0 : 600_000
      );
      if (data.success) {
        setResult(data);
        setLastFetchTime(new Date().toLocaleTimeString("zh-CN"));
        setIsFromCache(Boolean(data.cached));
        try { localStorage.setItem(LAST_RESULT_KEY, JSON.stringify(data)); } catch {}
      } else {
        setError(data.error || "冲高回落分析失败");
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "网络错误");
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => { fetchData(); }, [fetchData]);

  useEffect(() => {
    if (isFirstRender.current) { isFirstRender.current = false; return; }
    setCurrentPage(1);
  }, [searchTerm, kindFilter, minPullback, recommendedOnly, conceptKeyword, conceptCategory, filters, sortField, sortAsc]);

  useEffect(() => {
    try { localStorage.setItem(LAST_SEARCH_KEY, searchTerm); } catch {}
  }, [searchTerm]);

  useEffect(() => {
    try { localStorage.setItem(LAST_PAGE_SIZE_KEY, String(pageSize)); } catch {}
  }, [pageSize]);

  // 筛选条件 + 面板展开态持久化
  useEffect(() => {
    try { localStorage.setItem(SPIKE_FILTERS_KEY, JSON.stringify(filters)); } catch {}
  }, [filters]);

  useEffect(() => {
    writeSpikeUiState({ filtersExpanded });
  }, [filtersExpanded]);

  const isDefaultFilters = useMemo(
    () => JSON.stringify(filters) === JSON.stringify(DEFAULT_SPIKE_FILTERS),
    [filters]
  );
  const handleResetFilters = useCallback(() => {
    setFilters({ ...DEFAULT_SPIKE_FILTERS, boardTypes: [...DEFAULT_SPIKE_FILTERS.boardTypes] });
  }, []);

  // ── 过滤 + 排序 ───────────────────────────────────────
  const filteredStocks = useMemo(() => {
    let list = result?.stocks ?? [];
    const term = searchTerm.trim().toLowerCase();
    if (term) list = list.filter(s => s.symbol.includes(term) || s.name.toLowerCase().includes(term));
    if (kindFilter === "zb") list = list.filter(s => s.touchedBoard);
    if (kindFilter === "surge") list = list.filter(s => !s.touchedBoard);
    if (minPullback > 0) list = list.filter(s => s.pullbackPct >= minPullback);
    if (recommendedOnly) list = list.filter(s => s.recommended);
    // 概念关键词模式：概念名包含匹配 + 长词自动分词，多词空格分隔任一命中
    //（全量概念族 allConcepts 优先参与匹配：top6 截断会漏真实归属）
    if (conceptKeywordTokens.length > 0) {
      list = list.filter(s => {
        const lowerNames = conceptsOf(s).map(c => c.toLowerCase());
        return conceptKeywordTokens.some(({ kw, tokens }) =>
          [kw, ...tokens].some(t => lowerNames.some(n => n.includes(t.toLowerCase())))
        );
      });
    }
    // 概念归类模式：个股任一概念归类命中该大类即入选（如「医药医疗」→
    // 中药概念/创新药/生物疫苗…整族命中，比单一概念更宽的口径）
    if (conceptCategory) {
      list = list.filter(s => conceptsOf(s).some(c => classifyConcept(c) === conceptCategory));
    }
    // 高级筛选（SpikeFilterPanel）
    if (filters.minApproachPct > 0) list = list.filter(s => s.approachPct >= filters.minApproachPct);
    if (filters.maxDaysSinceEvent < DEFAULT_SPIKE_FILTERS.maxDaysSinceEvent) {
      list = list.filter(s => s.daysSinceLimitUp <= filters.maxDaysSinceEvent);
    }
    if (filters.minSpikePct > DEFAULT_SPIKE_FILTERS.minSpikePct) {
      list = list.filter(s => s.limitUpPct >= filters.minSpikePct);
    }
    if (filters.maxMarketCap > 0) list = list.filter(s => s.marketCap <= filters.maxMarketCap);
    if (filters.minTurnover > 0) list = list.filter(s => s.turnover >= filters.minTurnover);
    if (filters.minVolumeRatio > 0) list = list.filter(s => s.volumeRatio >= filters.minVolumeRatio);
    if (filters.excludeST) list = list.filter(s => !s.name.includes("ST"));
    // Task 69: 排除历史高位区个股（距一年高点 ≤15% 或 较一年低点 ≥60%，服务端预计算）
    // atHighZone 缺省（旧缓存 / K 线不足）时不排除——无法判定则保留，避免误杀
    if (filters.excludeHighZone) list = list.filter(s => !s.atHighZone);
    if (filters.minPrice > 0) list = list.filter(s => s.currentPrice >= filters.minPrice);
    if (filters.maxPrice > 0) list = list.filter(s => s.currentPrice <= filters.maxPrice);
    if (filters.minTodayChangePct > DEFAULT_SPIKE_FILTERS.minTodayChangePct) {
      list = list.filter(s => s.currentChangePct >= filters.minTodayChangePct);
    }
    if (filters.maxTodayChangePct < DEFAULT_SPIKE_FILTERS.maxTodayChangePct) {
      list = list.filter(s => s.currentChangePct <= filters.maxTodayChangePct);
    }
    if (filters.boardTypes.length === 0) return [];
    list = list.filter(s => filters.boardTypes.includes(boardTypeOf(s.symbol)));
    const dir = sortAsc ? 1 : -1;
    const val = (s: SpikeStock): number => {
      switch (sortField) {
        case "approachPct": return s.approachPct;
        case "pullbackPct": return s.pullbackPct;
        case "daysSince": return -s.daysSinceLimitUp; // 新鲜事件在前
        case "score": return s.recommendScore?.total ?? -1;
        case "recommended": return (s.recommended ? 1000 : 0) + (s.recommendScore?.total ?? 0); // 荐在前列内按评分
        case "spikePct": return s.limitUpPct;
        case "changePct": return s.currentChangePct;
      }
    };
    return [...list].sort((a, b) => (val(a) - val(b)) * dir);
  }, [result, searchTerm, kindFilter, minPullback, recommendedOnly, conceptKeywordTokens, conceptCategory, filters, sortField, sortAsc]);

  // 热点概念在当前选股池内的命中数（全量概念归属统计，传给热点面板 chips 展示，
  // 让「期内上榜最多」等概念点击前就能看到池内有几只，避免点了才发现 0 命中）
  const poolConceptHits = useMemo(() => {
    const m = new Map<string, number>();
    for (const s of result?.stocks ?? []) {
      for (const c of s.allConcepts ?? s.concepts ?? []) m.set(c, (m.get(c) || 0) + 1);
    }
    return m;
  }, [result]);

  const totalPages = Math.max(1, Math.ceil(filteredStocks.length / pageSize));
  const page = Math.min(currentPage, totalPages);
  const pageStocks = filteredStocks.slice((page - 1) * pageSize, page * pageSize);

  const handleCsvExport = useCallback(() => {
    const header = ["代码", "名称", "来源", "事件日", "冲高幅度%", "冲高点", "起冲点", "现价", "今日涨幅%", "回落深度%", "回踩进度%", "距事件日", "最大回落%", "距一年高点%", "较一年低点%", "高位区", "概念", "换手%", "量比", "市值(亿)", "评分", "星级", "荐"];
    const rows = filteredStocks.map(s => [
      s.symbol, s.name, s.touchedBoard ? "炸板" : "冲高", s.limitUpDate,
      s.limitUpPct.toFixed(2), s.limitUpClose.toFixed(2), s.preLimitUpClose.toFixed(2),
      s.currentPrice.toFixed(2), s.currentChangePct.toFixed(2),
      s.pullbackPct.toFixed(2), s.approachPct.toFixed(0), String(s.daysSinceLimitUp),
      s.maxPullbackPct.toFixed(2),
      s.distFromYearHighPct !== undefined ? s.distFromYearHighPct.toFixed(1) : "",
      s.gainFromYearLowPct !== undefined ? s.gainFromYearLowPct.toFixed(1) : "",
      s.atHighZone === undefined ? "" : s.atHighZone ? "是" : "否",
      (s.allConcepts ?? s.concepts ?? []).join("|"),
      s.turnover.toFixed(2), s.volumeRatio.toFixed(2), s.marketCap.toFixed(1),
      s.recommendScore ? s.recommendScore.total.toFixed(1) : "", s.recommendScore?.grade ?? "",
      s.recommended ? "是" : "否",
    ]);
    const csv = "\uFEFF" + [header, ...rows].map(r => r.map(v => `"${String(v).replace(/"/g, '""')}"`).join(",")).join("\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `冲高回落选股_${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }, [filteredStocks]);

  const summary = result?.summary;
  const meta = result?.recommendMeta;
  const curFilterDesc = `当前筛选：${kindFilter === "all" ? "全部" : kindFilter === "zb" ? "炸板" : "纯冲高"} · 回落≥${minPullback}%${recommendedOnly ? " · 只看荐" : ""}`;

  const handleHeadSort = useCallback((f: SortField) => {
    if (sortField === f) {
      setSortAsc(v => !v);
    } else {
      setSortField(f);
      setSortAsc(false);
    }
  }, [sortField]);

  return (
    <div className="flex flex-col gap-4">
      {/* 标题栏 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 flex-wrap">
          <h2 className="text-base font-semibold flex items-center gap-1.5">
            <TrendingDown className="w-4 h-4 text-orange-500" />
            冲高回落选股
            <Badge variant="outline" className="text-[10px] h-4 px-1 bg-orange-500/10 text-orange-600 dark:text-orange-400 border-orange-500/25">冲高≥8%·未封板·已回落</Badge>
          </h2>
          <span className="text-xs text-muted-foreground">
            近 10 个交易日 · 锚=事件日盘中最高价 · 与涨停回踩（封板池）互补
            {lastFetchTime && ` · 更新于 ${lastFetchTime}${isFromCache ? "（缓存）" : ""}`}
          </span>
        </div>
        <Button variant="outline" size="sm" className="h-8 text-xs gap-1.5" onClick={() => fetchData(true)} disabled={refreshing || loading}>
          {refreshing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
          刷新
        </Button>
      </div>

      {loading && !result ? (
        <LoadingSkeleton />
      ) : error && !result ? (
        <Card>
          <CardContent className="p-8 flex flex-col items-center gap-3 text-center">
            <AlertCircle className="w-10 h-10 text-destructive" />
            <div className="text-sm text-muted-foreground max-w-md">{error}</div>
            <Button variant="outline" size="sm" onClick={() => fetchData(true)} className="gap-1.5">
              <RefreshCw className="w-3.5 h-3.5" /> 重试
            </Button>
          </CardContent>
        </Card>
      ) : (
        <>
          {/* 池子概览 */}
          {summary && <SummaryCard summary={summary} stocks={result?.stocks ?? []} />}
          {summary && <PoolHealthBar summary={summary} />}
          <BacktestHint />

          {/* 荐标依据 */}
          {meta && (
            <Card className="border-dashed">
              <CardContent className="p-3">
                <RecommendMetaCard meta={meta} />
              </CardContent>
            </Card>
          )}

          {/* 筛选栏 */}
          <div className="flex flex-wrap items-center gap-3 px-1">
            <div className="relative w-44 sm:w-56">
              <Input value={searchTerm} onChange={e => setSearchTerm(e.target.value)} placeholder="搜索代码/名称..." className="h-8 text-xs pr-7" />
              {searchTerm && (
                <button onClick={() => setSearchTerm("")} aria-label="清空搜索" className="absolute right-2 top-1/2 -translate-y-1/2">
                  <X className="w-3 h-3 text-muted-foreground" />
                </button>
              )}
            </div>
            <div className="flex items-center border border-border rounded-md overflow-hidden">
              {([["all", "全部"], ["zb", "炸板"], ["surge", "纯冲高"]] as [KindFilter, string][]).map(([k, label]) => (
                <button key={k} onClick={() => setKindFilter(k)}
                  className={`px-2.5 py-1 text-xs font-medium transition-colors ${kindFilter === k ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground"}`}>
                  {label}
                </button>
              ))}
            </div>
            <div className="flex items-center gap-2 w-44">
              <span className="text-xs text-muted-foreground whitespace-nowrap">回落≥{minPullback}%</span>
              <Slider value={[minPullback]} min={0} max={30} step={1} onValueChange={(v) => setMinPullback(v[0] ?? 0)} className="flex-1" aria-label="最小回落深度" />
            </div>
            <div className="flex items-center gap-1.5 text-xs">
              <Checkbox
                id="spike-recommended-only"
                checked={recommendedOnly}
                onCheckedChange={(v) => setRecommendedOnly(v === true)}
                className="size-3.5 rounded"
                aria-label="只看荐标"
              />
              <label htmlFor="spike-recommended-only" className="cursor-pointer select-none text-muted-foreground hover:text-foreground">
                只看「荐」
              </label>
            </div>
            <div className="flex items-center gap-1.5">
              <span className="text-xs text-muted-foreground">排序</span>
              <select value={sortField} onChange={e => setSortField(e.target.value as SortField)}
                className="h-8 text-xs rounded-md border border-border bg-background px-2" aria-label="排序字段">
                {SORT_FIELDS.map(f => <option key={f.key} value={f.key}>{f.label}</option>)}
              </select>
              <Button
                variant="ghost"
                size="sm"
                className="h-7 w-7 p-0"
                onClick={() => setSortAsc(v => !v)}
                title={sortAsc ? "当前升序，点击改降序" : "当前降序，点击改升序"}
                aria-label="切换升降序"
              >
                {sortAsc ? <ArrowUp className="w-3.5 h-3.5" /> : <ArrowDown className="w-3.5 h-3.5" />}
              </Button>
            </div>
            <button
              onClick={() => setFiltersExpanded(v => !v)}
              aria-expanded={filtersExpanded}
              className={`flex items-center gap-1.5 h-8 px-2.5 rounded-md border text-xs font-medium transition-colors ${
                filtersExpanded || !isDefaultFilters
                  ? "border-primary/40 bg-primary/5 text-primary"
                  : "border-border bg-background text-muted-foreground hover:text-foreground"
              }`}
              title="高级筛选：回踩进度/距事件/冲高幅度/市值/换手/量比/价格/涨跌幅/板块"
            >
              <SlidersHorizontal className="w-3.5 h-3.5" />
              高级筛选
              {!isDefaultFilters && (
                <Badge variant="secondary" className="text-[10px] py-0 px-1.5 h-4 bg-primary/10 text-primary">已调整</Badge>
              )}
              {filtersExpanded ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
            </button>
            <div className="ml-auto flex items-center gap-2">
              <select value={pageSize} onChange={e => setPageSize(Number(e.target.value))}
                className="h-8 text-xs rounded-md border border-border bg-background px-2" aria-label="每页条数">
                {[20, 50, 100].map(n => <option key={n} value={n}>{n} 条/页</option>)}
              </select>
              <Button variant="outline" size="sm" className="h-8 text-xs gap-1.5" onClick={handleCsvExport} disabled={filteredStocks.length === 0}>
                <Download className="w-3.5 h-3.5" /> 导出CSV
              </Button>
            </div>
          </div>

          {/* 高级筛选面板（复制回踩选股页，字段按冲高回落适配；条件自动保存） */}
          <Collapsible open={filtersExpanded} onOpenChange={setFiltersExpanded}>
            <CollapsibleContent>
              <Card>
                <CardContent className="p-4">
                  <SpikeFilterPanel
                    filters={filters}
                    setFilters={setFilters}
                    onReset={handleResetFilters}
                    isDefault={isDefaultFilters}
                  />
                </CardContent>
              </Card>
            </CollapsibleContent>
          </Collapsible>

          {/* 近 8 日热点概念（每日涨幅前八，板块共振的市况参照；点击概念可筛选下方股票，点击热点主题按大类整类筛选） */}
          <HotConceptsPanel
            selectedConcept={conceptKeyword}
            onSelectConcept={handleSelectHotConcept}
            selectedCategoryId={conceptCategory}
            onSelectCategory={handleSelectHotCategory}
            poolHitCounts={poolConceptHits}
          />

          {/* 概念筛选行（常驻：面板点击填入完整概念名 / 关键词模糊匹配 / 热点主题大类整类筛选） */}
          <div
            className={`flex items-center justify-between flex-wrap gap-2 rounded-lg border px-3 py-2 ${
              conceptKeywords.length > 0 || conceptCategoryInfo
                ? "border-amber-500/30 bg-amber-500/5"
                : "border-border/50 bg-background"
            }`}
          >
            <div className="flex items-center gap-2 text-xs flex-wrap min-w-0">
              <Flame
                className={`w-3.5 h-3.5 shrink-0 ${
                  conceptKeywords.length > 0 || conceptCategoryInfo ? "text-amber-500" : "text-muted-foreground/50"
                }`}
              />
              <span className="text-muted-foreground shrink-0">概念筛选</span>
              <Input
                value={conceptKeyword ?? ""}
                onChange={e => handleConceptKeywordChange(e.target.value)}
                placeholder="关键词模糊匹配，如：医疗"
                className="h-7 w-44 text-xs"
                aria-label="概念关键词筛选"
              />
              <span className="text-[11px] text-muted-foreground">
                概念名包含匹配 + 长词自动分词，多词空格分隔任一命中；点击上方热点概念快速填入，或点「热点主题」按大类整类筛选
              </span>
            </div>
            {(conceptKeywords.length > 0 || conceptCategoryInfo) && (
              <div className="flex items-center gap-2 text-xs flex-wrap">
                {conceptCategoryInfo ? (
                  <>
                    <Badge
                      variant="outline"
                      className="bg-amber-500/10 border-amber-500/40 text-amber-600 dark:text-amber-400 gap-1.5 max-w-[260px]"
                    >
                      <span className={`h-2 w-2 rounded-full shrink-0 ${conceptCategoryInfo.dot}`} aria-hidden />
                      归类「{conceptCategoryInfo.name}」
                    </Badge>
                    <span className="text-[11px] text-muted-foreground">
                      整类匹配 · <span className="font-mono font-semibold text-foreground">{filteredStocks.length}</span> 只（与其他筛选条件叠加）
                    </span>
                  </>
                ) : (
                  <>
                    <Badge
                      variant="outline"
                      className="bg-amber-500/10 border-amber-500/40 text-amber-600 dark:text-amber-400 max-w-[220px] truncate"
                    >
                      {conceptKeyword}
                    </Badge>
                    {conceptTokenDisplay.length > 0 && (
                      <span className="flex items-center gap-1 text-[11px] text-muted-foreground">
                        自动分词
                        {conceptTokenDisplay.map(t => (
                          <Badge
                            key={t}
                            variant="outline"
                            className="h-5 px-1.5 text-[10px] font-normal text-muted-foreground"
                          >
                            {t}
                          </Badge>
                        ))}
                      </span>
                    )}
                    {keywordCategoryHint && (
                      <Button
                        variant="outline"
                        size="sm"
                        className="h-6 px-2 text-[11px] gap-1 text-muted-foreground"
                        onClick={() => handleSelectHotCategory(keywordCategoryHint.id)}
                        title={`「${conceptKeyword}」属于大类「${keywordCategoryHint.name}」\n切换为整类匹配（命中该大类下全部概念，口径更宽）`}
                      >
                        <Layers className="w-3 h-3" />
                        按大类「{keywordCategoryHint.name}」筛选
                      </Button>
                    )}
                    <span className="text-[11px] text-muted-foreground">
                      匹配 <span className="font-mono font-semibold text-foreground">{filteredStocks.length}</span> 只（与其他筛选条件叠加）
                    </span>
                  </>
                )}
                <Button
                  variant="outline"
                  size="sm"
                  className="h-7 text-xs gap-1 shrink-0"
                  onClick={() => {
                    if (conceptCategoryInfo) handleSelectHotCategory(null);
                    else handleConceptKeywordChange("");
                  }}
                >
                  <X className="w-3 h-3" />
                  清除
                </Button>
              </div>
            )}
          </div>

          {/* 股票表格 */}
          <Card>
            <CardContent className="p-0">
              <div className="overflow-x-auto max-h-[1300px] overflow-y-auto spike-screener-scroll">
                <Table>
                  <TableHeader>
                    <TableRow className="hover:bg-transparent">
                      <TableHead className="w-[110px] text-xs">代码 / 名称</TableHead>
                      <TableHead className="w-10 text-xs text-center">
                        <HeadSortButton label="荐" field="recommended" sortField={sortField} sortAsc={sortAsc} onSort={handleHeadSort} />
                      </TableHead>
                      <TableHead className="text-xs">概念</TableHead>
                      <TableHead className="text-xs">事件日</TableHead>
                      <TableHead className="text-xs text-right">冲高</TableHead>
                      <TableHead className="text-xs text-right">现价</TableHead>
                      <TableHead className="text-xs text-right">回落</TableHead>
                      <TableHead className="text-xs">回踩进度</TableHead>
                      <TableHead className="text-xs text-right hidden sm:table-cell">距事件</TableHead>
                      <TableHead className="text-xs hidden lg:table-cell text-right">换手/量比</TableHead>
                      <TableHead className="text-xs">
                        <HeadSortButton label="评分" field="score" sortField={sortField} sortAsc={sortAsc} onSort={handleHeadSort} />
                      </TableHead>
                      <TableHead className="text-xs hidden sm:table-cell">走势</TableHead>
                      <TableHead className="w-8"></TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {loading && pageStocks.length === 0 ? (
                      <TableRow><TableCell colSpan={13} className="py-10 text-center text-sm text-muted-foreground"><Loader2 className="w-5 h-5 animate-spin inline mr-2" />分析中，最长约 1 分钟...</TableCell></TableRow>
                    ) : pageStocks.length === 0 ? (
                      <TableRow><TableCell colSpan={13} className="py-10 text-center text-sm text-muted-foreground">
                        {conceptCategoryInfo
                          ? `概念归类「${conceptCategoryInfo.name}」下无符合当前条件的冲高回落股（${curFilterDesc}），可清除概念筛选或放宽其他条件`
                          : conceptKeyword != null
                          ? `概念关键词「${conceptKeyword}」下无符合当前条件的冲高回落股（${curFilterDesc}），可清除概念筛选或放宽其他条件`
                          : `没有符合条件的冲高回落股（${curFilterDesc}）`}
                      </TableCell></TableRow>
                    ) : pageStocks.map(s => {
                      const expanded = expandedSymbol === s.symbol;
                      return (
                        <React.Fragment key={s.symbol}>
                          <TableRow
                            className="cursor-pointer"
                            tabIndex={0}
                            aria-expanded={expanded}
                            onClick={() => setExpandedSymbol(expanded ? null : s.symbol)}
                            onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setExpandedSymbol(expanded ? null : s.symbol); } }}
                          >
                            <TableCell className="py-2">
                              <div className="flex items-center gap-1.5 flex-wrap">
                                <button
                                  onClick={(e) => { e.stopPropagation(); onSelectStock?.(s.symbol); }}
                                  className="font-mono text-xs font-medium text-foreground hover:underline"
                                  title="在主图打开"
                                >{s.symbol}</button>
                                <span className="text-xs text-muted-foreground">{s.name}</span>
                                <KindBadge touchedBoard={s.touchedBoard} />
                              </div>
                            </TableCell>
                            <TableCell className="py-2 text-center">
                              {s.recommended ? (
                                <TooltipProvider delayDuration={150}>
                                  <Tooltip>
                                    <TooltipTrigger asChild>
                                      <Badge className="text-[10px] h-4 px-1 bg-primary text-primary-foreground cursor-default">荐</Badge>
                                    </TooltipTrigger>
                                    <TooltipContent side="top" className="text-xs max-w-[280px]">
                                      <div className="font-semibold">上涨概率推荐{ s.recommendScore ? ` · ${s.recommendScore.grade} ${s.recommendScore.total.toFixed(1)} 分（池内第 ${s.recommendScore.rank} 名）` : "" }</div>
                                      <div className="text-[10px] opacity-80 mt-1">概念命中预测热点 × 冲高回落形态双因子，池内相对排序，非收益保证</div>
                                    </TooltipContent>
                                  </Tooltip>
                                </TooltipProvider>
                              ) : (
                                <span className="text-[10px] text-muted-foreground/40">--</span>
                              )}
                            </TableCell>
                            <TableCell className="py-2 text-[11px] text-muted-foreground">
                              {(s.concepts?.length || s.concept) ? (() => {
                                const list = s.concepts?.length ? s.concepts.slice(0, 6) : [s.concept!];
                                const tone = [
                                  "text-foreground/90 font-medium",
                                  "text-muted-foreground",
                                  "text-muted-foreground/70",
                                  "text-muted-foreground/55",
                                  "text-muted-foreground/45",
                                  "text-muted-foreground/35",
                                ];
                                return (
                                  <TooltipProvider delayDuration={150}>
                                    <Tooltip>
                                      <TooltipTrigger asChild>
                                        <div className="flex flex-wrap gap-x-1.5 gap-y-0.5 w-[184px] min-w-0 leading-[1.4]">
                                          {list.map((c, i) => (
                                            <span
                                              key={c}
                                              className={`max-w-[80px] truncate text-[10px] cursor-pointer hover:text-foreground ${tone[i] ?? "text-muted-foreground/35"}`}
                                              onClick={(e) => { e.stopPropagation(); handleSelectHotConcept(c); }}
                                              title={`按概念「${c}」筛选`}
                                            >
                                              {c}
                                            </span>
                                          ))}
                                        </div>
                                      </TooltipTrigger>
                                      <TooltipContent side="top" className="max-w-[300px] text-xs">
                                        <div className="font-medium">{list[0]}</div>
                                        {list.length > 1 && <div className="mt-0.5">相关概念：{list.slice(1).join(" · ")}</div>}
                                        <div className="mt-1 text-[10px] text-muted-foreground">
                                          东财概念板块：取该股所属概念中今日涨幅前六（题材动量最强）；
                                          融资融券/指数成分等风格标签已剔除；点击概念名可筛选
                                        </div>
                                      </TooltipContent>
                                    </Tooltip>
                                  </TooltipProvider>
                                );
                              })() : (
                                <span className="text-muted-foreground/60">--</span>
                              )}
                            </TableCell>
                            <TableCell className="py-2">
                              <div className="text-xs font-mono">{s.limitUpDate.slice(5)}</div>
                              <div className="text-[10px] text-muted-foreground">距{s.daysSinceLimitUp}日</div>
                            </TableCell>
                            <TableCell className="py-2 text-right">
                              <div className="text-xs font-mono text-orange-600 dark:text-orange-400">+{s.limitUpPct.toFixed(1)}%</div>
                              <div className="text-[10px] text-muted-foreground font-mono">{s.limitUpClose.toFixed(2)}</div>
                            </TableCell>
                            <TableCell className="py-2 text-right">
                              <div className="text-xs font-mono font-medium text-foreground">
                                {s.currentPrice.toFixed(2)}
                              </div>
                              <div className={`text-[10px] font-mono ${s.currentChangePct >= 0 ? "text-red-600 dark:text-red-400" : "text-emerald-600 dark:text-emerald-400"}`}>
                                {s.currentChangePct >= 0 ? "+" : ""}{s.currentChangePct.toFixed(2)}%
                              </div>
                            </TableCell>
                            <TableCell className="py-2 text-right">
                              <div className="text-xs font-mono">{s.pullbackPct.toFixed(1)}%</div>
                              <div className="mt-0.5"><DipZoneBadge pullbackPct={s.pullbackPct} /></div>
                            </TableCell>
                            <TableCell className="py-2"><ApproachBar pct={s.approachPct} /></TableCell>
                            <TableCell className="py-2 text-right hidden sm:table-cell">
                              <span className="text-xs font-mono">{s.daysSinceLimitUp}日</span>
                              <div className="text-[10px] text-muted-foreground">峰-{s.maxPullbackPct.toFixed(0)}%</div>
                            </TableCell>
                            <TableCell className="py-2 text-right hidden lg:table-cell">
                              <div className="text-xs font-mono text-muted-foreground">
                                {s.turnover > 0 ? `${s.turnover.toFixed(1)}%` : "--"} / {s.volumeRatio > 0 ? `${s.volumeRatio.toFixed(1)}` : "--"}
                              </div>
                              <div className="text-[10px] text-muted-foreground">{s.marketCap > 0 ? `${s.marketCap.toFixed(0)}亿` : "--"}</div>
                            </TableCell>
                            <TableCell className="py-2"><ScoreStars score={s.recommendScore} /></TableCell>
                            <TableCell className="py-2 hidden sm:table-cell"><SpikeSpark stock={s} /></TableCell>
                            <TableCell className="py-2">
                              {expanded ? <ChevronDown className="w-3.5 h-3.5 text-muted-foreground" /> : <ChevronRight className="w-3.5 h-3.5 text-muted-foreground" />}
                            </TableCell>
                          </TableRow>
                          {expanded && (
                            <TableRow key={`${s.symbol}-detail`} className="hover:bg-transparent">
                              <TableCell colSpan={13} className="p-0">
                                <div className="px-4 py-4 bg-muted/30 border-t border-border flex flex-col md:flex-row gap-4">
                                  <div className="shrink-0"><SpikeCandleChart stock={s} /></div>
                                  <div className="flex-1 min-w-0 flex flex-col gap-2 text-xs">
                                    <div className="flex flex-wrap gap-x-5 gap-y-1 text-muted-foreground">
                                      <span>事件：<b className="text-foreground">{s.limitUpDate}</b> 冲高 <b className="text-orange-600 dark:text-orange-400">+{s.limitUpPct.toFixed(1)}%</b>（{s.preLimitUpClose.toFixed(2)} → {s.limitUpClose.toFixed(2)}）</span>
                                      <span>现价 <b className="text-foreground">{s.currentPrice.toFixed(2)}</b>，距锚回落 <b className="text-foreground">{s.pullbackPct.toFixed(1)}%</b></span>
                                      <span>事件后最大回落 <b className="text-foreground">{s.maxPullbackPct.toFixed(1)}%</b>{s.maxPullbackDate && `（${s.maxPullbackDate.slice(5)}）`}</span>
                                      {/* Task 69: 高位区双口径（距高点 ≤15% 或 较低点 ≥60% 任一命中即高位区） */}
                                      {s.distFromYearHighPct !== undefined && (
                                        <span>距一年高点 <b className={s.atHighZone ? "text-orange-600 dark:text-orange-400" : "text-foreground"}>-{s.distFromYearHighPct.toFixed(1)}%</b>{s.atHighZone && <span className="text-orange-600 dark:text-orange-400">（高位区）</span>}</span>
                                      )}
                                      {s.gainFromYearLowPct !== undefined && (
                                        <span>较一年低点 <b className={s.atHighZone ? "text-orange-600 dark:text-orange-400" : "text-foreground"}>+{s.gainFromYearLowPct.toFixed(1)}%</b></span>
                                      )}
                                      {typeof s.preTrend === "number" && (
                                        <span>事件前趋势：<b className="text-foreground">{s.preTrend === 2 ? "多头排列" : s.preTrend === 1 ? "MA10>MA20" : "非多头"}</b></span>
                                      )}
                                      {s.sector && <span>行业：{s.sector}</span>}
                                    </div>
                                    {s.concepts && s.concepts.length > 0 && (
                                      <div className="flex flex-wrap gap-1">
                                        {s.concepts.map(c => (
                                          <Badge key={c} variant="outline" className="text-[10px] h-4 px-1 cursor-pointer hover:bg-accent"
                                            onClick={() => handleSelectHotConcept(c)}>{c}</Badge>
                                        ))}
                                      </div>
                                    )}
                                    {s.recommendScore && s.recommendScore.reasons.length > 0 && (
                                      <div className="flex flex-col gap-0.5 text-[11px] text-muted-foreground">
                                        <span className="font-medium text-foreground">打分依据（概念{ s.recommendScore.conceptScore.toFixed(1) } + 形态{ s.recommendScore.patternScore.toFixed(1) } = {s.recommendScore.total.toFixed(1)}）</span>
                                        {s.recommendScore.reasons.map((r, i) => <div key={i}>{r}</div>)}
                                        {s.recommendScore.hits.length > 0 && <div className="text-emerald-600 dark:text-emerald-400">命中热点：{s.recommendScore.hits.join("、")}</div>}
                                      </div>
                                    )}
                                    {!s.recommendScore && (
                                      <div className="text-[11px] text-muted-foreground">无荐股评分（预测热点快照不可用或已过期）</div>
                                    )}
                                  </div>
                                </div>
                              </TableCell>
                            </TableRow>
                          )}
                        </React.Fragment>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>
            </CardContent>
          </Card>

          {/* 分页 */}
          {filteredStocks.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
              <span>共 {filteredStocks.length} 只 · 第 {page}/{totalPages} 页</span>
              <div className="flex items-center gap-1">
                <Button variant="outline" size="sm" className="h-7 text-xs" disabled={page <= 1} onClick={() => setCurrentPage(p => Math.max(1, p - 1))}>上一页</Button>
                {pageListOf(totalPages, page).map((p, i) =>
                  p === "..." ? (
                    <span key={`ellipsis-${i}`} className="px-0.5" aria-hidden>…</span>
                  ) : (
                    <Button
                      key={p}
                      variant={p === page ? "default" : "outline"}
                      size="sm"
                      className="h-7 min-w-7 px-1.5 text-xs"
                      onClick={() => setCurrentPage(p)}
                      aria-label={`第 ${p} 页`}
                      aria-current={p === page ? "page" : undefined}
                    >
                      {p}
                    </Button>
                  )
                )}
                <Button variant="outline" size="sm" className="h-7 text-xs" disabled={page >= totalPages} onClick={() => setCurrentPage(p => Math.min(totalPages, p + 1))}>下一页</Button>
              </div>
            </div>
          )}

        </>
      )}

      {/* 表格滚动容器细滚动条（对齐涨停回踩页视觉） */}
      <style dangerouslySetInnerHTML={{ __html: `
        /* shadcn Table 内层 table-container 自带 overflow-x:auto 会截获滚动上下文，
           导致 sticky 表头失效 —— 改为 visible，由外层 .spike-screener-scroll 统一接管横/纵滚动 */
        .spike-screener-scroll > [data-slot="table-container"] { overflow: visible; }
        /* sticky 落在 th 单元格（tr 粘性在 Chrome 下不生效，经典可靠方案） */
        .spike-screener-scroll thead th {
          position: sticky;
          top: 0;
          z-index: 10;
          background: var(--background);
        }
        .spike-screener-scroll::-webkit-scrollbar { width: 8px; height: 8px; }
        .spike-screener-scroll::-webkit-scrollbar-track { background: transparent; }
        .spike-screener-scroll::-webkit-scrollbar-thumb { background: #cbd5e1; border-radius: 4px; }
        .spike-screener-scroll::-webkit-scrollbar-thumb:hover { background: #94a3b8; }
        .spike-screener-scroll { scrollbar-width: thin; scrollbar-color: #cbd5e1 transparent; }
        .dark .spike-screener-scroll::-webkit-scrollbar-thumb { background: #475569; }
        .dark .spike-screener-scroll::-webkit-scrollbar-thumb:hover { background: #64748b; }
        .dark .spike-screener-scroll { scrollbar-color: #475569 transparent; }
      ` }} />
    </div>
  );
}
