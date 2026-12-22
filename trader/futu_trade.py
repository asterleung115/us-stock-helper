"""
富途牛牛模擬盤自動交易（只限模擬環境，唔會用真錢）

喺 Aster 部 Windows 電腦上面行（富途 OpenD 要喺同一部機開住同登入咗）：
  1. 讀 GitHub Actions 每晚計好嘅交易計劃（網站 data/trade-plan.json）
  2. 問富途模擬帳戶而家持有咩
  3. 先賣：打中止蝕、規則要賣、大市唔健康要減倉；升到 3R 或者急升就賣一半
  4. 再買：照計劃落限價單（當日有效，高開太多唔成交就唔追）
  5. 每個決定連理由寫入 trading-log.json；有設定 GitHub token 就上載，俾 app「自動交易」頁顯示

富途模擬盤只支援限價單同市價單、只支援當日有效，冇止蝕單。
所以止蝕係由程式每晚檢查：前一日收市價或者而家價格跌穿止蝕位，就用市價賣出。

設定喺同一個資料夾嘅 config.json（參考 config.example.json）。唔好將 token 貼喺任何對話或者網頁。
只供學習用途，唔係投資建議。
"""

import base64
import json
import math
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
LOG_PATH = HERE / "trading-log.json"
HKD = 7.8  # 港元聯繫匯率
OPEN_STATUS = {"WAITING_SUBMIT", "SUBMITTING", "SUBMITTED", "FILLED_PART", "UNSUBMITTED"}
US_OPEN_STATES = {"MORNING", "AFTERNOON"}  # 富途用呢兩個狀態表示美股正常交易時段


def now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def days_between(a, b):
    return (datetime.fromisoformat(b[:10]) - datetime.fromisoformat(a[:10])).days


def r2(x):
    return round(float(x) + 0.0, 2)


def http_json(url, method="GET", body=None, token=None):
    req = urllib.request.Request(url, method=method, data=json.dumps(body).encode() if body is not None else None)
    req.add_header("User-Agent", "us-stock-helper-trader")
    req.add_header("Accept", "application/vnd.github+json" if "api.github.com" in url else "application/json")
    if token:
        req.add_header("Authorization", f"Bearer {token}")
    if body is not None:
        req.add_header("Content-Type", "application/json")
    with urllib.request.urlopen(req, timeout=30) as res:
        return json.loads(res.read().decode("utf-8"))


def load_config():
    p = HERE / "config.json"
    cfg = {
        "futu_host": "127.0.0.1",
        "futu_port": 11111,
        "trading_enabled": False,
        "capital_hkd": 100000,
        "plan_url": "https://asterleung115.github.io/us-stock-helper/data/trade-plan.json",
        "github_repo": "asterleung115/us-stock-helper",
        "github_token": "",
        "acc_id": 0,
    }
    if p.exists():
        cfg.update(json.loads(p.read_text(encoding="utf-8")))
    return cfg


def to_code(t):
    return "US." + t.replace("-", ".")


def from_code(code):
    return code.split(".", 1)[1].replace(".", "-")


# ---------------------------------------------------------------- 富途連線


class FutuBroker:
    """只連富途模擬環境（TrdEnv.SIMULATE）。呢個 class 冇任何真錢落單嘅路徑。"""

    def __init__(self, cfg):
        from futu import OpenSecTradeContext, SecurityFirm, TrdEnv, TrdMarket, RET_OK  # noqa: F401

        self.ft = __import__("futu")
        self.ENV = TrdEnv.SIMULATE
        self.ctx = OpenSecTradeContext(filter_trdmarket=TrdMarket.US, host=cfg["futu_host"], port=int(cfg["futu_port"]),
                                       security_firm=SecurityFirm.FUTUSECURITIES)
        self.acc_id = int(cfg.get("acc_id") or 0) or self._pick_account()

    def _ok(self, res):
        ret, data = res
        if ret != self.ft.RET_OK:
            raise RuntimeError(str(data))
        return data

    def _pick_account(self):
        df = self._ok(self.ctx.get_acc_list())
        sims = [r for _, r in df.iterrows() if str(r["trd_env"]) == self.ft.TrdEnv.SIMULATE]
        if not sims:
            raise RuntimeError("搵唔到富途美股模擬帳戶，請喺牛牛 app 開通「模擬交易」")
        # 優先揀美股融資模擬帳戶（富途建議用新嘅模擬帳戶），其次股票模擬帳戶
        for kind in ("STOCK_AND_OPTION", "STOCK"):
            for r in sims:
                if str(r.get("sim_acc_type")) == kind:
                    return int(r["acc_id"])
        return int(sims[0]["acc_id"])

    def close(self):
        self.ctx.close()

    def market_state(self):
        try:
            return str(self._ok(self.ctx.get_global_state()).get("market_us"))
        except Exception:
            return None

    def account(self):
        df = self._ok(self.ctx.accinfo_query(trd_env=self.ENV, acc_id=self.acc_id, refresh_cache=True, currency=self.ft.Currency.USD))
        r = df.iloc[0]
        return {"equity": float(r["total_assets"]), "cash": float(r["cash"])}

    def positions(self):
        df = self._ok(self.ctx.position_list_query(trd_env=self.ENV, acc_id=self.acc_id, refresh_cache=True))
        out = []
        for _, r in df.iterrows():
            qty = float(r["qty"])
            if qty <= 0:
                continue
            avg = r.get("average_cost")
            if avg is None or avg == "N/A" or (isinstance(avg, float) and math.isnan(avg)):
                avg = r.get("cost_price")
            pl = r.get("pl_ratio_avg_cost", r.get("pl_ratio"))
            out.append({
                "t": from_code(r["code"]), "code": r["code"], "qty": qty, "can_sell": float(r.get("can_sell_qty", qty)),
                "avg": float(avg), "price": float(r["nominal_price"]), "value": float(r["market_val"]),
                "plpc": float(pl) / 100 if pl not in (None, "N/A") else 0.0,
            })
        return out

    def open_orders(self):
        df = self._ok(self.ctx.order_list_query(trd_env=self.ENV, acc_id=self.acc_id, refresh_cache=True))
        out = []
        for _, r in df.iterrows():
            if str(r["order_status"]) in OPEN_STATUS:
                out.append({"id": str(r["order_id"]), "t": from_code(r["code"]), "code": r["code"], "side": "buy" if str(r["trd_side"]) == "BUY" else "sell",
                            "qty": float(r["qty"]) - float(r.get("dealt_qty", 0) or 0), "price": float(r["price"] or 0), "type": str(r["order_type"]), "at": str(r["create_time"])})
        return out

    def cancel(self, order_id):
        self._ok(self.ctx.modify_order(self.ft.ModifyOrderOp.CANCEL, order_id, 0, 0, trd_env=self.ENV, acc_id=self.acc_id))

    def buy_limit(self, t, qty, price):
        df = self._ok(self.ctx.place_order(price=price, qty=qty, code=to_code(t), trd_side=self.ft.TrdSide.BUY, order_type=self.ft.OrderType.NORMAL,
                                           trd_env=self.ENV, acc_id=self.acc_id, time_in_force=self.ft.TimeInForce.DAY))
        time.sleep(2.2)  # 富途限制：每 30 秒最多 15 張單
        return str(df.iloc[0]["order_id"])

    def sell_market(self, t, qty):
        df = self._ok(self.ctx.place_order(price=0, qty=qty, code=to_code(t), trd_side=self.ft.TrdSide.SELL, order_type=self.ft.OrderType.MARKET,
                                           trd_env=self.ENV, acc_id=self.acc_id, time_in_force=self.ft.TimeInForce.DAY))
        time.sleep(2.2)
        return str(df.iloc[0]["order_id"])


# ---------------------------------------------------------------- 交易紀錄


def load_log(cfg):
    if LOG_PATH.exists():
        return json.loads(LOG_PATH.read_text(encoding="utf-8"))
    # 新電腦：試下由 GitHub 攞返之前嘅紀錄
    try:
        return http_json(f"https://raw.githubusercontent.com/{cfg['github_repo']}/history/trading-log.json")
    except Exception:
        return {"version": 1, "mode": "paper", "broker": "futu", "start": None, "peakEquity": None, "halted": False, "haltReason": None,
                "stops": {}, "stoppedOut": {}, "equity": [], "runs": []}


def upload_log(cfg, text):
    """用 GitHub token 將紀錄寫入 history 分支，網站下次更新就會顯示"""
    token = (cfg.get("github_token") or "").strip()
    if not token:
        return "未設定 GitHub token，紀錄只存喺呢部電腦"
    api = f"https://api.github.com/repos/{cfg['github_repo']}/contents/trading-log.json"
    sha = None
    try:
        sha = http_json(api + "?ref=history", token=token).get("sha")
    except urllib.error.HTTPError as e:
        if e.code != 404:
            raise
    body = {"message": f"模擬交易紀錄 {now_iso()[:10]}", "content": base64.b64encode(text.encode("utf-8")).decode(), "branch": "history"}
    if sha:
        body["sha"] = sha
    http_json(api, method="PUT", body=body, token=token)
    return "已上載紀錄去 GitHub"


# ---------------------------------------------------------------- 主程式


def run(cfg, broker, plan, log, now=None):
    now = now or now_iso()
    enabled = bool(cfg.get("trading_enabled"))
    RISK = plan["risk"]
    rn = {"at": now, "dry": not enabled, "strategy": plan["strategy"]["id"], "broker": "futu", "notes": [], "actions": []}
    log.setdefault("stops", {})
    log.setdefault("stoppedOut", {})
    tickers = plan.get("tickers", {})
    as_of = plan.get("asOf")

    def act(a):
        rn["actions"].append(a)
        print(("✗ " if a.get("status") == "error" else "• ") + f"{a['type']} {a.get('t', '')} {a.get('qty', '')} {a.get('reason', '')} {a.get('error', '')}")

    stale = not as_of or days_between(as_of, now) > 5
    if stale:
        rn["notes"].append(f"交易計劃太舊（最後交易日 {as_of or '未知'}），今次唔開新倉。")

    state = broker.market_state()
    if state is not None and state not in US_OPEN_STATES:
        rn["notes"].append(f"美股而家唔係正常交易時段（富途狀態 {state}），今次只記錄、唔落單。可能係假期。")
        rn["dry"] = True
    live = not rn["dry"]

    acct = broker.account()
    log.setdefault("stops", {})
    # 只管自己買入嘅股票（交易紀錄入面有嘅），其他程式或者手動買嘅一律唔掂
    def own_only(ps, os_):
        mine = set(log["stops"])
        return [p for p in ps if p["t"] in mine], [o for o in os_ if o["t"] in mine], [p["t"] for p in ps if p["t"] not in mine]
    positions, orders, others = own_only(broker.positions(), broker.open_orders())
    if others:
        rn["notes"].append(f"帳戶入面有唔係呢個程式買嘅股票（{'、'.join(others[:10])}），唔會理佢哋。建議其他程式用另一個模擬帳戶。")

    # ---- 模擬本金：當自己只有 HK$X（預設 10 萬）；富途模擬帳戶本身有幾多錢都唔理 ----
    cap_hkd = float(cfg.get("capital_hkd") or 100000)
    if not log.get("start"):
        log["start"] = {"date": as_of, "at": now, "capitalHkd": cap_hkd, "capital": r2(cap_hkd / HKD), "equity": r2(cap_hkd / HKD),
                        "acctEquity": acct["equity"], "spy": (tickers.get("SPY") or {}).get("close")}
    offset = log["start"]["capital"] - log["start"].get("acctEquity", acct["equity"])
    equity = acct["equity"] + offset
    invested = sum(abs(p["value"]) for p in positions)
    cash = min(acct["cash"], equity - invested)
    prev = [e for e in log.get("equity", []) if e["d"] != now[:10]]
    last_equity = prev[-1]["equity"] if prev else equity

    # ---- 對返紀錄：成交咗嘅、冇成交過期嘅 ----
    held = {p["t"] for p in positions}
    pending = {o["t"] for o in orders if o["side"] == "buy"}
    for t in held:
        if t in log["stops"]:
            log["stops"][t]["filled"] = True
    for t, m in list(log["stops"].items()):
        if t in held or t in pending:
            continue
        if not m.get("filled"):
            rn["notes"].append(f"{t} 限價買單冇成交（高開超過 2%，唔追），已過期。")
        del log["stops"][t]
    for t, so in list(log["stoppedOut"].items()):
        if not as_of or days_between(so["d"], as_of) > 7:
            del log["stoppedOut"][t]

    log["peakEquity"] = max(log.get("peakEquity") or 0, equity)
    log["equity"] = (prev + [{"d": now[:10], "equity": r2(equity), "spy": (tickers.get("SPY") or {}).get("close")}])[-750:]

    if cfg.get("resume") and log.get("halted"):
        log["halted"], log["haltReason"], log["peakEquity"] = False, None, equity
        rn["notes"].append("已手動重新啟動，最高位由今日資金重新計。")

    def sell(p, qty, reason, typ="sell"):
        if not live:
            act({"type": typ, "t": p["t"], "qty": qty, "price": p["price"], "reason": reason, "status": "dry"})
            return True
        try:
            for o in [o for o in orders if o["t"] == p["t"] and o["side"] == "sell"]:
                broker.cancel(o["id"])
            oid = broker.sell_market(p["t"], qty)
            act({"type": typ, "t": p["t"], "qty": qty, "price": p["price"], "reason": reason, "status": "submitted", "orderId": oid})
            return True
        except Exception as e:  # noqa: BLE001
            act({"type": typ, "t": p["t"], "qty": qty, "reason": reason, "status": "error", "error": str(e)})
            return False

    # ---- 緊急停止 ----
    dd = equity / log["peakEquity"] - 1
    if not log.get("halted") and dd <= RISK["killDrawdownPct"]:
        reason = f"組合由最高位回落 {abs(dd) * 100:.1f}%，觸發緊急停止"
        ok = all(sell(p, int(p["can_sell"]), reason, "liquidate") for p in positions if p["can_sell"] >= 1)
        if live and ok:
            log["halted"], log["haltReason"], log["stops"] = True, reason, {}

    market = plan.get("market", {})
    if log.get("halted"):
        rn["notes"].append(f"已停止：{log['haltReason']}。要重開請喺 config.json 加 \"resume\": true 行一次，之後再刪走。")
    else:
        # ---- 1. 賣出 ----
        sold = set()
        for p in positions:
            t = p["t"]
            info = tickers.get(t)
            meta = log["stops"].get(t, {})
            stop = meta.get("stop") or r2(p["avg"] * (1 - RISK["fallbackStopPct"]))
            qty = int(p["can_sell"])
            if qty < 1:
                continue
            close = info["close"] if info else None
            why = None
            if (close is not None and close <= stop) or (p["price"] and p["price"] <= stop):
                why = f"跌穿止蝕位 {stop}（收市 {close}，而家 {p['price']}）"
            elif info and info.get("exit"):
                why = info["exit"]
            elif market.get("reduce") and p["plpc"] <= 0:
                why = "大市唔健康，減持未有利潤嘅股票"
            elif info is None:
                rn["notes"].append(f"{t} 唔喺交易計劃入面，今次只檢查止蝕。")
            if why:
                if sell(p, qty, why):
                    sold.add(t)
                    if live:
                        if why.startswith("跌穿止蝕位"):
                            log["stoppedOut"][t] = {"d": as_of, "stop": stop, "zoneLo": meta.get("zoneLo"), "zoneHi": meta.get("zoneHi")}
                        log["stops"].pop(t, None)
                continue
            # 賣一半：升到 3R、或者 10 日急升 25% 以上
            if meta.get("partial") or info is None:
                continue
            price = close
            entry = meta.get("entry") or p["avg"]
            R = meta.get("r") or entry * 0.05
            half = qty // 2
            part = None
            if price >= entry + 3 * R:
                part = (f"升到 3R（{(price / entry - 1) * 100:.1f}%），先賣一半，止蝕升到成本", entry)
            elif (info.get("r10") or 0) >= 0.25:
                part = (f"10 日急升 {info['r10'] * 100:.1f}%（拋物線），分段套現一半", max(stop, entry))
            if part and half >= 1 and sell(p, half, part[0], "partial") and live:
                log["stops"][t] = {**meta, "stop": r2(part[1]), "partial": True, "filled": True}

        # ---- 2. 買入 ----
        kept = [p for p in positions if p["t"] not in sold]
        pend_buys = [o for o in orders if o["side"] == "buy"]
        slots = min(RISK["maxPositions"] - len(kept) - len(pend_buys), RISK["maxNewPerDay"] - len(pend_buys))
        day_change = equity / last_equity - 1 if last_equity else 0
        if day_change <= RISK["dailyLossStopPct"]:
            rn["notes"].append(f"組合比上次跌 {abs(day_change) * 100:.1f}%，超過 3%，暫停買入。")
        elif not market.get("ok", True):
            rn["notes"].append(market.get("reason") or "大市唔適合開新倉")
        elif stale:
            pass
        elif slots <= 0:
            rn["notes"].append("持股數目或者今日新倉已到上限。")
        else:
            sector_val = {}
            for p in kept:
                sec = (tickers.get(p["t"]) or {}).get("sector") or "其他"
                sector_val[sec] = sector_val.get(sec, 0) + abs(p["value"])
            pend_val = 0
            for o in pend_buys:
                v = o["qty"] * o["price"]
                pend_val += v
                sec = (tickers.get(o["t"]) or {}).get("sector") or "其他"
                sector_val[sec] = sector_val.get(sec, 0) + v
            available = cash - RISK["minCashPct"] * equity - pend_val
            cands = [c for c in plan.get("candidates", []) if c["t"] not in held and c["t"] not in pending]
            rn["candidates"] = [{"t": c["t"], "reason": c["reason"]} for c in cands[:10]]
            if not cands:
                rn["notes"].append("今日冇股票符合買入條件。")
            for c in cands:
                if slots <= 0:
                    break
                price, stop = float(c["limit"]), float(c["stop"])
                risk_pct = 1 - stop / price
                size = min(RISK["maxPositionPct"] * equity, RISK["riskPerTradePct"] * equity / risk_pct, available)
                sec = c.get("sector") or "其他"
                room = RISK["maxSectorPct"] * equity - sector_val.get(sec, 0)
                size = min(size, room)
                qty = int(size // price)
                if qty < 1:
                    rn["notes"].append(f"{c['t']}：" + (f"{sec} 行業已到 30% 上限" if room < price else "可用資金唔夠買一股（要保留 20% 現金、每隻最多 10%）"))
                    continue
                reason = f"{c['reason']}；限價 {price}（防追高）"
                a = {"type": "buy", "t": c["t"], "qty": qty, "price": price, "stop": stop, "reason": reason}
                if not live:
                    act({**a, "status": "dry"})
                else:
                    try:
                        oid = broker.buy_limit(c["t"], qty, price)
                        act({**a, "status": "submitted", "orderId": oid})
                        log["stops"][c["t"]] = {"stop": stop, "entry": price, "r": r2(price - stop), "zoneLo": c.get("zoneLo"), "zoneHi": c.get("zoneHi"),
                                                "partial": False, "filled": False, "at": as_of}
                        log["stoppedOut"].pop(c["t"], None)
                    except Exception as e:  # noqa: BLE001
                        act({**a, "status": "error", "error": str(e)})
                        continue
                available -= qty * price
                sector_val[sec] = sector_val.get(sec, 0) + qty * price
                slots -= 1

    # ---- 寫紀錄 ----
    if live and any(a["status"] == "submitted" for a in rn["actions"]):
        time.sleep(2)
        positions, orders, _ = own_only(broker.positions(), broker.open_orders())
    log.update({
        "updated": now, "asOf": as_of, "broker": "futu", "enabled": enabled,
        "strategy": plan["strategy"], "risk": RISK,
        "account": {"equity": r2(equity), "cash": r2(cash), "lastEquity": r2(last_equity), "drawdown": dd,
                    "equityHkd": round(equity * HKD), "cashHkd": round(cash * HKD), "capitalHkd": log["start"].get("capitalHkd")},
        "positions": [{"t": p["t"], "qty": p["qty"], "avg": p["avg"], "price": p["price"], "value": p["value"], "plpc": p["plpc"],
                       "stop": (log["stops"].get(p["t"]) or {}).get("stop") or r2(p["avg"] * (1 - RISK["fallbackStopPct"])), "score": None,
                       "sector": (tickers.get(p["t"]) or {}).get("sector")} for p in positions],
        "pending": [{"t": o["t"], "side": o["side"], "qty": o["qty"], "type": o["type"], "at": o["at"]} for o in orders],
    })
    log["runs"] = ([rn] + log.get("runs", []))[:120]
    return log, rn


def main():
    cfg = load_config()
    print(f"讀取交易計劃：{cfg['plan_url']}")
    plan = http_json(cfg["plan_url"])
    log = load_log(cfg)
    broker = FutuBroker(cfg)
    try:
        print(f"富途模擬帳戶：{broker.acc_id}（只限模擬環境；想同其他程式分開，用 list-accounts.bat 揀另一個 acc_id）")
        log, rn = run(cfg, broker, plan, log)
    finally:
        broker.close()
    text = json.dumps(log, ensure_ascii=False, indent=1)
    LOG_PATH.write_text(text, encoding="utf-8")
    try:
        print(upload_log(cfg, text))
    except Exception as e:  # noqa: BLE001
        print(f"上載紀錄失敗：{e}")
    mode = "試行（冇落單）" if rn["dry"] else "模擬盤落單"
    print(f"完成：{mode}｜資金約 HK${log['account']['equityHkd']:,}｜動作 {len(rn['actions'])} 個")
    for n in rn["notes"]:
        print(" -", n)
    return 1 if any(a["status"] == "error" for a in rn["actions"]) else 0


if __name__ == "__main__":
    sys.exit(main())
