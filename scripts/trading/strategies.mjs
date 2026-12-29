// 交易策略：每個策略只負責「揀邊隻買、止蝕放邊、幾時賣」。
// 倉位大細、現金、行業上限、緊急停止等風險規則由 paper_trade.mjs 統一處理，唔理用邊個策略都一樣。
//
// 每個策略提供：
//   label / rules：俾 app 顯示嘅中文名同規則
//   marketOk(ctx)：大市環境容唔容許開新倉
//   entry(s, ctx)：符合就回傳 { rank, stop, reason }，唔符合回傳 { skip: '原因' }
//   exit(s, pos, ctx)：要全部賣就回傳原因，唔使賣回傳 null
//   manage(s, pos, meta)（可選）：要賣一半就回傳 { reason, newStop }
// entry 可以額外回傳 limit（限價，防追高）同 zoneLo/zoneHi（支持區，洗盤後重新進場用）

import { sma, ema } from '../../src/lib/indicators.js';

const last = (a) => a[a.length - 1];
const pctTxt = (x) => `${(x * 100).toFixed(1)}%`;

/**
 * SPY 200 日線熊市狀態，進入同離開都要確認，免得貼住 200 日線嗰陣日日轉：
 *   進入：連續 2 日收市低過 200 日線 1% 以上，或者連續 3 日收市低過 200 日線
 *   離開：連續 2 日收市高過 200 日線 1% 以上，或者連續 3 日收市高過 200 日線
 * 每次都由歷史頭一日重新推算，所以唔使另外儲存狀態。
 */
export function bearState(closes) {
  const m = sma(closes, 200);
  let bear = null, below = 0, above = 0, farBelow = 0, farAbove = 0;
  closes.forEach((c, i) => {
    if (m[i] == null) return;
    if (bear === null) bear = c < m[i]; // 起步點：冇更早嘅歷史，直接睇第一日
    below = c < m[i] ? below + 1 : 0;
    above = c > m[i] ? above + 1 : 0;
    farBelow = c < m[i] * 0.99 ? farBelow + 1 : 0;
    farAbove = c > m[i] * 1.01 ? farAbove + 1 : 0;
    if (!bear && (farBelow >= 2 || below >= 3)) bear = true;
    else if (bear && (farAbove >= 2 || above >= 3)) bear = false;
  });
  return !!bear;
}

/* ---------- 策略一：用 app 嘅「決策導航」評分 ---------- */
const appScore = {
  id: 'app',
  label: 'App 評分策略',
  rules: [
    '買入：決策導航總分 ≥ 65、技術面 ≥ 55、股價喺 200 日線之上、未來一星期冇業績、冇嚴重風險標示',
    '止蝕：買入價下跌 8%（買入時已喺券商放好止蝕單）',
    '賣出：總分跌穿 45，或者收市跌穿 200 日線',
  ],
  marketOk: () => ({ ok: true }),
  entry(s) {
    const v = s.verdict, t = s.tech;
    if (v.score < 65) return { skip: `總分 ${v.score} 未到 65` };
    if (v.level === 'risky') return { skip: 'app 標示風險較高' };
    if (t.score < 55) return { skip: `技術面 ${t.score} 未到 55` };
    if (t.m200 == null || t.price <= t.m200) return { skip: '股價唔喺 200 日線之上' };
    return { rank: v.score, stop: t.price * 0.92, reason: `總分 ${v.score}（${v.headline}）` };
  },
  exit(s) {
    if (s.verdict.score < 45) return `總分跌到 ${s.verdict.score}，低過 45`;
    if (s.tech.m200 != null && s.tech.price < s.tech.m200) return '收市跌穿 200 日線';
    return null;
  },
};

/* ---------- 策略二：J Law 規則（按 Aster 由 5 條片整理嘅重點） ---------- */
// 片：zP8jMX_hh0k（7 招技術分析）、Lr-JwK4J1Uw（TradingView 選強勢股）、vpKJoVtic_Y（EP1 M.E.T.A.）、
//     8J4nrVbV12k（圖表設置：均線、RS 線）、W1dAj4VXgTE（輸錢四大致命傷：大市濾網、急漲止盈）
// 片入面冇講死嘅數字（例如突破要幾多倍成交量、急升幾多算拋物線）係我哋自己揀嘅起步值。

const avg = (a) => a.reduce((x, y) => x + y, 0) / a.length;
const ret = (c, k) => c[c.length - 1] / c[c.length - 1 - k] - 1;
// 「升幅 ≥ 2 倍 S&P 500」：大市升就要 2 倍；大市跌就最少要唔跌
const beats2x = (r, m) => r >= m + Math.abs(m);

/** RS 線 = 個股 ÷ SPY（按日期對齊），加 21 日均線 */
function rsLine(p, spy) {
  const m = new Map(spy.d.map((d, i) => [d, spy.c[i]]));
  const rs = [];
  for (let i = Math.max(0, p.d.length - 260); i < p.d.length; i++) { const x = m.get(p.d[i]); if (x) rs.push(p.c[i] / x); }
  return rs;
}

/** 選股篩選（Stage 2 + 強勢股），所有條件都要過 */
function screen(s, ctx) {
  const p = s.prices, c = p.c, v = p.v, n = c.length, price = c[n - 1];
  if (n < 260) return { skip: '數據未夠一年' };
  if (price < 10) return { skip: '股價低過 $10' };
  if (s.marketCap != null && s.marketCap < 3e9) return { skip: '市值細過 30 億美元' };
  for (const k of [10, 30, 60, 90]) if (avg(v.slice(-k)) < 5e5) return { skip: `${k} 日平均成交量少過 50 萬股` };
  const dollar = avg(c.slice(-30).map((x, i) => x * v[n - 30 + i]));
  if (dollar < 5e7) return { skip: '日均成交額少過 5,000 萬美元' };
  const s10 = sma(c, 10), s20 = sma(c, 20), s50 = sma(c, 50), s200 = sma(c, 200);
  if (!(price > s50[n - 1] && s50[n - 1] > s200[n - 1])) return { skip: '未符合 股價 > 50 日線 > 200 日線' };
  if (!(s50[n - 1] > s50[n - 11] && s200[n - 1] > s200[n - 21])) return { skip: '50 日或 200 日線斜率未向上' };
  if (!(s10[n - 1] >= s20[n - 1])) return { skip: '10 日線低過 20 日線' };
  const spy = ctx.spy?.c;
  if (spy && spy.length > 130) {
    const r1 = ret(c, 21), r6 = ret(c, 126), m1 = ret(spy, 21), m6 = ret(spy, 126);
    if (!beats2x(r1, m1)) return { skip: `1 個月升 ${pctTxt(r1)}，未有 2 倍 SPY（${pctTxt(m1)}）` };
    if (!beats2x(r6, m6)) return { skip: `6 個月升 ${pctTxt(r6)}，未有 2 倍 SPY（${pctTxt(m6)}）` };
  }
  let rsHigh = false;
  if (ctx.spy) {
    const rs = rsLine(p, ctx.spy);
    if (rs.length > 30) {
      const rsMa = sma(rs, 21);
      if (!(last(rs) > last(rsMa))) return { skip: 'RS 線喺 21 日線之下（跑輸大市）' };
      rsHigh = last(rs) >= Math.max(...rs.slice(0, -1));
    }
  }
  return { ok: true, rsHigh, r6: spy && spy.length > 130 ? ret(c, 126) - ret(spy, 126) : 0 };
}

const jlaw = {
  id: 'jlaw',
  label: 'J Law 策略（Stage 2 強勢股 + 多重優勢進場點）',
  wideUniverse: true, // 喺成個標普 500 揀
  rules: [
    '股票池：成個標普 500 加 app 清單；查唔到下次業績日期嘅股票唔買',
    '大市：SPY 喺 50 日線之上先開新倉；跌穿 50 日線就唔開新倉；如果同時確認跌穿 200 日線，仲會減持未有利潤嘅股票',
    '200 日線緩衝：連續 2 日收市低過 1% 以上，或者連續 3 日收市低過，先算確認跌穿；升返上去都要同樣確認先算離開',
    '選股：市值 ≥ 30 億美元、股價 ≥ $10、10／30／60／90 日平均成交量都 ≥ 50 萬股、日均成交額 ≥ 5,000 萬美元',
    '趨勢：股價 > 50 日線 > 200 日線，兩條線都向上；10 日線 ≥ 20 日線',
    '強勢：1 個月同 6 個月升幅都 ≥ 2 倍 SPY；RS 線（個股 ÷ SPY）喺 21 日線之上',
    '進場（M.E.T.A.）：30 日內大成交量突破 → 唔追突破，等收市價升離支持區（高過突破位 3%，同時高過均線支持 2%）之後，第一次回調返嚟（舊阻力、10 日線、20 日 SMA/EMA 帶）；回調成交量低過 50 日均量；近 10 日波幅收窄（結構緊密）',
    '防追高：用限價單，最多高過理想買點 2%，開市高開太多就唔追；上面一年高位阻力要有最少 2:1 盈虧比空間',
    '止蝕：放喺支持區之外，通常 3–5%，超過 8% 就唔買',
    '洗盤重新進場：打中止蝕後 7 日內，如果縮量收返上 10/20 日線兼出現陽燭吞噬，可以重新買入',
    '獲利：升到 3R（3 倍止蝕距離）先賣一半，止蝕升到成本（得 1 股就只升止蝕）；10 日內急升 25% 以上（拋物線）都賣一半',
    '全部賣出：連續兩日收市跌穿 20 日支持帶，或者跌穿 200 日線',
  ],
  marketOk(ctx) {
    const c = ctx.spy?.c;
    if (!c || c.length < 200) return { ok: true };
    if (last(c) > last(sma(c, 50))) return { ok: true };
    if (!bearState(c)) return { ok: false, reason: 'SPY 跌穿 50 日線，大市轉弱，暫停開新倉（未確認跌穿 200 日線，唔使減持）' };
    return { ok: false, reduce: true, reason: 'SPY 跌穿 50 日線，並且確認跌穿 200 日線，大市唔健康：唔開新倉，減持未有利潤嘅股票' };
  },
  entry(s, ctx) {
    const sc = screen(s, ctx);
    if (sc.skip) return sc;
    const p = s.prices, c = p.c, o = p.o, v = p.v, h = p.h, l = p.l, n = c.length, price = c[n - 1];
    const vol50 = sma(v, 50);
    const m10 = last(sma(c, 10)), s20 = last(sma(c, 20)), e20 = last(ema(c, 20));
    const bandLo = Math.min(s20, e20), bandHi = Math.max(s20, e20);
    const near = (x, lo, hi) => x >= lo && x <= hi;
    const hi252 = Math.max(...h.slice(-252));

    const finish = (stopBase, zoneLo, zoneHi, edges, why) => {
      const limit = price * 1.02; // 防追高：最多高過理想買點 2%
      const stop = stopBase * 0.985; // 止蝕放喺支持區之外
      const risk = 1 - stop / limit;
      if (risk > 0.08) return { skip: `止蝕距離 ${pctTxt(risk)}，超過 8%` };
      const R = limit - stop;
      if (hi252 > limit && hi252 - limit < 2 * R) return { skip: `上面一年高位 ${hi252.toFixed(2)} 太近，盈虧比唔夠 2:1` };
      if (sc.rsHigh) edges.push('RS 線創新高');
      return {
        rank: edges.length * 10 + sc.r6, stop, limit, zoneLo, zoneHi,
        reason: `${why}；優勢：${edges.join('、')}；止蝕距離約 ${pctTxt(risk)}，3R 目標 ${(limit + 3 * R).toFixed(2)}`,
      };
    };

    // ---- 洗盤後重新進場 ----
    const so = ctx.stoppedOut;
    if (so) {
      const engulf = c[n - 2] < o[n - 2] && c[n - 1] > o[n - 1] && o[n - 1] <= c[n - 2] && c[n - 1] >= o[n - 2];
      if (!engulf) return { skip: '打中止蝕後，等緊陽燭吞噬先重新進場' };
      if (!(price > m10 && price > bandHi)) return { skip: '打中止蝕後，未收返上 10/20 日線' };
      if (!(v[n - 1] < vol50[n - 1])) return { skip: '打中止蝕後收返上，但成交量冇縮' };
      return finish(Math.min(l[n - 1], l[n - 2]), so.zoneLo ?? bandLo, so.zoneHi ?? bandHi, ['洗盤後收返上支持', '陽燭吞噬', '縮量'], `${so.d} 打中止蝕後重新進場`);
    }

    // ---- M.E.T.A. 第一次回調 ----
    let bo = -1, level = null;
    for (let i = n - 30; i < n - 1; i++) {
      const prevHi = Math.max(...h.slice(i - 50, i));
      if (c[i] > prevHi && v[i] > 1.5 * vol50[i - 1]) { bo = i; level = prevHi; }
    }
    if (bo < 0) return { skip: '過去 30 日冇大成交量突破' };
    if (n - 1 - bo < 2) return { skip: '突破後未有回調' };
    const atLevel = near(l[n - 1], level * 0.97, level * 1.03);
    const at10 = near(l[n - 1], m10 * 0.99, m10 * 1.02);
    const atBand = near(l[n - 1], bandLo * 0.99, bandHi * 1.02);
    if (!atLevel && !at10 && !atBand) return { skip: '未回調到支持區（舊阻力、10 日線、20 日帶）' };
    const zoneParts = [atLevel && level, at10 && m10, atBand && bandLo, atBand && bandHi].filter(Boolean);
    const zoneLo = Math.min(...zoneParts), zoneHi = Math.max(...zoneParts);
    if (price < zoneLo * 0.98) return { skip: '已經跌穿支持區' };
    const zoneTop = Math.max(zoneHi * 1.02, level * 1.03);
    // 第一次回調：突破後收市要先升離支持區，之後第一次跌返落嚟先算。
    // 突破後仲貼住突破位嗰幾日未算回調；升離之後如果之前已經跌返過一次，就唔係第一次。
    let left = false;
    for (let i = bo; i < n - 1; i++) {
      if (c[i] > zoneTop) left = true;
      else if (left) return { skip: '唔係突破後第一次回調' };
    }
    if (!left) return { skip: '突破後未升離支持區，未算回調' };
    const pbVol = avg(v.slice(bo + 1));
    if (!(pbVol < vol50[n - 1])) return { skip: '回調成交量冇低過 50 日均量' };
    const range = (from, to) => (Math.max(...h.slice(from, to)) - Math.min(...l.slice(from, to))) / c[to - 1];
    if (!(range(n - 10, n) < range(n - 30, n - 10))) return { skip: '結構唔夠緊密（波幅未收窄）' };

    const edges = [];
    if (atLevel) edges.push('舊阻力變支持');
    if (at10) edges.push('10 日線');
    if (atBand) edges.push('20 日 SMA/EMA 帶');
    edges.push('回調縮量', '波幅收窄');
    const s20a = sma(c, 20), e20a = ema(c, 20);
    let held20 = true;
    for (let i = bo; i < n; i++) if (c[i] < Math.min(s20a[i], e20a[i]) * 0.99) held20 = false;
    if (held20) edges.push('突破後未穿 20 日線');
    if (edges.length < 3) return { skip: `只有 ${edges.length} 樣優勢` };
    return finish(Math.min(zoneLo, l[n - 1]), zoneLo, zoneHi, edges, `${n - 1 - bo} 日前大成交量突破 ${level.toFixed(2)}，第一次縮量回調`);
  },
  manage(s, pos, m) {
    if (m?.partial) return null;
    const c = s.prices.c, price = last(c);
    const entry = m?.entry ?? +pos.avg_entry_price;
    const R = m?.r ?? entry * 0.05;
    if (price >= entry + 3 * R) return { reason: `升到 3R（${pctTxt(price / entry - 1)}），先賣一半，止蝕升到成本`, newStop: entry };
    const r10 = ret(c, 10);
    if (r10 >= 0.25) return { reason: `10 日急升 ${pctTxt(r10)}（拋物線），分段套現一半`, newStop: Math.max(m?.stop ?? 0, entry) };
    return null;
  },
  exit(s) {
    const c = s.prices.c, n = c.length;
    if (s.tech.m200 != null && last(c) < s.tech.m200) return '跌穿 200 日線，離開 Stage 2';
    const s20 = sma(c, 20), e20 = ema(c, 20);
    const below = (i) => c[i] < Math.min(s20[i], e20[i]) * 0.99;
    if (n > 2 && below(n - 1) && below(n - 2)) return '連續兩日收市跌穿 20 日支持帶';
    return null;
  },
};

export const STRATEGIES = { app: appScore, jlaw };
