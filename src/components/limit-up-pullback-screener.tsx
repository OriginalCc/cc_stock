"use client";

import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { Slider } from "@/components/ui/slider";
import { Skeleton } from "@/components/ui/skeleton";
import { Separator } from "@/components/ui/separator";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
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
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  TrendingUp,
  TrendingDown,
  RefreshCw,
  Loader2,
  AlertCircle,
  ArrowDownRight,
  ArrowUpDown,
  ChevronUp,
  ChevronDown,
  ChevronRight,
  Target,
  BarChart3,
  Clock,
  Activity,
  Filter,
  SlidersHorizontal,
  Database,
  RotateCcw,
  Zap,
  PieChart,
  Search,
  Star,
  Download,
  LayoutGrid,
  Table as TableIcon,
  AlertTriangle,
  X,
  Layers,
  Save,
  Keyboard,
  Bookmark,
  Lightbulb,
  Award,
  Flame,
  Eye,
  Sunrise,
  History,
  type LucideIcon,
} from "lucide-react";
import { cachedFetch, getCachedData, isCacheFresh } from "@/lib/client-cache";
import { PullbackCommonality } from "@/components/pullback-commonality";
import { HotConceptsPanel } from "@/components/hot-concepts-panel";
import { extractConceptTokens } from "@/lib/concept-tokens";
import { classifyConcept, getConceptCategory } from "@/lib/concept-categories";
import { type RecommendScore } from "@/lib/stock-recommend-score";
import {
  buildExt,
  buildSectorStats,
  calcPremarketSignal,
  GRADE_META,
  SIGNAL_META,
  type SectorStat,
  type SignalResolver,
  type SignalType,
  type StockSignal,
} from "@/lib/pullback-metrics";

// ── Types (matching API response) ─────────────────────

interface KLineDay {
  date: string;
  open: number;
  close: number;
  high: number;
  low: number;
  changePct: number;
  volume?: number;
}

interface PullbackStock {
  symbol: string;
  name: string;
  limitUpDate: string;
  limitUpClose: number;
  preLimitUpClose: number;
  limitUpPct: number;
  currentPrice: number;
  currentChangePct: number;
  pullbackPct: number;
  approachPct: number;
  daysSinceLimitUp: number;
  maxPullbackPct: number;
  maxPullbackDate: string;
  klineSummary: KLineDay[];
  turnover: number;
  marketCap: number;
  volumeRatio: number;
  sector?: string;   // 所属行业板块（东财 f100）
  concept?: string;  // 最贴切概念（= concepts[0]）
  concepts?: string[]; // 最贴切概念前 6（今日板块涨幅降序）
  preTrend?: number; // 涨停前均线结构：2=多头排列 1=中期向上 0=超跌反抽（Task 40）
  // Task 68: 历史高位判定（近一年窗口，服务端计算）
  yearHigh?: number;            // 近一年最高价
  yearLow?: number;             // 近一年最低价（本轮起涨前低点）
  distFromYearHighPct?: number; // 现价距近一年最高点回撤(%)，越小越接近高位
  gainFromYearLowPct?: number;  // 现价较近一年最低点涨幅(%)，越大行情越处高位
  atHighZone?: boolean;         // 处于历史高位区（距高点 ≤15% 或 较低点 ≥60%）
  // 个股上涨概率打分（Task 61「荐」标记）：概念命中预测热点 × 回踩形态双因子
  recommendScore?: RecommendScore;
  recommended?: boolean; // 候选池内 Top10 且总分≥9 → 「荐」
}

/** 最大赢面策略元数据（scripts/strategy-optimizer.ts 网格优选落盘，Task 62） */
interface RecommendStrategyMeta {
  entry: string;          // 入场方式 key（dip20/shrink/...，用于逐股买点提示）
  entryLabel: string;     // 入场方式文案
  filterLabel: string;    // 过滤条件文案
  generatedOn: string;    // 回测生成日
  asOf: string;           // 收益衡量终点（最新K线日期）
  stats: { n: number; winRate: number; avgReturn: number; medianReturn: number };
  note: string;
}

/** 打分模型校准元数据（scripts/score-calibrate.ts 网格寻优落盘，Task 64） */
interface RecommendCalibrationMeta {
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

interface PullbackResult {
  success: boolean;
  date: string;
  stocks: PullbackStock[];
  summary: {
    totalScanned: number;
    totalPullback: number;
    // Task 65：池子健康度（回答「为什么候选池变小」）
    poolWindow?: string;
    poolDayCounts?: { date: string; count: number }[]; // 逐日涨停家数
    notPulledBack?: number;        // 仍在涨停价上方未回落
    insufficientApproach?: number; // 回踩不足（回吐<30%）
    klineFailed?: number;
  };
  timestamp: string;
  cached?: boolean;
  error?: string;
  recommendMeta?: {       // 「荐」标记依据（预测热点快照，Task 61）
    from: string;         // 快照生成日
    dataWindow: string;
    topConcepts: string[];
    recommendedCount: number;
    strategy?: RecommendStrategyMeta; // 最大赢面回测（Task 62，strategy-optimizer.ts 产出）
    calibration?: RecommendCalibrationMeta; // 打分模型校准（Task 64，score-calibrate.ts 产出）
  };
}

// ── 盘前研判快照（服务端预计算，T-1 收盘口径） ──────────

interface PremarketEntry {
  type: SignalType;
  score: number;
  reasons: string[];
  grade?: "A" | "B" | "C"; // Task 42 机会分级（旧快照缺省，resolveSignal 降级本地重算）
}

interface PremarketSnapshot {
  basisDate: string;  // 研判基准交易日（T-1 收盘日）
  computedAt: string;
  stockCount: number;
  signals: Record<string, PremarketEntry>;
  stats: Record<SignalType, number>;
  stale?: boolean;   // 计算失败时返回的旧快照
}

// 历史快照（每日 08:35 定时任务留痕，按基准日去重）
interface PremarketHistoryItem {
  basisDate: string;
  computedAt: string;
  stockCount: number;
  stats: Record<SignalType, number>;
}

// ── Filters ────────────────────────────────────────────

interface PullbackFilters {
  minApproachPct: number;       // 回踩深度阈值, 0-100
  maxDaysSinceLimitUp: number;  // 距涨停最大天数, 1-15
  maxMarketCap: number;         // 市值上限(亿), 0=不限, 0-10000
  minTurnover: number;          // 最小换手率, 0-50
  minVolumeRatio: number;       // 量比下限, 0-10
  excludeST: boolean;           // 排除 ST
  excludeHighZone: boolean;     // Task 68: 排除历史高位区个股（现价距一年高点 ≤15%）
  // New filter dimensions
  minPrice: number;             // 最低价, 0=不限
  maxPrice: number;             // 最高价, 0=不限
  minTodayChangePct: number;    // 今日涨幅下限, -10~10
  maxTodayChangePct: number;    // 今日涨幅上限, -10~10
  limitUpBoardTypes: string[];  // 涨停板类型 ["10%","20%","30%"]
}

const DEFAULT_FILTERS: PullbackFilters = {
  minApproachPct: 30,
  maxDaysSinceLimitUp: 10,
  maxMarketCap: 1000,
  minTurnover: 0,
  minVolumeRatio: 0,
  excludeST: true,
  excludeHighZone: true, // 默认排除历史高位（用户要求：处于历史高位的也不要）
  minPrice: 0,
  maxPrice: 0,
  minTodayChangePct: -10,
  maxTodayChangePct: 10,
  limitUpBoardTypes: ["10%", "20%", "30%"],
};

type SortField =
  | "approachPct"
  | "daysSinceLimitUp"
  | "marketCap"
  | "turnover"
  | "volumeRatio"
  | "pullbackPct"
  | "maxPullbackPct"
  | "currentChangePct"
  | "limitUpPct"
  | "currentPrice"
  | "limitUpClose"
  | "preLimitUpClose"
  | "riskScore"
  | "qualityScore"
  | "signalScore"
  | "limitUpStreak"
  | "recommendScore"; // Task 61：上涨概率总分（无打分数据时回退 0，荐股自然沉底）

type SortOrder = "asc" | "desc";

type ViewMode = "table" | "card";

interface LimitUpPullbackScreenerProps {
  onSelectStock?: (symbol: string) => void;
}

// ── Memory keys ────────────────────────────────────────

const LAST_RESULT_KEY = "limit-up-pullback-screener-last-result";
const LAST_FILTERS_KEY = "limit-up-pullback-screener-last-filters";
const LAST_SEARCH_KEY = "limit-up-pullback-screener-last-search";
const LAST_TAGS_KEY = "limit-up-pullback-screener-last-tags";
const FAVORITES_KEY = "limit-up-pullback-screener-favorites";
const LAST_VIEW_KEY = "limit-up-pullback-screener-last-view";
const LAST_PAGE_SIZE_KEY = "limit-up-pullback-screener-last-page-size-v2"; // v2: 默认每页 20 条，换 key 让老用户一次性生效
const STRATEGIES_KEY = "limit-up-pullback-screener-saved-strategies";
const LAST_HISTOGRAM_BINS_KEY = "limit-up-pullback-screener-last-histogram-bins";
const UI_STATE_KEY = "limit-up-pullback-screener-ui-state";

// Valid sort fields (for validating values restored from localStorage)
const SORT_FIELDS: readonly string[] = [
  "approachPct", "daysSinceLimitUp", "marketCap", "turnover", "volumeRatio",
  "pullbackPct", "maxPullbackPct", "currentChangePct", "limitUpPct",
  "currentPrice", "limitUpClose", "preLimitUpClose", "riskScore", "qualityScore", "signalScore", "limitUpStreak", "recommendScore",
];

/** Read the persisted UI-state JSON blob (accordion opens, sort, toggles). */
function readUiState(): Record<string, unknown> {
  if (typeof window === "undefined") return {};
  try {
    const raw = localStorage.getItem(UI_STATE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : {};
    }
  } catch {}
  return {};
}

/** Merge-write one slice of the UI-state blob (keys written by other panels preserved). */
function writeUiState(patch: Record<string, unknown>) {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(UI_STATE_KEY, JSON.stringify({ ...readUiState(), ...patch }));
  } catch {}
}

// ── Histogram bins (shared between Histogram component and filter logic) ──
const HISTOGRAM_BINS = [
  { range: "30-50%", min: 30, max: 50, color: "bg-emerald-500", activeColor: "bg-emerald-600" },
  { range: "50-70%", min: 50, max: 70, color: "bg-yellow-500", activeColor: "bg-yellow-600" },
  { range: "70-90%", min: 70, max: 90, color: "bg-orange-500", activeColor: "bg-orange-600" },
  { range: "90-100%", min: 90, max: 100, color: "bg-red-500", activeColor: "bg-red-600" },
  { range: "回到起涨点", min: 100, max: Number.POSITIVE_INFINITY, color: "bg-rose-500", activeColor: "bg-rose-600" },
] as const;

/** Check if a stock's approachPct falls into the given bin */
function isApproachInBin(approachPct: number, bin: { min: number; max: number }): boolean {
  return bin.max === Number.POSITIVE_INFINITY
    ? approachPct >= bin.min
    : approachPct >= bin.min && approachPct < bin.max;
}

// ── Saved strategies ───────────────────────────────────

interface SavedStrategy {
  id: string;
  name: string;
  filters: PullbackFilters;
  tags: string[];
  createdAt: string;
}

// ── Presets ────────────────────────────────────────────

interface Preset {
  id: string;
  name: string;
  desc: string;
  color: string; // tailwind color stem, e.g. "red"
  filters: PullbackFilters;
}

const PRESETS: Preset[] = [
  {
    id: "aggressive",
    name: "激进型",
    desc: "回踩≥70% · ≤5天 · 市值≤300亿 · 换手≥3% · 量比≥1.5",
    color: "red",
    filters: {
      ...DEFAULT_FILTERS,
      minApproachPct: 70,
      maxDaysSinceLimitUp: 5,
      maxMarketCap: 300,
      minTurnover: 3,
      minVolumeRatio: 1.5,
      excludeST: true,
    },
  },
  {
    id: "steady",
    name: "稳健型",
    desc: "回踩≥50% · ≤10天 · 市值≤1000亿 · 换手≥1% · 量比≥1",
    color: "purple",
    filters: {
      ...DEFAULT_FILTERS,
      minApproachPct: 50,
      maxDaysSinceLimitUp: 10,
      maxMarketCap: 1000,
      minTurnover: 1,
      minVolumeRatio: 1,
      excludeST: true,
    },
  },
  {
    id: "conservative",
    name: "保守型",
    desc: "回踩≥30% · ≤15天 · 市值≤5000亿 · 不限换手/量比",
    color: "emerald",
    filters: {
      ...DEFAULT_FILTERS,
      minApproachPct: 30,
      maxDaysSinceLimitUp: 15,
      maxMarketCap: 5000,
      minTurnover: 0,
      minVolumeRatio: 0,
      excludeST: true,
    },
  },
  {
    id: "deep-pullback",
    name: "深度回踩",
    desc: "回踩≥85% · ≤10天 · 其他默认",
    color: "orange",
    filters: {
      ...DEFAULT_FILTERS,
      minApproachPct: 85,
      maxDaysSinceLimitUp: 10,
    },
  },
  {
    id: "quick-rebound",
    name: "快速反弹",
    desc: "回踩≥30% · ≤3天 · 其他默认",
    color: "cyan",
    filters: {
      ...DEFAULT_FILTERS,
      minApproachPct: 30,
      maxDaysSinceLimitUp: 3,
    },
  },
];

// Color mapping for presets → badge classes
const PRESET_COLOR_CLASSES: Record<
  string,
  { badge: string; active: string; dot: string }
> = {
  red: {
    badge: "bg-red-500/10 border-red-500/30 text-red-600 dark:text-red-400",
    active: "ring-2 ring-red-500/50 border-red-500/50",
    dot: "bg-red-500",
  },
  purple: {
    badge:
      "bg-purple-500/10 border-purple-500/30 text-purple-600 dark:text-purple-400",
    active: "ring-2 ring-purple-500/50 border-purple-500/50",
    dot: "bg-purple-500",
  },
  emerald: {
    badge:
      "bg-emerald-500/10 border-emerald-500/30 text-emerald-600 dark:text-emerald-400",
    active: "ring-2 ring-emerald-500/50 border-emerald-500/50",
    dot: "bg-emerald-500",
  },
  orange: {
    badge:
      "bg-orange-500/10 border-orange-500/30 text-orange-600 dark:text-orange-400",
    active: "ring-2 ring-orange-500/50 border-orange-500/50",
    dot: "bg-orange-500",
  },
  cyan: {
    badge: "bg-cyan-500/10 border-cyan-500/30 text-cyan-600 dark:text-cyan-400",
    active: "ring-2 ring-cyan-500/50 border-cyan-500/50",
    dot: "bg-cyan-500",
  },
};

// ── Quick Tags ─────────────────────────────────────────

interface QuickTag {
  id: string;
  label: string;
  filter: (s: PullbackStock, resolveSignal: SignalResolver) => boolean;
}

// 机会/风险标签走盘前口径（resolveSignal 优先用服务端快照，缺省时本地 T-1 计算）
const QUICK_TAGS: QuickTag[] = [
  { id: "signal-opp-a", label: "A 级机会", filter: (s, sig) => sig(s).grade === "A" },
  { id: "signal-opp", label: "盘前机会", filter: (s, sig) => sig(s).type === "opportunity" },
  { id: "signal-risk", label: "盘前风险", filter: (s, sig) => sig(s).type === "risk" },
  { id: "today-up", label: "今日反弹", filter: (s) => s.currentChangePct > 0 },
  { id: "today-down", label: "今日下跌", filter: (s) => s.currentChangePct < -2 },
  { id: "vol-expand", label: "今日放量", filter: (s) => s.volumeRatio >= 1.5 },
  { id: "approach-near", label: "极度逼近", filter: (s) => s.approachPct >= 80 },
  { id: "recent-3d", label: "近3日涨停", filter: (s) => s.daysSinceLimitUp <= 3 },
  { id: "small-cap", label: "小盘股", filter: (s) => s.marketCap > 0 && s.marketCap < 100 },
  { id: "mid-cap", label: "中盘股", filter: (s) => s.marketCap >= 100 && s.marketCap <= 500 },
  { id: "large-cap", label: "大盘股", filter: (s) => s.marketCap > 500 },
  { id: "low-turnover", label: "低换手", filter: (s) => s.turnover > 0 && s.turnover < 2 },
  { id: "high-turnover", label: "高换手", filter: (s) => s.turnover >= 5 },
];

// ── Helpers ────────────────────────────────────────────

function getApproachStyle(pct: number): { bg: string; text: string; label: string; barColor: string } {
  if (pct >= 90) return { bg: "bg-red-500/10 border-red-500/30", text: "text-red-600 dark:text-red-400", label: "极度逼近", barColor: "bg-red-500" };
  if (pct >= 70) return { bg: "bg-orange-500/10 border-orange-500/30", text: "text-orange-600 dark:text-orange-400", label: "深度回踩", barColor: "bg-orange-500" };
  if (pct >= 50) return { bg: "bg-yellow-500/10 border-yellow-500/30", text: "text-yellow-600 dark:text-yellow-400", label: "中度回踩", barColor: "bg-yellow-500" };
  return { bg: "bg-emerald-500/10 border-emerald-500/30", text: "text-emerald-600 dark:text-emerald-400", label: "浅度回踩", barColor: "bg-emerald-500" };
}

function formatMarketCap(val: number): string {
  if (val <= 0) return "--";
  if (val >= 10000) return `${(val / 10000).toFixed(1)}万亿`;
  if (val >= 100) return `${val.toFixed(0)}亿`;
  if (val >= 1) return `${val.toFixed(1)}亿`;
  return `${(val * 10000).toFixed(0)}万`;
}

function formatTimestamp(iso: string): string {
  try {
    const d = new Date(iso);
    // A股场景统一用中国时区展示，避免浏览器时区不同导致时间像 04:16（UTC）而非北京时间
    return d.toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });
  } catch {
    return iso;
  }
}

/** 紧凑时间格式（历史快照行）：MM-DD HH:mm（固定中国时区） */
function formatShortTimestamp(iso: string): string {
  try {
    const d = new Date(iso);
    return d.toLocaleString("zh-CN", {
      timeZone: "Asia/Shanghai",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
  } catch {
    return iso;
  }
}

/** 该快照是否在盘前（09:15 之前，中国时区）生成 —— 每日 08:35 定时任务产物 */
function isPreMarketCompute(iso: string): boolean {
  try {
    const parts = new Intl.DateTimeFormat("zh-CN", {
      timeZone: "Asia/Shanghai",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(new Date(iso));
    const get = (t: string) => Number(parts.find(p => p.type === t)?.value ?? "0");
    const h = get("hour");
    const m = get("minute");
    return h < 9 || (h === 9 && m <= 15);
  } catch {
    return false;
  }
}

/** Detect board type by symbol prefix */
function getBoardType(symbol: string): string {
  if (symbol.startsWith("688") || symbol.startsWith("30")) return "20%";
  if (symbol.startsWith("8")) return "30%";
  return "10%";
}

/** Risk score 0-100 (higher = more risky). Task 42 重构:
 *  用户洞察「反弹涨起来了反而是风险」——新增「追高/空间压缩」主因子，
 *  与破位、阴跌并列为三大结构风险；深回踩但守住起涨点的风险被进一步下调。
 *  构成: 破位深度 35 + 近3日阴跌动能 15 + 追高空间压缩 15 + 今日续跌 15 + 历史最大回撤 10 + 时间损耗 10
 */
function calcRiskScore(s: PullbackStock): number {
  const ext = buildExt(s);
  const broken = Math.min(ext.brokenPct, 25) / 25;                      // 起涨点失守（封顶 25%）
  const drop3 = Math.min(ext.recent3DayDrop, 15) / 15;                  // 近3日累计跌幅（封顶 15%）
  // 追高/空间压缩：距涨停价越近，「再涨停」赔率越差（<3% 满格）
  const chase = ext.roomToHigh < 3 ? 1
    : ext.roomToHigh < 5 ? 10 / 15
    : ext.roomToHigh < 8 ? 4 / 15
    : 0;
  const mpb = Math.min(s.maxPullbackPct, 40) / 40;                      // 历史最大回撤（封顶 40%）
  const today = Math.min(Math.max(0, -s.currentChangePct), 8) / 8;      // 今日续跌（封顶 -8%）
  const days = Math.min(s.daysSinceLimitUp * 3, 30) / 30;               // 时间损耗
  const score = broken * 35 + drop3 * 15 + chase * 15 + today * 15 + mpb * 10 + days * 10;
  return Math.min(100, Math.max(0, Math.round(score)));
}

/** Task 41: 量能配合分解（回踩段均量萎缩 12 + 低点量能枯竭 3 → 折算成 15 分缩量结构） */
function calcShrinkPart(ext: ReturnType<typeof buildExt>): number {
  const avgNorm = ext.volShrinkPct !== undefined
    ? Math.max(0, Math.min(1, ext.volShrinkPct / 50))
    : 0.5;
  const lowNorm = ext.lowDayVolShrinkPct !== undefined
    ? Math.max(0, Math.min(1, ext.lowDayVolShrinkPct / 40))
    : 0.5;
  return (avgNorm * 0.8 + lowNorm * 0.2) * 15;
}

function getRiskStyle(score: number): { bg: string; text: string; label: string } {
  if (score >= 70) return { bg: "bg-red-500/10 border-red-500/40", text: "text-red-600 dark:text-red-400", label: "极高" };
  if (score >= 50) return { bg: "bg-orange-500/10 border-orange-500/40", text: "text-orange-600 dark:text-orange-400", label: "高" };
  if (score >= 30) return { bg: "bg-yellow-500/10 border-yellow-500/40", text: "text-yellow-600 dark:text-yellow-400", label: "中" };
  return { bg: "bg-emerald-500/10 border-emerald-500/40", text: "text-emerald-600 dark:text-emerald-400", label: "低" };
}

/** Quality score 0-100 (higher = better buy value). Task 40/41: 量能项为
 *  「回踩段缩量结构 + 低点量能枯竭（归一化为 15 分） + 当前量比适中 10」混合。 */
function calcQualityScore(s: PullbackStock): number {
  const ext = buildExt(s);
  // 位置优势 (35分满分): approachPct <= 100 时直接用，> 100 (破位) 时扣分
  const positionRaw = s.approachPct <= 100
    ? s.approachPct
    : Math.max(0, 100 - (s.approachPct - 100) * 2);
  const position = positionRaw * 0.35;

  // 量能配合 (25分满分): 缩量结构 15（均量 80% + 低点 20%） + 量比适中 10
  const shrinkPart = calcShrinkPart(ext);
  const ratioPart = s.volumeRatio > 0
    ? Math.max(0, Math.min(1, (2 - Math.min(s.volumeRatio, 2)) / 2)) * 10
    : 5;
  const volume = shrinkPart + ratioPart;

  // 回踩天数适中 (20分满分): 3-7 天最佳，太短或太长都扣分
  const days = s.daysSinceLimitUp >= 3 && s.daysSinceLimitUp <= 7
    ? 20
    : Math.max(0, 20 - Math.abs(s.daysSinceLimitUp - 5) * 3);

  // 今日表现 (20分满分): 0~3% 微涨(止跌企稳)最佳，大跌或大涨都扣分
  const today = s.currentChangePct >= 0 && s.currentChangePct <= 3
    ? 20
    : s.currentChangePct < 0
    ? Math.max(0, 20 + s.currentChangePct * 2)
    : Math.max(0, 20 - (s.currentChangePct - 3) * 3);

  return Math.min(100, Math.max(0, Math.round(position + volume + days + today)));
}

/** Quality score breakdown (4 contributions) for detail card */
function getQualityScoreBreakdown(s: PullbackStock): {
  position: number;
  volume: number;
  days: number;
  today: number;
} {
  const positionRaw = s.approachPct <= 100
    ? s.approachPct
    : Math.max(0, 100 - (s.approachPct - 100) * 2);
  const ext = buildExt(s);
  return {
    position: positionRaw * 0.35,
    // Task 41: 与 calcQualityScore 同口径（缩量结构 15 = 均量 80% + 低点 20%，加量比适中 10）
    volume: calcShrinkPart(ext)
      + (s.volumeRatio > 0
        ? Math.max(0, Math.min(1, (2 - Math.min(s.volumeRatio, 2)) / 2)) * 10
        : 5),
    days: s.daysSinceLimitUp >= 3 && s.daysSinceLimitUp <= 7
      ? 20
      : Math.max(0, 20 - Math.abs(s.daysSinceLimitUp - 5) * 3),
    today: s.currentChangePct >= 0 && s.currentChangePct <= 3
      ? 20
      : s.currentChangePct < 0
      ? Math.max(0, 20 + s.currentChangePct * 2)
      : Math.max(0, 20 - (s.currentChangePct - 3) * 3),
  };
}

function getQualityStyle(score: number): { bg: string; text: string; label: string } {
  if (score >= 70) return { bg: "bg-emerald-500/10 border-emerald-500/40", text: "text-emerald-600 dark:text-emerald-400", label: "优秀" };
  if (score >= 50) return { bg: "bg-yellow-500/10 border-yellow-500/40", text: "text-yellow-600 dark:text-yellow-400", label: "良好" };
  if (score >= 30) return { bg: "bg-orange-500/10 border-orange-500/40", text: "text-orange-600 dark:text-orange-400", label: "一般" };
  return { bg: "bg-red-500/10 border-red-500/40", text: "text-red-600 dark:text-red-400", label: "较差" };
}

/** Calculate consecutive limit-up days ending at limitUpDate (inclusive). */
function calcLimitUpStreak(kline: KLineDay[], limitUpDate: string): number {
  if (!kline || kline.length === 0) return 0;
  const limitUpIdx = kline.findIndex(d => d.date.startsWith(limitUpDate));
  if (limitUpIdx < 0) return 0;

  // Infer board-type threshold from the limit-up day's changePct
  const limitUpChange = kline[limitUpIdx].changePct;
  const threshold = limitUpChange >= 29.5 ? 29.5
    : limitUpChange >= 19.5 ? 19.5
    : 9.5;

  let streak = 0;
  for (let i = limitUpIdx; i >= 0; i--) {
    if (kline[i].changePct >= threshold) {
      streak++;
    } else {
      break;
    }
  }
  return streak;
}

function getLimitUpStreakStyle(streak: number): { bg: string; text: string; label: string } {
  if (streak >= 4) return { bg: "bg-rose-700/10 border-rose-700/40", text: "text-rose-700 dark:text-rose-400", label: `${streak}B+` };
  if (streak === 3) return { bg: "bg-red-500/10 border-red-500/40", text: "text-red-600 dark:text-red-400", label: "3B" };
  if (streak === 2) return { bg: "bg-orange-500/10 border-orange-500/40", text: "text-orange-600 dark:text-orange-400", label: "2B" };
  if (streak === 1) return { bg: "bg-slate-500/10 border-slate-500/40", text: "text-slate-600 dark:text-slate-400", label: "1B" };
  return { bg: "bg-muted/30 border-border", text: "text-muted-foreground", label: "--" };
}

function csvEscape(val: string | number): string {
  const s = String(val);
  if (s.includes(",") || s.includes("\"") || s.includes("\n")) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

// ── Sub-Components ─────────────────────────────────────

function MiniKlineChart({ kline, limitUpDate, preLimitUpClose, limitUpClose, currentPrice, width = 110, height = 36 }: {
  kline: KLineDay[];
  limitUpDate: string;
  preLimitUpClose: number;
  limitUpClose?: number;
  currentPrice?: number;
  width?: number;
  height?: number;
}) {
  if (!kline || kline.length < 3) {
    return <span className="text-[10px] text-muted-foreground">无数据</span>;
  }

  const padding = 2;

  // Include all reference prices in range calculation so all 3 lines are visible
  const refPrices: number[] = [preLimitUpClose];
  if (limitUpClose && limitUpClose > 0) refPrices.push(limitUpClose);
  if (currentPrice && currentPrice > 0) refPrices.push(currentPrice);
  const allPrices = kline.flatMap(d => [d.high, d.low, ...refPrices]);
  const minP = Math.min(...allPrices);
  const maxP = Math.max(...allPrices);
  const range = maxP - minP || 1;

  const toY = (price: number) => padding + (1 - (price - minP) / range) * (height - 2 * padding);
  const toX = (idx: number) => padding + (idx / (kline.length - 1)) * (width - 2 * padding);

  const limitUpIdx = kline.findIndex(d => d.date.startsWith(limitUpDate));
  const closePath = kline.map((d, i) => `${i === 0 ? "M" : "L"} ${toX(i)} ${toY(d.close)}`).join(" ");
  const refY = toY(preLimitUpClose);

  return (
    <svg width={width} height={height} className="shrink-0 max-w-full">
      {/* 起涨点 (gray dashed) */}
      <line x1={padding} y1={refY} x2={width - padding} y2={refY}
        stroke="currentColor" strokeWidth="0.5" strokeDasharray="2,2" className="text-muted-foreground/60" />
      {/* 涨停价 (red dashed, lighter) */}
      {limitUpClose && limitUpClose > 0 && (
        <line x1={padding} y1={toY(limitUpClose)} x2={width - padding} y2={toY(limitUpClose)}
          stroke="#ef4444" strokeWidth="0.5" strokeDasharray="1,1" opacity="0.5" />
      )}
      {/* 当前价 (blue solid, lighter) */}
      {currentPrice && currentPrice > 0 && (
        <line x1={padding} y1={toY(currentPrice)} x2={width - padding} y2={toY(currentPrice)}
          stroke="#3b82f6" strokeWidth="0.5" opacity="0.6" />
      )}
      {/* Close-price trend line */}
      <path d={closePath} fill="none" stroke="#10b981" strokeWidth="1" />
      {/* Limit-up day red dot */}
      {limitUpIdx >= 0 && (
        <circle cx={toX(limitUpIdx)} cy={toY(kline[limitUpIdx].close)} r="2" fill="#ef4444" />
      )}
    </svg>
  );
}

/** Larger candlestick chart for expanded row */
function LargeKlineChart({ kline, limitUpDate, preLimitUpClose, currentPrice }: {
  kline: KLineDay[];
  limitUpDate: string;
  preLimitUpClose: number;
  currentPrice: number;
}) {
  if (!kline || kline.length < 2) {
    return <span className="text-xs text-muted-foreground">无K线数据</span>;
  }

  const width = 240;
  const height = 120;
  const padX = 6;
  const padY = 6;
  const labelW = 52; // reserve right side for price annotations
  const plotW = width - 2 * padX - labelW;
  const plotH = height - 2 * padY;

  const limitUpIdx = kline.findIndex(d => d.date.startsWith(limitUpDate));
  // Derive 涨停价 from kline (close on limit-up day) so we don't need an extra prop
  const limitUpClose = limitUpIdx >= 0 ? kline[limitUpIdx].close : 0;

  const allPrices = kline.flatMap(d => [d.high, d.low, preLimitUpClose, currentPrice, ...(limitUpClose > 0 ? [limitUpClose] : [])]);
  const minP = Math.min(...allPrices);
  const maxP = Math.max(...allPrices);
  const range = maxP - minP || 1;

  const toY = (p: number) => padY + (1 - (p - minP) / range) * plotH;
  const candleW = Math.max(3, (plotW / kline.length) * 0.6);
  const slot = plotW / kline.length;

  const refY = toY(preLimitUpClose);
  const curY = toY(currentPrice);
  const limitY = limitUpClose > 0 ? toY(limitUpClose) : null;
  const rightLabelX = width - padX - 2;
  const plotRightX = width - padX - labelW;

  return (
    <svg width={width} height={height} className="shrink-0 rounded border border-border bg-background">
      {/* 起涨点 (gray dashed) */}
      <line x1={padX} y1={refY} x2={plotRightX} y2={refY}
        stroke="#64748b" strokeWidth="0.8" strokeDasharray="3,2" />
      <text x={rightLabelX} y={refY - 2} fontSize="7" fill="#64748b" textAnchor="end">
        起涨 {preLimitUpClose.toFixed(2)}
      </text>

      {/* 涨停价 (red dashed) */}
      {limitY !== null && (
        <>
          <line x1={padX} y1={limitY} x2={plotRightX} y2={limitY}
            stroke="#ef4444" strokeWidth="0.8" strokeDasharray="2,2" opacity="0.7" />
          <text x={rightLabelX} y={limitY - 2} fontSize="7" fill="#ef4444" textAnchor="end">
            涨停 {limitUpClose.toFixed(2)}
          </text>
        </>
      )}

      {/* 当前价 (blue solid) */}
      <line x1={padX} y1={curY} x2={plotRightX} y2={curY}
        stroke="#3b82f6" strokeWidth="0.8" opacity="0.8" />
      <text x={rightLabelX} y={curY + 8} fontSize="7" fill="#3b82f6" textAnchor="end">
        当前 {currentPrice.toFixed(2)}
      </text>

      {/* candlesticks */}
      {kline.map((d, i) => {
        const cx = padX + slot * i + slot / 2;
        const isUp = d.close >= d.open;
        const color = isUp ? "#ef4444" : "#10b981";
        const bodyTop = toY(Math.max(d.open, d.close));
        const bodyBottom = toY(Math.min(d.open, d.close));
        const bodyH = Math.max(1, bodyBottom - bodyTop);
        const isLimitUp = i === limitUpIdx;
        return (
          <g key={i}>
            {/* wick */}
            <line x1={cx} y1={toY(d.high)} x2={cx} y2={toY(d.low)} stroke={color} strokeWidth="1" />
            {/* body */}
            <rect
              x={cx - candleW / 2}
              y={bodyTop}
              width={candleW}
              height={bodyH}
              fill={color}
              opacity={isLimitUp ? 1 : 0.85}
              stroke={isLimitUp ? "#fbbf24" : "none"}
              strokeWidth={isLimitUp ? 1 : 0}
            />
          </g>
        );
      })}
      {/* "涨停" label above the limit-up candlestick */}
      {limitUpIdx >= 0 && (
        <text x={padX + slot * limitUpIdx + slot / 2} y={padY + 8}
          fontSize="8" fill="#fbbf24" textAnchor="middle">涨停</text>
      )}
    </svg>
  );
}

function LoadingSkeleton() {
  return (
    <div className="flex flex-col gap-4">
      <Card className="border-border/50 shadow-sm">
        <CardHeader className="pb-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Skeleton className="w-5 h-5 rounded" />
              <Skeleton className="w-32 h-5" />
            </div>
            <div className="flex items-center gap-2">
              <Skeleton className="w-20 h-5" />
              <Skeleton className="w-16 h-7" />
            </div>
          </div>
        </CardHeader>
      </Card>
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
        {Array.from({ length: 6 }).map((_, i) => (
          <Skeleton key={i} className="h-16 rounded-lg" />
        ))}
      </div>
      <Card className="border-border/50 shadow-sm">
        <CardContent className="py-3 px-4">
          <Skeleton className="h-8 w-full" />
        </CardContent>
      </Card>
      {Array.from({ length: 6 }).map((_, i) => (
        <Card key={i} className="border-border/50 shadow-sm">
          <CardContent className="py-3 px-4">
            <div className="flex items-center gap-4">
              <Skeleton className="w-16 h-4" />
              <Skeleton className="w-20 h-4" />
              <Skeleton className="w-12 h-4" />
              <Skeleton className="w-24 h-4" />
              <Skeleton className="w-32 h-8" />
              <Skeleton className="w-16 h-4" />
              <Skeleton className="w-16 h-4" />
            </div>
          </CardContent>
        </Card>
      ))}
    </div>
  );
}

function ErrorState({ error, onRetry }: { error: string; onRetry: () => void }) {
  return (
    <Card className="border-border/50 shadow-sm">
      <CardContent className="flex flex-col items-center justify-center py-16 text-muted-foreground">
        <AlertCircle className="w-10 h-10 mb-3 text-red-400" />
        <p className="text-sm font-medium text-foreground">加载失败</p>
        <p className="text-xs mt-1 max-w-[320px] text-center">{error}</p>
        <Button variant="outline" size="sm" onClick={onRetry} className="mt-4 gap-1.5">
          <RefreshCw className="w-3.5 h-3.5" />
          重试
        </Button>
      </CardContent>
    </Card>
  );
}

function EmptyState({ totalScanned }: { totalScanned: number }) {
  return (
    <Card className="border-border/50 shadow-sm">
      <CardContent className="flex flex-col items-center justify-center py-16 text-muted-foreground">
        <TrendingDown className="w-10 h-10 mb-3" />
        <p className="text-sm font-medium text-foreground">暂无符合筛选条件的涨停回踩股票</p>
        <p className="text-xs mt-1 max-w-[320px] text-center">
          {totalScanned > 0
            ? `已扫描 ${totalScanned} 只涨停股，可尝试调低回踩深度阈值或放宽其他筛选条件`
            : "可能非交易时段或市场近期无符合条件个股"}
        </p>
      </CardContent>
    </Card>
  );
}

/** Approach progress bar with tooltip */
function ApproachBar({ pct }: { pct: number }) {
  const style = getApproachStyle(pct);
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <div className="flex items-center gap-1.5 w-full min-w-[110px] ml-auto">
            <div className="flex-1">
              <div className={`h-2 rounded-full border ${style.bg}`}>
                <div
                  className={`h-full rounded-full transition-all ${style.barColor}`}
                  style={{ width: `${Math.max(pct, 2)}%` }}
                />
              </div>
            </div>
            <span className={`text-[11px] font-mono w-9 text-right ${style.text}`}>
              {pct.toFixed(0)}%
            </span>
          </div>
        </TooltipTrigger>
        <TooltipContent side="top" className="text-xs">
          <div className="space-y-0.5">
            <div>回踩深度: {pct.toFixed(1)}% — {style.label}</div>
            <div className="text-muted-foreground">
              {pct >= 90 ? "已回到起涨点附近"
                : pct >= 70 ? "接近起涨点"
                : pct >= 50 ? "回踩过半"
                : "回踩较少"}
            </div>
          </div>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

/** Summary statistics card - 6 metrics */
function SummaryCard({
  stocks,
  totalScanned,
  resolveSignal,
}: {
  stocks: PullbackStock[];
  totalScanned: number;
  resolveSignal: SignalResolver;
}) {
  const total = stocks.length;
  const deepPullback = stocks.filter(s => s.approachPct >= 70).length;
  const avgApproach = total > 0
    ? stocks.reduce((s, st) => s + st.approachPct, 0) / total
    : 0;
  const todayUpCount = stocks.filter(s => s.currentChangePct > 0).length;
  const avgMaxPullback = total > 0
    ? stocks.reduce((s, st) => s + st.maxPullbackPct, 0) / total
    : 0;
  // 盘前口径信号分布（与服务端快照同一判定，不含今日盘中涨跌）
  const signals = stocks.map(s => resolveSignal(s));
  const oppCount = signals.filter(x => x.type === "opportunity").length;
  const riskCount = signals.filter(x => x.type === "risk").length;
  const watchCount = signals.filter(x => x.type === "watch").length;
  const gradeACount = signals.filter(x => x.grade === "A").length;

  const cards: {
    icon: LucideIcon;
    title: string;
    value: string;
    subtitle: string;
    bg: string;
    fg: string;
  }[] = [
    {
      icon: BarChart3,
      title: "扫描总数",
      value: String(totalScanned),
      subtitle: "涨停候选股",
      bg: "bg-red-500/[0.04] border-red-500/15",
      fg: "text-red-600 dark:text-red-400",
    },
    {
      icon: Filter,
      title: "符合筛选",
      value: String(total),
      subtitle: "满足全部条件",
      bg: "bg-emerald-500/[0.04] border-emerald-500/15",
      fg: "text-emerald-600 dark:text-emerald-400",
    },
    {
      icon: Target,
      title: "深度回踩",
      value: String(deepPullback),
      subtitle: "回踩 ≥ 70%",
      bg: "bg-orange-500/[0.04] border-orange-500/15",
      fg: "text-orange-600 dark:text-orange-400",
    },
    {
      icon: Activity,
      title: "平均回踩",
      value: `${avgApproach.toFixed(0)}%`,
      subtitle: "符合筛选均值",
      bg: "bg-yellow-500/[0.04] border-yellow-500/15",
      fg: "text-yellow-600 dark:text-yellow-400",
    },
    {
      icon: TrendingUp,
      title: "今日上涨",
      value: `${todayUpCount}/${total}`,
      subtitle: "今日反弹占比",
      bg: "bg-emerald-500/[0.04] border-emerald-500/15",
      fg: "text-emerald-600 dark:text-emerald-400",
    },
    {
      icon: TrendingUp,
      title: "盘前机会",
      value: String(oppCount),
      subtitle: `A 级 ${gradeACount} · 风险 ${riskCount} · 观察 ${watchCount}`,
      bg: "bg-red-500/[0.04] border-red-500/15",
      fg: "text-red-600 dark:text-red-400",
    },
    {
      icon: ArrowDownRight,
      title: "平均最大回撤",
      value: `-${avgMaxPullback.toFixed(1)}%`,
      subtitle: "符合筛选均值",
      bg: "bg-red-500/[0.04] border-red-500/15",
      fg: "text-red-600 dark:text-red-400",
    },
  ];

  return (
    <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-7 gap-3">
      {cards.map((c, i) => {
        const Icon = c.icon;
        return (
          <div
            key={i}
            className={`flex flex-col items-center gap-1 px-4 py-3 rounded-lg border ${c.bg}`}
          >
            <div className="flex items-center gap-1 text-[11px] text-muted-foreground">
              <Icon className="w-3.5 h-3.5" />
              <span>{c.title}</span>
            </div>
            <span className={`text-xl font-bold font-mono ${c.fg}`}>{c.value}</span>
            <span className="text-[11px] text-muted-foreground">{c.subtitle}</span>
          </div>
        );
      })}
    </div>
  );
}

/** Histogram of approach depth distribution - clickable to filter by bin */
function Histogram({
  stocks,
  selectedBins,
  onToggleBin,
  onClear,
}: {
  stocks: PullbackStock[];
  selectedBins: number[];
  onToggleBin: (min: number) => void;
  onClear: () => void;
}) {
  const counts = HISTOGRAM_BINS.map(b =>
    stocks.filter(s => isApproachInBin(s.approachPct, b)).length
  );
  const total = stocks.length;
  const maxCount = Math.max(...counts, 1);
  const hasSelection = selectedBins.length > 0;

  return (
    <Card className="border-border/50 shadow-sm">
      <CardContent className="py-3.5 px-4">
        <div className="flex items-center justify-between mb-3 flex-wrap gap-2">
          <div className="flex items-center gap-1.5 text-xs font-medium">
            <BarChart3 className="w-3.5 h-3.5 text-primary" />
            <span>回踩深度分布</span>
            <span className="text-[10px] text-muted-foreground font-normal hidden sm:inline">（点击柱子筛选该区间）</span>
          </div>
          <div className="flex items-center gap-2">
            {hasSelection && (
              <button
                onClick={onClear}
                className="inline-flex items-center gap-1 text-[10px] text-amber-600 dark:text-amber-400 hover:text-amber-700 dark:hover:text-amber-300 transition-colors px-1.5 py-0.5 rounded bg-amber-500/10 border border-amber-500/30"
              >
                <X className="w-2.5 h-2.5" />
                清空 ({selectedBins.length})
              </button>
            )}
            <span className="text-[10px] text-muted-foreground">
              共 {total} 只
            </span>
          </div>
        </div>
        <div className="grid grid-cols-5 gap-2 sm:gap-3">
          {HISTOGRAM_BINS.map((b, i) => {
            const isActive = selectedBins.includes(b.min);
            const isDimmed = hasSelection && !isActive;
            const pct = total > 0 ? (counts[i] / total) * 100 : 0;
            return (
              <button
                key={i}
                onClick={() => onToggleBin(b.min)}
                title={`${b.range} 区间：${counts[i]} 只（占 ${pct.toFixed(1)}%）${isActive ? " · 点击取消" : " · 点击筛选"}`}
                className={`group relative flex flex-col items-center gap-1.5 rounded-lg p-1.5 transition-all cursor-pointer hover:bg-muted/40 ${isActive ? "ring-2 ring-amber-500/70 bg-amber-500/10" : ""} ${isDimmed ? "opacity-40" : ""}`}
              >
                {/* Count + percentage */}
                <div className="flex flex-col items-center leading-none">
                  <span className={`text-base font-bold font-mono tabular-nums transition-colors ${isActive ? "text-amber-600 dark:text-amber-400" : "text-foreground"}`}>
                    {counts[i]}
                  </span>
                  <span className="text-[9px] text-muted-foreground mt-0.5 tabular-nums">
                    {pct.toFixed(0)}%
                  </span>
                </div>
                {/* Bar - fixed height container, bar fills proportionally */}
                <div className="w-full h-20 flex items-end rounded-md bg-muted/30 overflow-hidden group-hover:bg-muted/50 transition-colors relative">
                  <div
                    className={`w-full ${isActive ? b.activeColor : b.color} transition-all duration-200 ${hasSelection && !isActive ? "opacity-50" : ""} ${counts[i] === 0 ? "opacity-0" : "group-hover:brightness-110"}`}
                    style={{ height: `${Math.max((counts[i] / maxCount) * 100, counts[i] > 0 ? 6 : 0)}%` }}
                  />
                  {/* Active indicator dot at top of bar */}
                  {isActive && counts[i] > 0 && (
                    <span className="absolute top-0.5 left-1/2 -translate-x-1/2 w-1 h-1 rounded-full bg-amber-500 shadow-sm" />
                  )}
                </div>
                {/* Range label */}
                <span className={`text-[10px] text-center leading-tight transition-colors ${isActive ? "text-amber-600 dark:text-amber-400 font-semibold" : "text-muted-foreground"}`}>
                  {b.range}
                </span>
              </button>
            );
          })}
        </div>
      </CardContent>
    </Card>
  );
}

/** Preset buttons row */
function PresetButtons({
  filters,
  onApply,
  activePresetId,
}: {
  filters: PullbackFilters;
  onApply: (preset: Preset) => void;
  activePresetId: string | null;
}) {
  return (
    <TooltipProvider delayDuration={200}>
      <div className="flex items-center gap-2 overflow-x-auto pb-1 pullback-screener-scroll-x">
        <span className="text-[11px] text-muted-foreground shrink-0 flex items-center gap-1">
          <Zap className="w-3 h-3" />
          快捷预设:
        </span>
        {PRESETS.map((preset) => {
          const isActive = activePresetId === preset.id;
          const cc = PRESET_COLOR_CLASSES[preset.color];
          return (
            <Tooltip key={preset.id}>
              <TooltipTrigger asChild>
                <button
                  onClick={() => onApply(preset)}
                  className={`shrink-0 inline-flex items-center gap-1 px-2.5 py-1 rounded-md border text-[11px] font-medium transition-all ${cc.badge} ${isActive ? cc.active : ""}`}
                >
                  <span className={`w-1.5 h-1.5 rounded-full ${cc.dot}`} />
                  {preset.name}
                </button>
              </TooltipTrigger>
              <TooltipContent side="bottom" className="text-xs max-w-[280px]">
                <div className="space-y-0.5">
                  <div className="font-medium">{preset.name}</div>
                  <div className="text-muted-foreground">{preset.desc}</div>
                  <div className="text-muted-foreground text-[10px] mt-1">
                    {isActive ? "再次点击恢复默认" : "点击应用此预设"}
                  </div>
                </div>
              </TooltipContent>
            </Tooltip>
          );
        })}
      </div>
    </TooltipProvider>
  );
}

/** Quick tag chips row */
function QuickTagChips({
  selected,
  onToggle,
  onClear,
}: {
  selected: string[];
  onToggle: (id: string) => void;
  onClear: () => void;
}) {
  return (
    <div className="flex items-center gap-2">
      <div className="flex items-center gap-1.5 overflow-x-auto pb-1 flex-1 pullback-screener-scroll-x">
        <span className="text-[11px] text-muted-foreground shrink-0 flex items-center gap-1">
          <Layers className="w-3 h-3" />
          快速标签:
        </span>
        {QUICK_TAGS.map((tag) => {
          const active = selected.includes(tag.id);
          return (
            <button
              key={tag.id}
              onClick={() => onToggle(tag.id)}
              className={`shrink-0 inline-flex items-center px-2 py-0.5 rounded-full border text-[11px] transition-all ${
                active
                  ? "bg-primary/15 border-primary/50 text-primary ring-1 ring-primary/30"
                  : "bg-background border-border text-muted-foreground hover:bg-muted"
              }`}
            >
              {tag.label}
            </button>
          );
        })}
      </div>
      {selected.length > 0 && (
        <button
          onClick={onClear}
          className="shrink-0 text-[11px] text-muted-foreground hover:text-foreground inline-flex items-center gap-1 px-2 py-0.5 rounded border border-border"
        >
          已选 {selected.length} 项
          <X className="w-3 h-3" />
        </button>
      )}
    </div>
  );
}

// ── Filter Group (Collapsible sub-section) ─────────────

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

// ── Filter Panel ───────────────────────────────────────

function FilterPanel({
  filters,
  setFilters,
  onReset,
  isDefault,
}: {
  filters: PullbackFilters;
  setFilters: (f: PullbackFilters) => void;
  onReset: () => void;
  isDefault: boolean;
}) {
  const toggleBoardType = (type: string) => {
    const current = filters.limitUpBoardTypes;
    const next = current.includes(type)
      ? current.filter(t => t !== type)
      : [...current, type];
    setFilters({ ...filters, limitUpBoardTypes: next });
  };

  // Local collapsible states for the 3 filter groups — restored from the
  // persisted UI-state JSON so a refresh keeps the panel layout
  const savedUi = readUiState();
  const [coreOpen, setCoreOpen] = useState<boolean>(savedUi.coreOpen !== undefined ? Boolean(savedUi.coreOpen) : true);
  const [basicOpen, setBasicOpen] = useState<boolean>(savedUi.basicOpen !== undefined ? Boolean(savedUi.basicOpen) : false);
  const [priceBoardOpen, setPriceBoardOpen] = useState<boolean>(savedUi.priceBoardOpen !== undefined ? Boolean(savedUi.priceBoardOpen) : false);

  // Persist accordion open/close state
  useEffect(() => {
    writeUiState({ coreOpen, basicOpen, priceBoardOpen });
  }, [coreOpen, basicOpen, priceBoardOpen]);

  // Count non-default fields per group (for the badge next to group title)
  const coreCount =
    (filters.minApproachPct !== DEFAULT_FILTERS.minApproachPct ? 1 : 0) +
    (filters.maxDaysSinceLimitUp !== DEFAULT_FILTERS.maxDaysSinceLimitUp ? 1 : 0);
  const basicCount =
    (filters.maxMarketCap !== DEFAULT_FILTERS.maxMarketCap ? 1 : 0) +
    (filters.minTurnover !== DEFAULT_FILTERS.minTurnover ? 1 : 0) +
    (filters.minVolumeRatio !== DEFAULT_FILTERS.minVolumeRatio ? 1 : 0) +
    (filters.excludeST !== DEFAULT_FILTERS.excludeST ? 1 : 0) +
    (filters.excludeHighZone !== DEFAULT_FILTERS.excludeHighZone ? 1 : 0);
  const priceBoardCount =
    (filters.minPrice !== DEFAULT_FILTERS.minPrice ? 1 : 0) +
    (filters.maxPrice !== DEFAULT_FILTERS.maxPrice ? 1 : 0) +
    (filters.minTodayChangePct !== DEFAULT_FILTERS.minTodayChangePct ? 1 : 0) +
    (filters.maxTodayChangePct !== DEFAULT_FILTERS.maxTodayChangePct ? 1 : 0) +
    (JSON.stringify(filters.limitUpBoardTypes) !== JSON.stringify(DEFAULT_FILTERS.limitUpBoardTypes) ? 1 : 0);

  return (
    <div className="space-y-3">
      {/* Group 1: Core (default open) */}
      <FilterGroup title="核心筛选" icon={Target} open={coreOpen} onOpenChange={setCoreOpen} count={coreCount}>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {/* Approach depth */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <Label className="text-xs flex items-center gap-1.5">
                <Target className="w-3.5 h-3.5 text-orange-500" />
                回踩深度阈值
                <span className="text-muted-foreground font-normal">(approachPct 最小值)</span>
              </Label>
              <Badge variant="outline" className="text-[11px] py-0 px-1.5 font-mono bg-orange-500/5 border-orange-500/20 text-orange-600 dark:text-orange-400">
                ≥ {filters.minApproachPct}%
              </Badge>
            </div>
            <Slider
              value={[filters.minApproachPct]}
              min={0}
              max={100}
              step={5}
              onValueChange={(v) => setFilters({ ...filters, minApproachPct: v[0] })}
              className="w-full"
            />
            <div className="flex justify-between text-[10px] text-muted-foreground">
              <span>0% (全部)</span>
              <span>100% (回到起涨点)</span>
            </div>
          </div>

          {/* Days since limit up */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <Label className="text-xs flex items-center gap-1.5">
                <Clock className="w-3.5 h-3.5 text-blue-500" />
                距涨停最大天数
                <span className="text-muted-foreground font-normal">(交易日)</span>
              </Label>
              <Badge variant="outline" className="text-[11px] py-0 px-1.5 font-mono bg-blue-500/5 border-blue-500/20 text-blue-600 dark:text-blue-400">
                ≤ {filters.maxDaysSinceLimitUp} 天
              </Badge>
            </div>
            <Slider
              value={[filters.maxDaysSinceLimitUp]}
              min={1}
              max={15}
              step={1}
              onValueChange={(v) => setFilters({ ...filters, maxDaysSinceLimitUp: v[0] })}
              className="w-full"
            />
            <div className="flex justify-between text-[10px] text-muted-foreground">
              <span>1 天</span>
              <span>15 天</span>
            </div>
          </div>
        </div>
      </FilterGroup>

      <Separator />

      {/* Group 2: Basic fundamentals (default collapsed) */}
      <FilterGroup title="基本面筛选" icon={PieChart} open={basicOpen} onOpenChange={setBasicOpen} count={basicCount}>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {/* Max market cap */}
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
              onValueChange={(v) => setFilters({ ...filters, maxMarketCap: v[0] })}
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
              />
              <span>10000 亿</span>
            </div>
          </div>

          {/* Min turnover */}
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
              onValueChange={(v) => setFilters({ ...filters, minTurnover: v[0] })}
              className="w-full"
            />
            <div className="flex justify-between text-[10px] text-muted-foreground">
              <span>0%</span>
              <span>50%</span>
            </div>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mt-4">
          {/* Min volume ratio */}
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
              onValueChange={(v) => setFilters({ ...filters, minVolumeRatio: v[0] })}
              className="w-full"
            />
            <div className="flex justify-between text-[10px] text-muted-foreground">
              <span>0</span>
              <span>10</span>
            </div>
          </div>

          {/* Exclude rules: ST + 历史高位（Task 68） */}
          <div className="space-y-2">
            <Label className="text-xs flex items-center gap-1.5">
              <Filter className="w-3.5 h-3.5 text-rose-500" />
              排除规则
            </Label>
            <div className="flex items-center gap-2 h-[36px] px-3 rounded-md border border-border bg-background">
              <Checkbox
                id="exclude-st"
                checked={filters.excludeST}
                onCheckedChange={(v) => setFilters({ ...filters, excludeST: v === true })}
              />
              <Label htmlFor="exclude-st" className="text-xs cursor-pointer">
                排除 ST / *ST 股票
              </Label>
            </div>
            <div className="flex items-center gap-2 h-[36px] px-3 rounded-md border border-border bg-background">
              <Checkbox
                id="exclude-high-zone"
                checked={filters.excludeHighZone}
                onCheckedChange={(v) => setFilters({ ...filters, excludeHighZone: v === true })}
              />
              <Label
                htmlFor="exclude-high-zone"
                className="text-xs cursor-pointer"
                title="现价距近一年（250 交易日）最高点回撤 ≤15%，或较近一年最低点涨幅 ≥60%（本轮翻倍级行情仍处高位、获利盘沉重），任一命中即视为处于历史高位区，默认排除——高位接力风险大，回踩支撑结构弱"
              >
                排除历史高位股（距高点≤15% 或 较低点≥60%）
              </Label>
            </div>
          </div>
        </div>
      </FilterGroup>

      <Separator />

      {/* Group 3: Price & Board (default collapsed) */}
      <FilterGroup title="价格与板块" icon={SlidersHorizontal} open={priceBoardOpen} onOpenChange={setPriceBoardOpen} count={priceBoardCount}>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {/* Price range */}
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
              />
            </div>
          </div>

          {/* Today change range */}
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
              min={-10}
              max={10}
              step={0.5}
              onValueChange={(v) =>
                setFilters({
                  ...filters,
                  minTodayChangePct: v[0],
                  maxTodayChangePct: v[1],
                })
              }
              className="w-full"
            />
            <div className="flex items-center justify-between gap-2 text-[10px]">
              <span className="text-muted-foreground">-10%</span>
              <div className="flex gap-1">
                <button
                  onClick={() =>
                    setFilters({
                      ...filters,
                      minTodayChangePct: 0,
                      maxTodayChangePct: 10,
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
                      minTodayChangePct: -10,
                      maxTodayChangePct: 0,
                    })
                  }
                  className="px-1.5 py-0.5 rounded border border-border text-muted-foreground hover:bg-muted text-[10px]"
                >
                  今日下跌
                </button>
              </div>
              <span className="text-muted-foreground">+10%</span>
            </div>
          </div>
        </div>

        <div className="space-y-2 mt-4">
          <Label className="text-xs flex items-center gap-1.5">
            <Layers className="w-3.5 h-3.5 text-violet-500" />
            涨停板类型
            <span className="text-muted-foreground font-normal">(按代码前缀自动判断)</span>
          </Label>
          <div className="flex flex-wrap items-center gap-3">
            {[
              { type: "10%", label: "主板 (10%)", hint: "60/00 开头" },
              { type: "20%", label: "创业板/科创板 (20%)", hint: "688/30 开头" },
              { type: "30%", label: "北交所 (30%)", hint: "8 开头" },
            ].map(({ type, label, hint }) => {
              const checked = filters.limitUpBoardTypes.includes(type);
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
                    id={`board-${type}`}
                    checked={checked}
                    onCheckedChange={() => toggleBoardType(type)}
                  />
                  <Label htmlFor={`board-${type}`} className="text-xs cursor-pointer flex items-center gap-1.5">
                    <span className="font-medium">{label}</span>
                    <span className="text-[10px] text-muted-foreground">{hint}</span>
                  </Label>
                </div>
              );
            })}
            {filters.limitUpBoardTypes.length === 0 && (
              <span className="text-[11px] text-amber-600 dark:text-amber-400">
                未选中任何板块，将不显示结果
              </span>
            )}
          </div>
        </div>
      </FilterGroup>

      {/* Reset */}
      <div className="flex items-center justify-between pt-1">
        <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
          <SlidersHorizontal className="w-3 h-3" />
          <span>所有筛选条件 + 预设 + 标签 + 策略自动保存到本地</span>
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

// ── Sortable table header cell ─────────────────────────

function SortableHead({
  label,
  field,
  current,
  order,
  onSort,
  className,
  align = "left",
}: {
  label: string;
  field: SortField;
  current: SortField;
  order: SortOrder;
  onSort: (f: SortField) => void;
  className?: string;
  align?: "left" | "right";
}) {
  const active = current === field;
  return (
    <TableHead
      className={`text-[11px] font-medium cursor-pointer select-none hover:bg-muted/50 transition-colors ${align === "right" ? "text-right" : ""} ${className ?? ""}`}
      onClick={() => onSort(field)}
    >
      <div className={`flex items-center gap-1 ${align === "right" ? "justify-end" : ""}`}>
        <span>{label}</span>
        {active ? (
          order === "desc"
            ? <ChevronDown className="w-3 h-3" />
            : <ChevronUp className="w-3 h-3" />
        ) : (
          <ArrowUpDown className="w-3 h-3 opacity-30" />
        )}
      </div>
    </TableHead>
  );
}

// ── Risk Score cell ────────────────────────────────────

function RiskBadge({ score }: { score: number }) {
  const style = getRiskStyle(score);
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <div className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border ${style.bg} ${style.text}`}>
            <AlertTriangle className="w-2.5 h-2.5" />
            <span className="text-[11px] font-mono font-medium">{score}</span>
            <span className="text-[10px] opacity-80">{style.label}</span>
          </div>
        </TooltipTrigger>
        <TooltipContent side="top" className="text-xs">
          <div>风险评分: {score}/100 — {style.label}风险</div>
          <div className="text-muted-foreground text-[10px] mt-1">
            综合回踩深度、最大回撤、距涨停天数、今日跌幅
          </div>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

// ── Quality Score cell ────────────────────────────────────

function QualityBadge({ score }: { score: number }) {
  const style = getQualityStyle(score);
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <div className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border ${style.bg} ${style.text}`}>
            <Award className="w-2.5 h-2.5" />
            <span className="text-[11px] font-mono font-medium">{score}</span>
            <span className="text-[10px] opacity-80">{style.label}</span>
          </div>
        </TooltipTrigger>
        <TooltipContent side="top" className="text-xs">
          <div>回踩质量评分: {score}/100 — {style.label}</div>
          <div className="text-muted-foreground text-[10px] mt-1">
            综合位置优势、量能配合、回踩天数、今日表现（高分=买入价值高）
          </div>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

// ── Opportunity/Risk signal cell（盘前口径） ────

function SignalBadge({ signal, basisDate }: { signal: StockSignal; basisDate?: string }) {
  const meta = SIGNAL_META[signal.type];
  const Icon = signal.type === "opportunity" ? TrendingUp : signal.type === "risk" ? AlertTriangle : Eye;
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <div className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border cursor-default ${meta.badge}`}>
            <Icon className="w-2.5 h-2.5" />
            <span className="text-[11px] font-mono font-medium">{signal.score}</span>
            <span className="text-[10px] opacity-90">
              {meta.label}{signal.grade ? `·${signal.grade}` : ""}
            </span>
          </div>
        </TooltipTrigger>
        <TooltipContent side="top" className="max-w-[280px]">
          <div className="text-xs font-medium">
            盘前研判 {signal.score}/100 — {meta.label}
            {signal.grade ? ` · ${signal.grade} 级（${GRADE_META[signal.grade].label}）` : ""}
            （{meta.desc}）
          </div>
          {signal.grade ? (
            <div className="mt-1 text-[11px] text-muted-foreground">{signal.grade} 级标准：{GRADE_META[signal.grade].desc}</div>
          ) : null}
          <ul className="mt-1.5 space-y-0.5 text-[11px] text-muted-foreground">
            {signal.reasons.map((r, i) => (
              <li key={i} className="flex items-start gap-1.5">
                <span className="mt-1.5 w-1 h-1 rounded-full bg-current opacity-50 shrink-0" />
                <span>{r}</span>
              </li>
            ))}
          </ul>
          <div className="mt-1.5 text-[10px] text-muted-foreground/70">
            盘前口径：仅用 {basisDate ? `${basisDate} ` : "T-1 "}收盘前数据判定，与今日盘中涨跌无关 · 机会门槛 = 评分≥65 且（反弹确认 或 底部潜伏形态），机会按胜率分级 A/B/C · 智能因子层（反弹量能/尾盘承接/低点新鲜度/板块共振）微调边际评分
          </div>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

// ── 盘前研判快照横幅 ─────────────────────────────────────

// 每日 08:35 定时任务标识（让"自动计算"在页面上可见）
function PremarketScheduleBadge() {
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <Badge
            variant="outline"
            className="text-[9px] py-0 px-1 gap-0.5 bg-emerald-500/10 border-emerald-500/25 text-emerald-600 dark:text-emerald-400 cursor-default"
          >
            <Clock className="w-2 h-2" />
            每日 08:35 自动计算
          </Badge>
        </TooltipTrigger>
        <TooltipContent side="bottom" className="max-w-[280px]">
          <div className="text-xs font-medium">定时任务：盘前研判自动计算</div>
          <ul className="mt-1.5 space-y-1 text-[11px] text-muted-foreground">
            <li>每个交易日盘前 08:35 自动触发服务端重算（周六/周日跳过）</li>
            <li>结果按基准交易日写入数据库留存，「历史」弹层可查看每日留痕</li>
            <li>全天复用同一份快照，盘中不漂移；收盘后基准日自动滚动</li>
          </ul>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

// 历史快照留痕弹层（每日自动计算的累积记录）
function PremarketHistoryPopover({ history }: { history: PremarketHistoryItem[] }) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          variant="outline"
          size="sm"
          className="h-7 text-xs gap-1"
          aria-label="查看盘前研判历史快照"
        >
          <History className="w-3 h-3" />
          历史{history.length > 0 ? ` ${history.length} 天` : ""}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-[360px] p-0">
        <div className="px-3 py-2 border-b">
          <div className="text-xs font-semibold flex items-center gap-1.5">
            <Clock className="w-3 h-3 text-emerald-500" />
            自动计算留痕 · 近 {history.length} 个交易日
          </div>
          <div className="text-[10px] text-muted-foreground mt-0.5">
            每日 08:35 定时任务生成，一行 = 一个基准交易日的盘前快照
          </div>
        </div>
        <div className="max-h-72 overflow-y-auto py-1">
          {history.length === 0 ? (
            <div className="px-3 py-6 text-center text-xs text-muted-foreground">
              暂无历史快照（定时任务首个交易日 08:35 后生成）
            </div>
          ) : (
            history.map((h) => (
              <div
                key={h.basisDate}
                className="px-3 py-1.5 flex items-center gap-2 text-xs hover:bg-muted/50"
              >
                <span className="font-mono text-[11px] w-[70px] shrink-0">
                  {h.basisDate.slice(5)}
                </span>
                <span className="text-[10px] text-muted-foreground w-[88px] shrink-0 flex items-center gap-1">
                  {isPreMarketCompute(h.computedAt) && (
                    <Sunrise className="w-2.5 h-2.5 text-red-500 shrink-0" aria-label="盘前生成" />
                  )}
                  {formatShortTimestamp(h.computedAt)}
                </span>
                <span className="flex items-center gap-1 flex-wrap">
                  {(["opportunity", "watch", "risk"] as SignalType[]).map(t => (
                    <span
                      key={t}
                      className={`px-1 py-0.5 rounded border text-[9px] font-mono ${SIGNAL_META[t].badge}`}
                    >
                      {SIGNAL_META[t].label} {h.stats?.[t] ?? 0}
                    </span>
                  ))}
                </span>
                <span className="ml-auto text-[10px] text-muted-foreground shrink-0">
                  {h.stockCount}只
                </span>
              </div>
            ))
          )}
        </div>
        <div className="px-3 py-1.5 border-t text-[10px] text-muted-foreground">
          日出图标 = 09:15 前盘前生成，通常为 08:35 定时任务产物；同基准日重复计算自动去重
        </div>
      </PopoverContent>
    </Popover>
  );
}

function PremarketBanner({
  snapshot,
  loading,
  history,
  onRecompute,
}: {
  snapshot: PremarketSnapshot;
  loading: boolean;
  history: PremarketHistoryItem[];
  onRecompute: () => void;
}) {
  const signalTypes: SignalType[] = ["opportunity", "watch", "risk"];
  return (
    <Card className="border-red-500/20 bg-red-500/[0.03] shadow-sm" aria-label="盘前研判快照">
      <CardContent className="py-3 px-4 flex flex-wrap items-center gap-x-4 gap-y-2">
        <div className="flex items-center gap-2 min-w-0">
          <div className="w-7 h-7 rounded-lg bg-red-500/10 border border-red-500/25 flex items-center justify-center shrink-0">
            <Sunrise className="w-4 h-4 text-red-500" />
          </div>
          <div className="min-w-0">
            <div className="text-xs font-semibold text-foreground flex items-center gap-1.5 flex-wrap">
              盘前研判快照
              <Badge variant="outline" className="text-[9px] py-0 px-1 gap-0.5 bg-red-500/10 border-red-500/25 text-red-600 dark:text-red-400">
                T-1 收盘口径
              </Badge>
              <PremarketScheduleBadge />
              {snapshot.stale && (
                <Badge variant="outline" className="text-[9px] py-0 px-1 bg-amber-500/10 border-amber-500/30 text-amber-600 dark:text-amber-400">
                  旧快照
                </Badge>
              )}
            </div>
            <div className="text-[10px] text-muted-foreground mt-0.5">
              基于 {snapshot.basisDate} 收盘数据 · 计算于 {formatTimestamp(snapshot.computedAt)} · 覆盖 {snapshot.stockCount} 只 ·
              仅用涨停池+K线判定，不含今日盘中涨跌，盘中结果不漂移 · 下一交易日 08:35 自动更新
            </div>
          </div>
        </div>
        <div className="flex items-center gap-1.5 flex-wrap ml-auto">
          {signalTypes.map(t => (
            <Badge
              key={t}
              variant="outline"
              className={`text-[10px] py-0 px-1.5 gap-1 font-mono ${SIGNAL_META[t].badge}`}
            >
              {SIGNAL_META[t].label} {snapshot.stats?.[t] ?? 0}
            </Badge>
          ))}
          <PremarketHistoryPopover history={history} />
          <Button
            variant="outline"
            size="sm"
            className="h-7 text-xs gap-1"
            onClick={onRecompute}
            disabled={loading}
            aria-label="重新计算盘前研判"
          >
            {loading
              ? <Loader2 className="w-3 h-3 animate-spin" />
              : <RefreshCw className="w-3 h-3" />}
            重算
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

// ── Limit-up Streak cell ──────────────────────────────────

function LimitUpStreakBadge({ kline, limitUpDate }: { kline: KLineDay[]; limitUpDate: string }) {
  const streak = calcLimitUpStreak(kline, limitUpDate);
  const style = getLimitUpStreakStyle(streak);
  const hasData = streak >= 1;
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <div className={`inline-flex items-center gap-0.5 px-1 py-0.5 rounded border ${style.bg} ${style.text}`}>
            <Flame className="w-2.5 h-2.5" />
            <span className="text-[10px] font-mono font-medium">{style.label}</span>
          </div>
        </TooltipTrigger>
        <TooltipContent side="top" className="text-xs">
          <div>涨停连板: {hasData ? `${streak} 连板` : "无法计算"}</div>
          <div className="text-muted-foreground text-[10px] mt-1">
            从涨停日往前数，连续涨停的天数（1B=首板，2B=二连板，3B=三连板，4B+=四连板及以上）
          </div>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

// ── 「荐」徽章（Task 61）：个股上涨概率打分达标的标记 ─────────
// 规则同后端：候选池内总分排名前 10 且总分 ≥ 9（概念命中预测热点 × 回踩形态）

/** 最大赢面回测的逐股入场提示（Task 62）：按回测优选入场方式给出当前股票所处位置 */
function entryAdviceText(stock: PullbackStock, entry?: string): string | null {
  if (!entry) return null;
  if (entry.startsWith("dip")) {
    const x = Number(entry.slice(3));
    if (Number.isFinite(x) && x > 0) {
      return stock.pullbackPct >= x
        ? `当前回踩 ${stock.pullbackPct.toFixed(0)}% 已达买点深度，关注企稳信号`
        : `当前回踩 ${stock.pullbackPct.toFixed(0)}%，距 ${x}% 买点深度还差约 ${(x - stock.pullbackPct).toFixed(0)} 个点`;
    }
  }
  const MAP: Record<string, string> = {
    shrink: "等回踩段缩量日（量≤涨停日55%）收盘介入",
    stab: "等止跌企稳日（首根收涨且低点抬高）收盘介入",
    next1: "涨停次日收盘介入",
    yesterday: "入池次日收盘介入",
    limitup: "涨停日收盘追入（封板可能买不进）",
  };
  return MAP[entry] ?? null;
}

function RecommendBadge({ stock, strategy }: { stock: PullbackStock; strategy?: RecommendStrategyMeta }) {
  const rs = stock.recommendScore;
  if (!stock.recommended || !rs) return null;
  const advice = strategy ? entryAdviceText(stock, strategy.entry) : null;
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <span
            className="shrink-0 inline-flex items-center justify-center h-[16px] min-w-[16px] px-0.5 rounded bg-amber-500 text-white text-[10px] font-bold leading-none cursor-default"
            aria-label="上涨概率推荐"
          >荐</span>
        </TooltipTrigger>
        <TooltipContent side="top" className="text-xs max-w-[300px]">
          <div className="font-semibold">上涨概率推荐 · {rs.grade} {rs.total.toFixed(1)} 分（池内第 {rs.rank} 名）</div>
          <div>概念信号 {rs.conceptScore.toFixed(1)} / 回踩形态 {rs.patternScore.toFixed(1)}</div>
          {rs.hits.length > 0 && <div>命中热点：{[...new Set(rs.hits)].join(" / ")}</div>}
          {strategy && (
            <div className="mt-1 text-[10px]">
              回测优选入场：{strategy.entryLabel}（n={strategy.stats.n} · 胜率 {(strategy.stats.winRate * 100).toFixed(0)}% · 均涨 +{strategy.stats.avgReturn.toFixed(1)}%）
              {advice && <div>· {advice}</div>}
            </div>
          )}
          <div className="text-[10px] opacity-80 mt-1">
            概念命中预测热点（服务端快照）× 回踩形态双因子，候选池内相对排序，非收益保证
          </div>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

// ── 推荐原理说明（页面底部，Task 63）：「荐」打分模型 + 最大赢面回测方法论 ──

function RecommendPrincipleSection({ meta }: { meta?: PullbackResult["recommendMeta"] }) {
  const [open, setOpen] = useState(true);
  const strategy = meta?.strategy;
  const calibration = meta?.calibration;
  const topConcepts = meta?.topConcepts ?? [];
  const fmtRho = (v: number | null | undefined) => (typeof v === "number" && Number.isFinite(v) ? v.toFixed(2) : "--");
  const fmtPct1 = (v: number) => (Number.isFinite(v) ? `${v >= 0 ? "+" : ""}${v.toFixed(1)}%` : "--");
  // 消融发现动态渲染：按回踩 ρ 降序取有区分度的因子（rhoDip 非空且样本组非空）
  const ablFacts = (calibration?.ablation ?? [])
    .filter(a => typeof a.rhoDip === "number")
    .sort((a, b) => (b.rhoDip ?? -9) - (a.rhoDip ?? -9));
  const ablStrong = ablFacts.filter(a => (a.rhoDip ?? 0) >= 0.15 && a.nNonzero > 0)
    .slice(0, 2)
    .map(a => `${a.label}（ρ=${fmtRho(a.rhoDip)}${a.nZero > 0 ? `，有信号组 ${fmtPct1(a.avgRetNonzero)} vs 无信号 ${fmtPct1(a.avgRetZero)}` : ""}）`);
  const ablNegative = ablFacts.filter(a => (a.rhoDip ?? 0) < -0.1);
  return (
    <Card className="border-amber-500/30 shadow-sm" data-testid="recommend-principle">
      <Collapsible open={open} onOpenChange={setOpen}>
        <CollapsibleTrigger asChild>
          <button
            className="w-full flex items-center justify-between py-3 px-4 hover:bg-muted/30 rounded-t-lg transition-colors"
            data-testid="recommend-principle-trigger"
            aria-expanded={open}
          >
            <div className="flex items-center gap-2">
              <Lightbulb className="w-4 h-4 text-amber-500 shrink-0" />
              <span
                className="inline-flex items-center justify-center h-[16px] min-w-[16px] px-0.5 rounded bg-amber-500 text-white text-[10px] font-bold leading-none"
                aria-hidden
              >荐</span>
              <span className="text-xs font-semibold text-foreground">推荐原理——「荐」标记与最大赢面策略是怎么算出来的</span>
            </div>
            {open
              ? <ChevronUp className="w-3.5 h-3.5 text-muted-foreground" />
              : <ChevronDown className="w-3.5 h-3.5 text-muted-foreground" />}
          </button>
        </CollapsibleTrigger>
        <CollapsibleContent>
          <CardContent className="pt-0 px-4 pb-4">
            <div className="space-y-3 text-[11px] text-muted-foreground leading-relaxed border-t border-border/40 pt-3">
              <div className="space-y-1">
                <div className="font-semibold text-foreground">① 推荐链路（四步）</div>
                <p>
                  涨停回踩候选池（近半月涨停后回落、回吐 ≥30% 起涨点涨幅）→ 热点概念预测快照（榜单动量信号输出未来 1-3 天主线 Top10{topConcepts.length > 0 && <>，当前：{topConcepts.slice(0, 5).join("/")}{meta?.from ? `，快照 ${meta.from}` : ""}</>}）→ 个股双因子打分（概念契合 × 买点形态）→ 池内总分前 10 且 ≥9 分 = 标「荐」。
                </p>
              </div>
              <div className="space-y-1">
                <div className="font-semibold text-foreground">② 概念分 0-10（热点契合度）</div>
                <p>
                  主概念命中预测榜前 5 名 +5 / 第 6-10 名 +3.5（模糊匹配按 0.6 折扣：双向包含与分词词根同族，如「华为概念」↔「华为欧拉」「5G」↔「F5G」）；次概念每命中 +2 / +1.2，合计上限 +4；同主题 ≥2 个命中再 +1。依据：历史实测命中预测热点的成分股均涨跑赢未命中约 2~3 个百分点（2026-11-30 实测 +8.31% vs +5.42%）。
                </p>
              </div>
              <div className="space-y-1">
                <div className="font-semibold text-foreground">③ 回踩形态分 0-11（买点质量）</div>
                <p>
                  回撤位置（距涨停价 10~28% 健康区 +2.5，28~35% 偏深 +1.5，低于 10% 高位强势 +1）／止跌企稳（末日收涨 +1.5、低点抬高 +1）／缩量回踩+放量回升 +2.5（今日量 ≥1.2×5 日均量，且回踩段均量低于涨停日量 60%）／涨停时效（≤8 日 +2，≤12 日 +1.2）／当日涨幅 0~6% 介入区 +1.5（追高偏贵减半）。以上为默认基线权重；实际打分权重已按回测数据校准（见⑤）。
                </p>
              </div>
              <div className="space-y-1">
                <div className="font-semibold text-foreground">④ 最大赢面回测（每周复跑 scripts/strategy-optimizer.ts 滚动更新）</div>
                <p>
                  方法：对候选池模拟 9 类入场（涨停日追入／涨停次日／回踩≥10/15/20/25% 首触日／缩量日／止跌企稳日／隔日基线）× 诚实过滤网格（命中预测热点 × 距涨停天数 × 入场日涨幅），只用历史 K 线、收益截至最新 K 线；样本 n≥5 才入选，隔日基线与含事后信息的过滤不参评——避免把终点日情绪或未来信息当成规律。
                </p>
                {strategy ? (
                  <p>
                    当前回测结论（{strategy.generatedOn} 生成，收益截至 {strategy.asOf}）：<b className="text-foreground">{strategy.entryLabel}</b> × {strategy.filterLabel} → 样本 {strategy.stats.n}，胜率 {(strategy.stats.winRate * 100).toFixed(0)}%，均涨 +{strategy.stats.avgReturn.toFixed(1)}%，中位 +{strategy.stats.medianReturn.toFixed(1)}%。结构性结论：候选池口径下追涨停必亏（池构造保证回踩，追高必然吃回撤）——第一原则是「不追涨、等深回踩／缩量企稳再介入」；「荐」徽章 tooltip 会按此给出逐股买点提示。
                  </p>
                ) : (
                  <p>当前暂无回测落盘（复跑优化脚本后，此处显示最新最大赢面组合与胜率）。</p>
                )}
              </div>
              <div className="space-y-1">
                <div className="font-semibold text-foreground">⑤ 打分权重校准（每周复跑 scripts/score-calibrate.ts 滚动更新，Task 64）</div>
                <p>
                  方法：对候选池入场模拟样本做子项消融（每个打分子项的原始分 vs 回踩区间收益的 Spearman 秩相关 + 有/无信号组均涨差），再在因子乘数网格（0.5/1.5/2，最多 3 个因子偏离）中寻找「回踩语境总分↔收益秩相关最大化」的校准权重；追涨语境（涨停次日）作 holdout 对照，荐名单回踩收益作质量验收。
                </p>
                {calibration && calibration.adopted ? (
                  <p>
                    当前校准（{calibration.generatedOn} 校准，收益截至 {calibration.asOf}，回踩样本 {calibration.dipRows} 条）：已采用权重 <b className="text-foreground">{calibration.changedFactors.map(c => `${c.label}×${c.to}`).join("、") || "默认"}</b>；排序力（回踩语境 Spearman ρ）{fmtRho(calibration.defaultRhoDip)} → <b className="text-foreground">{fmtRho(calibration.bestRhoDip)}</b>，校准后「荐」名单回踩均涨 {fmtPct1(calibration.bestListAvgDipRet)}（默认口径 {fmtPct1(calibration.defaultListAvgDipRet)}）。消融发现：{ablStrong.length > 0 && <>最强因子为{ablStrong.join("、")}
                    {ablNegative.length > 0 && <>；{ablNegative.map(a => `${a.label}档位贡献为负（ρ=${fmtRho(a.rhoDip)}，高分档反而收益更差——与④深回踩结论互证）`).join("；")}</>}，均已在校准权重中体现</>}{ablStrong.length === 0 && ablNegative.length === 0 && "本批次因子区分度有限（小样本），权重维持默认"}。
                  </p>
                ) : calibration && !calibration.adopted ? (
                  <p>最近一次校准（{calibration.generatedOn}）未同时满足采用判据（ρ 提升≥0.10 + holdout 不恶化 + 名单收益不降）——诚实保留默认权重，消融数据继续累积观察。</p>
                ) : (
                  <p>当前暂无校准落盘（复跑校准脚本后，此处显示最新权重调整与排序力提升）。</p>
                )}
              </div>
              <div className="space-y-1">
                <div className="font-semibold text-foreground">⑥ 边界与免责</div>
                <p>
                  「荐」= 候选池内的相对排序（概念契合 × 买点质量），非收益保证；回测为单期横截面小样本，存在过拟合、右删失与轻度前视（命中热点用今日快照作常驻属性代理）；涨停日封板实盘可能无法成交；策略参数每周滚动复跑验证。股市有风险，本工具仅作研究参考。
                </p>
              </div>
            </div>
          </CardContent>
        </CollapsibleContent>
      </Collapsible>
    </Card>
  );
}

// ── Expanded Row Detail ────────────────────────────────

function ExpandedRowDetail({ stock, signal, basisDate, sectorStat }: { stock: PullbackStock; signal: StockSignal; basisDate?: string; sectorStat?: SectorStat }) {
  const riskScore = calcRiskScore(stock);
  const riskStyle = getRiskStyle(riskScore);
  const approachStyle = getApproachStyle(stock.approachPct);
  const signalMeta = SIGNAL_META[signal.type];

  const qualityScore = calcQualityScore(stock);
  const qualityStyle = getQualityStyle(qualityScore);
  const qualityContrib = getQualityScoreBreakdown(stock);

  const streak = calcLimitUpStreak(stock.klineSummary, stock.limitUpDate);

  // Task 40/42: 与 calcRiskScore 同口径（破位主因子 + 追高空间压缩）+ 结构精细刻画
  const extRisk = buildExt(stock);
  const contrib = {
    broken: Math.min(extRisk.brokenPct, 25) / 25 * 35,             // 起涨点失守（封顶 25%）
    drop3: Math.min(extRisk.recent3DayDrop, 15) / 15 * 15,         // 近3日阴跌动能
    chase: extRisk.roomToHigh < 3 ? 15
      : extRisk.roomToHigh < 5 ? 10
      : extRisk.roomToHigh < 8 ? 4
      : 0,                                                          // 追高/空间压缩
    maxPullback: Math.min(stock.maxPullbackPct, 40) / 40 * 10,     // 历史最大回撤
    todayDrop: Math.min(Math.max(0, -stock.currentChangePct), 8) / 8 * 15, // 今日续跌
    days: Math.min(stock.daysSinceLimitUp * 3, 30) / 30 * 10,      // 时间损耗
  };

  // Task 41: 反弹结构标签（MA5 收复 / 双底承接）
  const structureLabel = extRisk.retestHeld
    ? "双底承接"
    : extRisk.ma5Reclaimed === undefined
    ? "--"
    : extRisk.ma5Reclaimed ? "MA5 上方" : "MA5 下方";

  // Task 68 补充 1: 高位区双口径展示值（距高点 ≤15%「贴近天价」/ 较低点 ≥60%「本轮翻倍行情仍在高位」）
  const highZoneNear = stock.atHighZone === true
    && stock.distFromYearHighPct !== undefined
    && stock.distFromYearHighPct <= 15;
  const highZoneBigRun = stock.atHighZone === true && !highZoneNear;
  const distText = stock.distFromYearHighPct !== undefined
    ? `-${stock.distFromYearHighPct.toFixed(1)}%${highZoneNear ? "（高位区）" : ""}`
    : "--";
  const gainText = stock.gainFromYearLowPct !== undefined
    ? `+${stock.gainFromYearLowPct.toFixed(1)}%${highZoneBigRun ? "（高位区）" : ""}`
    : "--";
  const structureCls = extRisk.retestHeld || extRisk.ma5Reclaimed
    ? "text-red-500"
    : extRisk.ma5Reclaimed === undefined
    ? "text-muted-foreground"
    : "text-green-500";

  const dataRows: { label: string; value: string; cls?: string }[] = [
    { label: "涨停日", value: stock.limitUpDate },
    { label: "涨停涨幅", value: `+${stock.limitUpPct.toFixed(2)}%`, cls: "text-red-500" },
    { label: "涨停连板", value: streak >= 1 ? `${streak} 连板` : "--", cls: streak >= 3 ? "text-rose-500" : streak === 2 ? "text-orange-500" : "text-muted-foreground" },
    { label: "涨停价", value: stock.limitUpClose.toFixed(2), cls: "text-red-500/80" },
    { label: "起涨点", value: stock.preLimitUpClose.toFixed(2), cls: "text-muted-foreground" },
    { label: "当前价", value: stock.currentPrice.toFixed(2), cls: stock.currentChangePct >= 0 ? "text-red-500" : "text-green-500" },
    { label: "距涨停", value: `${stock.daysSinceLimitUp} 天` },
    { label: "回撤幅度", value: `-${stock.pullbackPct.toFixed(1)}%`, cls: "text-red-500/80" },
    { label: "距涨停空间", value: `${extRisk.roomToHigh.toFixed(1)}%`, cls: extRisk.roomToHigh < 5 ? "text-orange-500" : extRisk.roomToHigh >= 15 ? "text-emerald-600 dark:text-emerald-400" : "text-foreground" },
    { label: "最大回撤日期", value: stock.maxPullbackDate || "--" },
    // Task 68 补充 1: 高位区双口径展示（距高点 ≤15% 或 较低点 ≥60% 任一命中即高位区，服务端 atHighZone）
    { label: "距一年高点", value: distText, cls: stock.atHighZone ? "text-orange-500" : "text-foreground" },
    { label: "较一年低点", value: gainText, cls: stock.atHighZone ? "text-orange-500" : "text-foreground" },
    { label: "换手率", value: stock.turnover > 0 ? `${stock.turnover.toFixed(2)}%` : "--" },
    { label: "市值", value: stock.marketCap > 0 ? formatMarketCap(stock.marketCap) : "--" },
    { label: "量比", value: stock.volumeRatio > 0 ? stock.volumeRatio.toFixed(2) : "--" },
    // Task 41: 结构精细刻画（ATR 归一化 / 低点量能 / 反弹结构）
    { label: "回踩深度(ATR)", value: extRisk.pullbackAtr !== undefined ? `${extRisk.pullbackAtr.toFixed(1)} 个` : "--", cls: extRisk.pullbackAtr !== undefined && extRisk.pullbackAtr < 1.2 ? "text-orange-500" : "text-foreground" },
    { label: "低点量能", value: extRisk.lowDayVolShrinkPct !== undefined
      ? extRisk.lowDayVolShrinkPct >= 0
        ? `缩量 ${extRisk.lowDayVolShrinkPct.toFixed(0)}%`
        : `放量 ${Math.abs(extRisk.lowDayVolShrinkPct).toFixed(0)}%`
      : "--", cls: extRisk.lowDayVolShrinkPct === undefined ? "text-muted-foreground" : extRisk.lowDayVolShrinkPct >= 0 ? "text-emerald-600 dark:text-emerald-400" : "text-orange-500" },
    { label: "反弹结构", value: structureLabel, cls: structureCls },
    // Task 46: 智能因子层（反弹量能质量 / 尾盘承接 / 板块共振）
    { label: "反弹量能", value: extRisk.reboundVolRatio !== undefined
      ? `${extRisk.reboundVolRatio >= 1.2 ? "放量 " : extRisk.reboundVolRatio < 0.7 ? "缩量 " : "温和 "}${extRisk.reboundVolRatio.toFixed(2)} 倍`
      : "--", cls: extRisk.reboundVolRatio === undefined ? "text-muted-foreground" : extRisk.reboundVolRatio >= 1.2 ? "text-emerald-600 dark:text-emerald-400" : extRisk.reboundVolRatio < 0.7 ? "text-orange-500" : "text-foreground" },
    { label: "报收位置", value: extRisk.closePos !== undefined
      ? `日内 ${(extRisk.closePos * 100).toFixed(0)}%${extRisk.closePos >= 0.7 ? "（高位承接）" : extRisk.closePos <= 0.3 ? "（低位走弱）" : ""}`
      : "--", cls: extRisk.closePos === undefined ? "text-muted-foreground" : extRisk.closePos >= 0.7 ? "text-emerald-600 dark:text-emerald-400" : extRisk.closePos <= 0.3 ? "text-orange-500" : "text-foreground" },
    { label: "板块共振", value: stock.sector
      ? `${stock.sector}${sectorStat ? ` · ${sectorStat.count} 只·均值 ${sectorStat.momentum >= 0 ? "+" : ""}${sectorStat.momentum.toFixed(1)}%` : ""}`
      : "--", cls: !stock.sector ? "text-muted-foreground" : sectorStat && sectorStat.count >= 3 && sectorStat.momentum >= 2 ? "text-red-500" : sectorStat && sectorStat.count >= 3 && sectorStat.momentum <= -2 ? "text-green-500" : "text-foreground" },
  ];

  return (
    <div className="grid grid-cols-1 lg:grid-cols-[auto_1fr_220px] gap-4 p-3 bg-muted/20">
      {/* Left: Large K-line chart */}
      <div className="flex flex-col gap-2 items-start">
        <span className="text-[11px] text-muted-foreground flex items-center gap-1">
          <BarChart3 className="w-3 h-3" />
          K线走势 ({stock.klineSummary?.length ?? 0} 日)
        </span>
        <LargeKlineChart
          kline={stock.klineSummary}
          limitUpDate={stock.limitUpDate}
          preLimitUpClose={stock.preLimitUpClose}
          currentPrice={stock.currentPrice}
        />
        <div className="flex items-center gap-3 text-[10px] text-muted-foreground flex-wrap">
          <span className="flex items-center gap-1">
            <span className="w-2 h-0.5 bg-yellow-400 inline-block" />
            涨停日
          </span>
          <span className="flex items-center gap-1">
            <span className="w-2 h-0.5 bg-slate-500 inline-block" style={{ borderTop: "1px dashed" }} />
            起涨点
          </span>
          <span className="flex items-center gap-1">
            <span className="w-2 h-0.5 bg-red-500 inline-block" style={{ borderTop: "1px dashed" }} />
            涨停价
          </span>
          <span className="flex items-center gap-1">
            <span className="w-2 h-0.5 bg-blue-500 inline-block" />
            当前价
          </span>
        </div>
      </div>

      {/* Middle: Data table */}
      <div className="flex flex-col gap-2">
        <span className="text-[11px] text-muted-foreground flex items-center gap-1">
          <Activity className="w-3 h-3" />
          详细数据
        </span>
        <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-[11px]">
          {dataRows.map((r, i) => (
            <div key={i} className="flex items-center justify-between border-b border-border/40 py-1">
              <span className="text-muted-foreground">{r.label}</span>
              <span className={`font-mono font-medium ${r.cls ?? "text-foreground"}`}>{r.value}</span>
            </div>
          ))}
        </div>
        <div className="flex items-center gap-2 mt-1">
          <span className="text-[11px] text-muted-foreground">回踩深度:</span>
          <div className="flex-1 max-w-[200px]">
            <ApproachBar pct={stock.approachPct} />
          </div>
          <Badge variant="outline" className={`text-[10px] ${approachStyle.bg} ${approachStyle.text}`}>
            {approachStyle.label}
          </Badge>
        </div>
      </div>

      {/* Right: Signal + Risk + Quality score cards (stacked) */}
      <div className="flex flex-col gap-3">
        {/* Signal card (机会/观察/风险, rules from 共性归纳) */}
        <div className={`flex flex-col gap-2 p-3 rounded-lg border ${signalMeta.card}`}>
          <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
            {signal.type === "opportunity"
              ? <TrendingUp className="w-3 h-3" />
              : signal.type === "risk"
              ? <AlertTriangle className="w-3 h-3" />
              : <Eye className="w-3 h-3" />}
            <span>机会 / 风险信号</span>
          </div>
          <div className="flex items-baseline gap-1">
            <span className="text-3xl font-bold font-mono">{signal.score}</span>
            <span className="text-xs text-muted-foreground">/100</span>
            <Badge variant="outline" className="ml-auto text-[10px] bg-background/60">
              {signalMeta.label}{signal.grade ? ` · ${signal.grade} 级` : ""}（{signalMeta.desc}）
            </Badge>
          </div>
          <Separator className="my-1" />
          <div className="space-y-1">
            <div className="text-[10px] text-muted-foreground font-medium">判定依据（源自共性归纳）:</div>
            {signal.reasons.map((r, i) => (
              <div key={i} className="flex items-start gap-1.5 text-[10px]">
                <span className="mt-1.5 w-1 h-1 rounded-full bg-current opacity-50 shrink-0" />
                <span>{r}</span>
              </div>
            ))}
          </div>
        </div>

        {/* Risk score card */}
        <div className={`flex flex-col gap-2 p-3 rounded-lg border ${riskStyle.bg}`}>
          <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
            <AlertTriangle className="w-3 h-3" />
            <span>综合风险评分</span>
          </div>
          <div className="flex items-baseline gap-1">
            <span className={`text-3xl font-bold font-mono ${riskStyle.text}`}>{riskScore}</span>
            <span className="text-xs text-muted-foreground">/100</span>
            <Badge variant="outline" className={`ml-auto text-[10px] ${riskStyle.bg} ${riskStyle.text}`}>
              {riskStyle.label}风险
            </Badge>
          </div>
          <Separator className="my-1" />
          <div className="space-y-1 text-[10px]">
            <div className="text-muted-foreground font-medium mb-1">评分构成:</div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">起涨点失守 × 0.35</span>
              <span className="font-mono text-foreground">+{contrib.broken.toFixed(1)}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">追高空间压缩 × 0.15</span>
              <span className="font-mono text-foreground">+{contrib.chase.toFixed(1)}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">近3日阴跌 × 0.15</span>
              <span className="font-mono text-foreground">+{contrib.drop3.toFixed(1)}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">今日续跌 × 0.15</span>
              <span className="font-mono text-foreground">+{contrib.todayDrop.toFixed(1)}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">最大回撤 × 0.10</span>
              <span className="font-mono text-foreground">+{contrib.maxPullback.toFixed(1)}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">时间损耗 × 0.10</span>
              <span className="font-mono text-foreground">+{contrib.days.toFixed(1)}</span>
            </div>
          </div>
        </div>

        {/* Quality score card (high = good, opposite color semantics vs risk) */}
        <div className={`flex flex-col gap-2 p-3 rounded-lg border ${qualityStyle.bg}`}>
          <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
            <Award className="w-3 h-3" />
            <span>回踩质量评分</span>
          </div>
          <div className="flex items-baseline gap-1">
            <span className={`text-3xl font-bold font-mono ${qualityStyle.text}`}>{qualityScore}</span>
            <span className="text-xs text-muted-foreground">/100</span>
            <Badge variant="outline" className={`ml-auto text-[10px] ${qualityStyle.bg} ${qualityStyle.text}`}>
              {qualityStyle.label}
            </Badge>
          </div>
          <Separator className="my-1" />
          <div className="space-y-1 text-[10px]">
            <div className="text-muted-foreground font-medium mb-1">评分构成:</div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">位置优势 / 35</span>
              <span className="font-mono text-foreground">{qualityContrib.position.toFixed(1)}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">量能配合 / 25</span>
              <span className="font-mono text-foreground">{qualityContrib.volume.toFixed(1)}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">回踩天数 / 20</span>
              <span className="font-mono text-foreground">{qualityContrib.days.toFixed(1)}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">今日表现 / 20</span>
              <span className="font-mono text-foreground">{qualityContrib.today.toFixed(1)}</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

// ── Pagination ────────────────────────────────────────

function Pagination({
  currentPage,
  totalPages,
  pageSize,
  totalItems,
  onPageChange,
  onPageSizeChange,
}: {
  currentPage: number;
  totalPages: number;
  pageSize: number;
  totalItems: number;
  onPageChange: (p: number) => void;
  onPageSizeChange: (s: number) => void;
}) {
  if (totalItems === 0) return null;
  const start = (currentPage - 1) * pageSize + 1;
  const end = Math.min(currentPage * pageSize, totalItems);

  return (
    <Card className="border-border/50 shadow-sm">
      <CardContent className="py-2.5 px-4">
        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <div className="flex items-center gap-2 text-muted-foreground">
            <span>
              显示 <span className="font-mono text-foreground">{start}</span>-
              <span className="font-mono text-foreground">{end}</span> /
              共 <span className="font-mono text-foreground">{totalItems}</span> 只
            </span>
            <Separator orientation="vertical" className="h-3" />
            <span>每页</span>
            <div className="inline-flex items-center rounded-md border border-border bg-background p-0.5">
              {[20, 50, 100].map((s) => (
                <button
                  key={s}
                  onClick={() => onPageSizeChange(s)}
                  className={`px-2 py-0.5 text-[11px] rounded-sm transition-colors ${
                    pageSize === s
                      ? "bg-primary text-primary-foreground"
                      : "text-muted-foreground hover:bg-muted"
                  }`}
                >
                  {s}
                </button>
              ))}
            </div>
          </div>
          <div className="flex items-center gap-1">
            <Button
              variant="outline"
              size="sm"
              onClick={() => onPageChange(currentPage - 1)}
              disabled={currentPage <= 1}
              className="h-7 text-[11px] gap-1"
            >
              <ChevronUp className="w-3 h-3 rotate-[-90deg]" />
              上一页
            </Button>
            <span className="px-2 text-muted-foreground font-mono">
              {currentPage} / {totalPages}
            </span>
            <Button
              variant="outline"
              size="sm"
              onClick={() => onPageChange(currentPage + 1)}
              disabled={currentPage >= totalPages}
              className="h-7 text-[11px] gap-1"
            >
              下一页
              <ChevronDown className="w-3 h-3 rotate-[-90deg]" />
            </Button>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

// ── Card View ─────────────────────────────────────────

function StockCardViewItem({
  stock,
  isFavorite,
  onToggleFavorite,
  onSelectStock,
  signal,
  strategy,
}: {
  stock: PullbackStock;
  isFavorite: boolean;
  onToggleFavorite: (symbol: string) => void;
  onSelectStock?: (symbol: string) => void;
  signal: StockSignal;
  strategy?: RecommendStrategyMeta; // Task 62：最大赢面回测（tooltip 入场提示）
}) {
  const approachStyle = getApproachStyle(stock.approachPct);
  const riskScore = calcRiskScore(stock);
  const qualityScore = calcQualityScore(stock);
  const boardType = getBoardType(stock.symbol);

  return (
    <Card
      className="border-border/50 shadow-sm cursor-pointer hover:shadow-md hover:border-primary/40 transition-all"
      onClick={() => onSelectStock?.(stock.symbol)}
    >
      <CardContent className="p-3 space-y-2">
        {/* Header: code + name + favorite */}
        <div className="flex items-center justify-between gap-2">
          <div className="flex flex-col min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="text-xs font-mono text-foreground">{stock.symbol}</span>
              <Badge variant="outline" className="text-[9px] py-0 px-1 font-mono">
                {boardType}
              </Badge>
              <SignalBadge signal={signal} />
            </div>
            <div className="flex items-center gap-1.5 min-w-0">
              <TooltipProvider>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <span className="text-xs font-medium truncate max-w-[140px]">
                      {stock.name}
                    </span>
                  </TooltipTrigger>
                  <TooltipContent side="top" className="text-xs">
                    {stock.name} ({stock.symbol})
                  </TooltipContent>
                </Tooltip>
              </TooltipProvider>
              <RecommendBadge stock={stock} strategy={strategy} />
            </div>
          </div>
          <button
            onClick={(e) => {
              e.stopPropagation();
              onToggleFavorite(stock.symbol);
            }}
            className={`p-1 rounded transition-colors ${
              isFavorite
                ? "text-yellow-500 hover:bg-yellow-500/10"
                : "text-muted-foreground hover:bg-muted"
            }`}
            aria-label={isFavorite ? "取消收藏" : "收藏"}
          >
            <Star className={`w-4 h-4 ${isFavorite ? "fill-current" : ""}`} />
          </button>
        </div>

        {/* Mini K-line chart (responsive: bigger on desktop via wrapper) */}
        <div className="flex justify-center bg-muted/20 rounded p-1">
          <MiniKlineChart
            kline={stock.klineSummary}
            limitUpDate={stock.limitUpDate}
            preLimitUpClose={stock.preLimitUpClose}
            limitUpClose={stock.limitUpClose}
            currentPrice={stock.currentPrice}
            width={180}
            height={50}
          />
        </div>

        {/* Data grid */}
        <div className="grid grid-cols-2 gap-1 text-[11px]">
          <div className="flex items-center gap-1 text-muted-foreground col-span-2">
            <TrendingUp className="w-2.5 h-2.5 text-red-500" />
            涨停:
            <span className="font-mono text-foreground">{stock.limitUpDate.slice(5)}</span>
            <LimitUpStreakBadge kline={stock.klineSummary} limitUpDate={stock.limitUpDate} />
          </div>
          <div className="flex items-center gap-1 text-muted-foreground">
            当前价:
            <span className={`font-mono font-medium ${stock.currentChangePct >= 0 ? "text-red-500" : "text-green-500"}`}>
              {stock.currentPrice.toFixed(2)}
            </span>
          </div>
          <div className="flex items-center justify-end">
            <RiskBadge score={riskScore} />
          </div>
          <div className="flex items-center gap-1 text-muted-foreground">
            <Clock className="w-2.5 h-2.5" />
            距涨停:
            <span className="font-mono text-foreground">{stock.daysSinceLimitUp}天</span>
          </div>
          <div className="flex items-center justify-end">
            <QualityBadge score={qualityScore} />
          </div>
        </div>

        {/* Approach bar */}
        <div className="flex items-center gap-1.5">
          <span className="text-[10px] text-muted-foreground w-12 shrink-0">回踩:</span>
          <div className="flex-1">
            <div className={`h-1.5 rounded-full border ${approachStyle.bg}`}>
              <div
                className={`h-full rounded-full ${approachStyle.barColor}`}
                style={{ width: `${Math.max(stock.approachPct, 2)}%` }}
              />
            </div>
          </div>
          <span className={`text-[10px] font-mono ${approachStyle.text}`}>
            {stock.approachPct.toFixed(0)}%
          </span>
        </div>
      </CardContent>
    </Card>
  );
}

// ── Keyboard shortcut hints ────────────────────────────

function KbdHint({ children }: { children: React.ReactNode }) {
  return (
    <kbd className="px-1 py-0 rounded border border-border bg-background font-mono text-[10px] text-foreground">
      {children}
    </kbd>
  );
}

function KeyboardHints() {
  return (
    <div className="text-[10px] text-muted-foreground flex flex-wrap items-center gap-x-3 gap-y-1.5 px-1">
      <Keyboard className="w-3 h-3" />
      <span className="hidden sm:inline">快捷键:</span>
      <span className="inline-flex items-center gap-1">
        <KbdHint>j</KbdHint>
        <KbdHint>k</KbdHint>
        上下
      </span>
      <span className="inline-flex items-center gap-1">
        <KbdHint>Enter</KbdHint>
        展开
      </span>
      <span className="inline-flex items-center gap-1">
        <KbdHint>f</KbdHint>
        收藏
      </span>
      <span className="inline-flex items-center gap-1">
        <KbdHint>/</KbdHint>
        搜索
      </span>
      <span className="inline-flex items-center gap-1">
        <KbdHint>Esc</KbdHint>
        清除
      </span>
    </div>
  );
}

// ── Smart Suggestions (empty-state optimization) ────────

/** Compute how many new stocks each loosened filter would bring in. */
function computeSmartSuggestions(
  stocks: PullbackStock[],
  filters: PullbackFilters,
): { id: string; label: string; added: number; patch: Partial<PullbackFilters> }[] {
  // 1. 放宽回踩深度阈值
  const newMinApproach = Math.max(0, filters.minApproachPct - 10);
  const approachAdded = filters.minApproachPct > 0
    ? stocks.filter(s => s.approachPct >= newMinApproach && s.approachPct < filters.minApproachPct).length
    : 0;

  // 2. 延长距涨停天数
  const newMaxDays = Math.min(15, filters.maxDaysSinceLimitUp + 3);
  const daysAdded = newMaxDays > filters.maxDaysSinceLimitUp
    ? stocks.filter(s => s.daysSinceLimitUp > filters.maxDaysSinceLimitUp && s.daysSinceLimitUp <= newMaxDays).length
    : 0;

  // 3. 放宽市值上限
  const newMaxCap = filters.maxMarketCap === 0 ? 0 : Math.min(10000, filters.maxMarketCap * 2);
  const capAdded = filters.maxMarketCap > 0
    ? stocks.filter(s => s.marketCap > filters.maxMarketCap && (newMaxCap === 0 || s.marketCap <= newMaxCap)).length
    : 0;

  // 4. 取消排除 ST
  const stAdded = filters.excludeST
    ? stocks.filter(s => s.name.includes("ST") || s.name.includes("*ST")).length
    : 0;

  // 5. Task 68: 不排除历史高位
  const highZoneAdded = filters.excludeHighZone
    ? stocks.filter(s => s.atHighZone).length
    : 0;

  const capLabel = newMaxCap === 0 ? "不限" : `${newMaxCap}亿`;

  return [
    { id: "approach", label: `放宽回踩深度到 ${newMinApproach}%`, added: approachAdded, patch: { minApproachPct: newMinApproach } },
    { id: "days", label: `延长距涨停天数到 ${newMaxDays} 天`, added: daysAdded, patch: { maxDaysSinceLimitUp: newMaxDays } },
    { id: "cap", label: `放宽市值上限到 ${capLabel}`, added: capAdded, patch: { maxMarketCap: newMaxCap } },
    { id: "st", label: `取消排除 ST`, added: stAdded, patch: { excludeST: false } },
    { id: "highzone", label: `不排除历史高位`, added: highZoneAdded, patch: { excludeHighZone: false } },
  ]
    .filter(s => s.added > 0)
    .sort((a, b) => b.added - a.added)
    .slice(0, 4);
}

function SmartSuggestions({
  stocks,
  filters,
  onApply,
}: {
  stocks: PullbackStock[];
  filters: PullbackFilters;
  onApply: (patch: Partial<PullbackFilters>) => void;
}) {
  const suggestions = useMemo(
    () => computeSmartSuggestions(stocks, filters),
    [stocks, filters],
  );

  if (suggestions.length === 0) {
    return (
      <div className="mt-4 px-4 py-2 rounded-md border border-amber-500/30 bg-amber-500/5 text-[11px] text-amber-700 dark:text-amber-300 flex items-center gap-1.5 max-w-[420px]">
        <AlertCircle className="w-3 h-3 shrink-0" />
        <span>原始数据仅 {stocks.length} 只，建议刷新数据或等待交易日</span>
      </div>
    );
  }

  return (
    <div className="mt-4 flex flex-col items-center gap-2">
      <div className="text-[11px] text-muted-foreground flex items-center gap-1">
        <Lightbulb className="w-3 h-3 text-amber-500" />
        <span>智能调整建议（点击应用单条调整）</span>
      </div>
      <div className="flex flex-wrap items-center justify-center gap-1.5 max-w-[460px]">
        {suggestions.map(s => (
          <button
            key={s.id}
            onClick={() => onApply(s.patch)}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-amber-500/30 bg-amber-500/5 text-[11px] text-amber-700 dark:text-amber-300 hover:bg-amber-500/10 hover:border-amber-500/50 transition-colors"
          >
            <Lightbulb className="w-2.5 h-2.5 shrink-0" />
            <span>{s.label}</span>
            <Badge variant="secondary" className="text-[10px] py-0 px-1 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">
              +{s.added}
            </Badge>
          </button>
        ))}
      </div>
    </div>
  );
}

// ── Main Component ─────────────────────────────────────

export const LimitUpPullbackScreener = React.memo(function LimitUpPullbackScreener({
  onSelectStock,
}: LimitUpPullbackScreenerProps) {
  const cacheKey = "pullback-screener:default";
  const searchInputRef = useRef<HTMLInputElement>(null);

  // Initialize from localStorage so last query result shows instantly on mount
  const [result, setResult] = useState<PullbackResult | null>(() => {
    if (typeof window === "undefined") return getCachedData<PullbackResult>(cacheKey);
    try {
      const saved = localStorage.getItem(LAST_RESULT_KEY);
      if (saved) return JSON.parse(saved) as PullbackResult;
    } catch {}
    return getCachedData<PullbackResult>(cacheKey);
  });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isFromCache, setIsFromCache] = useState(false);
  const [lastFetchTime, setLastFetchTime] = useState<string>("");

  // ── 盘前研判快照（服务端预计算，T-1 收盘口径） ──────────
  const [premarket, setPremarket] = useState<PremarketSnapshot | null>(null);
  const [premarketLoading, setPremarketLoading] = useState(true);
  const [premarketHistory, setPremarketHistory] = useState<PremarketHistoryItem[]>([]);

  const fetchPremarket = useCallback(async (force = false) => {
    setPremarketLoading(true);
    try {
      const res = await fetch(
        "/api/stock/premarket-signals",
        force ? { method: "POST" } : undefined
      );
      if (!res.ok) throw new Error("盘前研判快照获取失败");
      const data = await res.json();
      if (data?.success && data?.signals && typeof data.signals === "object") {
        setPremarket({
          basisDate: data.basisDate,
          computedAt: data.computedAt,
          stockCount: data.stockCount ?? 0,
          signals: data.signals,
          stats: data.stats ?? { opportunity: 0, watch: 0, risk: 0 },
          stale: Boolean(data.stale),
        });
      }
    } catch {
      // 快照获取失败时静默降级：resolveSignal 会用本地 T-1 口径计算
    } finally {
      setPremarketLoading(false);
    }
  }, []);

  // ── 盘前研判历史快照（每日 08:35 定时任务留痕） ──────────
  const fetchPremarketHistory = useCallback(async () => {
    try {
      const res = await fetch("/api/stock/premarket-signals/history");
      if (!res.ok) return;
      const data = await res.json();
      if (data?.success && Array.isArray(data.history)) {
        setPremarketHistory(data.history as PremarketHistoryItem[]);
      }
    } catch {
      // 历史留痕获取失败静默降级，不影响主快照
    }
  }, []);

  // Auto-fetch pre-market snapshot (+ history trail) on mount
  useEffect(() => {
    fetchPremarket();
    fetchPremarketHistory();
  }, [fetchPremarket, fetchPremarketHistory]);

  /**
   * 信号解析器：优先命中服务端盘前快照（全天稳定不漂移），
   * 未入快照的股票本地按同一 T-1 口径计算（剔除今日形成中K线）。
   * Task 46: 本地补算时用扫描全集构建板块统计（盘前口径），与服务端板块共振因子对齐。
   */
  const premarketSectorStats = useMemo<Map<string, SectorStat> | undefined>(() => {
    const stocks = result?.stocks;
    if (!stocks || stocks.length === 0) return undefined;
    return buildSectorStats(stocks, { premarket: true, basisDate: premarket?.basisDate });
  }, [result, premarket?.basisDate]);

  const resolveSignal = useCallback<SignalResolver>((s) => {
    const hit = premarket?.signals?.[s.symbol];
    if (hit) {
      // 旧快照的机会项缺分级（Task 42 之前落盘）→ 本地按同一 T-1 口径补算分级
      if (hit.type === "opportunity" && hit.grade === undefined) {
        const local = calcPremarketSignal(s, premarket?.basisDate, premarketSectorStats);
        return { type: hit.type, label: SIGNAL_META[hit.type].label, score: hit.score, grade: local.grade, reasons: hit.reasons };
      }
      return { type: hit.type, label: SIGNAL_META[hit.type].label, score: hit.score, grade: hit.grade, reasons: hit.reasons };
    }
    return calcPremarketSignal(s, premarket?.basisDate, premarketSectorStats);
  }, [premarket, premarketSectorStats]);

  // Filters (live "draft" state - what sliders/Badges display, updated immediately on slider drag)
  const [filters, setFilters] = useState<PullbackFilters>(() => {
    if (typeof window === "undefined") return DEFAULT_FILTERS;
    try {
      const saved = localStorage.getItem(LAST_FILTERS_KEY);
      if (saved) return { ...DEFAULT_FILTERS, ...JSON.parse(saved) };
    } catch {}
    return DEFAULT_FILTERS;
  });
  // Debounced filters - what actually drives filteredStocks (300ms after slider stops)
  const [debouncedFilters, setDebouncedFilters] = useState<PullbackFilters>(filters);
  const savedUiState = readUiState();
  const [filtersExpanded, setFiltersExpanded] = useState<boolean>(savedUiState.filtersExpanded !== undefined ? Boolean(savedUiState.filtersExpanded) : true);

  // Sort — restored from the persisted UI-state JSON (validated)
  const [sortField, setSortField] = useState<SortField>(
    typeof savedUiState.sortField === "string" && SORT_FIELDS.includes(savedUiState.sortField)
      ? (savedUiState.sortField as SortField)
      // Task 40: 默认按信号分降序——最值得关注的排最前，而非“跌得最深”的排最前
      : "signalScore"
  );
  const [sortOrder, setSortOrder] = useState<SortOrder>(savedUiState.sortOrder === "asc" ? "asc" : "desc");

  // Search (二级过滤, 独立于 filters)
  const [searchTerm, setSearchTerm] = useState<string>(() => {
    if (typeof window === "undefined") return "";
    try {
      return localStorage.getItem(LAST_SEARCH_KEY) || "";
    } catch {
      return "";
    }
  });

  // Quick tags
  const [quickTags, setQuickTags] = useState<string[]>(() => {
    if (typeof window === "undefined") return [];
    try {
      const saved = localStorage.getItem(LAST_TAGS_KEY);
      if (saved) return JSON.parse(saved) as string[];
    } catch {}
    return [];
  });

  // Favorites
  const [favorites, setFavorites] = useState<string[]>(() => {
    if (typeof window === "undefined") return [];
    try {
      const saved = localStorage.getItem(FAVORITES_KEY);
      if (saved) return JSON.parse(saved) as string[];
    } catch {}
    return [];
  });
  const [showFavoritesOnly, setShowFavoritesOnly] = useState<boolean>(savedUiState.showFavoritesOnly !== undefined ? Boolean(savedUiState.showFavoritesOnly) : false);

  // Persist UI toggles (panel collapse / sort / favorites-only) as one JSON blob
  useEffect(() => {
    writeUiState({ filtersExpanded, sortField, sortOrder, showFavoritesOnly });
  }, [filtersExpanded, sortField, sortOrder, showFavoritesOnly]);

  // Histogram bin selection (clickable histogram bars to filter by approach range)
  const [histogramBins, setHistogramBins] = useState<number[]>(() => {
    if (typeof window === "undefined") return [];
    try {
      const saved = localStorage.getItem(LAST_HISTOGRAM_BINS_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) {
          const validMins = HISTOGRAM_BINS.map(b => b.min);
          return parsed.filter((v: unknown) => typeof v === "number" && validMins.includes(v));
        }
      }
    } catch {}
    return [];
  });

  // Persist histogram bins to localStorage
  useEffect(() => {
    try {
      localStorage.setItem(LAST_HISTOGRAM_BINS_KEY, JSON.stringify(histogramBins));
    } catch {}
  }, [histogramBins]);

  const handleToggleBin = useCallback((min: number) => {
    setHistogramBins(prev =>
      prev.includes(min) ? prev.filter(v => v !== min) : [...prev, min]
    );
  }, []);

  const handleClearBins = useCallback(() => setHistogramBins([]), []);

  // View mode - default card on mobile if no saved preference
  const [view, setView] = useState<ViewMode>(() => {
    if (typeof window === "undefined") return "table";
    try {
      const saved = localStorage.getItem(LAST_VIEW_KEY);
      if (saved === "card" || saved === "table") return saved;
    } catch {}
    if (typeof window !== "undefined" && window.innerWidth < 640) return "card";
    return "table";
  });

  // Pagination
  const [pageSize, setPageSize] = useState<number>(() => {
    if (typeof window === "undefined") return 20;
    try {
      const saved = localStorage.getItem(LAST_PAGE_SIZE_KEY);
      if (saved) {
        const n = Number(saved);
        if (n === 20 || n === 50 || n === 100) return n;
      }
    } catch {}
    return 20;
  });
  const [currentPage, setCurrentPage] = useState(1);

  // Expanded rows (not persisted)
  const [expandedRows, setExpandedRows] = useState<Set<string>>(new Set());

  // Selected row symbol (keyboard navigation highlight)
  const [selectedRowSymbol, setSelectedRowSymbol] = useState<string | null>(null);

  // 概念筛选（两种互斥模式）：
  // ① 关键词模式 conceptKeyword：面板点击填入完整概念名 / 自由输入模糊词，
  //    概念名包含匹配 + 自动分词扩展，多词空格分隔任一命中
  // ② 归类模式 conceptCategory：面板「热点主题」大类点击（如 医药医疗），
  //    个股任一概念归类命中即入选，比单一概念更宽的整类筛选口径
  const [conceptKeyword, setConceptKeyword] = useState<string | null>(null);
  const [conceptCategory, setConceptCategory] = useState<string | null>(null);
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

  // 概念词表（候选池全部个股的贴切概念名）：数据驱动分词的形态素来源
  const conceptVocab = useMemo(() => {
    const set = new Set<string>();
    for (const s of result?.stocks ?? []) {
      (s.concepts ?? []).forEach(c => c && set.add(c));
      if (s.concept) set.add(s.concept);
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
    [conceptKeywordTokens, conceptKeywords]
  );

  // Saved strategies
  const [savedStrategies, setSavedStrategies] = useState<SavedStrategy[]>(() => {
    if (typeof window === "undefined") return [];
    try {
      const saved = localStorage.getItem(STRATEGIES_KEY);
      if (saved) return JSON.parse(saved) as SavedStrategy[];
    } catch {}
    return [];
  });
  const [showStrategyForm, setShowStrategyForm] = useState(false);
  const [strategyName, setStrategyName] = useState("");

  const handleSort = useCallback((field: SortField) => {
    if (field === sortField) {
      setSortOrder(prev => (prev === "desc" ? "asc" : "desc"));
    } else {
      setSortField(field);
      setSortOrder("desc");
    }
  }, [sortField]);

  // ── Debounce filters: 300ms after slider stops ──────
  const isFirstRender = useRef(true);
  useEffect(() => {
    if (isFirstRender.current) {
      isFirstRender.current = false;
      return;
    }
    const t = setTimeout(() => {
      setDebouncedFilters(filters);
    }, 300);
    return () => clearTimeout(t);
  }, [filters]);

  // ── Fetch data ────────────────────────────────────────
  const fetchData = useCallback(async (forceRefresh = false) => {
    const cachedResult = getCachedData<PullbackResult>(cacheKey);
    const hasFreshCache = cachedResult && isCacheFresh(cacheKey, 600_000);

    if (!hasFreshCache || forceRefresh) {
      setLoading(true);
    } else {
      setResult(cachedResult);
      setIsFromCache(true);
    }

    setError(null);
    try {
      const data: PullbackResult = await cachedFetch<PullbackResult>(
        cacheKey,
        async () => {
          const res = await fetch(
            `/api/stock/limit-up-pullback${forceRefresh ? "?refresh=1" : ""}`
          );
          if (!res.ok) throw new Error("涨停回踩分析失败");
          return res.json();
        },
        forceRefresh ? 0 : 600_000 // 10 min cache
      );

      if (data.success) {
        const fetchTime = new Date().toLocaleTimeString("zh-CN");
        setResult(data);
        setLastFetchTime(fetchTime);
        setIsFromCache(Boolean(data.cached));
        // Persist to localStorage so next mount shows last result immediately
        try {
          localStorage.setItem(LAST_RESULT_KEY, JSON.stringify(data));
        } catch {}
      } else {
        setError(data.error || "涨停回踩分析失败");
      }
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : "网络错误";
      setError(msg);
    } finally {
      setLoading(false);
    }
  }, []);

  // Auto-fetch on mount
  useEffect(() => {
    fetchData();
  }, [fetchData]);

  // Persist debouncedFilters (NOT live draft) to localStorage to avoid storing mid-drag state
  useEffect(() => {
    try {
      localStorage.setItem(LAST_FILTERS_KEY, JSON.stringify(debouncedFilters));
    } catch {}
  }, [debouncedFilters]);

  useEffect(() => {
    try {
      localStorage.setItem(LAST_SEARCH_KEY, searchTerm);
    } catch {}
  }, [searchTerm]);

  useEffect(() => {
    try {
      localStorage.setItem(LAST_TAGS_KEY, JSON.stringify(quickTags));
    } catch {}
  }, [quickTags]);

  useEffect(() => {
    try {
      localStorage.setItem(FAVORITES_KEY, JSON.stringify(favorites));
    } catch {}
  }, [favorites]);

  useEffect(() => {
    try {
      localStorage.setItem(LAST_VIEW_KEY, view);
    } catch {}
  }, [view]);

  useEffect(() => {
    try {
      localStorage.setItem(LAST_PAGE_SIZE_KEY, String(pageSize));
    } catch {}
  }, [pageSize]);

  // Persist saved strategies
  useEffect(() => {
    try {
      localStorage.setItem(STRATEGIES_KEY, JSON.stringify(savedStrategies));
    } catch {}
  }, [savedStrategies]);

  // Reset to page 1 when filters/search/tags/sort/favorite-mode/histogram-bins change
  useEffect(() => {
    setCurrentPage(1);
  }, [debouncedFilters, searchTerm, quickTags, sortField, sortOrder, showFavoritesOnly, histogramBins]);

  const handleResetFilters = useCallback(() => {
    setFilters(DEFAULT_FILTERS);
    setQuickTags([]);
    setHistogramBins([]);
  }, []);

  const handleToggleFavorite = useCallback((symbol: string) => {
    setFavorites(prev =>
      prev.includes(symbol)
        ? prev.filter(s => s !== symbol)
        : [...prev, symbol]
    );
  }, []);

  const handleToggleExpand = useCallback((symbol: string) => {
    setExpandedRows(prev => {
      const next = new Set(prev);
      if (next.has(symbol)) {
        next.delete(symbol);
      } else {
        next.add(symbol);
      }
      return next;
    });
  }, []);

  const handleToggleTag = useCallback((id: string) => {
    setQuickTags(prev =>
      prev.includes(id)
        ? prev.filter(t => t !== id)
        : [...prev, id]
    );
  }, []);

  const handleApplyPreset = useCallback((preset: Preset) => {
    setFilters({ ...preset.filters });
  }, []);

  // Strategy save/load handlers
  const handleSaveStrategy = useCallback(() => {
    const name = strategyName.trim();
    if (!name) return;
    const newStrat: SavedStrategy = {
      id: Date.now().toString(),
      name,
      filters: { ...filters },
      tags: [...quickTags],
      createdAt: new Date().toISOString(),
    };
    setSavedStrategies(prev => {
      let next = [...prev, newStrat];
      // Keep at most 10 strategies, drop oldest
      if (next.length > 10) {
        next = next.slice(next.length - 10);
      }
      return next;
    });
    setStrategyName("");
    setShowStrategyForm(false);
  }, [strategyName, filters, quickTags]);

  const handleApplyStrategy = useCallback((s: SavedStrategy) => {
    // Task 68: 合并 DEFAULT_FILTERS——旧存档缺新字段（如 excludeHighZone）时回落默认值，
    // 避免恢复策略静默关闭新排除规则
    setFilters({ ...DEFAULT_FILTERS, ...s.filters });
    setQuickTags([...s.tags]);
    setHistogramBins([]);
    setShowStrategyForm(false);
    setStrategyName("");
  }, []);

  const handleDeleteStrategy = useCallback((id: string) => {
    setSavedStrategies(prev => prev.filter(s => s.id !== id));
  }, []);

  // ── Apply filters + sort + search + tags + favorites mode ────
  // Uses debouncedFilters so slider drags don't cause page jank
  const filteredStocks = useMemo(() => {
    if (!result?.stocks) return [];
    const search = searchTerm.trim().toLowerCase();
    const tagsToApply = QUICK_TAGS.filter(t => quickTags.includes(t.id));

    const filtered = result.stocks.filter((s) => {
      // Existing filters
      if (s.approachPct < debouncedFilters.minApproachPct) return false;
      if (s.daysSinceLimitUp > debouncedFilters.maxDaysSinceLimitUp) return false;
      if (debouncedFilters.maxMarketCap > 0 && s.marketCap > debouncedFilters.maxMarketCap) return false;
      if (s.turnover < debouncedFilters.minTurnover) return false;
      if (s.volumeRatio < debouncedFilters.minVolumeRatio) return false;
      if (debouncedFilters.excludeST && (s.name.includes("ST") || s.name.includes("*ST"))) return false;

      // Task 68: 排除历史高位区个股（现价距近一年最高点 ≤15%，服务端预计算）
      // atHighZone 缺省（旧缓存 / K 线不足）时不排除——无法判定则保留，避免误杀
      if (debouncedFilters.excludeHighZone && s.atHighZone) return false;

      // New filters: price range
      if (debouncedFilters.minPrice > 0 && s.currentPrice < debouncedFilters.minPrice) return false;
      if (debouncedFilters.maxPrice > 0 && s.currentPrice > debouncedFilters.maxPrice) return false;

      // New filters: today change range
      if (s.currentChangePct < debouncedFilters.minTodayChangePct) return false;
      if (s.currentChangePct > debouncedFilters.maxTodayChangePct) return false;

      // New filters: board types (empty array → show nothing)
      if (debouncedFilters.limitUpBoardTypes.length === 0) return false;
      if (!debouncedFilters.limitUpBoardTypes.includes(getBoardType(s.symbol))) return false;

      // Quick tags (AND logic - all selected tags must match)
      // 信号类标签用盘前口径解析器（优先服务端快照）
      if (tagsToApply.length > 0) {
        if (!tagsToApply.every(t => t.filter(s, resolveSignal))) return false;
      }

      // Search (二级过滤)
      if (search) {
        const matches =
          s.symbol.toLowerCase().includes(search) ||
          s.name.toLowerCase().includes(search);
        if (!matches) return false;
      }

      // Favorites-only mode
      if (showFavoritesOnly && !favorites.includes(s.symbol)) return false;

      return true;
    });

    const sorted = [...filtered];
    sorted.sort((a, b) => {
      const aVal = sortField === "riskScore"
        ? calcRiskScore(a)
        : sortField === "qualityScore"
        ? calcQualityScore(a)
        : sortField === "signalScore"
        ? resolveSignal(a).score
        : sortField === "limitUpStreak"
        ? calcLimitUpStreak(a.klineSummary, a.limitUpDate)
        : sortField === "recommendScore"
        ? a.recommendScore?.total ?? 0
        : a[sortField];
      const bVal = sortField === "riskScore"
        ? calcRiskScore(b)
        : sortField === "qualityScore"
        ? calcQualityScore(b)
        : sortField === "signalScore"
        ? resolveSignal(b).score
        : sortField === "limitUpStreak"
        ? calcLimitUpStreak(b.klineSummary, b.limitUpDate)
        : sortField === "recommendScore"
        ? b.recommendScore?.total ?? 0
        : b[sortField];
      if (sortOrder === "desc") return (bVal as number) - (aVal as number);
      return (aVal as number) - (bVal as number);
    });
    return sorted;
  }, [result, debouncedFilters, sortField, sortOrder, searchTerm, quickTags, showFavoritesOnly, favorites, resolveSignal]);

  // ── Apply histogram bin filter + hot-concept filter on top of filteredStocks ──
  // Histogram receives `filteredStocks` (stable counts), table/cards/pagination use `displayedStocks`
  const displayedStocks = useMemo(() => {
    let base = filteredStocks;
    if (histogramBins.length > 0) {
      const selectedBinObjs = HISTOGRAM_BINS.filter(b => histogramBins.includes(b.min));
      base = base.filter(s =>
        selectedBinObjs.some(b => isApproachInBin(s.approachPct, b))
      );
    }
    if (conceptKeywordTokens.length > 0) {
      base = base.filter(s => {
        const names = s.concepts?.length ? s.concepts : s.concept ? [s.concept] : [];
        const lowerNames = names.map(c => c.toLowerCase());
        return conceptKeywordTokens.some(({ kw, tokens }) =>
          [kw, ...tokens].some(t => lowerNames.some(n => n.includes(t.toLowerCase())))
        );
      });
    }
    // 概念归类模式：个股任一概念归类命中该大类即入选（如「医药医疗」→
    // 中药概念/创新药/生物疫苗…整族命中，比单一概念更宽的口径）
    if (conceptCategory) {
      base = base.filter(s => {
        const names = s.concepts?.length ? s.concepts : s.concept ? [s.concept] : [];
        return names.some(c => classifyConcept(c) === conceptCategory);
      });
    }
    return base;
  }, [filteredStocks, histogramBins, conceptKeywordTokens, conceptCategory]);

  // isDefaultFilters / activePreset use the live `filters` (draft) for instant UI feedback
  const isDefaultFilters = useMemo(
    () => JSON.stringify(filters) === JSON.stringify(DEFAULT_FILTERS),
    [filters]
  );

  const activePreset = useMemo(
    () => PRESETS.find(p => JSON.stringify(p.filters) === JSON.stringify(filters)) ?? null,
    [filters]
  );

  // ── Pagination ────────────────────────────────────────
  const totalPages = Math.max(1, Math.ceil(displayedStocks.length / pageSize));
  const safePage = Math.min(currentPage, totalPages);
  const pagedStocks = useMemo(() => {
    const start = (safePage - 1) * pageSize;
    return displayedStocks.slice(start, start + pageSize);
  }, [displayedStocks, safePage, pageSize]);

  // ── Keyboard shortcuts ────────────────────────────────
  // j/ArrowDown: next row · k/ArrowUp: prev row · Enter: expand selected ·
  // f: toggle favorite · / : focus search · Esc: clear selection + collapse
  useEffect(() => {
    function handler(e: KeyboardEvent) {
      const target = e.target as HTMLElement | null;
      const isInput =
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement ||
        (target?.isContentEditable ?? false);

      // Esc works everywhere (including inside inputs - blur + clear selection + collapse all)
      if (e.key === "Escape") {
        setSelectedRowSymbol(null);
        setExpandedRows(new Set());
        if (isInput && target instanceof HTMLElement) {
          (target as HTMLElement).blur();
        }
        return;
      }

      // Skip remaining shortcuts when an input/textarea/select is focused
      if (isInput) return;

      // Enter: toggle expand on the currently selected row
      if (e.key === "Enter" && selectedRowSymbol) {
        e.preventDefault();
        setExpandedRows(prev => {
          const next = new Set(prev);
          if (next.has(selectedRowSymbol)) {
            next.delete(selectedRowSymbol);
          } else {
            next.add(selectedRowSymbol);
          }
          return next;
        });
        return;
      }

      if (e.key === "j" || e.key === "ArrowDown") {
        e.preventDefault();
        setSelectedRowSymbol(prev => {
          const idx = pagedStocks.findIndex(s => s.symbol === prev);
          if (idx < 0) return pagedStocks[0]?.symbol ?? null;
          return pagedStocks[Math.min(idx + 1, pagedStocks.length - 1)]?.symbol ?? null;
        });
      } else if (e.key === "k" || e.key === "ArrowUp") {
        e.preventDefault();
        setSelectedRowSymbol(prev => {
          const idx = pagedStocks.findIndex(s => s.symbol === prev);
          if (idx <= 0) return pagedStocks[0]?.symbol ?? null;
          return pagedStocks[idx - 1]?.symbol ?? null;
        });
      } else if (e.key === "f" && selectedRowSymbol) {
        e.preventDefault();
        handleToggleFavorite(selectedRowSymbol);
      } else if (e.key === "/") {
        e.preventDefault();
        searchInputRef.current?.focus();
      }
    }
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [pagedStocks, selectedRowSymbol, handleToggleFavorite]);

  // ── CSV Export ────────────────────────────────────────
  const handleExportCSV = useCallback(() => {
    if (displayedStocks.length === 0) return;
    const headers = [
      "代码", "名称", "涨停日", "涨停涨幅%", "涨停连板", "板块", "概念", "涨停价", "起涨点",
      "当前价", "今日涨跌%", "回踩深度%", "距涨停空间%", "距涨停天数",
      "最大回撤%", "距一年高点%", "较一年低点%", "风险评分", "质量评分", "盘前信号", "盘前评分", "机会分级", "换手率%", "市值(亿)", "量比",
      "量能萎缩%", "起涨点失守%", "涨停前趋势", "回踩ATR", "低点量能%",
    ];
    const rows = displayedStocks.map(s => {
      const e = buildExt(s);
      return [
        s.symbol,
        s.name,
        s.limitUpDate,
        s.limitUpPct.toFixed(2),
        calcLimitUpStreak(s.klineSummary, s.limitUpDate),
        s.sector || "",
        s.concepts?.length ? s.concepts.slice(0, 6).join("/") : (s.concept || ""),
        s.limitUpClose.toFixed(2),
        s.preLimitUpClose.toFixed(2),
        s.currentPrice.toFixed(2),
        s.currentChangePct.toFixed(2),
        s.approachPct.toFixed(1),
        e.roomToHigh.toFixed(1),
        s.daysSinceLimitUp,
        s.maxPullbackPct.toFixed(2),
        s.distFromYearHighPct !== undefined ? s.distFromYearHighPct.toFixed(1) : "",
        s.gainFromYearLowPct !== undefined ? s.gainFromYearLowPct.toFixed(1) : "",
        calcRiskScore(s),
        calcQualityScore(s),
        SIGNAL_META[resolveSignal(s).type].label,
        resolveSignal(s).score,
        resolveSignal(s).grade || "",
        s.turnover.toFixed(2),
        s.marketCap.toFixed(2),
        s.volumeRatio.toFixed(2),
        // Task 40: 量能结构 / 破位度 / 涨停前趋势；Task 41: 回踩ATR / 低点量能
        e.volShrinkPct !== undefined ? e.volShrinkPct.toFixed(1) : "",
        e.brokenPct.toFixed(2),
        s.preTrend === undefined ? "" : s.preTrend === 2 ? "多头排列" : s.preTrend === 1 ? "中期向上" : "超跌反抽",
        e.pullbackAtr !== undefined ? e.pullbackAtr.toFixed(2) : "",
        e.lowDayVolShrinkPct !== undefined ? e.lowDayVolShrinkPct.toFixed(1) : "",
      ];
    });

    const BOM = "\uFEFF";
    const csv =
      BOM +
      [headers, ...rows].map(r => r.map(csvEscape).join(",")).join("\n");

    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const filename = `涨停回踩筛选_${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}.csv`;
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }, [displayedStocks, resolveSignal]);

  // ── Render ────────────────────────────────────────────

  if (loading && !result) {
    return <LoadingSkeleton />;
  }

  if (error && !result) {
    return <ErrorState error={error} onRetry={() => fetchData(true)} />;
  }

  // Shared view-toggle component (rendered in different positions for desktop/mobile)
  const renderViewToggle = (className = "") => (
    <div className={`inline-flex items-center rounded-md border border-border bg-background p-0.5 ${className}`}>
      <button
        onClick={() => setView("table")}
        className={`px-2 py-0.5 text-[11px] rounded-sm inline-flex items-center gap-1 transition-colors ${
          view === "table"
            ? "bg-primary text-primary-foreground"
            : "text-muted-foreground hover:bg-muted"
        }`}
      >
        <TableIcon className="w-3 h-3" />
        表格
      </button>
      <button
        onClick={() => setView("card")}
        className={`px-2 py-0.5 text-[11px] rounded-sm inline-flex items-center gap-1 transition-colors ${
          view === "card"
            ? "bg-primary text-primary-foreground"
            : "text-muted-foreground hover:bg-muted"
        }`}
      >
        <LayoutGrid className="w-3 h-3" />
        卡片
      </button>
    </div>
  );

  return (
    <div className="flex flex-col gap-4">
      {/* ── Header Card ──────────────────────────────── */}
      <Card className="border-border/50 shadow-sm">
        <CardHeader className="pb-3">
          <div className="flex items-center justify-between flex-wrap gap-2">
            <div className="flex items-center gap-2">
              <Target className="w-4 h-4 text-orange-500" />
              <CardTitle className="text-base font-semibold">涨停回踩选股</CardTitle>
              <Badge variant="outline" className="text-[11px] py-0 px-1.5 gap-1 bg-orange-500/5 border-orange-500/20 text-orange-600 dark:text-orange-400">
                <TrendingUp className="w-3 h-3" />
                近半月
              </Badge>
              {result?.date && (
                <span className="text-xs text-muted-foreground">{result.date}</span>
              )}
            </div>
            {/* Desktop-only buttons here; mobile buttons live in the Filter Card */}
            <div className="flex items-center gap-2 flex-wrap">
              {isFromCache && (
                <Badge variant="outline" className="text-[10px] py-0 px-1.5 gap-1 bg-muted/50 text-muted-foreground">
                  <Database className="w-3 h-3" />
                  缓存
                </Badge>
              )}
              {lastFetchTime && (
                <span className="text-[11px] text-muted-foreground hidden sm:inline">{lastFetchTime}</span>
              )}
              {/* Export CSV - desktop only here (mobile shows in filter card) */}
              <Button
                variant="outline"
                size="sm"
                onClick={handleExportCSV}
                disabled={displayedStocks.length === 0}
                className="hidden sm:inline-flex h-7 text-xs gap-1"
              >
                <Download className="w-3 h-3" />
                导出CSV
              </Button>
              {/* View toggle - desktop only here */}
              {renderViewToggle("hidden sm:inline-flex")}
              {/* Refresh - desktop only here */}
              <Button
                variant="outline"
                size="sm"
                onClick={() => fetchData(true)}
                disabled={loading}
                className="hidden sm:inline-flex h-7 text-xs gap-1"
              >
                {loading
                  ? <Loader2 className="w-3 h-3 animate-spin" />
                  : <RefreshCw className="w-3 h-3" />}
                刷新
              </Button>
            </div>
          </div>
          <p className="text-xs text-muted-foreground mt-1">
            筛选近半月内曾涨停、此后回落逼近涨停前起涨点的股票。支持多维度筛选、快捷预设、快速标签、收藏、风险评分、视图切换、CSV导出与分页。
          </p>
        </CardHeader>
      </Card>

      {/* ── 盘前研判快照（T-1 收盘口径，服务端预计算） ────── */}
      {premarket && (
        <PremarketBanner
          snapshot={premarket}
          loading={premarketLoading}
          history={premarketHistory}
          onRecompute={async () => {
            await fetchPremarket(true);
            fetchPremarketHistory();
          }}
        />
      )}

      {/* ── Summary ──────────────────────────────────── */}
      {result && (
        <SummaryCard
          stocks={displayedStocks}
          totalScanned={result.summary.totalScanned}
          resolveSignal={resolveSignal}
        />
      )}

      {/* ── Histogram (clickable bars filter by approach range) ── */}
      {result && filteredStocks.length > 0 && (
        <Histogram
          stocks={filteredStocks}
          selectedBins={histogramBins}
          onToggleBin={handleToggleBin}
          onClear={handleClearBins}
        />
      )}

      {/* ── Search + Presets + Chips + Filter Panel ── */}
      <Card className="border-border/50 shadow-sm">
        {/* Row 1: Search (flex-1) + mobile-only view-toggle + refresh + favorites + mobile-only CSV */}
        <div className="flex flex-wrap items-center gap-2 p-3 border-b border-border/50">
          <div className="relative flex-1 min-w-[160px]">
            <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-muted-foreground pointer-events-none" />
            <Input
              ref={searchInputRef}
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder="搜索代码或名称... (按 / 聚焦)"
              className="h-8 pl-8 pr-7 text-xs"
            />
            {searchTerm && (
              <button
                onClick={() => setSearchTerm("")}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                aria-label="清空搜索"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          {/* Mobile-only view toggle */}
          {renderViewToggle("sm:hidden")}

          {/* Mobile-only refresh */}
          <Button
            variant="outline"
            size="sm"
            onClick={() => fetchData(true)}
            disabled={loading}
            className="sm:hidden h-8 px-2"
            aria-label="刷新"
          >
            {loading
              ? <Loader2 className="w-3.5 h-3.5 animate-spin" />
              : <RefreshCw className="w-3.5 h-3.5" />}
          </Button>

          {/* Favorites toggle (always visible) */}
          <Button
            variant={showFavoritesOnly ? "default" : "outline"}
            size="sm"
            onClick={() => setShowFavoritesOnly(v => !v)}
            className="h-8 text-xs gap-1 shrink-0"
          >
            <Star className={`w-3.5 h-3.5 ${showFavoritesOnly ? "fill-current" : ""}`} />
            <span className="hidden sm:inline">我的收藏</span>
            <Badge
              variant="secondary"
              className={`text-[10px] py-0 px-1.5 ml-0.5 ${
                showFavoritesOnly
                  ? "bg-primary-foreground/20 text-primary-foreground"
                  : "bg-muted text-muted-foreground"
              }`}
            >
              {favorites.length}
            </Badge>
          </Button>

          {/* Mobile-only CSV export */}
          <Button
            variant="outline"
            size="sm"
            onClick={handleExportCSV}
            disabled={displayedStocks.length === 0}
            className="sm:hidden h-8 px-2"
            aria-label="导出CSV"
          >
            <Download className="w-3.5 h-3.5" />
          </Button>
        </div>

        {/* Row 2: Presets + Save Strategy button */}
        <div className="p-3 border-b border-border/50 space-y-2">
          <div className="flex items-center gap-2">
            <div className="flex-1 min-w-0 overflow-hidden">
              <PresetButtons
                filters={filters}
                onApply={handleApplyPreset}
                activePresetId={activePreset?.id ?? null}
              />
            </div>
            <TooltipProvider delayDuration={200}>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setShowStrategyForm(v => !v);
                      if (!showStrategyForm) setStrategyName("");
                    }}
                    className="h-7 text-xs gap-1 shrink-0"
                  >
                    <Save className="w-3 h-3" />
                    <span className="hidden sm:inline">保存策略</span>
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom" className="text-xs">
                  保存当前筛选条件 + 标签为新策略（最多 10 个）
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
          </div>

          {/* Inline save-strategy form */}
          {showStrategyForm && (
            <div className="flex items-center gap-2">
              <Input
                value={strategyName}
                onChange={(e) => setStrategyName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    handleSaveStrategy();
                  } else if (e.key === "Escape") {
                    setShowStrategyForm(false);
                    setStrategyName("");
                  }
                }}
                placeholder="策略名称（如：激进短线）"
                className="h-7 text-xs flex-1"
                maxLength={20}
                autoFocus
              />
              <Button
                onClick={handleSaveStrategy}
                size="sm"
                disabled={!strategyName.trim()}
                className="h-7 text-xs gap-1"
              >
                <Save className="w-3 h-3" />
                保存
              </Button>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setShowStrategyForm(false);
                  setStrategyName("");
                }}
                className="h-7 text-xs"
              >
                取消
              </Button>
            </div>
          )}

          {/* Saved strategies list (horizontal scrollable) */}
          {savedStrategies.length > 0 && (
            <div className="flex items-center gap-1.5 overflow-x-auto pb-1 pullback-screener-scroll-x">
              <span className="text-[11px] text-muted-foreground shrink-0 flex items-center gap-1">
                <Bookmark className="w-3 h-3" />
                已保存:
              </span>
              {savedStrategies.map(s => (
                <div
                  key={s.id}
                  className="shrink-0 inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-border bg-background text-[11px]"
                >
                  <button
                    onClick={() => handleApplyStrategy(s)}
                    className="hover:text-primary transition-colors"
                    title={`应用策略: ${s.name}（点击应用）`}
                  >
                    {s.name}
                  </button>
                  <button
                    onClick={() => handleDeleteStrategy(s.id)}
                    className="text-muted-foreground hover:text-red-500 transition-colors"
                    aria-label="删除策略"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Quick tags */}
        <div className="p-3 border-b border-border/50">
          <QuickTagChips
            selected={quickTags}
            onToggle={handleToggleTag}
            onClear={() => setQuickTags([])}
          />
        </div>

        {/* Filter panel (collapsible) */}
        <Collapsible open={filtersExpanded} onOpenChange={setFiltersExpanded}>
          <CollapsibleTrigger asChild>
            <button className="w-full flex items-center justify-between px-4 py-3 hover:bg-muted/40 transition-colors">
              <div className="flex items-center gap-2">
                <SlidersHorizontal className="w-4 h-4 text-primary" />
                <span className="text-sm font-medium">筛选条件</span>
                <Badge variant="outline" className="text-[10px] py-0 px-1.5">
                  {displayedStocks.length} 只
                </Badge>
                {!isDefaultFilters && (
                  <Badge variant="secondary" className="text-[10px] py-0 px-1.5 bg-primary/10 text-primary">
                    已调整
                  </Badge>
                )}
                {activePreset && (
                  <Badge variant="outline" className={`text-[10px] py-0 px-1.5 ${PRESET_COLOR_CLASSES[activePreset.color].badge}`}>
                    {activePreset.name}
                  </Badge>
                )}
                {quickTags.length > 0 && (
                  <Badge variant="outline" className="text-[10px] py-0 px-1.5 bg-primary/5 border-primary/20 text-primary">
                    {quickTags.length} 标签
                  </Badge>
                )}
              </div>
              <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
                <span className="hidden sm:inline">回踩≥{filters.minApproachPct}% · ≤{filters.maxDaysSinceLimitUp}天 · {filters.excludeST ? "排除ST" : "含ST"}{filters.excludeHighZone ? " · 排除高位" : " · 含高位"}</span>
                {filtersExpanded
                  ? <ChevronUp className="w-4 h-4" />
                  : <ChevronDown className="w-4 h-4" />}
              </div>
            </button>
          </CollapsibleTrigger>
          <CollapsibleContent>
            <Separator />
            <CardContent className="py-4">
              <FilterPanel
                filters={filters}
                setFilters={setFilters}
                onReset={handleResetFilters}
                isDefault={isDefaultFilters && quickTags.length === 0}
              />
            </CardContent>
          </CollapsibleContent>
        </Collapsible>
      </Card>

      {/* ── 近 8 日热点概念（每日涨幅前八，板块共振的市况参照；点击概念可筛选下方股票，点击热点主题按大类整类筛选） ── */}
      <HotConceptsPanel
        selectedConcept={conceptKeyword}
        onSelectConcept={handleSelectHotConcept}
        selectedCategoryId={conceptCategory}
        onSelectCategory={handleSelectHotCategory}
      />

      {/* ── 概念筛选行（常驻：面板点击填入完整概念名 / 关键词模糊匹配 / 热点主题大类整类筛选） ── */}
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
                  整类匹配 · <span className="font-mono font-semibold text-foreground">{displayedStocks.length}</span> 只（与其他筛选条件叠加）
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
                  匹配 <span className="font-mono font-semibold text-foreground">{displayedStocks.length}</span> 只（与其他筛选条件叠加）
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

      {/* ── 池子健康度状态行（Task 65：回答「为什么候选池变小」） ── */}
      {result?.success && !result.error && (() => {
        const sm = result.summary;
        const scanned = sm.totalScanned;
        const notPulled = sm.notPulledBack;
        if (!scanned || notPulled === undefined) return null;
        const ratio = notPulled / scanned;
        const surge = (sm.poolDayCounts ?? []).filter(d => d.count >= 100); // 涨停潮日（≥100 只）
        const strongPhase = scanned >= 100 && ratio >= 0.6;
        const surgeText = surge.length > 0
          ? surge.map(d => `${d.date.slice(5)} 涨停${d.count} 只`).join("、")
          : "";
        if (strongPhase) {
          return (
            <div className="flex items-start gap-2 text-[11px] text-muted-foreground px-1" data-testid="pool-health-line">
              <Flame className="w-3 h-3 text-orange-500 shrink-0 mt-0.5" />
              <span>
                <span className="font-semibold text-foreground">涨停潮强势期</span>
                ：统计窗口{sm.poolWindow ? `（${sm.poolWindow}）` : ""}内涨停 {scanned} 只，其中 {notPulled} 只（{Math.round(ratio * 100)}%）仍站在涨停价上方未回落{surgeText ? `（${surgeText}，潮未退）` : ""}——强势股不给回踩买点，<b className="text-foreground">候选池缩小是市场现象</b>，非数据缺失；潮退回落（回吐 ≥30% 起涨涨幅）后池子自然恢复。回踩买点是「等」出来的，不是「筛」出来的。
              </span>
            </div>
          );
        }
        if (ratio < 0.6 && scanned >= 100 && sm.insufficientApproach !== undefined && sm.insufficientApproach > scanned * 0.5) {
          return (
            <div className="flex items-start gap-2 text-[11px] text-muted-foreground px-1" data-testid="pool-health-line">
              <Activity className="w-3 h-3 text-emerald-500 shrink-0 mt-0.5" />
              <span>
                池子状态：统计窗口{sm.poolWindow ? `（${sm.poolWindow}）` : ""}涨停 {scanned} 只 → 已回落但回踩不足 {sm.insufficientApproach} 只（回吐 &lt;30% 起涨涨幅，尚在半路）→ 达标入选 {sm.totalPullback} 只。
              </span>
            </div>
          );
        }
        return null;
      })()}

      {/* ── 「荐」标记说明行（Task 61：个股上涨概率打分依据，来自预测热点快照） ── */}
      {result?.recommendMeta && displayedStocks.some(s => s.recommended) && (
        <div className="flex items-center gap-2 flex-wrap text-[11px] text-muted-foreground px-1">
          <span
            className="inline-flex items-center justify-center h-[16px] min-w-[16px] px-0.5 rounded bg-amber-500 text-white text-[10px] font-bold leading-none"
            aria-hidden
          >荐</span>
          <span>
            当前视图 <span className="font-mono font-semibold text-foreground">{displayedStocks.filter(s => s.recommended).length}</span> 只获「荐」标记
            （全池 {result.recommendMeta.recommendedCount} 只 · 概念命中预测热点「{result.recommendMeta.topConcepts.slice(0, 4).join("/")}」× 回踩形态双因子 · 快照 {result.recommendMeta.from} · 点「推荐」列头可按总分排序 · 相对排序非收益保证）
          </span>
        </div>
      )}

      {/* ── 最大赢面回测说明行（Task 62：strategy-optimizer.ts 网格优选，脚本每周复跑滚动更新） ── */}
      {result?.recommendMeta?.strategy && displayedStocks.some(s => s.recommended) && (
        <div className="flex items-center gap-2 flex-wrap text-[11px] text-muted-foreground px-1" data-testid="recommend-strategy-line">
          <Target className="w-3 h-3 text-amber-500 shrink-0" />
          <span>
            最大赢面回测（{result.recommendMeta.strategy.generatedOn} 生成，收益截至 {result.recommendMeta.strategy.asOf}）：
            <span className="font-semibold text-foreground">{result.recommendMeta.strategy.entryLabel}</span>
            ×{result.recommendMeta.strategy.filterLabel} → 样本 {result.recommendMeta.strategy.stats.n} · 胜率 {(result.recommendMeta.strategy.stats.winRate * 100).toFixed(0)}% · 均涨 <span className="font-mono font-semibold text-amber-600 dark:text-amber-400">+{result.recommendMeta.strategy.stats.avgReturn.toFixed(1)}%</span>
            （荐徽章 tooltip 含逐股买点提示 · 单期小样本回测，历史对照非收益保证）
          </span>
        </div>
      )}

      {/* ── Stock Table / Card View ─────────────────── */}
      {result && displayedStocks.length > 0 ? (
        view === "table" ? (
          <Card className="border-border/50 shadow-sm">
            <CardContent className="p-0">
              <div className="overflow-x-auto max-h-[1300px] overflow-y-auto pullback-screener-scroll">
                <Table>
                  <TableHeader>
                    <TableRow className="hover:bg-transparent sticky top-0 bg-background z-10">
                      {/* Sticky col 1: expand icon */}
                      <TableHead className="text-[11px] font-medium w-[36px] text-center sticky left-0 z-20 bg-background border-r border-border/40" />
                      {/* Sticky col 2: code/name */}
                      <TableHead
                        className="text-[11px] font-medium w-[110px] sticky z-20 bg-background border-r border-border/40"
                        style={{ left: "36px" }}
                      >
                        代码 / 名称
                      </TableHead>
                      <SortableHead label="信号" field="signalScore" current={sortField} order={sortOrder} onSort={handleSort} className="w-[70px]" align="right" />
                      <SortableHead label="推荐" field="recommendScore" current={sortField} order={sortOrder} onSort={handleSort} className="w-[56px]" align="right" />
                      <SortableHead label="距涨停" field="daysSinceLimitUp" current={sortField} order={sortOrder} onSort={handleSort} className="w-[56px]" align="right" />
                      <TableHead className="text-[11px] font-medium w-[80px]">涨停日</TableHead>
                      <SortableHead label="连板" field="limitUpStreak" current={sortField} order={sortOrder} onSort={handleSort} className="w-[52px]" align="right" />
                      <SortableHead label="今日涨跌" field="currentChangePct" current={sortField} order={sortOrder} onSort={handleSort} className="w-[64px]" align="right" />
                      <TableHead className="text-[11px] font-medium w-[90px]">板块</TableHead>
                      <TableHead className="text-[11px] font-medium w-[200px]">概念</TableHead>
                      <SortableHead label="涨停价" field="limitUpClose" current={sortField} order={sortOrder} onSort={handleSort} className="w-[56px]" align="right" />
                      <SortableHead label="起涨点" field="preLimitUpClose" current={sortField} order={sortOrder} onSort={handleSort} className="w-[56px]" align="right" />
                      <SortableHead label="当前价" field="currentPrice" current={sortField} order={sortOrder} onSort={handleSort} className="w-[60px]" align="right" />
                      <SortableHead label="回踩深度" field="approachPct" current={sortField} order={sortOrder} onSort={handleSort} className="w-[130px]" align="right" />
                      <SortableHead label="最大回撤" field="maxPullbackPct" current={sortField} order={sortOrder} onSort={handleSort} className="w-[68px]" align="right" />
                      <SortableHead label="风险" field="riskScore" current={sortField} order={sortOrder} onSort={handleSort} className="w-[78px]" align="right" />
                      <SortableHead label="质量" field="qualityScore" current={sortField} order={sortOrder} onSort={handleSort} className="w-[78px]" align="right" />
                      <SortableHead label="换手率" field="turnover" current={sortField} order={sortOrder} onSort={handleSort} className="w-[60px]" align="right" />
                      <SortableHead label="市值" field="marketCap" current={sortField} order={sortOrder} onSort={handleSort} className="w-[64px]" align="right" />
                      <SortableHead label="量比" field="volumeRatio" current={sortField} order={sortOrder} onSort={handleSort} className="w-[50px]" align="right" />
                      <SortableHead label="涨停涨幅" field="limitUpPct" current={sortField} order={sortOrder} onSort={handleSort} className="w-[68px]" align="right" />
                      <TableHead className="text-[11px] font-medium w-[110px]">走势</TableHead>
                      <TableHead className="text-[11px] font-medium w-[40px] text-center">收藏</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {pagedStocks.map((stock) => {
                      const riskScore = calcRiskScore(stock);
                      const qualityScore = calcQualityScore(stock);
                      const signal = resolveSignal(stock);
                      const isFav = favorites.includes(stock.symbol);
                      const isExpanded = expandedRows.has(stock.symbol);
                      const isSelected = selectedRowSymbol === stock.symbol;
                      const stickyBg = isSelected
                        ? "bg-primary/10"
                        : "bg-background group-hover:bg-muted/50";

                      return (
                        <React.Fragment key={stock.symbol}>
                          <TableRow
                            className={`group cursor-pointer transition-colors ${isSelected ? "bg-primary/10" : "hover:bg-muted/50"}`}
                            onClick={() => onSelectStock?.(stock.symbol)}
                          >
                            {/* Expand toggle - sticky col 1 */}
                            <TableCell
                              className={`py-2 px-1 text-center sticky left-0 z-[5] border-r border-border/40 ${stickyBg}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                handleToggleExpand(stock.symbol);
                              }}
                            >
                              <button
                                className="p-1 rounded hover:bg-muted text-muted-foreground"
                                aria-label={isExpanded ? "收起" : "展开"}
                              >
                                {isExpanded
                                  ? <ChevronDown className="w-3.5 h-3.5" />
                                  : <ChevronRight className="w-3.5 h-3.5" />}
                              </button>
                            </TableCell>

                            {/* 代码/名称 - sticky col 2 */}
                            <TableCell
                              className={`py-2 pr-2 sticky z-[5] border-r border-border/40 ${stickyBg}`}
                              style={{ left: "36px" }}
                            >
                              <div className="flex flex-col gap-0.5">
                                <span className="text-[11px] font-mono text-foreground">{stock.symbol}</span>
                                <TooltipProvider>
                                  <Tooltip>
                                    <TooltipTrigger asChild>
                                      <span className="text-[11px] font-medium max-w-[100px] truncate block">
                                        {stock.name}
                                      </span>
                                    </TooltipTrigger>
                                    <TooltipContent side="top" className="text-xs">
                                      {stock.name} ({stock.symbol})
                                    </TooltipContent>
                                  </Tooltip>
                                </TooltipProvider>
                              </div>
                            </TableCell>

                            {/* 信号 - text-right（盘前口径） */}
                            <TableCell className="py-2 text-right">
                              <div className="flex justify-end">
                                <SignalBadge signal={signal} basisDate={premarket?.basisDate} />
                              </div>
                            </TableCell>

                            {/* 推荐 - 上涨概率「荐」徽章（Task 61，点击表头可按总分排序） */}
                            <TableCell className="py-2 text-right">
                              <div className="flex justify-end items-center gap-1">
                                <RecommendBadge stock={stock} strategy={result?.recommendMeta?.strategy} />
                                {stock.recommendScore && (
                                  <span className="text-[10px] font-mono text-muted-foreground">{stock.recommendScore.total.toFixed(1)}</span>
                                )}
                              </div>
                            </TableCell>

                            {/* 距涨停 - text-right */}
                            <TableCell className="text-[11px] font-mono py-2 text-muted-foreground text-right">
                              <div className="flex items-center justify-end gap-0.5">
                                <Clock className="w-3 h-3" />
                                {stock.daysSinceLimitUp}天
                              </div>
                            </TableCell>

                            {/* 涨停日 - text-left */}
                            <TableCell className="text-[11px] font-mono py-2">
                              <div className="flex items-center gap-0.5">
                                <TrendingUp className="w-3 h-3 text-red-500" />
                                {stock.limitUpDate.slice(5)}
                              </div>
                            </TableCell>

                            {/* 涨停连板 - text-right */}
                            <TableCell className="py-2 text-right">
                              <div className="flex justify-end">
                                <LimitUpStreakBadge kline={stock.klineSummary} limitUpDate={stock.limitUpDate} />
                              </div>
                            </TableCell>

                            {/* 今日涨跌 - text-right (with explicit + / - prefix) */}
                            <TableCell className={`text-[11px] font-mono py-2 font-medium text-right ${stock.currentChangePct >= 0 ? "text-red-500" : "text-green-500"}`}>
                              {stock.currentChangePct >= 0 ? "+" : ""}{stock.currentChangePct.toFixed(2)}%
                            </TableCell>

                            {/* 板块 - 所属行业（东财 f100，行情富化时填充） */}
                            <TableCell className="py-2 text-[11px] text-muted-foreground">
                              {stock.sector ? (
                                <TooltipProvider>
                                  <Tooltip>
                                    <TooltipTrigger asChild>
                                      <span className="max-w-[86px] truncate block cursor-default">{stock.sector}</span>
                                    </TooltipTrigger>
                                    <TooltipContent side="top" className="text-xs">
                                      {stock.sector}（东财行业板块）
                                    </TooltipContent>
                                  </Tooltip>
                                </TooltipProvider>
                              ) : (
                                <span className="text-muted-foreground/60">--</span>
                              )}
                            </TableCell>

                            {/* 概念 - 最贴切概念前六（slist 概念族剔除风格标签后按今日动量降序，横向换行防行高失控） */}
                            <TableCell className="py-2 text-[11px] text-muted-foreground">
                              {(stock.concepts?.length || stock.concept) ? (() => {
                                const list = stock.concepts?.length ? stock.concepts.slice(0, 6) : [stock.concept!];
                                const tone = [
                                  "text-foreground/90 font-medium",
                                  "text-muted-foreground",
                                  "text-muted-foreground/70",
                                  "text-muted-foreground/55",
                                  "text-muted-foreground/45",
                                  "text-muted-foreground/35",
                                ];
                                return (
                                  <TooltipProvider>
                                    <Tooltip>
                                      <TooltipTrigger asChild>
                                        <div className="flex flex-wrap gap-x-1.5 gap-y-0.5 w-[184px] min-w-0 cursor-default leading-[1.4]">
                                          {list.map((c, i) => (
                                            <span
                                              key={c}
                                              className={`max-w-[80px] truncate text-[10px] ${tone[i] ?? "text-muted-foreground/35"}`}
                                            >
                                              {c}
                                            </span>
                                          ))}
                                        </div>
                                      </TooltipTrigger>
                                      <TooltipContent side="top" className="max-w-[300px] text-xs">
                                        <div className="font-medium">{list[0]}</div>
                                        {list.length > 1 && (
                                          <div className="mt-0.5">相关概念：{list.slice(1).join(" · ")}</div>
                                        )}
                                        <div className="mt-1 text-[10px] text-muted-foreground">
                                          东财概念板块：取该股所属概念中今日涨幅前六（题材动量最强）；
                                          融资融券/指数成分等风格标签已剔除
                                        </div>
                                      </TooltipContent>
                                    </Tooltip>
                                  </TooltipProvider>
                                );
                              })() : (
                                <span className="text-muted-foreground/60">--</span>
                              )}
                            </TableCell>

                            {/* 涨停价 - text-right */}
                            <TableCell className="text-[11px] font-mono py-2 text-red-500/80 text-right">
                              {stock.limitUpClose.toFixed(2)}
                            </TableCell>

                            {/* 起涨点 - text-right */}
                            <TableCell className="text-[11px] font-mono py-2 text-muted-foreground text-right">
                              {stock.preLimitUpClose.toFixed(2)}
                            </TableCell>

                            {/* 当前价 - text-right */}
                            <TableCell className={`text-[11px] font-mono py-2 font-medium text-right ${stock.currentChangePct >= 0 ? "text-red-500" : "text-green-500"}`}>
                              {stock.currentPrice.toFixed(2)}
                            </TableCell>

                            {/* 回踩深度 - text-right (ApproachBar keeps internal layout) */}
                            <TableCell className="py-2 pr-2 text-right">
                              <ApproachBar pct={stock.approachPct} />
                            </TableCell>

                            {/* 最大回撤 - text-right */}
                            <TableCell className="text-[11px] font-mono py-2 text-red-500/80 text-right">
                              <div className="flex items-center justify-end gap-0.5">
                                <ArrowDownRight className="w-3 h-3" />
                                -{stock.maxPullbackPct.toFixed(1)}%
                              </div>
                            </TableCell>

                            {/* 风险评分 - text-right */}
                            <TableCell className="py-2 text-right">
                              <RiskBadge score={riskScore} />
                            </TableCell>

                            {/* 质量评分 - text-right */}
                            <TableCell className="py-2 text-right">
                              <QualityBadge score={qualityScore} />
                            </TableCell>

                            {/* 换手率 - text-right */}
                            <TableCell className="text-[11px] font-mono py-2 text-foreground text-right">
                              {stock.turnover > 0 ? `${stock.turnover.toFixed(2)}%` : "--"}
                            </TableCell>

                            {/* 市值 - text-right */}
                            <TableCell className="text-[11px] font-mono py-2 text-foreground text-right">
                              {stock.marketCap > 0 ? formatMarketCap(stock.marketCap) : "--"}
                            </TableCell>

                            {/* 量比 - text-right */}
                            <TableCell className={`text-[11px] font-mono py-2 text-right ${stock.volumeRatio >= 1.5 ? "text-amber-600 dark:text-amber-400 font-medium" : "text-foreground"}`}>
                              {stock.volumeRatio > 0 ? stock.volumeRatio.toFixed(2) : "--"}
                            </TableCell>

                            {/* 涨停涨幅 - text-right */}
                            <TableCell className="text-[11px] font-mono py-2 font-medium text-red-500 text-right">
                              +{stock.limitUpPct.toFixed(2)}%
                            </TableCell>

                            {/* 走势 mini chart - text-left */}
                            <TableCell className="py-2">
                              <MiniKlineChart
                                kline={stock.klineSummary}
                                limitUpDate={stock.limitUpDate}
                                preLimitUpClose={stock.preLimitUpClose}
                                limitUpClose={stock.limitUpClose}
                                currentPrice={stock.currentPrice}
                              />
                            </TableCell>

                            {/* 收藏 - text-center */}
                            <TableCell
                              className="py-2 text-center"
                              onClick={(e) => {
                                e.stopPropagation();
                                handleToggleFavorite(stock.symbol);
                              }}
                            >
                              <button
                                className={`p-1 rounded transition-colors ${
                                  isFav
                                    ? "text-yellow-500 hover:bg-yellow-500/10"
                                    : "text-muted-foreground hover:bg-muted"
                                }`}
                                aria-label={isFav ? "取消收藏" : "收藏"}
                              >
                                <Star className={`w-4 h-4 ${isFav ? "fill-current" : ""}`} />
                              </button>
                            </TableCell>
                          </TableRow>

                          {/* Expanded detail row */}
                          {isExpanded && (
                            <TableRow className="hover:bg-transparent">
                              <TableCell colSpan={19} className="p-0">
                                <ExpandedRowDetail stock={stock} signal={signal} basisDate={premarket?.basisDate} sectorStat={premarketSectorStats?.get((stock.sector || "").trim())} />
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
        ) : (
          // Card view - mobile 1 col, sm 2 cols, lg 3 cols
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {pagedStocks.map((stock) => (
              <StockCardViewItem
                key={stock.symbol}
                stock={stock}
                isFavorite={favorites.includes(stock.symbol)}
                onToggleFavorite={handleToggleFavorite}
                onSelectStock={onSelectStock}
                signal={resolveSignal(stock)}
                strategy={result?.recommendMeta?.strategy}
              />
            ))}
          </div>
        )
      ) : result && result.stocks.length === 0 ? (
        <EmptyState totalScanned={result.summary.totalScanned} />
      ) : result && showFavoritesOnly && displayedStocks.length === 0 ? (
        <Card className="border-border/50 shadow-sm">
          <CardContent className="flex flex-col items-center justify-center py-12 text-muted-foreground">
            <Star className="w-8 h-8 mb-2 text-muted-foreground/50" />
            <p className="text-sm font-medium text-foreground">
              {favorites.length === 0 ? "您还没有收藏任何股票" : "当前筛选条件下无收藏股票"}
            </p>
            <p className="text-xs mt-1">
              {favorites.length === 0
                ? "点击表格行的星形图标即可收藏"
                : `已收藏 ${favorites.length} 只，可尝试调整筛选条件或关闭"我的收藏"模式`}
            </p>
            {favorites.length > 0 && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => setShowFavoritesOnly(false)}
                className="mt-3 h-7 text-xs gap-1"
              >
                <X className="w-3 h-3" />
                退出收藏模式
              </Button>
            )}
          </CardContent>
        </Card>
      ) : result && displayedStocks.length === 0 ? (
        <Card className="border-border/50 shadow-sm">
          <CardContent className="flex flex-col items-center justify-center py-12 text-muted-foreground">
            <Filter className="w-8 h-8 mb-2" />
            <p className="text-sm font-medium text-foreground">
              {conceptCategoryInfo
                ? `概念归类「${conceptCategoryInfo.name}」下无符合当前条件的股票`
                : conceptKeyword != null
                ? `概念关键词「${conceptKeyword}」下无符合当前条件的股票`
                : filteredStocks.length > 0 && histogramBins.length > 0
                ? "当前直方图选中区间无股票"
                : "当前筛选条件下无结果"}
            </p>
            <p className="text-xs mt-1">
              {conceptCategoryInfo
                ? `已按候选股票的概念大类整类匹配（${filteredStocks.length} 只候选），可清除概念筛选或放宽其他条件`
                : conceptKeyword != null
                ? `已按 ${filteredStocks.length} 只候选股票的概念名包含匹配与自动分词扩展（多词任一命中），可清除概念筛选或放宽其他条件`
                : filteredStocks.length > 0 && histogramBins.length > 0
                ? `已筛选出 ${filteredStocks.length} 只，但未选中任何回踩深度区间`
                : `原始数据 ${result.stocks.length} 只，可尝试降低回踩深度阈值或重置筛选`}
            </p>
            {conceptCategoryInfo || conceptKeyword != null ? (
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  if (conceptCategoryInfo) handleSelectHotCategory(null);
                  else handleSelectHotConcept(null);
                }}
                className="mt-3 h-7 text-xs gap-1"
              >
                <X className="w-3 h-3" />
                清除概念筛选
              </Button>
            ) : filteredStocks.length > 0 && histogramBins.length > 0 ? (
              <Button
                variant="outline"
                size="sm"
                onClick={handleClearBins}
                className="mt-3 h-7 text-xs gap-1"
              >
                <X className="w-3 h-3" />
                清空直方图选中
              </Button>
            ) : (
              <>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={handleResetFilters}
                  className="mt-3 h-7 text-xs gap-1"
                >
                  <RotateCcw className="w-3 h-3" />
                  重置筛选
                </Button>
                {result.stocks.length > 0 && (
                  <SmartSuggestions
                    stocks={result.stocks}
                    filters={debouncedFilters}
                    onApply={(patch) => setFilters({ ...filters, ...patch })}
                  />
                )}
              </>
            )}
          </CardContent>
        </Card>
      ) : null}

      {/* ── Pagination ─────────────────────────────────── */}
      {result && displayedStocks.length > 0 && (
        <Pagination
          currentPage={safePage}
          totalPages={totalPages}
          pageSize={pageSize}
          totalItems={displayedStocks.length}
          onPageChange={(p) => setCurrentPage(Math.max(1, Math.min(totalPages, p)))}
          onPageSizeChange={(s) => {
            setPageSize(s);
            setCurrentPage(1);
          }}
        />
      )}

      {/* ── Keyboard shortcut hints ──────────────────── */}
      {view === "table" && displayedStocks.length > 0 && (
        <KeyboardHints />
      )}

      {/* ── Data timestamp & cache info ─────────────── */}
      {result && (
        <Card className="border-border/50 shadow-sm">
          <CardContent className="py-2.5 px-4">
            <div className="flex items-center justify-between flex-wrap gap-2 text-[11px] text-muted-foreground">
              <div className="flex items-center gap-3">
                <span className="flex items-center gap-1">
                  <Clock className="w-3 h-3" />
                  数据时间: {formatTimestamp(result.timestamp)}
                </span>
                {result.cached && (
                  <Badge variant="outline" className="text-[10px] py-0 px-1.5 gap-1 bg-muted/40 text-muted-foreground">
                    <Database className="w-2.5 h-2.5" />
                    服务端缓存
                  </Badge>
                )}
              </div>
              <span className="text-[10px]">
                服务端每 10 分钟刷新一次 · 点击右上"刷新"强制更新
              </span>
            </div>
          </CardContent>
        </Card>
      )}

      {/* ── Strategy explanation ─────────────────────── */}
      <Card className="border-border/50 shadow-sm">
        <CardContent className="py-3 px-4">
          <div className="flex items-start gap-2">
            <Activity className="w-4 h-4 text-orange-500 mt-0.5 shrink-0" />
            <div className="space-y-1">
              <span className="text-xs font-medium text-foreground">策略说明</span>
              <p className="text-[11px] text-muted-foreground leading-relaxed">
                <b>涨停回踩</b>：近半月内曾涨停的股票，此后持续回调，逐渐逼近涨停前起涨点。
                回踩深度越高，说明涨幅回吐越多，可能存在支撑位反弹机会。
                本筛选器在 API 原始 30% 阈值基础上，进一步支持按天数、市值、换手、量比、ST、价格、今日涨跌、板块类型等多维度精细筛选，
                并提供快捷预设、快速标签、风险评分、回踩质量评分、涨停连板标签、智能宽松建议、行内展开详情、CSV 导出、视图切换、策略保存与分页等增强功能。
              </p>
              <div className="flex flex-wrap gap-x-4 gap-y-1 mt-1.5">
                <span className="text-[11px] flex items-center gap-1">
                  <span className="w-2 h-2 rounded-full bg-red-500"></span>
                  <span className="text-red-600 dark:text-red-400">≥90%</span> 极度逼近起涨点
                </span>
                <span className="text-[11px] flex items-center gap-1">
                  <span className="w-2 h-2 rounded-full bg-orange-500"></span>
                  <span className="text-orange-600 dark:text-orange-400">70-90%</span> 深度回踩
                </span>
                <span className="text-[11px] flex items-center gap-1">
                  <span className="w-2 h-2 rounded-full bg-yellow-500"></span>
                  <span className="text-yellow-600 dark:text-yellow-400">50-70%</span> 中度回踩
                </span>
                <span className="text-[11px] flex items-center gap-1">
                  <span className="w-2 h-2 rounded-full bg-emerald-500"></span>
                  <span className="text-emerald-600 dark:text-emerald-400">30-50%</span> 浅度回踩
                </span>
                <span className="text-[11px] flex items-center gap-1">
                  <AlertTriangle className="w-3 h-3 text-emerald-500" />
                  风险评分 0-100 (低/中/高/极高)
                </span>
                <span className="text-[11px] flex items-center gap-1">
                  <Award className="w-3 h-3 text-emerald-500" />
                  质量评分 0-100 (较差/一般/良好/优秀)
                </span>
                <span className="text-[11px] flex items-center gap-1">
                  <Flame className="w-3 h-3 text-orange-500" />
                  连板标签 (1B/2B/3B/4B+)
                </span>
                <span className="text-[11px] flex items-center gap-1">
                  <TrendingUp className="w-3 h-3 text-red-500" />
                  信号: 机会(实底红) / 观察 / 风险 (评分≥65 且反弹确认 → 机会；≤38 → 风险)
                </span>
              </div>
            </div>
          </div>
      </CardContent>
      </Card>

      {/* ── 共性归纳 (page footer) ───────────────────── */}
      {result && result.success && (result.stocks?.length ?? 0) >= 5 && (
        <PullbackCommonality stocks={result.stocks} timestamp={result.timestamp} resolveSignal={resolveSignal} basisDate={premarket?.basisDate} />
      )}

      {/* ── 推荐原理（页面最底部，Task 63）：「荐」打分模型 + 最大赢面回测方法论 ── */}
      <RecommendPrincipleSection meta={result?.recommendMeta} />

      {/* Custom scrollbar styles */}
      <style dangerouslySetInnerHTML={{ __html: `
        /* shadcn Table 内层 table-container 自带 overflow-x:auto 会截获滚动上下文，
           导致 sticky 表头失效 —— 改为 visible，由外层 .pullback-screener-scroll 统一接管横/纵滚动 */
        .pullback-screener-scroll > [data-slot="table-container"] { overflow: visible; }
        /* sticky 落在 th 单元格（tr 粘性在 Chrome 下不生效）；不设 z-index，
           保留代码/名称列 th 的 z-20 与 top 语义不受影响 */
        .pullback-screener-scroll thead th { position: sticky; top: 0; background: var(--background); }
        .pullback-screener-scroll::-webkit-scrollbar { width: 8px; height: 8px; }
        .pullback-screener-scroll::-webkit-scrollbar-track { background: transparent; }
        .pullback-screener-scroll::-webkit-scrollbar-thumb { background: #cbd5e1; border-radius: 4px; }
        .pullback-screener-scroll::-webkit-scrollbar-thumb:hover { background: #94a3b8; }
        .pullback-screener-scroll { scrollbar-width: thin; scrollbar-color: #cbd5e1 transparent; }
        .dark .pullback-screener-scroll::-webkit-scrollbar-thumb { background: #475569; }
        .dark .pullback-screener-scroll::-webkit-scrollbar-thumb:hover { background: #64748b; }
        .dark .pullback-screener-scroll { scrollbar-color: #475569 transparent; }
        .pullback-screener-scroll-x::-webkit-scrollbar { height: 4px; }
        .pullback-screener-scroll-x::-webkit-scrollbar-track { background: transparent; }
        .pullback-screener-scroll-x::-webkit-scrollbar-thumb { background: #cbd5e1; border-radius: 2px; }
        .dark .pullback-screener-scroll-x::-webkit-scrollbar-thumb { background: #475569; }
        .pullback-screener-scroll-x { scrollbar-width: thin; }
      ` }} />
    </div>
  );
});

export default LimitUpPullbackScreener;
