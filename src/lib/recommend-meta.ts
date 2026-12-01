/**
 * 「荐」标记元数据加载器（Task 62/64 落盘读取，从 limit-up-pullback route 抽出共享）
 * Task 67 冲高回落池复用同一套策略回测/打分校准落盘，避免 route 间复制粘贴。
 *
 * 落盘读取规则（.cache 运行时优先，data/ 入库兜底——容器重启后仍可用）：
 *  - strategy-best.json：最大赢面回测（scripts/strategy-optimizer.ts 产出），generatedOn 距今 > 7 天过期
 *  - score-calibration.json：打分校准（scripts/score-calibrate.ts 产出），仅 adopted=true 且 7 天内才应用
 */
import fs from "node:fs";
import path from "node:path";
import {
  RECOMMEND_FACTOR_LABELS,
  type RecommendMultipliers,
} from "@/lib/stock-recommend-score";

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

/** 读最大赢面策略落盘；generatedOn 距今 > 7 天视为过期（回测口径随池轮动，陈旧参数不再展示） */
export function loadStrategyBest(): RecommendStrategyMeta | null {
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

/** 读打分模型校准落盘（.cache 优先 / data 兜底，Task 64）；
 *  仅返回 adopted=true 且 7 天内的校准——否则返回 null（用默认手工权重）。
 *  校准脚本未跑/未通过判据时不影响打分主流程。 */
export function loadScoreCalibration(): {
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
        ablation?: {
          factor: string; rhoDip: number | null;
          avgRetNonzero: number; avgRetZero: number; nNonzero: number; nZero: number;
        }[];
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
