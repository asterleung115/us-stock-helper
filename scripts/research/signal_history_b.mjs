// 用自動交易同一套 J Law 規則同風險上限，逐日重播歷史股價，計有幾多次買入訊號同成交。
//   node scripts/research/signal_history.mjs 股價.json [重播幾多個交易日，預設 756]
// 限制：用「而家」嘅標普 500 名單（冇計已經被剔除嘅公司），冇計業績避開期同手續費。
import { readFileSync } from 'node:fs';
import { STRATEGIES } from '../trading/strategies-b.mjs';
import { RISK } from '../trading/risk.mjs';
import { sma } from '../../src/lib/indicators.js';

const all = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const DAYS = +(process.argv[3] || 756), WINDOW = 300; // 每日只睇之前 300 日，同正式執行一樣
const st = STRATEGIES.jlaw, spyAll = all.SPY;
delete all.SPY;
const KEYS = ['d', 'o', 'h', 'l', 'c', 'v'];
const cut = (p, end, n = WINDOW) => Object.fromEntries(KEYS.map((k) => [k, p[k].slice(Math.max(0, end - n), end)]));
const pos = new Map(Object.entries(all).map(([t, p]) => [t, new Map(p.d.map((d, i) => [d, i]))]));

// 由最早嘅關開始數，睇每隻股票每日喺邊一關被篩走
const GATES = [
  ['流通量同股價', /數據未夠|低過 \$10|市值|平均成交量|成交額/], ['上升趨勢（50／200 日線）', /50 日線 > 200|斜率/], ['10 日線高過 20 日線', /10 日線低過/],
  ['1 個月升幅 ≥ 2 倍 SPY', /^1 個月/], ['6 個月升幅 ≥ 2 倍 SPY', /^6 個月/], ['RS 線', /RS 線/], ['30 日內大成交量突破', /冇大成交量突破/],
  ['已經開始回調', /突破後未有回調/], ['回調到支持區', /未回調到|跌穿支持區/], ['第一次回調', /第一次回調/], ['回調縮量', /冇低過 50 日均量/],
  ['波幅收窄', /未收窄/], ['最少 3 樣優勢', /樣優勢/], ['止蝕距離 ≤ 8%', /超過 8%/], ['盈虧比 2:1', /2:1/],
];

function replay(from, to) {
  const START = 100000 / 7.8;
  let cash = START, orders = [], sells = [], peak = START;
  const held = new Map(), stopped = {}, trades = [], signals = [], drop = GATES.map(() => 0);
  let stockDays = 0, okDays = 0, passed = 0, maxDd = 0, halted = null;
  const at = (t, d) => { const i = pos.get(t).get(d); return i == null ? null : { i, p: all[t] }; };
  const close = (t, qty, px, d, why) => {
    const h = held.get(t); cash += qty * px; h.pnl += qty * (px - h.entry); h.qty -= qty;
    if (h.qty === 0) { trades.push({ t, in: h.d, out: d, pct: h.pnl / (h.entry * h.qty0), pnl: h.pnl, why }); held.delete(t); }
  };
  for (let k = from; k < to; k++) {
    const d = spyAll.d[k];
    // 開市：執行上一晚嘅賣單，再睇止蝕，最後先睇買單
    for (const s of sells) { const x = at(s.t, d); if (x && held.has(s.t)) close(s.t, Math.min(s.qty, held.get(s.t).qty), x.p.o[x.i], d, s.why); }
    sells = [];
    const stopCheck = (t, isNew) => {
      const x = at(t, d), h = held.get(t);
      if (!x || !h || x.p.l[x.i] > h.stop) return;
      close(t, h.qty, isNew ? h.stop : Math.min(h.stop, x.p.o[x.i]), d, '止蝕');
      stopped[t] = { d, stop: h.stop, zoneLo: h.zoneLo, zoneHi: h.zoneHi };
    };
    for (const t of [...held.keys()]) stopCheck(t, false);
    for (const o of orders) {
      const x = at(o.t, d);
      if (!x || x.p.l[x.i] > o.limit) continue;
      const px = Math.min(o.limit, x.p.o[x.i]);
      cash -= o.qty * px;
      held.set(o.t, { qty: o.qty, qty0: o.qty, entry: px, stop: o.stop, r: o.limit - o.stop, zoneLo: o.zoneLo, zoneHi: o.zoneHi, d, pnl: 0 });
      o.sig.filled = true;
      stopCheck(o.t, true);
    }
    orders = [];
    // 收市：計資金，按規則決定聽日做咩
    const value = [...held].reduce((a, [t, h]) => { const x = at(t, d); h.last = x ? x.p.c[x.i] : h.last ?? h.entry; return a + h.qty * h.last; }, 0);
    const equity = cash + value; peak = Math.max(peak, equity); maxDd = Math.min(maxDd, equity / peak - 1);
    if (!halted && equity / peak - 1 <= RISK.killDrawdownPct) halted = d;
    if (halted) { for (const [t, h] of held) sells.push({ t, qty: h.qty, why: '緊急停止' }); continue; }
    const spy = cut(spyAll, k + 1, 504), mk = st.marketOk({ spy });
    for (const [t, h] of held) {
      const x = at(t, d); if (!x) continue;
      const prices = cut(x.p, x.i + 1), s = { t, prices, tech: { m200: sma(prices.c, 200).at(-1) } };
      const why = st.exit(s) || (mk.reduce && h.last <= h.entry ? '大市轉弱減持' : null);
      if (why) { sells.push({ t, qty: h.qty, why }); continue; }
      const m = st.manage(s, { avg_entry_price: h.entry }, { entry: h.entry, r: h.r, partial: h.partial, stop: h.stop });
      if (m && Math.floor(h.qty / 2) >= 1) { sells.push({ t, qty: Math.floor(h.qty / 2), why: m.reason }); h.stop = m.newStop; h.partial = true; }
    }
    if (!mk.ok) continue;
    okDays++;
    const cands = [];
    for (const [t, p] of Object.entries(all)) {
      const i = pos.get(t).get(d); if (i == null) continue;
      const so = stopped[t]; if (so && (new Date(d) - new Date(so.d)) / 864e5 > 7) delete stopped[t];
      stockDays++;
      const e = st.entry({ t, prices: cut(p, i + 1), marketCap: null }, { spy, stoppedOut: stopped[t] || null });
      if (e.skip) { const g = GATES.findIndex(([, re]) => re.test(e.skip)); if (g >= 0) drop[g]++; else passed++; continue; }
      const sig = { t, d, k, filled: false }; signals.push(sig);
      if (!held.has(t)) cands.push({ t, ...e, sig });
    }
    cands.sort((a, b) => b.rank - a.rank);
    const gone = new Set(sells.filter((s) => s.qty === held.get(s.t)?.qty).map((s) => s.t));
    let slots = Math.min(RISK.maxPositions - (held.size - gone.size), RISK.maxNewPerDay), avail = cash - RISK.minCashPct * equity;
    for (const c of cands) {
      if (slots <= 0) break;
      const size = Math.min(RISK.maxPositionPct * equity, (RISK.riskPerTradePct * equity) / (1 - c.stop / c.limit), avail);
      const qty = Math.floor(size / c.limit);
      if (qty < 1) { c.sig.small = true; continue; }
      orders.push({ t: c.t, qty, limit: c.limit, stop: c.stop, zoneLo: c.zoneLo, zoneHi: c.zoneHi, sig: c.sig });
      c.sig.ordered = true; delete stopped[c.t]; avail -= qty * c.limit; slots--;
    }
  }
  const openPnl = [...held.values()].reduce((a, h) => a + h.qty * (h.last - h.entry) + h.pnl, 0);
  const end = cash + [...held.values()].reduce((a, h) => a + h.qty * h.last, 0);
  // 同一隻股票 10 個交易日內重複出現只當一次機會
  const seen = {}; let chances = 0;
  for (const s of signals) { if (seen[s.t] == null || s.k - seen[s.t] > 10) chances++; seen[s.t] = s.k; }
  return { from: spyAll.d[from], to: spyAll.d[to - 1], sessions: to - from, okDays, signals, chances, trades, open: held.size, openPnl, ret: end / START - 1, spy: spyAll.c[to - 1] / spyAll.c[from] - 1, maxDd, halted, stockDays, drop, passed };
}

const N = spyAll.d.length;
for (let end = N, y = 0; y < Math.round(DAYS / 252); y++, end -= 252) {
  const r = replay(end - 252, end), ord = r.signals.filter((s) => s.ordered), fills = r.signals.filter((s) => s.filled);
  const win = r.trades.filter((t) => t.pnl > 0).length;
  console.log(`\n### ${r.from} 至 ${r.to}（${r.sessions} 日，大市容許買入 ${r.okDays} 日）`);
  console.log(`訊號 ${r.signals.length} 次，獨立機會 ${r.chances} 次；落單 ${ord.length}，成交 ${fills.length}，太貴買唔到一股 ${r.signals.filter((s) => s.small).length}`);
  const months = {}; for (const s of r.signals.filter((x) => x.filled)) months[s.d.slice(0, 7)] = (months[s.d.slice(0, 7)] || 0) + 1;
  console.log(`每月成交：${JSON.stringify(months)}`);
  let gap = 0, prev = end - 252; for (const s of fills) { gap = Math.max(gap, s.k - prev); prev = s.k; } gap = Math.max(gap, end - prev);
  console.log(`最長冇成交：${gap} 個交易日`);
  console.log(`完成 ${r.trades.length} 單，賺 ${win} 單，未平倉 ${r.open}；回報 ${(r.ret * 100).toFixed(1)}%，SPY ${(r.spy * 100).toFixed(1)}%，最大回落 ${(r.maxDd * 100).toFixed(1)}%${r.halted ? `，${r.halted} 緊急停止` : ''}`);
  const why = {}; for (const t of r.trades) why[t.why.replace(/（.*/, '')] = (why[t.why.replace(/（.*/, '')] || 0) + 1; console.log(`離場原因：${JSON.stringify(why)}`);
  let left = r.stockDays - r.passed; console.log(`篩選漏斗（股票 × 日，由 ${left} 開始）：`);
  GATES.forEach(([n], i) => { const b = left; left -= r.drop[i]; console.log(`  ${n}：剩 ${left}（過關 ${b ? ((left / b) * 100).toFixed(1) : 0}%）`); });
  console.log(`成交：${fills.map((s) => `${s.d} ${s.t}`).join('、')}`);
}
