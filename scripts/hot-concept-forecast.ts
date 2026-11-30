/**
 * 热点概念 × 个股涨跌关系 + 未来几天热点预测 + 个股上涨概率打分
 * （复跑：bun run scripts/hot-concept-forecast.ts，BASE_URL 可覆盖）
 *
 * 信号模型与打分引擎在共享库：
 * - src/lib/concept-forecast.ts        榜单信号/预测 Top10/快照读写
 * - src/lib/stock-recommend-score.ts   个股双因子打分（概念 × 回踩形态）
 *
 * 数据源（本地 dev server API）：
 * - /api/stock/hot-concepts?days=8  近 8 个交易日每日涨幅前 8 的概念板块 + 频次统计
 *   （东财限流时 API 自动降级为缓存快照；连缓存也没有时脚本回退读取上次预测快照）
 * - /api/stock/limit-up-pullback    涨停回踩候选池（个股 top6 贴切概念 + 日 K 摘要）
 *
 * 分析内容：
 * A. 热点概念与个股涨跌关系（命中今日热点/仅往日/未命中三组对比；主题聚集度相关性；
 *    主概念领先效应）——快照模式降级为「命中预测热点 vs 未命中」两组对比
 * B. 预测：B1 走前回测（对比「照搬昨日榜」基线）+ B2 全窗口信号 Top10 + 主题展望
 *    （成功运行后自动持久化预测快照，供限流日与 /api 打分回退使用）
 * C. 个股上涨概率打分（概念信号 0-10 × 回踩形态 0-11，Top12 + 「荐」判定规则同 route）
 */
import { classifyConcept, getConceptCategory } from "../src/lib/concept-categories";
import {
  buildLog, signalOf, score, labelOf, reasonOf, buildForecast,
  loadForecastSnapshot, saveForecastSnapshot,
  type HotDay, type Freq, type ForecastSnapshot, type ForecastConcept,
} from "../src/lib/concept-forecast";
import {
  scoreStocks, isRecommended, matchWeight,
  type RecommendStockInput, type RecommendScored, type ForecastConceptLite,
} from "../src/lib/stock-recommend-score";

interface HotResp { success: boolean; perDay: HotDay[]; frequency: Freq[]; meta?: { degraded?: boolean; complete?: boolean } }
interface KBar { date: string; open: number; close: number; high: number; low: number; volume: number; changePct: number }
interface Stock extends RecommendStockInput {
  limitUpDate: string;
  approachPct: number;
  maxPullbackPct: number;
  volumeRatio: number;
}

const BASE = process.env.BASE_URL || "http://localhost:3000";
const mean = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);
const median = (a: number[]) => {
  if (!a.length) return NaN;
  const s = [...a].sort((x, y) => x - y);
  return s.length % 2 ? s[s.length >> 1] : (s[(s.length >> 1) - 1] + s[s.length >> 1]) / 2;
};
const pearson = (xs: number[], ys: number[]) => {
  const n = Math.min(xs.length, ys.length);
  if (n < 3) return NaN;
  const mx = mean(xs), my = mean(ys);
  let num = 0, dx = 0, dy = 0;
  for (let i = 0; i < n; i++) { const a = xs[i] - mx, b = ys[i] - my; num += a * b; dx += a * a; dy += b * b; }
  return dx && dy ? num / Math.sqrt(dx * dy) : NaN;
};
const fmt = (v: number, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : "--");

// ── C 输出 ─────────────────────────────────────────────

function printStockRanking(scored: RecommendScored[], fcList: ForecastConceptLite[], poolSize: number) {
  console.log(`\n== C. 个股上涨概率打分（概念信号 0-10 × 回踩形态 0-11，Top12） ==`);
  console.log(`预测热点榜：${fcList.slice(0, 5).map((f, i) => `${i + 1}.${f.name}`).join(" ")}（前5名主概念命中+5；「荐」=排名前${10}且总分≥9）`);
  const recCount = scored.filter(r => isRecommended(r.score)).length;
  const withConcept = scored.filter(r => r.score.conceptScore > 0);
  console.log(`荐 ${recCount} 只 / 概念命中 ${withConcept.length} 只（候选池 ${poolSize}）`);
  if (withConcept.length < 3) {
    console.log(`[提示] 本批次候选池与预测热点概念族重叠度低——低位补涨股 ≠ 主线强势股，排序主要由回踩形态驱动；热点主线股如需参与，建议等其出现回踩企稳后再对照本榜。`);
  }
  for (const r of scored.slice(0, 12)) {
    const s = r.input as Stock;
    console.log(`${r.score.grade} ${r.score.total.toFixed(1)}分（概念${r.score.conceptScore.toFixed(1)}/形态${r.score.patternScore.toFixed(1)}）| ${s.name} ${s.symbol} | 涨停${s.limitUpDate ?? ""}后回撤${s.pullbackPct.toFixed(0)}% 当日${s.currentChangePct > 0 ? "+" : ""}${s.currentChangePct.toFixed(1)}%${isRecommended(r.score) ? " [荐]" : ""}`);
    if (r.score.conceptScore > 0 && r.score.hits.length) console.log(`     命中热点：${[...new Set(r.score.hits)].join(" / ")}`);
    console.log(`     ${r.score.reasons.join(" · ")}`);
  }
  console.log(`\n提示：总分为「概念热度 × 回踩形态」相对排序（命中预测热点的成分股历史上跑赢未命中 1~2.5pct），非收益保证；涨停回踩语境下建议结合分时与大盘情绪择时。`);
}

async function main() {
  const [hotRes, stockRes] = await Promise.all([
    fetch(`${BASE}/api/stock/hot-concepts?days=8`).then(r => r.json() as Promise<HotResp>),
    fetch(`${BASE}/api/stock/limit-up-pullback`).then(r => r.json() as Promise<{ stocks: Stock[] }>),
  ]);
  const perDay = hotRes.perDay ?? [];
  const stocks: Stock[] = stockRes.stocks ?? [];
  if (!stocks.length) {
    console.error("候选池为空，无法分析");
    process.exit(1);
  }
  const degraded = perDay.length < 4;
  let snapshot: ForecastSnapshot | null = null;
  if (degraded) {
    snapshot = loadForecastSnapshot();
    if (!snapshot) {
      console.error("数据不足且无回退快照：", { days: perDay.length, stocks: stocks.length });
      process.exit(1);
    }
    console.log(`[降级] 热点榜单数据源限流 → 回退使用上次预测快照（${snapshot.generatedOn} 生成，${snapshot.note}）`);
  }

  if (!degraded) {
    const log = buildLog(perDay);
    const freqMap = new Map(hotRes.frequency.map(f => [f.name, f]));
    const has = (s: Stock, set: Set<string>) => (s.concepts ?? []).some(c => set.has(c));
    console.log(`数据窗口：${perDay.length} 个交易日（${perDay[0].date} ~ ${perDay[perDay.length - 1].date}）· 候选池 ${stocks.length} 只 · 榜单概念 ${log.size} 个${hotRes.meta?.degraded ? " · [数据源限流降级=缓存快照]" : ""}`);

    // ══ A. 热点概念与个股涨跌关系 ══════════════════════════
    const today = perDay[perDay.length - 1];
    const todayHot = new Set(today.items.map(i => i.name));
    const pastHot = new Set(perDay.slice(0, -1).flatMap(d => d.items.map(i => i.name)));
    const hotAll = new Set([...todayHot, ...pastHot]);

    console.log(`\n== A1. 成分股 vs 非成分股（今日涨跌%） ==`);
    const grp = (f: (s: Stock) => boolean) => stocks.filter(f);
    const show = (g: Stock[], label: string) => {
      const chg = g.map(s => s.currentChangePct);
      console.log(`${label.padEnd(12, "　")} n=${String(g.length).padStart(3)} | 均涨 ${fmt(mean(chg)).padStart(6)}% | 中位 ${fmt(median(chg)).padStart(6)}% | 胜率 ${fmt(chg.filter(v => v > 0).length / (chg.length || 1) * 100, 0)}%`);
      return chg;
    };
    show(grp(s => has(s, todayHot)), "命中今日热点");
    show(grp(s => !has(s, todayHot) && has(s, pastHot)), "仅往日热点");
    show(grp(s => !has(s, hotAll)), "未命中热点");

    // A2 按大类主题
    console.log(`\n== A2. 大类主题聚集度 ↔ 成分股表现（今日榜单按归类引擎聚合） ==`);
    const catRows: { cat: string; mass: number; concepts: string[]; n: number; avg: number; win: number }[] = [];
    const byCat = new Map<string, string[]>();
    today.items.forEach(it => {
      const cid = classifyConcept(it.name);
      byCat.set(cid, [...(byCat.get(cid) ?? []), it.name]);
    });
    for (const [cid, names] of [...byCat.entries()].sort((a, b) => b[1].length - a[1].length)) {
      const cons = stocks.filter(s => names.some(n => (s.concepts ?? []).includes(n)));
      if (!cons.length) continue;
      const chg = cons.map(s => s.currentChangePct);
      catRows.push({
        cat: getConceptCategory(cid).name, mass: names.length, concepts: names,
        n: cons.length, avg: mean(chg), win: chg.filter(v => v > 0).length / chg.length,
      });
    }
    for (const r of catRows) {
      console.log(`${r.cat.padEnd(8, "　")} 榜上${r.mass}个概念（${r.concepts.slice(0, 3).join("/")}${r.concepts.length > 3 ? "…" : ""}）| 成分股 n=${String(r.n).padStart(3)} 均涨 ${fmt(r.avg).padStart(6)}% 胜率 ${fmt(r.win * 100, 0)}%`);
    }
    const corr = pearson(catRows.map(r => r.mass), catRows.map(r => r.avg));
    console.log(`>>> 主题聚集度（榜上概念数）vs 成分股均涨相关性：r = ${fmt(corr)}（>0 说明主题成建制上榜时成分股更强）`);

    // A3 主概念领先效应
    console.log(`\n== A3. 主概念（第 1 贴切概念）命中今日热点 ==`);
    show(grp(s => todayHot.has(s.concept ?? "")), "主概念即热点");
    show(grp(s => !todayHot.has(s.concept ?? "") && has(s, todayHot)), "仅次概念命中");

    // ══ B1. 走前回测（截至第 d 天信号 → 未来 3 日窗口上榜命中，对比朴素基线） ══
    console.log(`\n== B1. 预测模型走前回测（截至第 d 天信号 → 未来 3 日窗口上榜命中，Top8） ==`);
    const dts = perDay.length;
    let hitSum = 0, naiveSum = 0, btDays = 0;
    const perDayHits: string[] = [];
    for (let d = 3; d + 3 <= dts; d++) {
      const win = new Set(perDay.slice(d, d + 3).flatMap(x => x.items.map(i => i.name)));
      const preds = [...log.entries()]
        .filter(([, e]) => e.apps.some(a => a.di < d))
        .map(([name, e]) => {
          const s = signalOf(e, name, d, log, freqMap);
          return { name, sc: score(s) };
        })
        .sort((a, b) => b.sc - a.sc)
        .slice(0, 8);
      const hit = preds.filter(p => win.has(p.name)).length;
      const naiveNames = new Set(perDay[d - 1].items.map(i => i.name));
      const naive = [...naiveNames].filter(n => win.has(n)).length;
      hitSum += hit; naiveSum += naive; btDays++;
      perDayHits.push(`${perDay[d].date.slice(5)} 起的 3 日窗口：命中 ${hit}/8（基线 ${naive}/8）`);
    }
    for (const l of perDayHits) console.log("  " + l);
    console.log(`>>> 模型 3 日窗口命中率 ${fmt(hitSum / (btDays * 8) * 100, 0)}% vs 朴素基线（照搬昨日榜） ${fmt(naiveSum / (btDays * 8) * 100, 0)}% → ${hitSum > naiveSum ? "模型有增量信息" : "模型与基线相当，预测仅作关注方向"}（样本仅 ${btDays} 个窗口，仅供参考）`);

    // ══ B2. 未来 1-3 天预测（共享库 buildForecast） ═════════
    console.log(`\n== B2. 未来 1-3 天热点预测（全窗口信号，Top10 概念） ==`);
    const fc = buildForecast(perDay, hotRes.frequency);
    for (const f of fc.topConcepts) {
      console.log(`${f.label.padEnd(4, "　")} ${f.score.toFixed(1).padStart(5)} 分 | ${f.name.padEnd(10, "　")} ${f.reason}`);
    }
    console.log(`\n-- 主题大类展望（同族聚集+延续信号汇总） --`);
    for (const t of fc.themes) console.log(`${t.name.padEnd(8, "　")} ${t.summary}`);

    // 持久化预测快照（下次限流降级回退 + route 打分共用）
    const today2 = perDay[perDay.length - 1];
    saveForecastSnapshot({
      generatedOn: today2.date,
      note: "全窗口动量信号预测（hot-concept-forecast.ts 成功运行时自动保存）",
      dataWindow: `${perDay[0].date} ~ ${today2.date}（${perDay.length} 个交易日）`,
      topConcepts: fc.topConcepts,
      themes: fc.themes,
    });
    console.log(`\n[快照已持久化] .cache/hot-concept-forecast-snapshot.json（下次限流降级时回退使用）`);

    // ══ C. 个股上涨概率打分 ═════════════════════════════════
    printStockRanking(scoreStocks(stocks, fc.topConcepts), fc.topConcepts, stocks.length);
    return;
  }

  // ══ 降级快照模式 ═══════════════════════════════════════
  const fcList: ForecastConcept[] = snapshot!.topConcepts;
  console.log(`\n== B'. 上次预测快照（${snapshot!.generatedOn} 生成 · 数据窗口 ${snapshot!.dataWindow}） ==`);
  console.log(`-- 未来 1-3 天热点预测 Top10 --`);
  for (const f of fcList) {
    console.log(`${f.label.padEnd(4, "　")} ${f.score.toFixed(1).padStart(5)} 分 | ${f.name.padEnd(10, "　")} ${f.reason}`);
  }
  console.log(`\n-- 主题大类展望 --`);
  for (const t of snapshot!.themes) console.log(`${t.name.padEnd(8, "　")} ${t.summary}`);

  // A'. 候选池按「命中预测热点」分组对比（降级时仍可回答关系问题）
  console.log(`\n== A'. 候选池按「命中预测热点概念」分组（当日涨跌%） ==`);
  const hitFc = (s: Stock) =>
    fcList.some(f => matchWeight(s.concept ?? "", f.name) > 0) ||
    (s.concepts ?? []).some(c => fcList.some(f => matchWeight(c, f.name) > 0));
  const g1 = stocks.filter(hitFc);
  const g0 = stocks.filter(s => !hitFc(s));
  const showG = (g: Stock[], label: string) => {
    const chg = g.map(s => s.currentChangePct);
    console.log(`${label.padEnd(12, "　")} n=${String(g.length).padStart(3)} | 均涨 ${fmt(mean(chg)).padStart(6)}% | 中位 ${fmt(median(chg)).padStart(6)}% | 胜率 ${fmt(chg.filter(v => v > 0).length / (chg.length || 1) * 100, 0)}%`);
  };
  showG(g1, "命中预测热点");
  showG(g0, "未命中");

  // C. 个股上涨概率打分
  printStockRanking(scoreStocks(stocks, fcList), fcList, stocks.length);
}

main().catch(e => { console.error(e); process.exit(1); });
