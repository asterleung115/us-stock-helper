// 交易策略：每個策略只負責「揀邊隻買、止蝕放邊、幾時賣」。
// 倉位大細、現金、行業上限、緊急停止等風險規則由 paper_trade.mjs 統一處理，唔理用邊個策略都一樣。
//
// 每個策略提供：
//   label / rules：俾 app 顯示嘅中文名同規則
//   marketOk(ctx)：大市環境容唔容許開新倉
//   entry(s, ctx)：符合就回傳 { rank, stop, reason }，唔符合回傳 { skip: '原因' }
//   exit(s, pos, ctx)：要賣就回傳原因，唔使賣回傳 null

import { sma, ema } from '../../src/lib/indicators.js';

const last = (a) => a[a.length - 1];
const pctTxt = (x) => `${(x * 100).toFixed(1)}%`;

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

/* ---------- 策略二：參考 J Law 三條 YouTube 片嘅「多重優勢進場點」（M.E.T.A.） ---------- */
// 參考（Aster 提供）：
//   EP1《獲利最快的買賣時機：強勁趨勢發動時｜多重優勢進場點 Multiple Edge Trading Area》
//   《快速選出強勢爆升股的方法｜TradingView 選股教學》（Stage 2 篩選）
//   《7招學會股票技術分析》（50/200 日線、支持阻力、型態收窄）
// 大意：只揀第二階段（Stage 2）升勢股；等大成交量突破之後，第一次縮量回調到「幾樣支持重疊」嘅位置先買
// （舊阻力變支持 + 10 日線或 20 日 EMA/SMA 帶），唔追突破；止蝕放喺支持區失效嘅位置。
// 片入面冇講死嘅數字（例如回調幾多 %、止蝕要預幾多位）係我哋自己揀嘅起步值，唔係 J Law 本人嘅規則。
const jlaw = {
  id: 'jlaw',
  label: 'J Law 多重優勢策略（參考 M.E.T.A.）',
  rules: [
    '大市：SPY 喺 50 日線之上先開新倉',
    'Stage 2 篩選：股價高過 200 日線、50 日線高過 200 日線而且兩條都向上；市值 ≥ 20 億美元；每日成交額 ≥ 3,000 萬美元；Beta ≥ 1',
    '動能：過去 30 日內曾經以 1.5 倍以上平均成交量突破 50 日高位（強勁趨勢發動）',
    '唔追突破：等突破後第一次回調，回到舊阻力位（突破位）附近',
    '多重優勢（最少 3 樣）：舊阻力變支持、10 日線或 20 日 EMA/SMA 支持帶、回調縮量、近 10 日波幅收窄',
    '止蝕：支持區最低嗰條線再低 2%（支持區失效），離買入價超過 8% 就唔買',
    '賣出：連續兩日收市跌穿 20 日支持帶，或者跌穿 200 日線（離開 Stage 2）',
  ],
  marketOk(ctx) {
    const c = ctx.spy?.c;
    if (!c || c.length < 50) return { ok: true };
    const m50 = last(sma(c, 50));
    return last(c) > m50 ? { ok: true } : { ok: false, reason: 'SPY 跌穿 50 日線，大市轉弱，暫停開新倉' };
  },
  entry(s, ctx) {
    const p = s.prices, c = p.c, v = p.v, h = p.h, l = p.l, n = c.length, t = s.tech;
    if (n < 260 || t.m200 == null) return { skip: '數據未夠一年' };
    const price = last(c);

    // ---- Stage 2 篩選 ----
    const m50a = sma(c, 50), m200a = sma(c, 200);
    if (!(price > t.m200 && t.m50 > t.m200)) return { skip: '未係 Stage 2（股價、50 日線要喺 200 日線之上）' };
    if (!(m200a[n - 1] > m200a[n - 21] && m50a[n - 1] > m50a[n - 11])) return { skip: '50 日或 200 日線未向上' };
    if (s.marketCap != null && s.marketCap < 2e9) return { skip: '市值細過 20 億美元' };
    const dollarVol = c.slice(-20).reduce((a, x, i) => a + x * v[n - 20 + i], 0) / 20;
    if (dollarVol < 3e7) return { skip: '每日成交額不足 3,000 萬美元' };
    if (t.beta != null && t.beta < 1) return { skip: `Beta ${t.beta.toFixed(2)} 低過 1` };

    // ---- 動能：大成交量突破 ----
    const vol50 = sma(v, 50);
    let bo = -1, level = null;
    for (let i = n - 30; i < n - 1; i++) {
      const prevHi = Math.max(...h.slice(i - 50, i));
      if (c[i] > prevHi && v[i] > 1.5 * vol50[i - 1]) { bo = i; level = prevHi; }
    }
    if (bo < 0) return { skip: '過去 30 日冇大成交量突破' };

    // ---- 支持帶 ----
    const m10 = last(sma(c, 10)), s20 = last(sma(c, 20)), e20 = last(ema(c, 20));
    const bandLo = Math.min(s20, e20), bandHi = Math.max(s20, e20);
    const near = (x, lo, hi) => x >= lo && x <= hi;
    const atLevel = near(l[n - 1], level * 0.97, level * 1.03) || near(price, level * 0.98, level * 1.03);
    const atMa = near(l[n - 1], bandLo * 0.99, bandHi * 1.02) || near(l[n - 1], m10 * 0.99, m10 * 1.02);
    if (!atLevel && !atMa) return { skip: '未回調到突破位或者均線支持帶' };
    if (price < Math.min(level, bandLo) * 0.98) return { skip: '已經跌穿支持區' };

    // 第一次回調：突破之後之前未曾回到過呢個區
    const zoneTop = Math.max(level * 1.03, bandHi * 1.02);
    for (let i = bo + 1; i < n - 1; i++) if (c[i] <= zoneTop) return { skip: '唔係突破後第一次回調' };
    if (n - 1 - bo < 2) return { skip: '突破後未有回調' };

    // ---- 多重優勢 ----
    const edges = [];
    if (atLevel) edges.push('舊阻力變支持');
    if (atMa) edges.push('均線支持帶');
    const pbVol = v.slice(bo + 1).reduce((a, x) => a + x, 0) / (n - 1 - bo);
    if (pbVol < vol50[n - 1]) edges.push('回調縮量');
    const range = (from, to) => (Math.max(...h.slice(from, to)) - Math.min(...l.slice(from, to))) / c[to - 1];
    if (range(n - 10, n) < range(n - 30, n - 10)) edges.push('波幅收窄');
    edges.unshift('Stage 2 升勢');
    if (edges.length < 4) return { skip: `只有 ${edges.length - 1} 樣支持優勢：${edges.slice(1).join('、') || '冇'}` };

    const stop = Math.min(level, bandLo, l[n - 1]) * 0.98;
    const risk = 1 - stop / price;
    if (risk > 0.08) return { skip: `止蝕位離買入價 ${pctTxt(risk)}，超過 8%` };
    const spy = ctx.spy?.c;
    const rs = spy && spy.length > 64 ? c[n - 1] / c[n - 64] - spy[spy.length - 1] / spy[spy.length - 64] : 0;
    return {
      rank: edges.length * 10 + rs,
      stop,
      reason: `${n - 1 - bo} 日前大成交量突破 ${level.toFixed(2)}，第一次回調；優勢：${edges.join('、')}；止蝕距離 ${pctTxt(risk)}`,
    };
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
