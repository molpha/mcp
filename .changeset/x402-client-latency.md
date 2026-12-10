---
"@molpha/mcp": patch
---

Paid x402 rounds start faster. The registry and ProtocolConfig reads are reused for 30 seconds, and a gateway's 402 quote for the same request for 5 minutes, so a repeat round goes straight to the paid request. The blockhash is read alongside the quote instead of after it. A reused value that turns out stale is caught before signing and the round is redone once on fresh reads. Any failed paid request drops the reused values, so the next round quotes afresh and can reach another configured gateway. A quote-only `execute_x402_round` call still asks the gateway every time.
