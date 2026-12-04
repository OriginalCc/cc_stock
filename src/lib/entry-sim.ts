/**
 * 入场模拟共享模块（Task 62 引入，Task 64 从 strategy-optimizer.ts 抽出）：
 * 只用 klineSummary 历史 K 线定位 9 类入场时点，无未来信息。
 * strategy-optimizer.ts（最大赢面回测）与 score-calibrate.ts（打分校准）共用。
 */
import type { RecommendStockInput } from "./stock-recommend-score";

export interface EntryHit { idx: number; date: string; close: number; pct: number; days: number }

export const DIP_DEPTHS = [10, 15, 20, 25] as const;

export const ENTRY_LABELS: Record<string, string> = {
  limitup: "涨停日收盘追入",
  next1: "涨停次日收盘",
  dip10: "回踩≥10%首触日收盘",
  dip15: "回踩≥15%首触日收盘",
  dip20: "回踩≥20%首触日收盘",
  dip25: "回踩≥25%首触日收盘",
  shrink: "缩量日收盘（量≤涨停日55%）",
  stab: "止跌企稳日收盘（首根收涨且低点抬高）",
  yesterday: "昨日收盘（隔日基线）",
};

export function locateLimitUp(s: RecommendStockInput): number {
  const bars = s.klineSummary ?? [];
  if (s.limitUpDate) {
    const i = bars.findIndex(b => b.date === s.limitUpDate);
    if (i >= 0) return i;
  }
  for (let i = bars.length - 1; i >= 0; i--) if (bars[i].changePct >= 9.5) return i;
  return -1;
}

/** 各入场方式在 K 线上的首触位置（entry key → EntryHit） */
export function entriesFor(s: RecommendStockInput): Map<string, EntryHit> | null {
  const bars = s.klineSummary ?? [];
  if (bars.length < 3) return null;
  const lu = locateLimitUp(s);
  if (lu < 1 || lu >= bars.length - 1) return null; // 需要涨停前一日与后绪行情
  const luBar = bars[lu];
  const map = new Map<string, EntryHit>();
  const put = (k: string, idx: number) => {
    const b = bars[idx];
    map.set(k, { idx, date: b.date, close: b.close, pct: b.changePct, days: idx - lu });
  };
  put("limitup", lu);
  put("next1", lu + 1);
  for (const x of DIP_DEPTHS) {
    const j = bars.findIndex((b, i) => i > lu && luBar.close > 0 && ((luBar.close - b.close) / luBar.close) * 100 >= x);
    if (j > lu) put(`dip${x}`, j);
  }
  const sh = bars.findIndex((b, i) => i > lu && luBar.volume > 0 && b.volume <= luBar.volume * 0.55);
  if (sh > lu) put("shrink", sh);
  const st = bars.findIndex((b, i) => i > lu && b.changePct > 0 && b.low > bars[i - 1].low);
  if (st > lu) put("stab", st);
  if (bars.length - 2 > lu) put("yesterday", bars.length - 2);
  return map;
}
