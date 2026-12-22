"""列出富途帳戶，搵美股模擬帳戶嘅 acc_id（要開住 OpenD 同登入咗）"""
import json
from pathlib import Path

from futu import OpenSecTradeContext, SecurityFirm, TrdEnv, TrdMarket, RET_OK

cfg = {"futu_host": "127.0.0.1", "futu_port": 11111}
p = Path(__file__).resolve().parent / "config.json"
if p.exists():
    cfg.update(json.loads(p.read_text(encoding="utf-8")))

ctx = OpenSecTradeContext(filter_trdmarket=TrdMarket.US, host=cfg["futu_host"], port=int(cfg["futu_port"]), security_firm=SecurityFirm.FUTUSECURITIES)
try:
    ret, df = ctx.get_acc_list()
    if ret != RET_OK:
        raise SystemExit(f"讀取失敗：{df}")
    sims = df[df["trd_env"] == TrdEnv.SIMULATE]
    print("美股模擬帳戶：")
    for _, r in sims.iterrows():
        print(f"  acc_id = {r['acc_id']}    類型 = {r.get('sim_acc_type')}")
    print()
    print(f"而家 config.json 用緊：{cfg.get('acc_id') or '0（自動揀，優先 STOCK_AND_OPTION）'}")
    print("想指定，就將上面其中一個 acc_id 填入 config.json 嘅 \"acc_id\"；另一個留俾其他程式用。")
finally:
    ctx.close()
