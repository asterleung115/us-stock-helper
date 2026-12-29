"""下載標普 500 成份股加 SPY 嘅歷史股價，俾 signal_history.mjs 計過往買入訊號。

    python scripts/research/download_history.py 出力檔案.json [年期，預設 5y]
"""
import json
import sys
from pathlib import Path

import yfinance as yf

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from update_screener import BENCH, sp500  # noqa: E402

out_path, period = Path(sys.argv[1]), sys.argv[2] if len(sys.argv) > 2 else "5y"
syms, name = sp500()
df = yf.download(syms + [BENCH], period=period, interval="1d", auto_adjust=True, group_by="ticker", threads=True, progress=False)
out = {}
for s in syms + [BENCH]:
    try:
        d = df[s].dropna(subset=["Open", "High", "Low", "Close"])
    except KeyError:
        continue
    if len(d) < 300:
        continue
    out[s] = {
        "d": [x.strftime("%Y-%m-%d") for x in d.index],
        **{k: [round(float(x), 4) for x in d[c]] for k, c in (("o", "Open"), ("h", "High"), ("l", "Low"), ("c", "Close"))},
        "v": [int(x) if x == x else 0 for x in d["Volume"]],
    }
out_path.write_text(json.dumps(out, separators=(",", ":")))
print(f"{name}：要 {len(syms)} 隻，成功 {len(out)} 隻（包括 {BENCH}）")
