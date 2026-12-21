// 自動模擬交易（只限 Alpaca 模擬盤，唔會用真錢）
//
// 每個美股交易日收市、數據更新完之後由 GitHub Actions 行一次：
//   1. 讀 public/data 入面最新嘅股價同財務數據，用 app 同一套分析計分
//   2. 問 Alpaca 模擬帳戶而家持有咩、有咩未成交嘅單
//   3. 先做風險檢查（緊急停止、單日虧損），再按策略決定賣邊隻、買邊隻
//   4. 落單（排隊喺下一個開市時段成交），每個決定連理由寫入交易紀錄，俾 app「自動交易」頁顯示
//
// 設定（喺 GitHub repo 嘅 Settings → Secrets and variables → Actions）：
//   Secrets：ALPACA_KEY_ID、ALPACA_SECRET_KEY（模擬盤 key，唔好貼喺任何對話或者程式碼入面）
//   Variables：TRADING_ENABLED=true 先會真係落（模擬）單，否則只會「試行」，記低會點做但唔落單
//              TRADING_STRATEGY=jlaw（預設，J Law 多重優勢）或者 app（App 評分）
//
// 只供學習用途，唔係投資建議。

import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { technical, fundamental, chips, analysts, verdict } from '../src/lib/analysis.js';
import { createClient, flattenOrders, toAlpaca, fromAlpaca, sleep } from './trading/alpaca.mjs';
import { STRATEGIES } from './trading/strategies.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DATA = process.env.TRADING_DATA_DIR || join(ROOT, 'public', 'data');
const LOG_PATH = process.env.TRADING_LOG || join(DATA, 'trading.json');

// 風險上限：唔理用邊個策略都一樣
export const RISK = {
  maxPositionPct: 0.10, // 每隻股最多佔總資金
  riskPerTradePct: 0.01, // 每單如果打中止蝕，最多蝕總資金 1%
  maxPositions: 8,
  maxSectorPct: 0.30,
  minCashPct: 0.20,
  maxNewPerDay: 2,
  dailyLossStopPct: -0.03, // 單日組合跌超過 3%：當日唔再買
  killDrawdownPct: -0.15, // 由最高位回落 15%：全部賣出並停止，要手動重開
  earningsBlackoutDays: 7, // 業績公布前一星期唔買
  fallbackStopPct: 0.08,
};

const OPEN = new Set(['new', 'accepted', 'held', 'pending_new', 'partially_filled', 'accepted_for_bidding', 'pending_replace']);
const readJSON = (p, fb = null) => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return fb; } };
const round2 = (x) => Math.round(x * 100) / 100;
const HKD = 7.8; // 港元聯繫匯率
const notice = (title, msg) => console.log(`::notice title=${title}::${msg.replace(/\n/g, ' ')}`);

function summary(md) {
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + '\n');
}

/** 用 app 同一套分析計每隻股票嘅分數 */
function analyse(ticker, market) {
  const prices = readJSON(join(DATA, 'prices', `${ticker}.json`));
  if (!prices?.c?.length) return null;
  const snap = readJSON(join(DATA, 'fundamentals', `${ticker}.json`));
  const isEtf = snap?.type === 'etf';
  const tech = technical(prices, market);
  const fund = !isEtf && snap?.symbol ? fundamental(snap) : null;
  const street = snap?.street || null;
  const chip = street ? chips(street) : null;
  const analyst = street ? analysts(street, tech.price) : null;
  const v = verdict(tech, fund, { fundIsReal: !!fund, isEtf, chip, analyst });
  return { t: ticker, prices, tech, verdict: v, isEtf, sector: snap?.sector || '其他', marketCap: snap?.marketCap ?? null, nextEarnings: snap?.nextEarnings || null, lastDate: prices.d.at(-1) };
}

function daysBetween(a, b) { return Math.round((new Date(b) - new Date(a)) / 86400000); }

function newLog() {
  return { version: 1, mode: 'paper', start: null, peakEquity: null, halted: false, haltReason: null, stops: {}, equity: [], runs: [] };
}

export async function main(env = process.env) {
  const keyId = env.ALPACA_KEY_ID, secret = env.ALPACA_SECRET_KEY;
  if (!keyId || !secret) {
    notice('自動模擬交易', '未設定 ALPACA_KEY_ID／ALPACA_SECRET_KEY，跳過。');
    return { skipped: true };
  }
  const enabled = env.TRADING_ENABLED === 'true';
  const strategy = STRATEGIES[env.TRADING_STRATEGY || 'jlaw'] || STRATEGIES.jlaw;
  const log = readJSON(LOG_PATH) || newLog();
  const now = env.TRADING_NOW || new Date().toISOString(); // TRADING_NOW 只係測試用
  const run = { at: now, dry: !enabled, strategy: strategy.id, notes: [], actions: [] };
  const act = (a) => { run.actions.push(a); console.log(`${a.status === 'error' ? '✗' : '•'} ${a.type} ${a.t || ''} ${a.qty ?? ''} ${a.reason || ''} ${a.error || ''}`); };

  const client = createClient({ keyId, secret });
  const account = await client.account();
  // 再加一重保險：Alpaca 模擬帳戶號碼一定以 PA 開頭
  if (!String(account.account_number || '').startsWith('PA')) throw new Error('呢個唔似係模擬帳戶（帳戶號碼唔係 PA 開頭），停止。');
  if (account.trading_blocked || account.account_blocked) { run.notes.push('Alpaca 帳戶被暫停交易，今次只記錄。'); run.dry = true; }
  const live = !run.dry; // live = 會落「模擬」單

  const acctEquity = +account.equity, acctLast = +account.last_equity, acctCash = +account.cash;

  // ---- 數據 ----
  const index = readJSON(join(DATA, 'index.json'), { tickers: [] });
  const market = readJSON(join(DATA, 'prices', 'VTI.json'));
  const spy = readJSON(join(DATA, 'prices', 'SPY.json'));
  const asOf = spy?.d?.at(-1) || null;
  const stocks = new Map();
  for (const { t } of index.tickers || []) {
    try { const s = analyse(t, market); if (s) stocks.set(t, s); } catch (e) { console.error(`${t} 分析失敗：${e.message}`); }
  }
  // 標普 500 股票池（update_screener.py 寫，唔發佈）：J Law 策略要喺大範圍揀強勢股
  if (strategy.wideUniverse) {
    const uni = readJSON(env.TRADING_UNIVERSE || join(ROOT, '.cache', 'sp500-prices.json'), {});
    let added = 0;
    for (const [t, u] of Object.entries(uni)) {
      if (stocks.has(t) || t === 'SPY') continue;
      try {
        const prices = { t, d: u.d, o: u.o, h: u.h, l: u.l, c: u.c, v: u.v };
        stocks.set(t, { t, prices, tech: technical(prices, market), verdict: { score: null }, isEtf: false, sector: u.sector || '其他', marketCap: u.mcap ?? null, nextEarnings: null, lastDate: u.d.at(-1), wide: true });
        added++;
      } catch (e) { console.error(`${t} 分析失敗：${e.message}`); }
    }
    run.notes.push(`股票池：app 清單 ${stocks.size - added} 隻 + 標普 500 另外 ${added} 隻`);
  }
  const stale = !asOf || daysBetween(asOf, now) > 5;
  if (stale) run.notes.push(`數據太舊（最後交易日 ${asOf || '未知'}），今次唔開新倉。`);

  // ---- 帳戶狀態 ----
  let positions = await client.positions();
  let orders = flattenOrders(await client.openOrders()).filter((o) => OPEN.has(o.status));
  const refreshOrders = async () => { orders = flattenOrders(await client.openOrders()).filter((o) => OPEN.has(o.status)); };

  // log.stops[t]：每隻持倉嘅止蝕、入場價、R、支持區、有冇賣過一半（舊格式係數字）
  log.stops ||= {};
  log.stoppedOut ||= {};
  for (const [t, v] of Object.entries(log.stops)) if (typeof v === 'number') log.stops[t] = { stop: v, filled: true };
  const heldNow = new Set(positions.map((p) => fromAlpaca(p.symbol)));
  for (const t of heldNow) if (log.stops[t]) log.stops[t].filled = true;
  // 偵測「打中止蝕」：之前已成交、而家冇咗持倉，又唔係我哋按規則賣嘅
  const pendingNow = new Set(orders.filter((o) => o.side === 'buy').map((o) => fromAlpaca(o.symbol)));
  for (const [t, m] of Object.entries(log.stops)) {
    if (heldNow.has(t) || pendingNow.has(t)) continue;
    if (m.filled) { log.stoppedOut[t] = { d: asOf, stop: m.stop, zoneLo: m.zoneLo ?? null, zoneHi: m.zoneHi ?? null }; run.notes.push(`${t} 打中止蝕（約 ${m.stop}）。7 日內如果縮量收返上支持，可以重新進場。`); }
    delete log.stops[t];
  }
  for (const [t, so] of Object.entries(log.stoppedOut)) if (!asOf || daysBetween(so.d, asOf) > 7) delete log.stoppedOut[t];

  // ---- 模擬本金：只當帳戶入面有 HK$100,000（預設，按聯繫匯率 7.8 換算），用嚟計倉位、回報同風險 ----
  // Alpaca 模擬帳戶預設有 US$100,000；程式只會用自己本金加減盈虧嗰部分，唔會用晒成個帳戶。
  const capHkd = +(env.TRADING_CAPITAL_HKD || 100000);
  if (!log.start) log.start = { date: asOf, at: now, capitalHkd: capHkd, capital: round2(capHkd / HKD), equity: round2(capHkd / HKD), acctEquity, spy: spy?.c?.at(-1) ?? null };
  const offset = log.start.capital != null ? log.start.capital - (log.start.acctEquity ?? acctEquity) : 0;
  const equity = acctEquity + offset, lastEquity = acctLast + offset;
  const invested = positions.reduce((a, p) => a + Math.abs(+p.market_value), 0);
  const cash = Math.min(acctCash, equity - invested);
  log.peakEquity = Math.max(log.peakEquity || 0, equity);
  if (asOf) {
    log.equity = (log.equity || []).filter((e) => e.d !== asOf);
    log.equity.push({ d: asOf, equity: round2(equity), spy: spy?.c?.at(-1) ?? null });
    log.equity = log.equity.slice(-750);
  }

  if (env.TRADING_RESUME === 'true' && log.halted) {
    log.halted = false; log.haltReason = null; log.peakEquity = equity;
    run.notes.push('已手動重新啟動，最高位由今日資金重新計。');
  }

  // ---- 緊急停止：由最高位回落太多 ----
  const dd = equity / log.peakEquity - 1;
  if (!log.halted && dd <= RISK.killDrawdownPct) {
    const reason = `組合由最高位回落 ${Math.abs(dd * 100).toFixed(1)}%，觸發緊急停止`;
    if (live) {
      try { await client.closeAll(); act({ type: 'liquidate', reason, status: 'submitted' }); log.halted = true; log.haltReason = reason; log.stops = {}; }
      catch (e) { act({ type: 'liquidate', reason, status: 'error', error: e.message }); }
    } else act({ type: 'liquidate', reason, status: 'dry' });
  }

  /** 取消一隻股所有未成交單（包括止蝕單），確認清晒先返回 */
  async function cancelSymbol(symbol) {
    for (let i = 0; i < 10; i++) {
      const left = flattenOrders(await client.openOrders()).filter((o) => o.symbol === symbol && OPEN.has(o.status));
      if (!left.length) return;
      for (const o of left) await client.cancel(o.id).catch(() => {});
      await sleep(1000);
    }
    throw new Error('取消唔到舊訂單');
  }

  if (log.halted) {
    run.notes.push(`已停止：${log.haltReason}。要重開請喺 Actions 手動行並揀「重新啟動」。`);
  } else {
    // ---- 0. 上一個交易時段冇成交嘅限價買單（開市高開太多，唔追）就取消 ----
    let cancelled = false;
    for (const o of orders.filter((o) => o.side === 'buy' && o.submitted_at && Date.parse(now) - Date.parse(o.submitted_at) > 16 * 3600e3)) {
      const t = fromAlpaca(o.symbol), reason = '限價買單上個交易時段冇成交（高開超過 2%，唔追），取消';
      if (!live) { act({ type: 'cancel', t, reason, status: 'dry' }); continue; }
      try { await client.cancel(o.id); act({ type: 'cancel', t, reason, status: 'submitted' }); delete log.stops[t]; cancelled = true; }
      catch (e) { act({ type: 'cancel', t, reason, status: 'error', error: e.message }); }
    }
    if (cancelled) { await sleep(1000); await refreshOrders(); }

    const mk = strategy.marketOk({ spy });

    // ---- 1. 賣出：全部賣（規則）或者賣一半（獲利／急漲） ----
    const sold = new Set(), restopped = new Set();
    for (const p of positions) {
      const t = fromAlpaca(p.symbol);
      const s = stocks.get(t);
      if (!s) { run.notes.push(`${t} 冇最新數據，今次唔評估。`); continue; }
      const qty = Math.floor(+p.qty);
      let why = strategy.exit(s, p, { spy });
      if (!why && mk.reduce && +p.unrealized_plpc <= 0) why = '大市唔健康，減持未有利潤嘅股票';
      if (why) {
        if (!live) { act({ type: 'sell', t, qty, price: s.tech.price, reason: why, status: 'dry' }); sold.add(t); continue; }
        try {
          await cancelSymbol(p.symbol);
          const o = await client.submit({ symbol: p.symbol, qty: String(qty), side: 'sell', type: 'market', time_in_force: 'day' });
          act({ type: 'sell', t, qty, price: s.tech.price, reason: why, status: 'submitted', orderId: o.id });
          sold.add(t);
          delete log.stops[t];
        } catch (e) { act({ type: 'sell', t, qty, reason: why, status: 'error', error: e.message }); }
        continue;
      }
      const meta = log.stops[t] || {};
      const part = strategy.manage?.(s, p, meta);
      const half = Math.floor(qty / 2);
      if (!part || half < 1) continue;
      const newStop = round2(part.newStop);
      if (!live) { act({ type: 'partial', t, qty: half, price: s.tech.price, stop: newStop, reason: part.reason, status: 'dry' }); continue; }
      try {
        await cancelSymbol(p.symbol);
        const o = await client.submit({ symbol: p.symbol, qty: String(half), side: 'sell', type: 'market', time_in_force: 'day' });
        await client.submit({ symbol: p.symbol, qty: String(qty - half), side: 'sell', type: 'stop', stop_price: String(newStop), time_in_force: 'gtc' });
        act({ type: 'partial', t, qty: half, price: s.tech.price, stop: newStop, reason: part.reason, status: 'submitted', orderId: o.id });
        log.stops[t] = { ...meta, stop: newStop, partial: true, filled: true };
        restopped.add(t);
      } catch (e) { act({ type: 'partial', t, qty: half, reason: part.reason, status: 'error', error: e.message }); }
    }
    if (live && (sold.size || restopped.size)) await refreshOrders();

    // ---- 2. 冇賣嘅持倉都要有止蝕單 ----
    for (const p of positions) {
      const t = fromAlpaca(p.symbol);
      if (sold.has(t) || restopped.has(t)) continue;
      const hasStop = orders.some((o) => o.symbol === p.symbol && o.side === 'sell' && (o.type === 'stop' || o.type === 'stop_limit'));
      if (hasStop) continue;
      const stop = round2(log.stops[t]?.stop || +p.avg_entry_price * (1 - RISK.fallbackStopPct));
      const reason = `補放止蝕單 @ ${stop}`;
      if (!live) { act({ type: 'stop', t, qty: +p.qty, stop, reason, status: 'dry' }); continue; }
      try {
        const o = await client.submit({ symbol: p.symbol, qty: String(Math.floor(+p.qty)), side: 'sell', type: 'stop', stop_price: String(stop), time_in_force: 'gtc' });
        act({ type: 'stop', t, qty: +p.qty, stop, reason, status: 'submitted', orderId: o.id });
        log.stops[t] = { ...(log.stops[t] || {}), stop, filled: true };
      } catch (e) { act({ type: 'stop', t, qty: +p.qty, stop, reason, status: 'error', error: e.message }); }
    }

    // ---- 3. 買入 ----
    const dayChange = lastEquity ? equity / lastEquity - 1 : 0;
    const pendingBuys = orders.filter((o) => o.side === 'buy');
    const held = new Set([...positions.map((p) => fromAlpaca(p.symbol)), ...pendingBuys.map((o) => fromAlpaca(o.symbol))]);
    const kept = positions.filter((p) => !sold.has(fromAlpaca(p.symbol)));
    let slots = Math.min(RISK.maxPositions - kept.length - pendingBuys.length, RISK.maxNewPerDay - pendingBuys.length);

    if (dayChange <= RISK.dailyLossStopPct) run.notes.push(`今日組合跌 ${Math.abs(dayChange * 100).toFixed(1)}%，超過 3%，暫停買入。`);
    else if (!mk.ok) run.notes.push(mk.reason);
    else if (stale) { /* 上面已經記低 */ }
    else if (slots <= 0) run.notes.push('持股數目或者今日新倉已到上限。');
    else {
      // 行業同現金
      const sectorVal = {};
      const addSector = (t, val) => { const sec = stocks.get(t)?.sector || '其他'; sectorVal[sec] = (sectorVal[sec] || 0) + val; };
      for (const p of kept) addSector(fromAlpaca(p.symbol), Math.abs(+p.market_value));
      let pendingValue = 0;
      for (const o of pendingBuys) {
        const t = fromAlpaca(o.symbol), px = +(o.limit_price || 0) || stocks.get(t)?.tech.price || 0;
        const val = +(o.qty || 0) * px || +(o.notional || 0);
        pendingValue += val; addSector(t, val);
      }
      let available = cash - RISK.minCashPct * equity - pendingValue;

      const cands = [];
      for (const s of stocks.values()) {
        if (s.isEtf || held.has(s.t) || s.lastDate !== asOf) continue;
        if (s.nextEarnings && daysBetween(asOf, s.nextEarnings) >= 0 && daysBetween(asOf, s.nextEarnings) <= RISK.earningsBlackoutDays) continue;
        const e = strategy.entry(s, { spy, stoppedOut: log.stoppedOut[s.t] || null });
        if (e.skip) continue;
        cands.push({ s, ...e });
      }
      cands.sort((a, b) => b.rank - a.rank);
      run.candidates = cands.slice(0, 10).map((c) => ({ t: c.s.t, reason: c.reason }));
      if (!cands.length) run.notes.push('今日冇股票符合買入條件。');

      for (const c of cands) {
        if (slots <= 0) break;
        const { s } = c;
        const price = c.limit ? round2(c.limit) : s.tech.price; // 用限價計倉位，保守啲
        const stop = round2(Math.min(c.stop, price * 0.995));
        const riskPct = 1 - stop / price;
        let size = Math.min(RISK.maxPositionPct * equity, (RISK.riskPerTradePct * equity) / riskPct, available);
        const secRoom = RISK.maxSectorPct * equity - (sectorVal[s.sector] || 0);
        size = Math.min(size, secRoom);
        const qty = Math.floor(size / price);
        if (qty < 1) { run.notes.push(`${s.t}：${secRoom < price ? `${s.sector} 行業已到 30% 上限` : '可用現金唔夠（要保留 20% 現金）'}`); continue; }
        const reason = c.reason + (c.limit ? `；限價 ${price}（防追高）` : '');
        if (!live) { act({ type: 'buy', t: s.t, qty, price, stop, reason, status: 'dry' }); }
        else {
          try {
            const order = {
              symbol: toAlpaca(s.t), qty: String(qty), side: 'buy', time_in_force: 'gtc',
              order_class: 'oto', stop_loss: { stop_price: String(stop) },
              ...(c.limit ? { type: 'limit', limit_price: String(price) } : { type: 'market' }),
            };
            const o = await client.submit(order);
            act({ type: 'buy', t: s.t, qty, price, stop, reason, status: 'submitted', orderId: o.id });
            log.stops[s.t] = { stop, entry: price, r: round2(price - stop), zoneLo: c.zoneLo ?? null, zoneHi: c.zoneHi ?? null, partial: false, filled: false, at: asOf };
            delete log.stoppedOut[s.t];
          } catch (e) { act({ type: 'buy', t: s.t, qty, price, stop, reason, status: 'error', error: e.message }); continue; }
        }
        available -= qty * price;
        sectorVal[s.sector] = (sectorVal[s.sector] || 0) + qty * price;
        slots--;
      }
    }
  }

  // ---- 寫紀錄 ----
  if (live && run.actions.some((a) => a.status === 'submitted')) {
    await sleep(1500);
    positions = await client.positions();
    orders = flattenOrders(await client.openOrders()).filter((o) => OPEN.has(o.status));
  }
  log.updated = now;
  log.asOf = asOf;
  log.enabled = enabled;
  log.strategy = { id: strategy.id, label: strategy.label, rules: strategy.rules };
  log.risk = RISK;
  log.account = { equity: round2(equity), cash: round2(cash), lastEquity: round2(lastEquity), drawdown: dd, equityHkd: Math.round(equity * HKD), cashHkd: Math.round(cash * HKD), capitalHkd: log.start.capitalHkd ?? null };
  log.positions = positions.map((p) => {
    const t = fromAlpaca(p.symbol), s = stocks.get(t);
    const stopOrder = orders.find((o) => o.symbol === p.symbol && o.side === 'sell' && o.stop_price);
    return {
      t, qty: +p.qty, avg: +p.avg_entry_price, price: +p.current_price, value: +p.market_value, plpc: +p.unrealized_plpc,
      stop: stopOrder ? +stopOrder.stop_price : log.stops?.[t]?.stop ?? null, score: s?.verdict.score ?? null, sector: s?.sector ?? null,
    };
  });
  log.pending = orders.filter((o) => !o.stop_price || o.side === 'buy').map((o) => ({ t: fromAlpaca(o.symbol), side: o.side, qty: +o.qty, type: o.type, at: o.submitted_at }));
  log.runs = [run, ...(log.runs || [])].slice(0, 120);
  writeFileSync(LOG_PATH, JSON.stringify(log, null, 1));

  const mode = run.dry ? '試行（冇落單）' : '模擬盤落單';
  const line = `${mode}｜策略：${strategy.label}｜資金 US$${round2(equity)}（約 HK$${Math.round(equity * HKD).toLocaleString('en-US')}）｜動作 ${run.actions.length} 個`;
  notice('自動模擬交易', line);
  summary(`### 自動模擬交易\n${line}\n\n${run.actions.map((a) => `- ${a.type} ${a.t || ''} ${a.qty ?? ''}：${a.reason || ''} (${a.status}${a.error ? ' ' + a.error : ''})`).join('\n') || '- 冇動作'}\n\n${run.notes.map((n) => `- ${n}`).join('\n')}`);
  if (run.actions.some((a) => a.status === 'error')) process.exitCode = 1;
  return { log, run };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e); console.log(`::error title=自動模擬交易::${e.message}`); process.exit(1); });
}
