---
"@molpha/mcp": minor
---

Pin `@molpha/sdk` to the stable `0.3.0` release. Its baked defaults are the public devnet's main release:
gateway `https://gateway.molpha.io/`, program `MoLFzbM2hpKDGRmsbvB4vLdrNLHyZU8TkXQ1izbbtmB`, EVM verifier
`0xae75409cb23EB85023d23A7AE37B322e53B9d485` and Starknet Sepolia verifier
`0x0134f5bf69aac953b62b3589f87f771c723f310c3c367af7cf1c86b048b764b4`. With `GATEWAY_ENDPOINTS` unset the
server now talks to `gateway.molpha.io` instead of the dev gateway; the fallback URL, the setup hints and
the docs say so too.
