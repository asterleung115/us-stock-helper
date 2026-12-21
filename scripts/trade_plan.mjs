// 富途模擬交易嘅「交易計劃」：每晚喺 GitHub Actions 計好，發佈去網站 data/trade-plan.json，
// 再由 Aster 部電腦上面嘅 trader/futu_trade.py 喺美股開市後讀取同落單。
//
// 計劃入面有：
//   market：大市狀態（可唔可以開新倉、要唔要減倉）
//   candidates：今晚可以買嘅股票（限價、止蝕、支持區、理由），已排好次序
//   tickers：每隻股票最新收市價、10 日升幅、要唔要全部賣出（俾已持有嘅股票用）
//
// 只供學習用途，唔係投資建議。

import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadStocks, readJSON, daysBetween } from './trading/data.mjs';
import { STRATEGIES } from './trading/strategies.mjs';
import { RISK } from './trading/risk.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

export function buildPlan(env = process.env) {
  const dataDir = env.TRADING_DATA_DIR || join(ROOT, 'public', 'data');
  const strategy = STRATEGIES[env.TRADING_STRATEGY || 'jlaw'] || STRATEGIES.jlaw;
  const log = readJSON(env.TRADING_LOG || join(dataDir, 'trading.json'), {});
  const { stocks, spy, asOf, added } = loadStocks({ dataDir, universePath: env.TRADING_UNIVERSE || join(ROOT, '.cache', 'sp500-prices.json'), wide: strategy.wideUniverse });

  const mk = strategy.marketOk({ spy });
  const tickers = {};
  const candidates = [];
  for (const s of stocks.values()) {
    if (s.lastDate !== asOf) continue;
    const c = s.prices.c, n = c.length;
    let exit = null;
    try { exit = strategy.exit(s, null, { spy }); } catch { /* 數據唔夠 */ }
    tickers[s.t] = { close: c[n - 1], r10: n > 11 ? +(c[n - 1] / c[n - 11] - 1).toFixed(4) : null, exit, sector: s.sector };
    if (s.isEtf) continue;
    if (s.nextEarnings && daysBetween(asOf, s.nextEarnings) >= 0 && daysBetween(asOf, s.nextEarnings) <= RISK.earningsBlackoutDays) continue;
    let e;
    try { e = strategy.entry(s, { spy, stoppedOut: log.stoppedOut?.[s.t] || null }); } catch { continue; }
    if (e.skip) continue;
    const limit = +(e.limit ?? c[n - 1]).toFixed(2);
    candidates.push({ t: s.t, rank: e.rank, limit, stop: +Math.min(e.stop, limit * 0.995).toFixed(2), zoneLo: e.zoneLo ?? null, zoneHi: e.zoneHi ?? null, reason: e.reason, sector: s.sector });
  }
  candidates.sort((a, b) => b.rank - a.rank);
  return {
    version: 1,
    generated: new Date().toISOString(),
    asOf,
    strategy: { id: strategy.id, label: strategy.label, rules: strategy.rules },
    risk: RISK,
    universe: { app: stocks.size - added, sp500: added },
    market: { ok: mk.ok, reduce: !!mk.reduce, reason: mk.reason || null },
    candidates: candidates.slice(0, 20),
    tickers,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const plan = buildPlan();
  const out = process.env.TRADE_PLAN_OUT || join(ROOT, 'public', 'data', 'trade-plan.json');
  writeFileSync(out, JSON.stringify(plan));
  console.log(`::notice title=富途交易計劃::${plan.asOf}｜候選 ${plan.candidates.length} 隻｜${plan.market.ok ? '可以開新倉' : plan.market.reason}｜股票池 ${Object.keys(plan.tickers).length} 隻`);
}
