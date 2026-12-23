// Alpaca 模擬盤（paper trading）連線。
// 安全設計：網址寫死係模擬盤 paper-api.alpaca.markets，唔會連去真錢嘅 api.alpaca.markets。
// 只有本機測試（ALPACA_TEST_BASE=http://127.0.0.1:...）可以改網址。

const PAPER_BASE = 'https://paper-api.alpaca.markets';

function baseUrl() {
  const test = process.env.ALPACA_TEST_BASE;
  if (test) {
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(test)) throw new Error('ALPACA_TEST_BASE 只可以係本機測試網址');
    return test;
  }
  return PAPER_BASE;
}

// Yahoo 用 BRK-B，Alpaca 用 BRK.B
export const toAlpaca = (t) => t.replace(/-/g, '.');
export const fromAlpaca = (s) => s.replace(/\./g, '-');

export function createClient({ keyId, secret }) {
  const base = baseUrl();
  async function call(method, path, body) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await fetch(base + path, {
        method,
        headers: { 'APCA-API-KEY-ID': keyId, 'APCA-API-SECRET-KEY': secret, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (res.status === 429 || res.status >= 500) { await sleep(1500 * (attempt + 1)); continue; }
      const text = await res.text();
      const data = text ? JSON.parse(text) : null;
      if (!res.ok) throw new Error(`Alpaca ${method} ${path} → ${res.status} ${data?.message || text}`);
      return data;
    }
    throw new Error(`Alpaca ${method} ${path} 重試三次都失敗`);
  }
  return {
    base,
    account: () => call('GET', '/v2/account'),
    clock: () => call('GET', '/v2/clock'),
    calendar: (start, end) => call('GET', `/v2/calendar?start=${start}&end=${end}`),
    positions: () => call('GET', '/v2/positions'),
    openOrders: () => call('GET', '/v2/orders?status=open&limit=500&nested=true'),
    submit: (o) => call('POST', '/v2/orders', o),
    cancel: (id) => call('DELETE', `/v2/orders/${id}`),
    closeAll: () => call('DELETE', '/v2/positions?cancel_orders=true'),
  };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 最近一個已經收市嘅交易日（用 Alpaca 交易日曆，已計假期同提早收市；時間係美東時間） */
export async function lastSession(client, now) {
  const et = (ms) => new Date(ms).toLocaleString('sv-SE', { timeZone: 'America/New_York' }); // 2026-12-22 17:47:00
  const [today, time] = et(Date.parse(now)).split(' ');
  const cal = await client.calendar(et(Date.parse(now) - 12 * 86400e3).slice(0, 10), today);
  const done = (cal || []).filter((x) => x.date < today || (x.date === today && x.close <= time.slice(0, 5)));
  return done.length ? done.at(-1).date : null;
}

/** 將 nested 訂單（OTO 嘅止蝕腳）攤平 */
export function flattenOrders(orders) {
  const out = [];
  for (const o of orders || []) {
    out.push(o);
    for (const leg of o.legs || []) out.push(leg);
  }
  return out;
}
