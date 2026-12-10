---
"@molpha/mcp": patch
---

Paid x402 rounds start faster. The registry and ProtocolConfig reads are reused for 30 seconds, and a gateway's 402 quote for the same request for 5 minutes, so a repeat round goes straight to the paid request. The blockhash is read alongside the quote instead of after it. A reused value that turns out stale is caught before signing and the round is redone once on fresh reads. A paid request the gateway refuses (400 or 402, both before settlement) drops the reused values. A quote-only `execute_x402_round` call still asks the gateway every time.
