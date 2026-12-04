/**
 * 炸板回落池 vs 涨停回落池 同窗口对比验证（Task 67 前置调研）
 * 复跑：bun run scripts/zhaban-validate.ts
 *
 * 回答的问题：用户想把「冲高 ≥8% 后回落」的股票加入选择池（新页面/新池源）。
 * 该想法最纯的可测子集是「炸板股」（盘中触板但收盘未封住 = 冲高后回落），且有
 * 现成的东财日度股池 API（getTopicZBPool，与在用 getTopicZTPool 同族同形）。
 * 本脚本在同一时间窗口、同一口径下对比两池「回踩入场 → 最新收盘」的胜率/收益，
 * 用数据回答「冲高回落池值不值得开」，避免拍脑袋建页面。
 *
 * 口径（两池完全一致，保证可比）：
 * - 事件锚 = 事件日盘中最高价（炸板日 high ≈ 触板价；涨停日 high ≈ 涨停价，两池同锚）
 * - 板宽阈值核验：主板盘中冲高 ≥9%（容差）/ 创业板·科创板 ≥19%（与 route 9.5/19.5 同思路，
 *   炸板核验对象是盘中最高价故容差略放宽）；北交所/B股不在口径内
 * - 回踩入场 = 锚点回撤 ≥X% 首触日收盘，X ∈ {10,15,20,25}；另含「事件次日收盘」
 * - 收益 = 入场收盘 → 最新 K 收盘（右删失，与既有回测口径一致；入场恰为最新 bar 时收益恒 0）
 * - 未回落（最新收盘 ≥ 锚）单独计数，不进回踩桶
 * - 涨停池逐日样本上限 80（接口按首次封板时间升序 = 最早封板的最强板先行）——基线偏强，
 *   对「炸板池能否追平涨停池」的结论偏保守
 *
 * 诚实边界：单期横截面、同股多事件取最近一次、收益右删失、炸板池只覆盖「触板回落」，
 * 未触板的纯 8%+ 冲高（需全市场日 K 扫描）不在本次验证范围。
 */
import { fetchDailyKline, fetchTradeDates, fetchZTPool } from "../src/lib/pullback-pipeline";

interface ZBRow { c: string; n: string; p: number; ztp: number; zbc: number; zf: number; hybk?: string }
type PoolKind = "zb" | "zt";
interface Cand { code: string; name: string; kind: PoolKind; eventDate: string }

const mean = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);
const median = (a: number[]) => {
  if (!a.length) return NaN;
  const s = [...a].sort((x, y) => x - y);
  return s.length % 2 ? s[s.length >> 1] : (s[(s.length >> 1) - 1] + s[s.length >> 1]) / 2;
};
const fmt = (v: number, d = 1) => (Number.isFinite(v) ? v.toFixed(d) : "--");
const pctS = (v: number) => `${v >= 0 ? "+" : ""}${fmt(v)}%`;

function beijingToday(): string {
  const now = new Date(Date.now() + (8 * 60 + new Date().getTimezoneOffset()) * 60000);
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

async function fetchZBPool(dateCompact: string): Promise<ZBRow[]> {
  const url = `http://push2ex.eastmoney.com/getTopicZBPool?ut=7eea3edcaed734bea9cbfc24409ed989&dpt=wz.ztzt&Pageindex=0&pagesize=1000&sort=fbt%3Aasc&date=${dateCompact}`;
  const resp = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" },
    signal: AbortSignal.timeout(12000),
  });
  const json = await resp.json() as { rc?: number; data?: { pool?: ZBRow[] } };
  if ((json?.rc ?? 0) !== 0) throw new Error(`rc=${json?.rc}`);
  return Array.isArray(json?.data?.pool) ? json.data.pool : [];
}

// ── 桶聚合 ──────────────────────────────────────────────

interface Bucket { n: number; wins: number; rets: number[] }
const newBucket = (): Bucket => ({ n: 0, wins: 0, rets: [] });
function put(b: Bucket, ret: number) { b.n++; b.rets.push(ret); if (ret > 0) b.wins++; }
function stat(b: Bucket) {
  return { n: b.n, win: b.n ? (b.wins / b.n) * 100 : NaN, avg: mean(b.rets), med: median(b.rets) };
}
const KEYS = ["dip10", "dip15", "dip20", "dip25", "next1"] as const;
type Key = typeof KEYS[number] | "limitup";
const LABELS: Record<Key, string> = {
  dip10: "回踩≥10%首触日收盘",
  dip15: "回踩≥15%首触日收盘",
  dip20: "回踩≥20%首触日收盘",
  dip25: "回踩≥25%首触日收盘",
  next1: "事件次日收盘",
  limitup: "事件日收盘追入",
};

// ── 主流程 ──────────────────────────────────────────────

async function main() {
  const todayCN = beijingToday();
  const tradeDates = await fetchTradeDates();
  const poolDates = tradeDates.filter(d => d !== todayCN).slice(-8);
  if (poolDates.length < 3) { console.error("交易日历不足"); process.exit(1); }
  console.log(`窗口：${poolDates[0]} ~ ${poolDates[poolDates.length - 1]}（${poolDates.length} 个交易日，剔除今日）\n`);

  // Step 1: 两池候选（逐日抓取；同日涨停池覆盖炸板池——当日最终封住是事实态；跨日取最近事件）
  const byCode = new Map<string, Cand>();
  const ztDayCounts: string[] = [];
  const zbDayCounts: string[] = [];
  for (const d of poolDates) {
    const dc = d.replaceAll("-", "");
    const [ztR, zbR] = await Promise.allSettled([fetchZTPool(dc), fetchZBPool(dc)]);
    const zt = ztR.status === "fulfilled" ? ztR.value : [];
    const zb = zbR.status === "fulfilled" ? zbR.value : [];
    ztDayCounts.push(`${d.slice(5)}:${zt.length}`);
    zbDayCounts.push(`${d.slice(5)}:${zb.length}`);
    for (const r of zb) {
      const code = String(r.c ?? "");
      if (!/^\d{6}$/.test(code) || code.startsWith("4") || code.startsWith("8") || code.startsWith("9")) continue;
      byCode.set(code, { code, name: String(r.n ?? ""), kind: "zb", eventDate: d });
    }
    for (const r of (zt as Array<{ code: string; name: string }>).slice(0, 80)) {
      const code = String(r.code ?? "");
      if (!/^\d{6}$/.test(code) || code.startsWith("4") || code.startsWith("8") || code.startsWith("9")) continue;
      byCode.set(code, { code, name: String(r.name ?? ""), kind: "zt", eventDate: d });
    }
  }
  console.log(`逐日涨停家数（池源，上限80/日）：${ztDayCounts.join("  ")}`);
  console.log(`逐日炸板家数：${zbDayCounts.join("  ")}\n`);

  const cands = [...byCode.values()];
  const nZb = cands.filter(c => c.kind === "zb").length;
  const nZt = cands.filter(c => c.kind === "zt").length;
  console.log(`唯一候选：炸板 ${nZb} 只 / 涨停 ${nZt} 只（跨池去重后，最近事件归属）\n`);

  // Step 2: 逐股 K 线分析（并发 20，预算 240s）
  const buckets: Record<PoolKind, Record<Key, Bucket>> = {
    zb: Object.fromEntries([...KEYS, "limitup"].map(k => [k, newBucket()])),
    zt: Object.fromEntries([...KEYS, "limitup"].map(k => [k, newBucket()])),
  } as Record<PoolKind, Record<Key, Bucket>>;
  const skip = { noKline: 0, noEvent: 0, threshold: 0, notPulledBack: 0, penny: 0 };
  const depths: Record<PoolKind, number[]> = { zb: [], zt: [] };
  const dayGaps: Record<PoolKind, number[]> = { zb: [], zt: [] };
  const BATCH = 20;
  const BUDGET_MS = 240_000;
  const t0 = Date.now();
  let processed = 0;

  for (let i = 0; i < cands.length; i += BATCH) {
    if (Date.now() - t0 > BUDGET_MS) { console.log(`[预算用尽，已分析 ${processed}/${cands.length}]`); break; }
    const batch = cands.slice(i, i + BATCH);
    const results = await Promise.allSettled(batch.map(c => fetchDailyKline(c.code, 40)));
    for (let j = 0; j < batch.length; j++) {
      const cand = batch[j];
      const kr = results[j];
      if (kr.status !== "fulfilled" || kr.value.length < 8) { skip.noKline++; continue; }
      const kline = kr.value;
      const idx = kline.findIndex(d => d.date === cand.eventDate);
      if (idx < 1) { skip.noEvent++; continue; }
      const prevClose = kline[idx - 1].close;
      if (prevClose < 2) { skip.penny++; continue; }
      const threshold = cand.code.startsWith("688") || cand.code.startsWith("30") ? 19.5 : 9.5;
      const anchor = kline[idx].high; // 事件锚：盘中最高价（炸板≈触板价 / 涨停≈涨停价）
      const surgePct = prevClose > 0 ? (anchor / prevClose - 1) * 100 : 0;
      if (surgePct < threshold - 0.5) { skip.threshold++; continue; }
      const latestClose = kline[kline.length - 1].close;
      const daysSince = kline.length - 1 - idx;
      if (latestClose >= anchor) { skip.notPulledBack++; continue; }
      processed++;
      depths[cand.kind].push(((anchor - latestClose) / anchor) * 100);
      dayGaps[cand.kind].push(daysSince);
      const B = buckets[cand.kind];
      put(B.limitup, (latestClose / kline[idx].close - 1) * 100);
      if (idx + 1 < kline.length) put(B.next1, (latestClose / kline[idx + 1].close - 1) * 100);
      for (const x of [10, 15, 20, 25]) {
        const jj = kline.findIndex((b, k) => k > idx && anchor > 0 && ((anchor - b.close) / anchor) * 100 >= x);
        if (jj > idx) put(B[`dip${x}` as Key], (latestClose / kline[jj].close - 1) * 100);
      }
    }
  }

  // Step 3: 输出对比表
  const line = (label: string, zb: Bucket, zt: Bucket) => {
    const a = stat(zb), b = stat(zt);
    return `${label.padEnd(12)}  炸板 n=${String(a.n).padStart(3)} 胜率${Number.isFinite(a.win) ? fmt(a.win, 0).padStart(3) : "--"}% 均${pctS(a.avg).padStart(7)} 中位${pctS(a.med).padStart(7)}   |   涨停 n=${String(b.n).padStart(3)} 胜率${Number.isFinite(b.win) ? fmt(b.win, 0).padStart(3) : "--"}% 均${pctS(b.avg).padStart(7)} 中位${pctS(b.med).padStart(7)}`;
  };
  console.log(`\n== 回踩入场对比（锚=事件日盘中最高价；收益截至最新收盘，右删失） ==`);
  for (const k of [...KEYS, "limitup"] as Key[]) {
    console.log(line(LABELS[k], buckets.zb[k], buckets.zt[k]));
  }
  console.log(`\n== 当前池状态 ==`);
  console.log(`已回落（进桶）：炸板 ${depths.zb.length} / 涨停 ${depths.zt.length}；未回落剔除：炸板/涨停合计 ${skip.notPulledBack}`);
  console.log(`当前回撤深度：炸板 均${fmt(mean(depths.zb))}% / 涨停 均${fmt(mean(depths.zt))}%`);
  console.log(`距事件交易日：炸板 均${fmt(mean(dayGaps.zb))} 天 / 涨停 均${fmt(mean(dayGaps.zt))} 天`);
  console.log(`样本剔除：无K线 ${skip.noKline} / 无事件日 ${skip.noEvent} / 阈值核验不过 ${skip.threshold} / 仙股 ${skip.penny}`);
  console.log(`\n口径注：涨停池逐日上限 80（最早封板最强板先行，基线偏强=结论保守）；炸板池未封板，只覆盖「触板回落」子集；纯 8%+ 未触板冲高（需全市场日 K 扫描）未在本次验证范围。`);
}

main().catch(e => { console.error("运行失败：", e?.message || e); process.exit(1); });
