---
name: bonago-trading
description: Use BONAGO to discover Deriv symbols, scan public market candles, and explain trading risk. Trigger for Bitcoin, Forex, Gold, Deriv market scans, or requests for BONAGO-specific analysis.
---

# BONAGO AI Trading

Use the BONAGO MCP tools for current public market data rather than guessing prices or symbols.

## Workflow

1. For an unfamiliar market, call `bonago_list_markets` and search by display name or symbol.
2. Call `bonago_scan_market` with the exact symbol and requested timeframe (1, 5, 15, or 60 minutes). Default to 5 minutes and 60 candles if the user does not specify.
3. Report the returned signal (BUY, SELL, or HOLD), trend, confidence estimate, analysis, risk flags, and entry/stop/targets only when returned by the tool.
4. If the user asks a general question about trading education or BONAGO, call `bonago_ask` where helpful.

## Safety

- BONAGO is analysis-only and demo-only. No MCP tool places, changes, or closes orders.
- Never claim that a trade was executed or that BONAGO has accessed private account balances or positions.
- Never guarantee profit. Confidence is not a win probability.
- Clearly state that the analysis is informational and no order was placed.
- If the tool returns HOLD or significant risk flags, explain why waiting may be preferable.
- Do not invent a market symbol, current price, or tool result.
