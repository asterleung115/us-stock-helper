// 風險上限：唔理用邊個策略、邊間券商都一樣（富途版 trader/futu_trade.py 會由交易計劃讀返呢啲數字）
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
