---
"@molpha/mcp": minor
---

Prediction markets settled by Molpha: `list_market_templates`, `list_markets`, `describe_market` and `quote_market_trade` on every server; `create_market`, `trade_market`, `resolve_market` and `redeem_market` where the server signs; `prepare_create_market`, `prepare_trade_market`, `prepare_resolve_market`, `prepare_redeem_market` and `send_market_transaction` on the hosted server. Markets are built only from templates whose source fixes the data point in time (a Hyperliquid candle by its start), and the write tools refuse a market whose stored source does not re-derive from one (`unpinned_market`). Devnet only by default; new caps `MOLPHA_MARKET_MAX_TRADE_USDC`, `MOLPHA_MARKET_MAX_LIQUIDITY_USDC`, `MOLPHA_MARKET_MAX_CREATES_PER_DAY`.
