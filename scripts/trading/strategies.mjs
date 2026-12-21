// 交易策略：每個策略只負責「揀邊隻買、止蝕放邊、幾時賣」。
// 倉位大細、現金、行業上限、緊急停止等風險規則由 paper_trade.mjs 統一處理，唔理用邊個策略都一樣。
//
// 每個策略提供：
//   label / rules：俾 app 顯示嘅中文名同規則
//   marketOk(ctx)：大市環境容唔容許開新倉
//   entry(s, ctx)：符合就回傳 { rank, stop, reason }，唔符合回傳 { skip: '原因' }
//   exit(s, pos, ctx)：要賣就回傳原因，唔使賣回傳 null

import { sma } from '../../src/lib/indicators.js';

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

/* ---------- 策略二：參考 J Law 公開講過嘅「動能 + 回調」概念（草稿，待確認） ---------- */
// 公開資料嘅大意：強勢股大成交量突破 → 縮量回調到幾樣支持重疊嘅位（舊高、10/20/50 日線）→ 入市；
// 止蝕放喺支持區下面。以下數字係我哋自己揀嘅起步值，唔係 J Law 本人嘅規則。
const jlawDraft = {
  id: 'jlaw',
  label: '動能回調策略（參考 J Law 概念，草稿）',
  rules: [
    '大市：SPY 喺 50 日線之上先開新倉',
    '強勢股：股價 > 50 日線 > 200 日線，200 日線向上，離 52 週高位唔超過 25%，近 3 個月跑贏 SPY',
    '動能：過去 30 日內曾經以 1.5 倍平均成交量創 50 日新高（突破）',
    '回調：由近期高位回落 3–12%，回到 10 日或 20 日線附近（3% 內），近 5 日成交量低過平均（縮量）',
    '止蝕：支持區（20 日線同近 5 日低位較低者）再低 2%，最多離買入價 8%，太遠就唔買',
    '賣出：收市跌穿 50 日線',
  ],
  marketOk(ctx) {
    const c = ctx.spy?.c;
    if (!c || c.length < 50) return { ok: true };
    const m50 = last(sma(c, 50));
    return last(c) > m50 ? { ok: true } : { ok: false, reason: 'SPY 跌穿 50 日線，大市轉弱，暫停開新倉' };
  },
  entry(s, ctx) {
    const p = s.prices, c = p.c, v = p.v, n = c.length, t = s.tech;
    if (n < 260 || t.m200 == null) return { skip: '數據未夠一年' };
    const price = last(c);
    const m10 = last(sma(c, 10)), m20 = last(sma(c, 20));
    const m200arr = sma(c, 200);
    if (!(price > t.m50 && t.m50 > t.m200)) return { skip: '未符合 股價 > 50 日線 > 200 日線' };
    if (!(m200arr[n - 1] > m200arr[n - 21])) return { skip: '200 日線未向上' };
    if (price < t.hi52 * 0.75) return { skip: '離 52 週高位超過 25%' };
    const spy = ctx.spy?.c;
    const r3 = c[n - 1] / c[n - 64] - 1;
    const spyR3 = spy && spy.length > 64 ? spy[spy.length - 1] / spy[spy.length - 64] - 1 : 0;
    if (r3 <= spyR3) return { skip: `近 3 個月 ${pctTxt(r3)} 未跑贏 SPY ${pctTxt(spyR3)}` };

    const vol50 = sma(v, 50);
    let breakout = false;
    for (let i = n - 30; i < n; i++) {
      const prevHi = Math.max(...c.slice(i - 50, i));
      if (c[i] > prevHi && v[i] > 1.5 * vol50[i - 1]) { breakout = true; break; }
    }
    if (!breakout) return { skip: '過去 30 日冇大成交量突破' };

    const hi20 = Math.max(...c.slice(-20));
    const pullback = 1 - price / hi20;
    if (pullback < 0.03 || pullback > 0.12) return { skip: `由近期高位回落 ${pctTxt(pullback)}，唔喺 3–12%` };
    const nearMa = [m10, m20].some((m) => price >= m * 0.99 && price <= m * 1.03);
    if (!nearMa) return { skip: '未回到 10 日或 20 日線附近' };
    const vol5 = v.slice(-5).reduce((a, b) => a + b, 0) / 5;
    if (vol5 >= vol50[n - 1]) return { skip: '回調時成交量冇收縮' };

    const low5 = Math.min(...p.l.slice(-5));
    const stop = Math.min(m20, low5) * 0.98;
    const risk = 1 - stop / price;
    if (risk > 0.08) return { skip: `止蝕位離買入價 ${pctTxt(risk)}，超過 8%` };
    return {
      rank: r3 - spyR3, stop,
      reason: `強勢股回調 ${pctTxt(pullback)} 到均線支持，縮量；3 個月跑贏 SPY ${pctTxt(r3 - spyR3)}；止蝕距離 ${pctTxt(risk)}`,
    };
  },
  exit(s) {
    if (s.tech.m50 != null && s.tech.price < s.tech.m50) return '收市跌穿 50 日線';
    return null;
  },
};

export const STRATEGIES = { app: appScore, jlaw: jlawDraft };
