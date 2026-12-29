// 讀 public/data 同標普 500 股票池，用 app 同一套分析計每隻股票嘅數據（Alpaca 同富途都用呢度）
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { technical, fundamental, chips, analysts, verdict } from '../../src/lib/analysis.js';

export const readJSON = (p, fb = null) => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return fb; } };
export const daysBetween = (a, b) => Math.round((new Date(b) - new Date(a)) / 86400000);

function analyse(dataDir, ticker, market) {
  const prices = readJSON(join(dataDir, 'prices', `${ticker}.json`));
  if (!prices?.c?.length) return null;
  const snap = readJSON(join(dataDir, 'fundamentals', `${ticker}.json`));
  const isEtf = snap?.type === 'etf';
  const tech = technical(prices, market);
  const fund = !isEtf && snap?.symbol ? fundamental(snap) : null;
  const street = snap?.street || null;
  const chip = street ? chips(street) : null;
  const analyst = street ? analysts(street, tech.price) : null;
  const v = verdict(tech, fund, { fundIsReal: !!fund, isEtf, chip, analyst });
  return { t: ticker, prices, tech, verdict: v, isEtf, sector: snap?.sector || '其他', marketCap: snap?.marketCap ?? null, nextEarnings: snap?.nextEarnings || null, lastDate: prices.d.at(-1) };
}

/** 回傳 { stocks: Map, spy, market, asOf, added } */
export function loadStocks({ dataDir, universePath, wide }) {
  const index = readJSON(join(dataDir, 'index.json'), { tickers: [] });
  const market = readJSON(join(dataDir, 'prices', 'VTI.json'));
  const spy = readJSON(join(dataDir, 'prices', 'SPY.json'));
  const asOf = spy?.d?.at(-1) || null;
  const stocks = new Map();
  for (const { t } of index.tickers || []) {
    try { const s = analyse(dataDir, t, market); if (s) stocks.set(t, s); } catch (e) { console.error(`${t} 分析失敗：${e.message}`); }
  }
  let added = 0;
  if (wide) {
    // 標普 500 股票池（update_screener.py 寫，唔發佈）
    const uni = readJSON(universePath, {});
    for (const [t, u] of Object.entries(uni)) {
      if (stocks.has(t)) stocks.get(t).nextEarnings ||= u.earn || null;
      if (stocks.has(t) || t === 'SPY') continue;
      try {
        const prices = { t, d: u.d, o: u.o, h: u.h, l: u.l, c: u.c, v: u.v };
        stocks.set(t, { t, prices, tech: technical(prices, market), verdict: { score: null }, isEtf: false, sector: u.sector || '其他', marketCap: u.mcap ?? null, nextEarnings: u.earn || null, lastDate: u.d.at(-1), wide: true });
        added++;
      } catch (e) { console.error(`${t} 分析失敗：${e.message}`); }
    }
  }
  return { stocks, spy, market, asOf, added };
}
