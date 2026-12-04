# MCP workflows

Tool sequences for each level, spend safety, and error recovery. Tools are referred to by name only: read the schema the server advertises for arguments. Run `get_capabilities` first and obey its `runLevel`.

## Which tools exist where

| Server | Tools |
|---|---|
| Read-only (no signer) | `get_capabilities`, `derive_source_id`, `analyze_source`, `simulate_source`, `describe_feed`, `get_latest_value`, `describe_access`, `get_x402_status`, `list_providers`, `get_provider`, `quote_source_payment`, `build_verifier_calldata`, and the market reads `list_market_templates`, `list_markets`, `describe_market`, `quote_market_trade` |
| Local, with a signer | The read tools above, plus `execute_subscription_round`, `execute_x402_round`, `submit_attestation`, and the market writes `create_market`, `trade_market`, `resolve_market`, `redeem_market` |
| Hosted (holds no key) | The read tools, plus the split flows below. The caller's own wallet signs |

On a read-only server, `describe_feed` and `get_latest_value` need an explicit `submitter` because there is no signer to default to.

## Level 0: explore, no wallet

1. `get_capabilities`: program id, registry version, node set, chains, verifier addresses, x402 caps. Read `runLevel`.
2. `list_providers`, then `get_provider` for one provider: its flows, whether a flow is free (the gateway holds the key) or paid per node fetch, and ready-made feeds with a complete, canonical `source` document and its `sourceId`.
3. `derive_source_id` for any `source` the user describes. It validates it (a rejection names the field's path), returns the canonical JSON so the preimage can be audited, the declared output, and warnings about determinism.
4. `describe_feed` or `get_latest_value` with a `submitter` to read a feed. `describe_access` with an `owner` to see whether a wallet has a subscription or is a delegate.
5. `quote_source_payment` to price a paywalled source, and `get_x402_status` to price an x402 round.
6. For a source with a `policy`: `analyze_source` says what it can conclude (its candidates, the reasons it can be INCONCLUSIVE, the fallback words it would sign, warnings), and `simulate_source` evaluates it over inputs you supply on the gateway, for example one venue down (`{"error": "fetch"}`) or a stale price in its body, so the user sees the outcome and the fallback before paying for a round.

Nothing here signs or spends.

## Get a signed value (local server, live or dry-run)

1. `derive_source_id`. Fix any determinism warning before paying for a round (see `references/source.md`).
2. Choose how the round is paid:
   - **Subscription:** `describe_access` with the signer's address shows whether a subscription is active. Use `execute_subscription_round`.
   - **x402 pay-per-request:** no setup. `get_x402_status` for the quoted price, balance and the remaining daily budget. Use `execute_x402_round`.
3. **Preview first.** Call the round tool with `dryRun: true`. Show the user the preview: source, quorum, payment path, price. For x402 the preview verifies the gateway's payment terms without signing.
4. Only if the user agrees and `runLevel` is `live`, call it again without `dryRun`. Under `dry-run` the server will not go live; tell the user instead of retrying.
5. Keep the whole result. It carries the signed attestation and prebuilt verifier arguments for each chain you asked for (`chains`). For a `keccak256` output it also carries `valuePreimage`, the only copy of the bytes the signed hash covers: keep it with the attestation.

Quorum: `signaturesRequired` must be at least the protocol minimum. Tolerance-mode sources (`aggregation` set, output `int256`) need at least 3.

## Settle on Solana

Either pass `autoSubmit: true` to the round tool, or call `submit_attestation` with the round's output **unmodified**. Both accept the round's shape as-is. The program only accepts an attestation strictly newer than the feed's current one, so resubmitting the same payload changes nothing. Then read it back with `get_latest_value`, passing the submitter you used.

If `autoSubmit` fails, the round result is still returned in full. Keep it and call `submit_attestation`; do not run a new round.

## Verify on EVM or Starknet

1. `build_verifier_calldata` with the round's attestation and `chain`. It returns the verifier address and `verify()` arguments. It does not send anything.
2. The caller (you, in code, or the user's contract) calls `verify(attestation, maxAge)` and reads `(success, code)`. Choose `maxAge` deliberately in seconds; `0` disables freshness.
3. Report `success` and the code name, not "verified" alone. See the chain references for the codes and the consumer-side checks that `verify` does not do.

## Provider feeds

`get_provider` tells you each flow's access mode:

- **Key held by the gateway (free to you).** Pass the feed's `source` to `execute_subscription_round` **unchanged**, with `signaturesRequired` of at least 3. Adding a header or key changes the `sourceId` and is refused. A payment or a provider credential needs a source with exactly one http input.
- **Paid per node fetch.** Every node that fetches is paid. Call `quote_source_payment` for price and worst case, then `execute_subscription_round` with `sourcePayment: { maxSpendUsdc }` set to a value that covers the worst case. Paying is off unless the server has a payer wallet and an allowed network, and a paywalled source called without `sourcePayment` is never paid. There is no automatic retry once payment is signed.

Describe provider values as attested provider quotes: Molpha attests what the endpoint returned, not that the price is right. `get_provider` returns the provider's own disclosure.

## On-chain data: Molpha Data templates

For common on-chain values (token supply and balances, pool prices and TWAPs, LST rates, vault share prices,
lending rates and health factors) do not write a source by hand: a template builds one.

1. `list_data_templates` (optionally `chain`, `class`): every template, its parameters and its tool.
2. Call the template's tool, or `read_data` with `template` and `params`. The answer is the derived `source`, its
   `sourceId` and a dry-run: whether the nodes could produce the value now, per input. It never contains the value
   (Molpha Data values only come signed). These tools sign and spend nothing, on every server.
3. For a value a contract can verify, call `execute_data_round` with the same `template` and `params` (and
   `payment: "x402"` to pay per round). The template is derived by the gateway, re-hashed on this server, and run
   through `execute_subscription_round` or `execute_x402_round`, so the dry-run lock and the spend caps apply. The
   answer's `round` is that tool's output: pass it to `submit_attestation` or `build_verifier_calldata` as usual.
   On the hosted server, pass the read tool's `source` to `execute_subscription_round` (with a session) or
   `prepare_x402_round` instead.

| Tool | Value |
|---|---|
| `get_token_supply`, `get_balance`, `get_token_snapshot` | supply; a wallet's balance; supply, decimals and authorities under one signature |
| `get_pool_price`, `get_median_price`, `get_pool_twap`, `get_pool_reserve`, `get_pool_snapshot`, `get_curve_oracle_price` | spot price, median of 2 to 4 pools, mean tick, one side's reserve, pool state, Curve EMA |
| `get_lst_rate`, `get_vault_share_price` | LST exchange rate, ERC-4626 assets per share |
| `get_aave_reserve`, `get_aave_totals`, `get_aave_health_factor`, `get_aave_liquidation_distance` | Aave v3 and Spark rates, totals and utilization, health, distance to liquidation |
| `get_morpho_market`, `get_morpho_health_factor` | Morpho Blue totals and utilization, health |
| `compare_oracles`, `reconcile_supply`, `get_chain_head`, `get_storage_slot` | Chainlink or Pyth deviation, bridged supply against its lockbox, pinned block, a storage slot |

A snapshot's `payload` is what is signed (as keccak256); its `fields` are the service's decoding, not signed.
Prices name their quote token: there is no USD.

## Prediction markets: create, trade, resolve

YES/NO markets on pm-AMM (Solana devnet) that settle on a Molpha round. The market's source names one exact data point, a Hyperliquid candle by its start time, so the outcome is fixed the moment the candle closes and does not depend on who resolves it or when.

1. `list_market_templates`: the templates, the limits (intervals, at least 10 minutes and at most 30 days ahead, quorum 2 to 64) and this server's caps.
2. `create_market` with `dryRun: true`: a perp (`coin`), a candle (`interval`, `closesAt`, or omit it for the next one) and a rule (`op`, `threshold`). Show the user the name, rule, close and the simulation, then go live. Only template parameters reach the source: there is no way to pass a source document, so a market made here is always pinned.
3. `list_markets` / `describe_market`: status, YES price, `pinned`, and a wallet's position. `quote_market_trade` prices a buy or sell.
4. `trade_market` (preview first): buy or sell YES/NO with a slippage bound.
5. After `resolvableFrom` (one minute after the close): `resolve_market` with `dryRun: true` previews the source for free and quotes the round; live, it pays one x402 round and sends `resolve`. The program checks the threshold signature and picks the side; anyone may resolve.
6. `redeem_market`: claim winning shares after resolution (or burn YES+NO pairs before it).

`trade_market`, `resolve_market` and `redeem_market` refuse a market whose source is not a template's (`unpinned_market`): a cranker could choose the round that settles it. Never work around that refusal.

## Hosted server flows

The hosted server holds no key. Each operation is two or three calls around one signature by the caller's wallet:

| Operation | Calls | The wallet signs |
|---|---|---|
| Subscription round | `begin_session`, `complete_session`, `execute_subscription_round` | A text message, once per session |
| x402 round | `prepare_x402_round`, `execute_x402_round` | A USDC transfer, not broadcast |
| Solana submit | `prepare_submit_attestation`, `send_signed_transaction` | The submit transaction |
| Market create, trade, redeem | `prepare_create_market` / `prepare_trade_market` / `prepare_redeem_market`, `send_market_transaction` | The market transaction (create is a v1 transaction: sign `messageBytes` if the wallet cannot read v1) |
| Market resolve | `prepare_x402_round`, `execute_x402_round` on the market's `source` at `signaturesRequiredToResolve` (`describe_market`), then `prepare_resolve_market`, `send_market_transaction` | The USDC transfer, then the resolve transaction |

Sign exactly what was returned, unchanged. Do not broadcast the x402 transfer yourself. If a prepared transaction or payment expires, call the prepare tool again.

## Spend safety checklist

- Read the run level. Say it.
- Quote the price. Say it.
- Preview with `dryRun: true`. Show it.
- One write call. If it fails unclearly, read state; do not repeat it.
- `payment_outcome_unknown` means a payment may have settled: do not pay again until the user has checked the transfer memo in the wallet's USDC account.
- Daily caps are per server process and reset on restart; they are a safety rail, not a durable limit.

## Error recovery

| Code | Meaning | Do |
|---|---|---|
| `dry_run_locked` | The server is locked to previews | Tell the user. Only they can unlock it in the server config. Retry with `dryRun: true` for a preview |
| `missing_config` | A required setting is absent | Say which setting; do not ask for secrets in chat |
| `authentication_required` | The operation needs a signer this server does not hold | Read-only or hosted server: explain the setup or use the split flow |
| `submitter_required` | A read needs a wallet address | Pass `submitter` |
| `subscription_inactive` | No active subscription or out of quota | Offer `execute_x402_round`, or the provisioning step in the setup docs |
| `source_payment_required` | The source is paywalled and the call did not authorize paying | `quote_source_payment`, then retry with `sourcePayment` if the user agrees |
| `source_payment_refused` | A cap or policy refused the payment; nothing was signed | Read the message; raise the authorization only if the user agrees and it is within server caps |
| `source_payment_disabled` | No payer wallet or allowed network configured | Explain the server settings; do not ask for the key in chat |
| `payment_outcome_unknown` | A payment may have settled | Stop. Do not pay again. Check the memo in the signer's USDC account |
| `guardrail_exceeded` | A configured cap was reached | Report it; wait or let the user change the cap |
| `determinism_rejected` | The source looks live-drifting | Use a settled source, a pinned chain read, or tolerance mode (`references/source.md`) |
| `invalid_source` | The source document was rejected; `details.path` names the field (a number written as a number, a missing key, an unknown key) | Fix that field and call `derive_source_id` again. Nothing was sent or spent |
| `round_conflict` | HTTP 409: this wallet already has a round for this feed (the same source and quorum) in the current 100 ms tick, or an x402 payment already reserved a round. Requests in one tick share a round; a feed runs at most 10 rounds per second | Wait at least 100 ms, then call again for a new round. An x402 call signs a new payment |
| `source_failed` | HTTP 503 with a node's stage and reason (`fetching data`, `source assertion`, `parsing source`, ...): the nodes could not produce a value from the source | Fix the source or wait for the upstream; the same request fails the same way. Nothing was settled |
| `round_timeout` | HTTP 503: usually the gateway's own capacity limit (`gateway at capacity`; nothing was reserved), otherwise too few nodes completed the round. Or the upstream timed out | Wait; do not retry at once. The round may still complete: read state before any retry |
| `invalid_config` | A setting is wrong, often the gateway URL or authority | Report the message |
| `invalid_data_request` | Molpha Data refused a template's parameters (`details.serviceCode`: `PARAM_INVALID`, `NOT_FOUND`, ...) | Check the parameters with `list_data_templates` |
| `data_unavailable` | Molpha Data is rate limiting or could not reach a chain (`details.retryAfterSeconds`) | Wait, then call again |
| `session_invalid`, `sign_in_rejected` | Hosted sign-in expired or was refused | Call `begin_session` again |
| `unpinned_market` | The market's source is not a template's, so nothing pins the outcome to a time | Do not trade, resolve or redeem it here. Tell the user why |
| `market_not_resolvable` | Before the market's resolvable-from time, already resolved, or the free source preview found no conclusive value | Wait until the time in the message; nothing was paid |
| `round_not_usable` | A paid round does not satisfy the market's binding; nothing was sent | `details.retry` says whether a later round may pass. Do not loop |
| `market_cap_exceeded` | A market cap of this server (trade size, liquidity, creates per day) | Use a smaller amount, or the user raises the cap |
| `market_not_found`, `markets_unavailable`, `nothing_to_redeem`, `invalid_input` | No such market here; the RPC is not on devnet; no shares to redeem; a bad parameter | Read the message |
| `invalid_challenge`, `payment_expired`, `transaction_expired` | Hosted prepare output is stale or altered | Call the prepare tool again |
