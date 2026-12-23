// 自動交易（模擬盤）：顯示 scripts/paper_trade.mjs 每日做咗乜、持倉、同 SPY 比較
// 數據：public/data/trading.json（由 GitHub Actions 每日更新，存喺 history 分支）
import { useEffect, useState } from 'react';
import { Bot, Wallet, ListChecks, History, ShieldCheck, Settings2 } from 'lucide-react';
import { getJSON } from '../lib/api.js';
import { Card, H2, Loading, Disclaimer, Pill, Note } from '../components/ui.jsx';
import { money, pct, upDown } from '../lib/format.js';

const BASE = import.meta.env.BASE_URL || './';

function Title({ icon: Icon, children, sub }) {
  return <H2 sub={sub}><span className="inline-flex items-center gap-2"><Icon className="h-5 w-5 text-brand-600 dark:text-brand-400" aria-hidden />{children}</span></H2>;
}

const ACTION = {
  buy: ['買入', 'good'], sell: ['賣出', 'bad'], partial: ['賣一半', 'mid'], stop: ['止蝕單', 'info'], cancel: ['取消買單', 'na'], liquidate: ['緊急全部賣出', 'bad'],
};
const STATUS = { submitted: '已落單', dry: '試行（冇落單）', error: '失敗' };

function Stat({ label, value, cls = '', sub }) {
  return (
    <div className="rounded-xl border border-ink-200 p-3 dark:border-ink-700">
      <div className="text-xs text-ink-500">{label}</div>
      <div className={`font-num text-xl font-bold ${cls}`}>{value}</div>
      {sub && <div className="text-xs text-ink-500">{sub}</div>}
    </div>
  );
}

/** 組合 vs SPY（都由開始嗰日當 0%） */
function EquityChart({ points }) {
  if (!points || points.length < 2) return <p className="text-sm text-ink-500">要行多幾日先有走勢圖。</p>;
  const e0 = points[0].equity, s0 = points[0].spy;
  const a = points.map((p) => p.equity / e0 - 1);
  const b = s0 ? points.map((p) => (p.spy ? p.spy / s0 - 1 : null)) : [];
  const all = [...a, ...b.filter((x) => x != null), 0];
  const lo = Math.min(...all), hi = Math.max(...all), w = 600, h = 180;
  const y = (v) => h - ((v - lo) / (hi - lo || 1)) * h;
  const line = (arr) => arr.map((v, i) => (v == null ? null : `${(i / (arr.length - 1)) * w},${y(v)}`)).filter(Boolean).join(' ');
  return (
    <div>
      <svg viewBox={`0 0 ${w} ${h}`} className="h-44 w-full" preserveAspectRatio="none" role="img" aria-label="組合同 SPY 累計回報走勢">
        <line x1="0" x2={w} y1={y(0)} y2={y(0)} className="stroke-ink-300 dark:stroke-ink-700" strokeDasharray="4 4" vectorEffect="non-scaling-stroke" />
        {b.length > 0 && <polyline points={line(b)} fill="none" strokeWidth="1.5" className="stroke-ink-400" vectorEffect="non-scaling-stroke" />}
        <polyline points={line(a)} fill="none" strokeWidth="2" className="stroke-brand-600 dark:stroke-brand-400" vectorEffect="non-scaling-stroke" />
      </svg>
      <div className="mt-1 flex gap-4 text-xs text-ink-500">
        <span className="inline-flex items-center gap-1"><span className="h-0.5 w-4 bg-brand-600 dark:bg-brand-400" />模擬組合</span>
        <span className="inline-flex items-center gap-1"><span className="h-0.5 w-4 bg-ink-400" />SPY（標普 500）</span>
        <span>{points[0].d} 至 {points.at(-1).d}</span>
      </div>
    </div>
  );
}

const REPO = 'https://github.com/asterleung115/us-stock-helper';

function Ext({ href, children }) {
  return <a className="text-brand-700 underline dark:text-brand-400" href={href} target="_blank" rel="noreferrer">{children}</a>;
}

function SetupGuide({ open }) {
  return (
    <details open={open} className="rounded-xl border border-ink-200 p-3 text-sm dark:border-ink-700">
      <summary className="cursor-pointer font-bold">點樣開始／設定（Alpaca 模擬盤）</summary>
      <ol className="mt-2 list-decimal space-y-1.5 pl-5 leading-relaxed text-ink-700 dark:text-ink-300">
        <li>去 <Ext href="https://app.alpaca.markets/signup">Alpaca</Ext> 用電郵開一個免費帳戶。只用模擬盤（Paper Trading），唔使入錢，亦唔使申請真實帳戶。</li>
        <li>登入後，左上角揀 <b>Paper</b> 帳戶，喺主頁搵 API Keys 產生。會有一個 Key 同一個 Secret，Secret 只會顯示一次。</li>
        <li>喺 GitHub 嘅 <Ext href={`${REPO}/settings/secrets/actions`}>Secrets 頁</Ext>撳 New repository secret，加兩個：<code>ALPACA_KEY_ID</code> 同 <code>ALPACA_SECRET_KEY</code>。<b>唔好貼喺任何對話或者其他網頁。</b></li>
        <li>去 <Ext href={`${REPO}/actions/workflows/update-and-deploy.yml`}>Actions 頁</Ext>撳 Run workflow 試行一次。呢次只會記錄，唔會落單。</li>
        <li>覺得 OK，喺 <Ext href={`${REPO}/settings/variables/actions`}>Variables 頁</Ext>加 <code>TRADING_ENABLED</code>，值係 <code>true</code>，先會真係喺模擬盤落單。</li>
        <li><b>緊急停止：</b>將 <code>TRADING_ENABLED</code> 改做 <code>false</code>。停止後唔會再落新單，但已經落咗嘅單同止蝕單會留喺 Alpaca，要喺 Alpaca 自己取消。</li>
      </ol>
      <p className="mt-2 text-xs text-ink-500">
        模擬本金當做 HK$100,000，雖然 Alpaca 模擬帳戶會顯示 US$100,000。程式寫死只連接 Alpaca 模擬盤，唔會用到真錢。
        注意：呢個 repo 係公開嘅，模擬交易紀錄人人都睇到，但 Secrets 唔會公開。
      </p>
    </details>
  );
}

export default function TradingPage({ setTicker, go }) {
  const [state, setState] = useState({ loading: true, data: null });
  useEffect(() => {
    getJSON(`${BASE}data/trading.json`).then((data) => setState({ loading: false, data })).catch(() => setState({ loading: false, data: null }));
  }, []);
  if (state.loading) return <Loading />;
  const d = state.data;

  const intro = (
    <Card>
      <Title icon={Bot}>自動交易（模擬盤）</Title>
      <p className="text-sm leading-relaxed text-ink-600 dark:text-ink-300">
        每個美股交易日收市後，GitHub 會用固定規則揀股，再喺 Alpaca <b>模擬帳戶</b>（假錢）自動落單，等下一個開市成交，然後同 SPY 比較。唔使開住電腦。目的係用幾個月時間睇下一套規則係咪真係有用，<b>唔涉及真錢</b>。
      </p>
    </Card>
  );

  if (!d) {
    return (
      <div className="space-y-4">
        {intro}
        <Card><Note>未開始。跟住下面步驟設定好 Alpaca 模擬盤，之後每朝都會自動更新呢頁。</Note><div className="mt-3"><SetupGuide open /></div></Card>
        <Disclaimer />
      </div>
    );
  }

  const acc = d.account || {};
  const start = d.start || {};
  const lastPt = d.equity?.at(-1);
  const ret = start.equity ? acc.equity / start.equity - 1 : null;
  const spyRet = start.spy && lastPt?.spy ? lastPt.spy / start.spy - 1 : null;
  const lastRun = d.runs?.[0];
  const mode = d.halted ? ['已緊急停止', 'bad'] : d.enabled ? ['模擬盤自動落單', 'good'] : ['試行中（只記錄，唔落單）', 'mid'];
  const open = (t) => { setTicker(t); go('analysis'); };

  return (
    <div className="space-y-4">
      {intro}

      <Card>
        <Title icon={Wallet} sub={`數據日期 ${d.asOf || '—'}`}>狀態</Title>
        <div className="mb-3 flex flex-wrap items-center gap-2 text-sm">
          <Pill status={mode[1]}>{mode[0]}</Pill>
          <Pill status="info">{d.strategy?.label}</Pill>
          {d.halted && <span className="text-red-600 dark:text-red-400">{d.haltReason}</span>}
        </div>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <Stat label="模擬資金" value={acc.equityHkd != null ? `HK$${acc.equityHkd.toLocaleString('en-US')}` : money(acc.equity)} sub={`${acc.capitalHkd ? `本金 HK$${acc.capitalHkd.toLocaleString('en-US')}・` : ''}約 ${money(acc.equity)}，現金 ${money(acc.cash)}`} />
          <Stat label="累計回報" value={pct(ret)} cls={upDown(ret)} sub={start.date ? `由 ${start.date} 開始` : null} />
          <Stat label="同期 SPY" value={pct(spyRet)} cls={upDown(spyRet)} sub={ret != null && spyRet != null ? (ret >= spyRet ? '暫時跑贏大市' : '暫時跑輸大市') : null} />
          <Stat label="由最高位回落" value={pct(acc.drawdown)} cls={acc.drawdown < -0.08 ? 'text-down' : ''} sub="回落 15% 會緊急停止" />
        </div>
        <div className="mt-4"><EquityChart points={d.equity} /></div>
        <p className="mt-2 text-xs text-ink-500">模擬盤成交通常比真實理想（冇滑價、一定成交），真錢結果會差啲。跑輸 SPY 嘅話，直接買指數 ETF 可能更好。</p>
      </Card>

      <Card>
        <Title icon={ListChecks} sub={`${d.positions?.length || 0} 隻`}>持倉</Title>
        {!d.positions?.length ? <p className="text-sm text-ink-500">而家冇持倉。</p> : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-left text-xs text-ink-500"><tr><th className="py-1">股票</th><th>股數</th><th>買入價</th><th>現價</th><th>回報</th><th>止蝕位</th><th>App 總分</th></tr></thead>
              <tbody className="font-num">
                {d.positions.map((p) => (
                  <tr key={p.t} className="border-t border-ink-100 dark:border-ink-800">
                    <td className="py-1.5"><button type="button" className="font-sans font-bold text-brand-700 hover:underline dark:text-brand-400" onClick={() => open(p.t)}>{p.t}</button></td>
                    <td>{p.qty}</td><td>{money(p.avg)}</td><td>{money(p.price)}</td>
                    <td className={upDown(p.plpc)}>{pct(p.plpc)}</td><td>{money(p.stop)}</td><td>{p.score ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {d.pending?.length > 0 && (
          <p className="mt-3 text-sm text-ink-600 dark:text-ink-300"><b>等緊下個開市成交：</b>{d.pending.map((o) => `${o.side === 'buy' ? '買' : '賣'} ${o.t} ${o.qty} 股`).join('、')}</p>
        )}
      </Card>

      <Card>
        <Title icon={History} sub={lastRun ? `最近一次：${lastRun.at.slice(0, 16).replace('T', ' ')} UTC` : null}>每日紀錄</Title>
        <div className="space-y-3">
          {(d.runs || []).slice(0, 10).map((r) => (
            <div key={r.at} className="rounded-xl border border-ink-200 p-3 text-sm dark:border-ink-700">
              <div className="mb-1 text-xs text-ink-500">{r.at.slice(0, 10)}{r.dry ? '・試行' : ''}</div>
              {r.actions.length === 0 && <div className="text-ink-500">冇買賣。</div>}
              <ul className="space-y-1">
                {r.actions.map((a, i) => (
                  <li key={i} className="flex flex-wrap items-baseline gap-2">
                    <Pill status={ACTION[a.type]?.[1] || 'na'}>{ACTION[a.type]?.[0] || a.type}</Pill>
                    {a.t && <b>{a.t}</b>}{a.qty != null && <span className="font-num">{a.qty} 股</span>}
                    {a.stop != null && a.type === 'buy' && <span className="font-num text-xs text-ink-500">止蝕 {money(a.stop)}</span>}
                    <span className="text-ink-600 dark:text-ink-300">{a.reason}</span>
                    <span className={`text-xs ${a.status === 'error' ? 'text-red-600' : 'text-ink-400'}`}>{STATUS[a.status] || a.status}{a.error ? `：${a.error}` : ''}</span>
                  </li>
                ))}
              </ul>
              {r.notes?.length > 0 && <ul className="mt-1 list-disc pl-5 text-xs text-ink-500">{r.notes.map((n, i) => <li key={i}>{n}</li>)}</ul>}
            </div>
          ))}
        </div>
      </Card>

      <Card>
        <Title icon={ShieldCheck}>規則</Title>
        <h3 className="mb-1 text-sm font-bold">{d.strategy?.label}</h3>
        <ul className="list-disc space-y-1 pl-5 text-sm text-ink-700 dark:text-ink-300">{(d.strategy?.rules || []).map((r) => <li key={r}>{r}</li>)}</ul>
        {d.risk && (
          <>
            <h3 className="mb-1 mt-3 text-sm font-bold">風險上限（所有策略都一樣）</h3>
            <ul className="list-disc space-y-1 pl-5 text-sm text-ink-700 dark:text-ink-300">
              <li>每隻股最多佔資金 {d.risk.maxPositionPct * 100}%，每單打中止蝕最多蝕資金 {d.risk.riskPerTradePct * 100}%</li>
              <li>最多同時持有 {d.risk.maxPositions} 隻，同一行業最多 {d.risk.maxSectorPct * 100}%，最少保留 {d.risk.minCashPct * 100}% 現金</li>
              <li>每日最多新買 {d.risk.maxNewPerDay} 隻；業績公布前 {d.risk.earningsBlackoutDays} 日唔買；唔買 ETF、唔借錢、唔沽空</li>
              <li>單日組合跌超過 {Math.abs(d.risk.dailyLossStopPct * 100)}% 當日唔再買；由最高位回落 {Math.abs(d.risk.killDrawdownPct * 100)}% 全部賣出並停止</li>
            </ul>
          </>
        )}
      </Card>

      <Card>
        <Title icon={Settings2}>設定</Title>
        <SetupGuide />
      </Card>

      <Disclaimer />
    </div>
  );
}
