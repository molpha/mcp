---
"@molpha/mcp": minor
---

x402 rounds can buy a value the gateway already signed. `execute_x402_round`, the hosted `prepare_x402_round` and `execute_data_round` with `payment: "x402"` take `maxAgeMs`, sent to the gateway as `max_age_ms`. When the gateway quotes one of its kept rounds (signed-value reuse, molpha/gateway#124), the server rebuilds the round ID from its own source, quorum and registry version and the quoted timestamp, rebuilds the `MOLPHA_X402_REUSE_V1` memo, checks the round's age against its own clock, holds payTo, asset, network and fee payer to a new round's rules, and keeps the price within the per-round and daily caps, before it signs anything. The paid answer must be that round. It comes back with `fresh: false`, `ageMs` and `reuse`. A kept-round quote to a request without `maxAgeMs` is refused. Without `maxAgeMs` nothing changes.
