# @molpha/mcp

## 0.4.0

### Minor Changes

- [#53](https://github.com/molpha/mcp/pull/53) [`4295487`](https://github.com/molpha/mcp/commit/429548789d1d40e4b6ff62d202d60cf38f398d2f) Thanks [@vito-kovalione](https://github.com/vito-kovalione)! - Molpha Data tools cover the whole catalog: 54 templates (was 21), each with its own tool. New: Ekubo price, pool spot against its TWAP, LST market deviation, stablecoin depeg, feed staleness, token control flags; Aave v4 Hub, Spoke and health, Compound v3, Euler v2, Fluid, Kamino, marginfi and Vesu lending; GMX v2 and Hyperliquid perps; the Sky savings rate; reference rates, FOMC target, central bank FX, Treasury yields, average rate and debt; BLS, BEA and EIA series, LEI status and drand randomness. The existing 21 templates are refreshed to the catalog's current version. A server now lists about 33 more tools; `read_data` still reads any template by id.

- [#55](https://github.com/molpha/mcp/pull/55) [`8ea8e70`](https://github.com/molpha/mcp/commit/8ea8e70890c5371512e12c97e4d50e79f5fd4f53) Thanks [@vito-kovalione](https://github.com/vito-kovalione)! - x402 rounds can buy a value the gateway already signed. `execute_x402_round`, the hosted `prepare_x402_round` and `execute_data_round` with `payment: "x402"` take `maxAgeMs`, sent to the gateway as `max_age_ms`. When the gateway quotes one of its kept rounds (signed-value reuse, molpha/gateway#124), the server rebuilds the round ID from its own source, quorum and registry version and the quoted timestamp, rebuilds the `MOLPHA_X402_REUSE_V1` memo, checks the round's age against its own clock, holds payTo, asset, network and fee payer to a new round's rules, and keeps the price within the per-round and daily caps, before it signs anything. The paid answer must be that round. It comes back with `fresh: false`, `ageMs` and `reuse`. A kept-round quote to a request without `maxAgeMs` is refused. Without `maxAgeMs` nothing changes.

### Patch Changes

- [#52](https://github.com/molpha/mcp/pull/52) [`1c54011`](https://github.com/molpha/mcp/commit/1c54011aaa023b3b37914f5e67139d118241b0b9) Thanks [@vito-kovalione](https://github.com/vito-kovalione)! - Paid x402 rounds start faster. The registry and ProtocolConfig reads are reused for 30 seconds, and a gateway's 402 quote for the same request for 5 minutes, so a repeat round goes straight to the paid request. The blockhash is read alongside the quote instead of after it. A reused value that turns out stale is caught before signing and the round is redone once on fresh reads. Any failed paid request drops the reused values, so the next round quotes afresh and can reach another configured gateway. A quote-only `execute_x402_round` call still asks the gateway every time.

## 0.3.0

### Minor Changes

- [#45](https://github.com/molpha/mcp/pull/45) [`854d9fd`](https://github.com/molpha/mcp/commit/854d9fd82ab77a2751c51636783e9d0494a6922f) Thanks [@vito-kovalione](https://github.com/vito-kovalione)! - Verifier arguments now default `maxAge` to 3600 seconds instead of 0.

  `execute_subscription_round`, `execute_x402_round`, `execute_data_round` and `build_verifier_calldata` (stdio and hosted) return EVM and Starknet `verify()` arguments. When the caller passed no `maxAge`, those arguments carried `maxAge = 0`, which turns the verifier's freshness check off: forwarded as-is, the calldata accepted a correctly signed attestation of any age. They now carry 3600 (one hour), so an older attestation fails with `STALE`.

  - Pass `maxAge` to set your own window. An explicit `0` still disables the check, and `build_verifier_calldata` says so in its `note`.
  - When `maxAge` was not given, `build_verifier_calldata`'s `note` names the default it applied.
  - Callers that relied on the old behavior for old attestations must now pass `maxAge: 0` explicitly.

### Patch Changes

- [#47](https://github.com/molpha/mcp/pull/47) [`9aa2ea5`](https://github.com/molpha/mcp/commit/9aa2ea5b44d45a52f20921c43c26c5d17e48d00e) Thanks [@vito-kovalione](https://github.com/vito-kovalione)! - Hosted mode: `analyze_source` no longer fails output validation. The hosted wrapper added `warnings: string[]` to every tool's output schema, which replaced `analyze_source`'s own `warnings: {code, path, meaning}[]`, so any source with analysis warnings (every policy source) came back as an error. The tool keeps its own `warnings`; for a tool that already has that field, the hosted notes go under `hostedWarnings`.

## 0.2.0

### Minor Changes

- [#25](https://github.com/molpha/mcp/pull/25) [`778f50f`](https://github.com/molpha/mcp/commit/778f50fd375201f5adf7af1cec545bb1b29adcf8) Thanks [@vito-kovalione](https://github.com/vito-kovalione)! - One install path for agents: explore with no wallet, build with dry-run on, spend as a deliberate step. Ships with a Claude Code plugin that bundles the server and a Molpha skill.

  **Breaking**

  - The package has a single bin, `molpha-mcp`, so `npx -y @molpha/mcp` resolves. `molpha-doctor` and `molpha-provision` are gone: use `molpha-mcp doctor` and `molpha-mcp provision <subscribe|extend>`. An unknown command exits with an error instead of starting a server that waits on stdin.
  - `MOLPHA_DRY_RUN=true` is now a lock. A write call (`execute_subscription_round`, `execute_x402_round`, `submit_attestation`) that passes `dryRun: false` is refused with `dry_run_locked`; going live means changing the server's config. Unset still means live. The value fails safe: only `0`, `false`, `no` or `off` turn the lock off, and any other non-empty value (a typo, `True`, `yes`) locks to dry-run instead of silently going live.
  - A local server with no signer configured now starts **read-only**: it offers only the ten read tools instead of thirteen tools that fail on first use. Pass `--read-only`, or set `SIGNER_BACKEND=none`, to force it when a signer is configured. An explicit signer backend with missing credentials is still an error, never a downgrade. An unknown `SIGNER_BACKEND` is now rejected instead of falling back to the local keypair.
  - The Privy and Turnkey SDKs are `optionalDependencies`, not optional peers, so `npx` installs them.

  **Added**

  - `get_capabilities` reports `runLevel` (`read-only`, `dry-run` or `live`) and `runLevelReason`. `payment.signing` can be `none`, and `payment.subscription` / `payment.x402` are absent on a read-only server.
  - The server sends MCP `instructions` on `initialize` (local, read-only and hosted variants): spend safety, verification, and the run level.
  - Provider discovery and source payment: `list_providers`, `get_provider`, `quote_source_payment`, and `sourcePayment` on `execute_subscription_round`.
  - `molpha-mcp doctor` prints `npx` configs for Claude Code, Cursor, VS Code and Codex, never prints a secret, always sets `MOLPHA_DRY_RUN`, and points at your env file instead of copying its values.
  - A Claude Code plugin (`/plugin marketplace add molpha/mcp`, `/plugin install molpha@molpha`) and a Molpha skill with references for the MCP tools, `apiConfig`, and Solana, EVM and Starknet consumers.
  - Install snippets in the README, the integration guide and `examples/` are generated from one source and checked in CI. The Claude Desktop bundle (`manifest.json`) and `server.json` default to dry-run, with the signer optional.
  - CI smoke-tests the packed tarball with `npx`, and releases build the Desktop bundle from an allowlist and attach it to the GitHub release.

  **Fixed**

  - `dist/` is cleaned before each build, so stale compiled files no longer ship in the package.

- [#27](https://github.com/molpha/mcp/pull/27) [`3716fd9`](https://github.com/molpha/mcp/commit/3716fd9f2ed2d56725089208c1cd7914596a20c3) Thanks [@vito-kovalione](https://github.com/vito-kovalione)! - The round tools return the signed result as an `attestation`, the name and shape the gateway, the SDK and the verifiers use. The `dataUpdate` name is gone from the tool surface.

  **Breaking**

  - `execute_subscription_round` and `execute_x402_round` return `attestation: { payload, signature }` in place of the top-level `dataUpdate` and `signature`. This is the gateway's round body: `payload` is `{ value, sourceId, registryVersion, signaturesRequired, timestamp }` and `signature` is `{ signature, commitment, signersBitmap }`.
  - `attestation.payload.value` is the 32-byte packed value the signature covers (was `dataUpdate.valuePacked`). The decimal rendering is the top-level `value` only (was also `dataUpdate.value`).
  - `build_verifier_calldata` takes `attestation` in place of `dataUpdate` and `signature`.
  - `submit_attestation` and `prepare_submit_attestation` accept `{ attestation: { payload, signature } }` (a round's output, unmodified) or the flat shape. The `{ dataUpdate, signature }` shape is refused.

- [#20](https://github.com/molpha/mcp/pull/20) [`cf01049`](https://github.com/molpha/mcp/commit/cf010492b73fb86cde9218671fb71a6d3fb42a55) Thanks [@vito-kovalione](https://github.com/vito-kovalione)! - Add stateless Streamable HTTP mode with `molpha-mcp --http`, per-request Privy/Turnkey signing headers, and unsigned discovery, reads, and x402 quotes. Hosted defaults reject plaintext encryption inputs, retain per-round price limits, disable shared daily budgets, enforce IP rate limits, and sanitize errors and logs. Include a container and deployment runbook; stdio remains the default.

- [#23](https://github.com/molpha/mcp/pull/23) [`18fa5e4`](https://github.com/molpha/mcp/commit/18fa5e49448d4e91ff704db3dc70ae303219954f) Thanks [@vito-kovalione](https://github.com/vito-kovalione)! - Hosted HTTP mode is now keyless. **Breaking for hosted clients:** the per-request `X-Molpha-*` Privy/Turnkey signer headers are removed (requests carrying them are refused with 400), and the hosted server no longer signs anything. Anything that needs a signature is returned for the caller's own wallet to sign:

  - x402: `prepare_x402_round` returns an unsigned USDC transfer and a server-authenticated `challenge`; `execute_x402_round` now takes `{ challenge, signedTransaction }` and accepts only the prepared transaction carrying the payer's valid signature. Requires `MOLPHA_HTTP_CHALLENGE_SECRET` (rotate with `MOLPHA_HTTP_CHALLENGE_SECRET_PREVIOUS`).
  - Subscription rounds: `begin_session` / `complete_session` sign in to the gateway with one Sign-In-With-Solana text message (x402 `sign-in-with-x`), and `execute_subscription_round` takes the resulting `sessionToken`. Needs a gateway with sign-in sessions enabled.
  - Solana submit: `prepare_submit_attestation` and `send_signed_transaction` replace `submit_attestation` over HTTP.
  - `autoSubmit`, `dryRun` and `encryptSecrets` are not offered over HTTP; `MOLPHA_HTTP_ALLOW_ENCRYPT_SECRETS=true` now fails startup.

  Both modes gain `describe_access` (is a wallet a subscription owner or delegate, and under what limits) and an optional `payer` on `get_x402_status`.

  The x402 client follows the gateway's current protocol: the payment memo commits to the deployment, gateway, source, quorum and registry version rather than to a round; requests carry no timestamp (the gateway assigns it, in unix milliseconds); and a 409 resends the same payment once instead of paying again. The payer's signature on a payment is now verified, not merely checked for presence.

  Stdio mode keeps its local keypair, Privy and Turnkey signers and its one-call tools.

- [#33](https://github.com/molpha/mcp/pull/33) [`1fa7cc0`](https://github.com/molpha/mcp/commit/1fa7cc0772339c681bd464d28c3f91fa50828552) Thanks [@vito-kovalione](https://github.com/vito-kovalione)! - Molpha Data tools: `list_data_templates`, `read_data`, `execute_data_round` and one read tool per template of the Molpha Data catalog
  (`get_pool_price`, `get_lst_rate`, `get_aave_health_factor`, `get_token_supply`, ... 21 in all).

  - Molpha Data is the gateway's `/v1/data`. The read tools are read-only on every server: the gateway derives the
    source (re-hashed here) and dry-runs it on the nodes, so they return the source, its `sourceId` and whether it
    would succeed now, never the value. Molpha Data values only come signed.
  - `execute_data_round` (servers with a signer) derives the source at the gateway, re-hashes it, and runs it through
    `execute_subscription_round` (or `execute_x402_round` with `payment: "x402"`), so the dry-run lock and spend caps
    apply unchanged. On the hosted server, a read tool's `source` goes to the session or x402 tools.
  - The tool set is generated from a committed snapshot of the catalog (`src/data-catalog.generated.ts`,
    `npm run sync:data-catalog`, `npm run check:data-catalog`).
  - New settings `MOLPHA_DATA_URL` (default: the first gateway's `/v1/data`) and `MOLPHA_DATA_API_KEY`; new error codes
    `invalid_data_request` and `data_unavailable`.

- [#26](https://github.com/molpha/mcp/pull/26) [`7cf0dd3`](https://github.com/molpha/mcp/commit/7cf0dd32c19f81bdce5fbbe7a5ae43ce2859f61e) Thanks [@vito-kovalione](https://github.com/vito-kovalione)! - Follow the protocol's fixed 100 ms round tick (`ROUND_TICK_MS = 100`, a protocol constant the server hardcodes).

  The gateway stamps each round with its own clock rounded down to the tick. Requests for one feed (the same source, quorum and registry version) inside one tick share a round, a feed runs at most 10 rounds per second, and one wallet gets at most one round per tick for a feed.

  - HTTP 409 means the consumer or payer already has a round for the feed in the current tick (or an x402 payment already reserved a round). `execute_x402_round` and the hosted `execute_subscription_round` repeat the request once, after one full tick plus a small jitter (100 to 120 ms); an x402 round resends the same payment, which a 409 leaves unspent. The stdio `execute_subscription_round` retries inside `@molpha/sdk`, on that package's own schedule.
  - A request still refused with 409 fails with the error code `round_conflict`.
  - HTTP 503 keeps the code `round_timeout`, and its remediation names the usual cause: the gateway's own capacity limit (`gateway at capacity`), which refuses a request before reading it, so nothing is reserved or spent. Otherwise too few nodes accepted or finished the round; a node refuses a gateway only as a safety limit. A paid x402 request is never resent after a 503: once the gateway has asked the nodes to work, its payment is spent even if the round fails, so a retry signs a new payment.

- [#42](https://github.com/molpha/mcp/pull/42) [`ab881ec`](https://github.com/molpha/mcp/commit/ab881ece3dbc46839f21461f6df21bd3496877a9) Thanks [@vito-kovalione](https://github.com/vito-kovalione)! - Pin `@molpha/sdk` to the stable `0.3.0` release. Its baked defaults are the public devnet's main release:
  gateway `https://gateway.molpha.io/`, program `MoLFzbM2hpKDGRmsbvB4vLdrNLHyZU8TkXQ1izbbtmB`, EVM verifier
  `0xae75409cb23EB85023d23A7AE37B322e53B9d485` and Starknet Sepolia verifier
  `0x0134f5bf69aac953b62b3589f87f771c723f310c3c367af7cf1c86b048b764b4`. With `GATEWAY_ENDPOINTS` unset the
  server now talks to `gateway.molpha.io` instead of the dev gateway; the fallback URL, the setup hints and
  the docs say so too.

- [#32](https://github.com/molpha/mcp/pull/32) [`6920d30`](https://github.com/molpha/mcp/commit/6920d307011e008796e6b12a9874822eb8a6c52d) Thanks [@vito-kovalione](https://github.com/vito-kovalione)! - Move to Molpha's source format. `apiConfig` (one HTTP GET, a JSONPath and a `multiply:` transform) is gone from every tool; a feed is now a **source**: a JSON document with 1 to 4 inputs (`http`, `evm`, `starknet`, `svm`), explicit decoders, a JSON-AST transform over exact decimals, assertions, a declared output type and an optional median-tolerance `aggregation`. `sourceId` is the keccak256 of the source's canonical bytes (a JCS subset: sorted keys, no whitespace, every number a string).

  **Breaking**

  - Every tool input and output named `apiConfig` is now `source`: `derive_source_id`, `execute_subscription_round`, `execute_x402_round`, `quote_source_payment`, `describe_feed`, and the hosted `execute_subscription_round` and `prepare_x402_round`. The schema is a plain object; the SDK's `parseSource` validates it, and a rejected source fails with the new `invalid_source` error whose `details.path` names the offending field. Every key of a source must be present and every number must be a string (`"8"`, never `8`).
  - `derive_source_id` returns `canonicalSource` (was `canonicalApiConfig`), `canonicalJson` (the exact preimage), the declared `output` (`type`, `decimals`) and `determinismWarnings`. Every `sourceId` changed: none derived from an `apiConfig` is valid, and the x402 payment memo of any given source changed with it.
  - `aggregation.numeric` is gone. The scale is `output.decimals` of the source, in exact mode as well as tolerance mode. Tolerance mode needs `output.type` `int256` and `signaturesRequired >= 3`.
  - Round responses no longer carry `configHash` or `aggregation`. `value` is rendered from the source's declared output (a scaled decimal, `true`/`false`, text or hex) rather than taken from the gateway.
  - `get_provider` feeds carry `source` instead of `apiConfig`; pass it to `execute_subscription_round` unchanged.
  - `quote_source_payment` returns `sourceId` and `url` (the probed http input's URL) instead of `source` (a URL). A paid (x402) source, a source payment or a provider credential needs a source with exactly one http input; any other source is refused before a request is made.
  - `describe_feed`'s `valueEncoding` now always reports the declared output as attested (`encoding`, `decimals`, `decodedValue`); the `valueTransform` field is gone. Without a `source` there is no `valueEncoding`.
  - The live-drifting URL heuristic of `derive_source_id` checks every http input, in exact mode only. An svm account read in exact mode also draws a warning (the SDK's lint); pinned EVM and Starknet reads draw none.
  - `@molpha/sdk` is pinned to `0.3.0-dev-20261106163242` (registry-held signer keys: `submit_attestation` names no node accounts), a release with the source format (`parseSource`, `jsonPriceSource`, `formatValue`, `verifyPreimage`, `lintSource`, `asParsedSource`, `assertToleranceQuorum`); the 0.2.0 pin does not export them. It is a dev-tag build: a stable MCP release needs a stable SDK release first. The SDK's peer `@anchor-lang/core` is `^1.2.1`, so the server's own range moved with it.
  - Hosted mode: `MOLPHA_HTTP_TEST_API_CONFIG` (the opt-in devnet test) is now `MOLPHA_HTTP_TEST_SOURCE`.

  **Added**

  - `get_latest_value` takes an optional `source` (alongside `sourceId`) and then reports `valueEncoding`, so a stored value can be read by its attested scale. `describe_feed` and `get_latest_value` accept either `sourceId` or `source`.
  - A `keccak256` output's signed value is a hash: rounds return its preimage as `valuePreimage`, and `submit_attestation` / `autoSubmit` hand it to the Solana program as the raw value. Keep it: the gateway keeps no copy.
  - A source the nodes ran and could not evaluate (a 401 from the upstream, a missing field, a false assertion) now returns `source_failed` with the node's stage and reason. It was reported as `round_timeout` with advice about the gateway's capacity limit.
  - Every request carries the optional `sourceId` guard, so the gateway refuses a request whose canonical form differs from the one this server derived (`400`, canonicalization mismatch) before any payment is bound to it.
  - The skill's `references/apiconfig.md` is now `references/source.md`: the format, the determinism rules, and worked examples (a JSON price feed, a tolerance feed, an EVM pinned read, a keccak256 output).

- [#20](https://github.com/molpha/mcp/pull/20) [`cf01049`](https://github.com/molpha/mcp/commit/cf010492b73fb86cde9218671fb71a6d3fb42a55) Thanks [@vito-kovalione](https://github.com/vito-kovalione)! - Move to the current `@molpha/sdk` protocol (`sourceId` replaces `feedId`) and name every tool verb-first, without the `molpha_` prefix.

  **Breaking**

  - Tools renamed: `molpha_get_capabilities` → `get_capabilities`, `molpha_derive_feed` → `derive_source_id`, `molpha_describe_feed` → `describe_feed`, `molpha_get_latest` → `get_latest_value`, `molpha_agent_status` → `get_x402_status`, `molpha_verify` → `build_verifier_calldata`, `molpha_execute` → `submit_attestation`. `build_verifier_calldata` is named for what it does: it builds calldata and verifies nothing, so no tool name promises a verification the server does not perform.
  - `molpha_fetch_verified` is split by payment path into `execute_subscription_round` and `execute_x402_round`; the `payment` argument and its `"auto"` fallback are gone.
  - `feedId` is replaced by `sourceId` in every input and output. `sourceId` depends on `apiConfig` alone, so `derive_source_id` no longer takes `signaturesRequired` and needs no wallet.
  - `describe_feed` and `get_latest_value` take `sourceId` + `signaturesRequired` and an optional `submitter`, because Solana feeds are keyed per submitter.

  **Added**

  - `GATEWAY_AUTHORITIES`: the base58 authority of each gateway endpoint, bound into request signatures. Required for gateways that do not serve `GET /v1/info`.

- [#22](https://github.com/molpha/mcp/pull/22) [`f1fda9a`](https://github.com/molpha/mcp/commit/f1fda9aecfb243c5382876db662d71d3e31ad9f7) Thanks [@vito-kovalione](https://github.com/vito-kovalione)! - Median tolerance mode, and the epoch-settlement Solana program.

  - `apiConfig.aggregation` (`mode: "tolerance"`, `rule: "median"`, `maxDeviationBps`, `maxAgeMs`, `numeric: { type: "int256", decimals }`) is accepted by every tool that takes an `apiConfig`. It is part of the `sourceId` (`derive_source_id` returns it in `canonicalApiConfig` and `canonicalJson`), needs `signaturesRequired >= 3` (checked before any gateway call or payment), and makes the signed value a signed int256 scaled by `10^decimals`. Live-drifting URLs no longer draw a determinism warning in tolerance mode.
  - x402 payments now go to the protocol treasury, the USDC account of the `ProtocolConfig` PDA, instead of the gateway authority; the 402's `payTo` must equal it. The gateway authority must still own an Active `Gateway` account.
  - `get_x402_status` follows the gateway's new `GET /v1/x402/status` (`payTo`, `treasuryAta`, `pendingTickets`): the `gatewayFloat` object is replaced by `gateway`.
  - `describe_feed` no longer reports `subscription.usedRounds`: the program does not count rounds any more, so a subscription is `active` while it has not expired and the gateway enforces the quota.

  - The server follows the SDK's `Attestation` and the gateway's nested `attestation` response; `submit_attestation` and the verifier-arg builders now receive the SDK's `Attestation`.
  - `build_verifier_calldata` and the round tools take `maxAge` for **EVM as well as Starknet** (the SDK builders require it). Omitted or `0` means no freshness check, and the tool says so.

  **Breaking**

  - `get_x402_status` output: `gatewayFloat` is removed in favor of `gateway` (`gateway`, `authority`, `payTo`, `treasuryAta`, `pendingTickets`).
  - `describe_feed` output: `subscription.usedRounds` is removed.
  - Requires an `@molpha/sdk` release that vendors the epoch-settlement IDL and exports the tolerance-mode config.
  - `verifierArgs.evm.args` is now `{ attestation: { payload, signature }, maxAge }` (was a `dataUpdate` / `signature` tuple pair), matching the `verify(Attestation, uint64)` ABI.

- [#20](https://github.com/molpha/mcp/pull/20) [`cf01049`](https://github.com/molpha/mcp/commit/cf010492b73fb86cde9218671fb71a6d3fb42a55) Thanks [@vito-kovalione](https://github.com/vito-kovalione)! - Port `execute_x402_round` and `get_x402_status` to the gateway's x402 protocol, served at `POST /v1/x402/execute` and `GET /v1/x402/status` (the gateway's former `/v1/agent/*` routes, named for the retired escrow flow).

  **Breaking**

  - `execute_x402_round` pays each round with an x402 `exact` Solana payment in the `PAYMENT-SIGNATURE` header: a USDC transfer from the signer to the gateway authority, with the network fee paid by the gateway's facilitator. This replaces the retired escrow flow (escrow funding plus a signed `AgentRequestAuth`). Before signing, the server checks the gateway's 402 requirements against its own reads: `payTo` against the configured or registered gateway authority, `asset` against the `ProtocolConfig` USDC mint, `amount` against the protocol price and the caps, `network` against the `SOLANA_RPC` cluster, and `extra.memo` against the round commitment. Live results include a `paymentReceipt`.
  - `get_x402_status` reads the gateway's USDC float from `GET /v1/x402/status` instead of a per-payer escrow, and adds the signer's USDC balance and the remaining daily budget. `signaturesRequired` is now optional and defaults to the protocol minimum.
  - `MOLPHA_X402_GATEWAY_PDA` is removed.
  - `MOLPHA_X402_MAX_SPEND_PER_DAY_USDC` counts every payment the server signs, whether or not its round completes.

### Patch Changes

- [#39](https://github.com/molpha/mcp/pull/39) [`1bd9a39`](https://github.com/molpha/mcp/commit/1bd9a39b7af639f10f20ee5981121e5ca92be79e) Thanks [@vito-kovalione](https://github.com/vito-kovalione)! - A policy round's `outcome` is read from the signed value (a value among the source's fallback words is the fallback), not passed through from the gateway's unsigned label; the label only supplies the `reason`. `simulate_source` does not take an answer whose `sourceId` is not the sent source's.

- [#20](https://github.com/molpha/mcp/pull/20) [`cf01049`](https://github.com/molpha/mcp/commit/cf010492b73fb86cde9218671fb71a6d3fb42a55) Thanks [@vito-kovalione](https://github.com/vito-kovalione)! - Start hosted HTTP automatically on Vercel, honor `PORT`, allow Vercel deployment hostnames, and document the public Vercel runbook.
