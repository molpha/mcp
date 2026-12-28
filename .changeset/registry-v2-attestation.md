---
"@molpha/mcp": minor
---

Move to the new attestation format and the new Solana account layouts. This version works only with a gateway and program that use them; attestations saved from an earlier version are refused.

- `attestation.signature.signersBitmap` is 8 bytes instead of 32, and `providerKeyId` is new: the provider key that co-signed the round, `0` for none. A provider key counts toward `signaturesRequired` like one node.
- The EVM arguments carry `nodeBitmap` (`uint64`) and `providerKeyId` (`uint32`) in place of `signersBitmap`; the Starknet arguments carry `node_bitmap` (`u64`) and `provider_key_id` (`u32`) in place of `signers_bitmap`.
- `describe_feed` and `get_latest_value` show `providerKeyId`, and `signersBitmap` as 8 bytes.
- The round tools default to a quorum of 3 instead of 1. The registry refuses anything lower, so the old default always failed.
- `get_capabilities` reports `minSignatures`, the lowest quorum the current registry version accepts. An x402 round is checked against it, and against the number of live nodes, before anything is paid.
