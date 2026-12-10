---
"@molpha/mcp": minor
---

Verifier arguments now default `maxAge` to 3600 seconds instead of 0.

`execute_subscription_round`, `execute_x402_round`, `execute_data_round` and `build_verifier_calldata` (stdio and hosted) return EVM and Starknet `verify()` arguments. When the caller passed no `maxAge`, those arguments carried `maxAge = 0`, which turns the verifier's freshness check off: forwarded as-is, the calldata accepted a correctly signed attestation of any age. They now carry 3600 (one hour), so an older attestation fails with `STALE`.

- Pass `maxAge` to set your own window. An explicit `0` still disables the check, and `build_verifier_calldata` says so in its `note`.
- When `maxAge` was not given, `build_verifier_calldata`'s `note` names the default it applied.
- Callers that relied on the old behavior for old attestations must now pass `maxAge: 0` explicitly.
