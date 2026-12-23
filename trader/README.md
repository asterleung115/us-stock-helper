# 富途牛牛模擬盤自動交易：安裝教學（Windows）

> **暫時冇用緊。** 而家預設用 Alpaca 模擬盤喺 GitHub 自動行，唔使開電腦，亦唔使做下面嘅步驟。呢個資料夾留做後備。

呢個資料夾嘅程式喺你部電腦行，用 **富途模擬帳戶（假錢）** 照 J Law 策略自動買賣美股。全程只用模擬環境，唔會用到真錢。

> 只供學習用途，唔係投資建議。

## 點運作

1. 每朝（香港時間大約 7 點）GitHub 用最新收市數據計好「交易計劃」：今晚可以買邊隻、限價幾多、止蝕放邊，同埋持有嘅股票要唔要賣。計劃會發佈喺網站 `data/trade-plan.json`。
2. 每星期一至五 **晚上 11 點**（美股已經開市），你部電腦會自動行 `futu_trade.py`：
   - 先檢查持倉：跌穿止蝕位、規則要賣、大市唔健康，就用市價賣出；升到 3R 或者 10 日急升 25% 就先賣一半
   - 再照計劃落**限價買單**（當日有效；開市高開超過 2% 就唔會成交，唔追）
   - 風險上限：每隻最多 10%、最多 8 隻、同一行業最多 30%、保留 20% 現金、每日最多買 2 隻；由最高位回落 15% 全部賣出並停止
3. 每個決定連理由寫入 `trading-log.json`。有設定 GitHub token 嘅話會上載，第二朝 app 嘅「自動交易」頁就會顯示。

**富途模擬盤嘅限制：** 只支援限價單同市價單、只支援當日有效，冇止蝕單。所以止蝕係程式每晚 11 點檢查，跌穿先賣。如果隔夜大跌，可能會蝕多過止蝕位。

## 一次過設定

### 1. 開通富途美股模擬交易
喺牛牛 app 搵「模擬交易」，開通美股模擬帳戶。

### 2. 安裝富途 OpenD
- 去 [富途 OpenAPI 下載頁](https://www.futunn.com/download/OpenAPI) 下載 **OpenD（Windows 版）**，安裝後用你嘅牛牛號同密碼登入（第一次可能要短訊驗證）。
- 保持 OpenD 開住同登入咗。預設連接埠係 `11111`，唔使改。
- 建議喺 OpenD 設定入面揀「開機自動啟動」。

### 3. 安裝 Python
- 去 [python.org](https://www.python.org/downloads/) 下載最新 Python 3，安裝時剔「**Add python.exe to PATH**」。

### 4. 下載程式
- 喺 GitHub 打開 [us-stock-helper](https://github.com/asterleung115/us-stock-helper)，撳綠色「Code」→「Download ZIP」，解壓縮。
- 打開入面嘅 `trader` 資料夾，雙擊 **`install.bat`**。佢會安裝富途套件，同建立 `config.json`。

### 4b. 同其他程式分開帳戶（如果有其他 AI／程式都用緊 OpenD）
- 一個 OpenD 可以俾幾個程式同時連，但**唔好兩個程式用同一個模擬帳戶落單**。
- 雙擊 **`list-accounts.bat`**，會列出你嘅美股模擬帳戶 `acc_id`（通常有兩個）。
- 揀其中一個，用記事本打開 `config.json`，填入 `"acc_id": 呢個號碼`；另一個留俾其他程式用。
- 程式亦只會管自己買入嘅股票（交易紀錄入面有嘅），帳戶入面其他股票一律唔掂。

### 5. 試行一次
- 確認 OpenD 開住，雙擊 **`run-futu.bat`**。
- 預設 `trading_enabled` 係 `false`，所以只會「試行」：顯示想點買賣，但唔會落單。
- 美股未開市嘅時候行，佢都只會記錄，唔會落單。

### 6. 設定每晚自動行
- 雙擊 **`schedule-task.bat`**，會喺 Windows「工作排程器」加一個 `US-Stock-Paper-Trader`：星期一至五晚上 11:00。
- 晚上 11 點電腦要開住、唔可以瞓覺（設定 → 系統 → 電源 → 睡眠揀「永不」），OpenD 亦要登入咗。
- 每次結果會寫入同一個資料夾嘅 `run.log`。

### 7.（可選）喺 app 睇結果
想 app「自動交易」頁顯示結果，要俾程式一個只可以改呢個 repo 嘅 GitHub token：
1. GitHub 右上角頭像 → Settings → Developer settings → Personal access tokens → **Fine-grained tokens** → Generate new token
2. Repository access 揀 **Only select repositories** → `us-stock-helper`
3. Permissions → Repository permissions → **Contents：Read and write**
4. 複製 token，用記事本打開 `config.json`，貼入 `"github_token": "..."`

**唔好將 token 貼喺任何對話、網頁或者程式碼入面。** 只放喺你部電腦嘅 `config.json`。

### 8. 正式喺模擬盤落單
試行幾日，睇 `run.log` 或者 app 覺得 OK，就將 `config.json` 入面 `"trading_enabled": false` 改做 `true`。

## config.json 設定

| 設定 | 預設 | 意思 |
|---|---|---|
| `trading_enabled` | `false` | `true` 先會喺模擬盤落單 |
| `capital_hkd` | `100000` | 模擬本金（港元）。第一次行之後再改唔會生效 |
| `futu_host` / `futu_port` | `127.0.0.1` / `11111` | OpenD 位置 |
| `github_token` | 空 | 上載紀錄去 GitHub 用 |
| `acc_id` | `0` | 0 = 自動揀美股模擬帳戶（優先 STOCK_AND_OPTION）；用 `list-accounts.bat` 睇有邊幾個 |
| `resume` | （冇） | 觸發緊急停止之後，加 `"resume": true` 行一次就會重開，之後記得刪走 |

## 緊急停止
- 將 `trading_enabled` 改返 `false`，或者
- 喺「工作排程器」停用／刪除 `US-Stock-Paper-Trader`

## 常見問題
- **`run.log` 話連唔到 OpenD**：OpenD 冇開或者登出咗，重新登入就得。
- **搵唔到模擬帳戶**：去牛牛 app 開通美股模擬交易。
- **想由頭開始**：牛牛 app 可以用「重置卡」重置模擬帳戶；交易紀錄要同時清走（本機 `trading-log.json` 同 GitHub history 分支嗰份），可以搵 Claude 幫手。
