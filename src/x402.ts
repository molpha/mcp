/**
 * x402 pay-per-request client for `POST /v1/x402/execute` and
 * `GET /v1/x402/status`. The SDK only covers the subscription round path, so
 * this talks to the gateway directly.
 *
 * A round is first requested without payment; the gateway answers 402 with
 * x402 `exact` Solana requirements. Those are untrusted: payTo, asset,
 * amount, network, and memo must equal what this server derives from its own
 * config and chain reads (see x402-payment.ts) before a payment is built. The
 * payment is a USDC transfer to the protocol treasury (the ProtocolConfig PDA's
 * token account), fee-sponsored by the gateway's facilitator and signed only by
 * the payer: this server's signer in stdio mode, the caller's own wallet in
 * hosted mode. The request is then repeated with the payment in
 * `PAYMENT-SIGNATURE`. The gateway verifies the payment before dispatch and
 * settles it before it returns data.
 */
import { setTimeout as delay } from "node:timers/promises";
import { address, getBase58Decoder, type Address } from "@solana/kit";
import type { Connection, VersionedTransaction } from "@solana/web3.js";
import {
  assertToleranceQuorum,
  canonicalSourceDocument,
  fallbackWordsOf,
  guardSourceId,
  parseSource,
  type SourceOutput
} from "./source.js";
import { getMolphaProgramId, requireMethod, type RequestLifecycle } from "./clients.js";
import { formatUsdcAtomic, type MolphaConfig } from "./config.js";
import {
  checkX402PerRoundCap,
  checkX402SpendCap,
  recordX402Spend,
  withX402DailySpendSerialization,
  x402SpentToday
} from "./guardrails.js";
import { normalizeSourceId } from "./hex.js";
import { ROUND_TICK_MS } from "./protocol.js";
import { readRoundResponse } from "./round-response.js";
import type { MolphaSigner } from "./signer/types.js";
import { parseSolanaPubkey } from "./solana-address.js";
import {
  assertSignedPayment,
  buildPaymentTransaction,
  computeX402Price,
  paymentMessageSha256,
  readPaymentAccounts,
  readX402Pricing,
  REUSE_CLOCK_SKEW_MS,
  signPaymentTransaction,
  verifyPaymentRequirements,
  x402RequestMemo,
  type PaymentAccounts,
  type VerifiedPayment,
  type VerifiedReuse,
  type X402PaymentRequirements,
  type X402Pricing
} from "./x402-payment.js";

/** Jitter added to one round tick before repeating a request the gateway answered with 409, in ms. */
const CONFLICT_JITTER_MS = 20;

/**
 * How long to wait before repeating a request the gateway answered with 409. A 409 means this
 * payer (or consumer) already has a round for the feed in the current tick. The wait is one full
 * tick, which lands the retry in a later tick whatever the offset between this clock and the
 * gateway's, so no tick boundary is computed here. The jitter spreads requests that collided.
 */
export function conflictRetryDelayMs(random: () => number = Math.random): number {
  return ROUND_TICK_MS + random() * CONFLICT_JITTER_MS;
}

export interface X402RoundOptions {
  /** The source document; validated here with the SDK's parseSource. */
  source: Record<string, unknown>;
  signaturesRequired: number;
  /** When set, must match the sourceId derived from source. */
  sourceId?: string | undefined;
  /** The verifier freshness window, in seconds; the round tools put it in verifier args, not in the request. */
  maxAge?: number | undefined;
  /**
   * Accept a value the gateway signed up to this many milliseconds earlier (signed-value reuse). The
   * gateway may then quote one of its kept rounds for this source, quorum and registry version at its
   * reuse price, and the paid answer is that round. 0 or absent asks for a new round.
   */
  maxAgeMs?: number | undefined;
}

export interface X402RoundContext {
  lifecycle?: RequestLifecycle;
  config: MolphaConfig;
  connection: Pick<Connection, "getAccountInfo" | "getMultipleAccountsInfo" | "getGenesisHash" | "getLatestBlockhash">;
  solana: Record<string, unknown>;
  gateway: Record<string, unknown>;
}

/** A round context that signs its own payment (stdio mode). */
export interface X402SignerContext extends X402RoundContext {
  signer: MolphaSigner;
}

/**
 * A verified, payable round: everything the paid request needs once the payer
 * has signed the transaction `messageSha256` names. Plain JSON, so a hosted
 * server can hand it to the caller inside a MAC'd challenge instead of keeping it.
 */
export interface X402PaidRound {
  endpoint: string;
  network: string;
  gatewayPda: Address;
  payer: Address;
  feePayer: Address;
  payTo: Address;
  asset: Address;
  amountAtomicUsdc: string;
  memo: string;
  /** The offer to echo as the payload's `accepted`, exactly as the gateway made it. */
  accepted: X402PaymentRequirements;
  resource?: Record<string, string>;
  /** The execute request body, resent unchanged with the payment. */
  body: Record<string, unknown>;
  /** Bare lowercase hex. */
  sourceId: string;
  /** The source's declared output, which renders the round's value and checks a keccak256 preimage. */
  output?: SourceOutput;
  /** The source's fallback words when it has a policy: the round's outcome is read from the signed value. */
  fallbackWords?: string[];
  signaturesRequired: number;
  registryVersion: number;
  /** Hex SHA-256 of the unsigned payment transaction's message. */
  messageSha256: string;
  /** The payment's blockhash expires after this block height. */
  lastValidBlockHeight: number;
  /** Set when the payment buys a kept round (signed-value reuse): the round, verified here before signing. */
  reuse?: VerifiedReuse;
}

export interface PreparedX402Round {
  round: X402PaidRound;
  /** The unsigned payment; the payer signs it and nothing else, and does not broadcast it. */
  transaction: VersionedTransaction;
  payerAta: Address;
  payToAta: Address;
  payerBalanceAtomicUsdc: string;
}

export interface X402PaymentReceipt {
  endpoint: string;
  network: string;
  payer: Address;
  payTo: Address;
  asset: Address;
  amountAtomicUsdc: string;
  feePayer: Address;
  memo: string;
  /** Settlement transaction from the gateway's PAYMENT-RESPONSE, when sent. */
  transaction?: string;
}

export interface X402RoundResult {
  /** The gateway's signed aggregate, in the shape buildRoundResult consumes. */
  result: Record<string, unknown>;
  payment: X402PaymentReceipt;
  /** Set when the payment bought a kept round (signed-value reuse): the round the quote named. */
  reuse?: VerifiedReuse;
}

/** The gateway refused the payment before anything settled. */
export class X402PaymentRequiredError extends Error {
  readonly status = 402;
  readonly x402: unknown;

  constructor(message: string, x402: unknown) {
    super(message);
    this.name = "X402PaymentRequiredError";
    this.x402 = x402;
  }
}

export interface X402Reconciliation {
  endpoint: string;
  payer: Address;
  payTo: Address;
  asset: Address;
  amountAtomicUsdc: string;
  /** Commits to the request, not to one round: several payments can carry the same memo. */
  memo: string;
  sourceId: string;
  /**
   * The payer's signature on the payment transaction, base58. It is the transaction's second
   * signature; the transaction id is the facilitator's.
   */
  payerSignature: string;
  /** Past this block height the payment can no longer settle. */
  lastValidBlockHeight: number;
  httpStatus?: number;
  gatewayMessage?: string;
}

/** A payment was sent and the gateway's answer does not say whether it settled. */
export class X402PaymentOutcomeUnknownError extends Error {
  readonly reconciliation: X402Reconciliation;

  constructor(message: string, reconciliation: X402Reconciliation) {
    super(message);
    this.name = "X402PaymentOutcomeUnknownError";
    this.reconciliation = reconciliation;
  }
}

/**
 * The gateway's advisory `GET /v1/x402/status`. Payments go to the protocol
 * treasury (`payTo`, the ProtocolConfig PDA; `treasuryAta` is its USDC account),
 * not to the gateway, so the gateway holds no float for callers to cover.
 */
export interface X402GatewayStatus {
  gateway: string;
  authority: string;
  payTo: string;
  treasuryAta: string;
  quotedNextPrice: string;
  /** Rounds the gateway still owes an on-chain `submit_ticket` for. */
  pendingTickets: number;
}

export async function fetchX402Status(
  config: MolphaConfig,
  signaturesRequired?: number,
  signal?: AbortSignal
): Promise<{ endpoint: string; status: X402GatewayStatus }> {
  const query = signaturesRequired === undefined ? "" : `?signatures_required=${signaturesRequired}`;
  let lastError = "no gateway endpoint configured";

  for (const endpoint of config.gatewayEndpoints) {
    let res: Response;
    try {
      res = await fetch(`${trimSlash(endpoint)}/v1/x402/status${query}`, { method: "GET", ...(signal ? { signal } : {}) });
    } catch (error) {
      lastError = `${endpoint}: ${errorMessage(error)}`;
      continue;
    }
    if (res.ok) {
      return { endpoint, status: parseGatewayStatus(await res.json()) };
    }
    const message = await readErrorMessage(res);
    if (res.status === 400) {
      throw Object.assign(new Error(`GET /v1/x402/status rejected: ${message}`), { status: 400 });
    }
    lastError = `${endpoint}: HTTP ${res.status}: ${message}`;
  }

  throw new Error(`GET /v1/x402/status failed on every gateway (${lastError})`);
}

/** Unsigned quote: no payer accounts, signature, payment, or attestation. */
export async function quoteX402Round(ctx: X402RoundContext, opts: X402RoundOptions): Promise<Record<string, unknown>> {
  ctx.lifecycle?.signal.throwIfAborted();
  // A live quote, never a reused one: this is what the tool reports.
  const { plan, endpoint, required } = await withFreshReads(ctx, async (reads) => {
    const plan = await planRound(ctx, opts, reads);
    return { plan, ...(await requestQuote(ctx.config.gatewayEndpoints, executeBody(plan), ctx.lifecycle?.signal)) };
  });
  const envelope = asRecord(required);
  if (!envelope || !Array.isArray(envelope.accepts) || envelope.accepts.length === 0 || envelope.x402Version !== 2) {
    throw new Error("Invalid payment-required envelope");
  }
  // Exclude gateway diagnostic text/extensions: only the protocol quote is returned.
  const accepts = envelope.accepts.map(value => {
    const item = asRecord(value);
    if (!item || ["scheme", "network", "asset", "amount", "payTo"].some(key => typeof item[key] !== "string")) {
      throw new Error("Invalid payment requirements");
    }
    if (item.scheme !== "exact" || !/^solana:[1-9A-HJ-NP-Za-km-z]+$/.test(String(item.network)) || !/^\d+$/.test(String(item.amount))) {
      throw new Error("Unsupported payment requirements");
    }
    parseSolanaPubkey(String(item.asset), "quote asset");
    parseSolanaPubkey(String(item.payTo), "quote payTo");
    if (item.maxTimeoutSeconds !== undefined && (typeof item.maxTimeoutSeconds !== "number" || !Number.isInteger(item.maxTimeoutSeconds) || item.maxTimeoutSeconds <= 0)) {
      throw new Error("Invalid quote timeout");
    }
    const out: Record<string, unknown> = {};
    for (const key of ["scheme", "network", "asset", "amount", "payTo", "maxTimeoutSeconds"]) {
      if (item[key] !== undefined) out[key] = item[key];
    }
    const extra = asRecord(item.extra);
    if (extra) {
      if (extra.feePayer !== undefined) parseSolanaPubkey(String(extra.feePayer), "quote feePayer");
      if (extra.memo !== undefined && (typeof extra.memo !== "string" || !/^[a-fA-F0-9]{64}$/.test(extra.memo))) throw new Error("Invalid quote memo");
      out.extra = Object.fromEntries(["feePayer", "memo"].filter(key => typeof extra[key] === "string").map(key => [key, extra[key]]));
    }
    return out;
  });
  const reuse = quotedKeptRound(envelope);
  return { payment: "x402", dryRun: true, quoteOnly: true, action: "execute_x402_round",
    sourceId: `0x${plan.sourceId}`, endpoint, paymentRequired: { x402Version: 2, accepts },
    ...(reuse ? { reuse } : {}),
    note: reuse
      ? "Unsigned gateway quote for a kept round (signed-value reuse), as the gateway describes it: not verified here. A live call with a signer rebuilds the round ID and memo and checks the age before paying."
      : "Unsigned gateway quote; no payer-specific verification, signature, payment, or attestation." };
}

/** Quotes and verifies a round's payment without signing or spending anything. */
export async function previewX402Round(
  ctx: X402SignerContext,
  opts: X402RoundOptions
): Promise<Record<string, unknown>> {
  ctx.lifecycle?.signal.throwIfAborted();
  const { plan, endpoint, verified, accounts } = await withFreshReads(ctx, async (reads) => {
    const plan = await planRound(ctx, opts, reads);
    return { plan, ...(await preparePayment(ctx, plan, ctx.signer.publicKey, reads)) };
  });
  const shortfall = verified.amount > accounts.payerBalance ? verified.amount - accounts.payerBalance : 0n;

  return {
    dryRun: true,
    action: "execute_x402_round",
    sourceId: `0x${plan.sourceId}`,
    gateway: { endpoint, authority: accounts.authority, pda: accounts.gatewayPda },
    payTo: verified.payTo,
    network: plan.network,
    asset: verified.asset,
    priceAtomicUsdc: verified.amount.toString(),
    ...(verified.reuse ? { reuse: reuseSummary(verified.reuse, plan.priceAtomic) } : {}),
    feePayer: verified.feePayer,
    memo: verified.memo,
    payer: ctx.signer.publicKey,
    payerUsdcAta: accounts.payerAta,
    payerBalanceAtomicUsdc: accounts.payerBalance.toString(),
    shortfallAtomicUsdc: shortfall.toString(),
    ...(ctx.config.x402.dailyCapsEnabled !== false ? { spentTodayAtomicUsdc: x402SpentToday().toString() } : {}),
    note:
      shortfall > 0n
        ? "The signer's USDC balance does not cover this round; a live call would refuse before signing."
        : verified.reuse
          ? "A live call would sign a USDC transfer of priceAtomicUsdc to the protocol treasury (network fee paid by feePayer) for the kept round in `reuse`, signed earlier; it runs no new round."
          : "A live call would sign a USDC transfer of priceAtomicUsdc to the protocol treasury (network fee paid by feePayer) and then request the round."
  };
}

/** Pays for and runs one round, returning the signed aggregate and its payment receipt. */
export async function executeX402Round(ctx: X402SignerContext, opts: X402RoundOptions): Promise<X402RoundResult> {
  ctx.lifecycle?.signal.throwIfAborted();
  const dailyCapsEnabled = ctx.config.x402.dailyCapsEnabled !== false;

  const { round, signed } = await withX402DailySpendSerialization(dailyCapsEnabled, async () => {
    const prepared = await withFreshReads(ctx, async (reads) =>
      buildPayableRound(ctx, await planRound(ctx, opts, reads), ctx.signer.publicKey, reads)
    );
    ctx.lifecycle?.signal.throwIfAborted();
    const signedPayment = await signPaymentTransaction(ctx.signer, prepared.transaction, prepared.round.feePayer);
    ctx.lifecycle?.signal.throwIfAborted();
    if (dailyCapsEnabled) recordX402Spend(BigInt(prepared.round.amountAtomicUsdc));
    return { round: prepared.round, signed: signedPayment };
  });

  return submitPaidRound(ctx.lifecycle, round, signed);
}

/**
 * Quotes and verifies a round for `payer` and builds its unsigned payment.
 * Nothing is signed or spent: the payer signs the returned transaction with its
 * own wallet and hands it to {@link executePreparedX402Round}.
 */
export async function prepareX402Round(
  ctx: X402RoundContext,
  opts: X402RoundOptions,
  payer: Address
): Promise<PreparedX402Round> {
  ctx.lifecycle?.signal.throwIfAborted();
  return withFreshReads(ctx, async (reads) => buildPayableRound(ctx, await planRound(ctx, opts, reads), payer, reads));
}

/**
 * Sends a prepared round's payment once its payer has signed it. `round` must be
 * exactly what {@link prepareX402Round} returned; a caller that takes it back from
 * outside this process authenticates it first.
 */
export async function executePreparedX402Round(
  ctx: Pick<X402RoundContext, "lifecycle" | "config">,
  round: X402PaidRound,
  signed: VersionedTransaction
): Promise<X402RoundResult> {
  ctx.lifecycle?.signal.throwIfAborted();
  if (!ctx.config.gatewayEndpoints.includes(round.endpoint)) {
    throw new Error(`x402 round was prepared for ${round.endpoint}, which is not a configured gateway endpoint`);
  }
  await assertSignedPayment({ messageSha256: round.messageSha256, feePayer: round.feePayer, payer: round.payer }, signed);
  if (round.reuse) {
    // The caller's max age holds when the payment is sent, not only when it was prepared.
    const ageMs = Date.now() - round.reuse.timestamp;
    if (ageMs > round.reuse.maxAgeMs + REUSE_CLOCK_SKEW_MS) {
      throw Object.assign(
        new Error(
          `the kept round this payment buys (${round.reuse.roundId}) is now ${ageMs} ms old, past maxAgeMs ${round.reuse.maxAgeMs}; nothing was sent. Prepare the round again.`
        ),
        { code: "payment_expired" }
      );
    }
  }

  const amount = BigInt(round.amountAtomicUsdc);
  const { maxPriceUsdcAtomic, maxSpendPerDayUsdcAtomic } = ctx.config.x402;
  const dailyCapsEnabled = ctx.config.x402.dailyCapsEnabled !== false;
  await withX402DailySpendSerialization(dailyCapsEnabled, async () => {
    if (dailyCapsEnabled) {
      checkX402SpendCap(amount, maxPriceUsdcAtomic, maxSpendPerDayUsdcAtomic);
      recordX402Spend(amount);
    } else {
      checkX402PerRoundCap(amount, maxPriceUsdcAtomic);
    }
  });

  return submitPaidRound(ctx.lifecycle, round, signed);
}

interface RoundPlan {
  /** The canonical source document, as hashed. */
  source: Record<string, unknown>;
  output: SourceOutput;
  /** The source's fallback words when it has a policy. */
  fallbackWords?: string[];
  /** Bare lowercase hex. */
  sourceId: string;
  sourceIdBytes: Uint8Array;
  signaturesRequired: number;
  registryVersion: number;
  network: string;
  programId: Address;
  pricing: X402Pricing;
  /** The protocol price of a new round. */
  priceAtomic: bigint;
  /** The caller's max age for a kept round, in ms; 0 asks for a new round. */
  maxAgeMs: number;
}

async function planRound(ctx: X402RoundContext, opts: X402RoundOptions, reads: Reads): Promise<RoundPlan> {
  const parsed = parseSource(opts.source);
  assertToleranceQuorum(parsed, opts.signaturesRequired);
  const sourceId = normalizeSourceId(guardSourceId(opts.sourceId, parsed));

  const programId = getMolphaProgramId();
  const [registry, network, pricing] = await Promise.all([
    readRegistrySelection(ctx.solana, reads),
    clusterNetwork(ctx.connection),
    readPricing(ctx.connection, programId, reads)
  ]);

  const { signaturesRequired } = opts;
  if (signaturesRequired < registry.minSignatures) {
    throw staleIfReused(
      reads,
      new Error(
        `signaturesRequired ${signaturesRequired} is below the minimum of ${registry.minSignatures} for registry version ${registry.registryVersion}`
      )
    );
  }
  if (signaturesRequired > registry.liveNodes) {
    throw staleIfReused(
      reads,
      new Error(
        `signaturesRequired ${signaturesRequired} exceeds the ${registry.liveNodes} nodes of registry version ${registry.registryVersion}`
      )
    );
  }

  const maxAgeMs = opts.maxAgeMs ?? 0;
  if (!Number.isSafeInteger(maxAgeMs) || maxAgeMs < 0) {
    throw new Error(`maxAgeMs must be a non-negative whole number of milliseconds, got ${opts.maxAgeMs}`);
  }
  const priceAtomic = computeX402Price(pricing, signaturesRequired, registry.redundancyBuffer);
  // Refuse an over-cap round before contacting any gateway. With a max age the gateway may quote a kept
  // round at another price, so the cap is applied to whatever it quotes instead.
  if (maxAgeMs === 0) {
    try {
      checkX402PerRoundCap(priceAtomic, ctx.config.x402.maxPriceUsdcAtomic);
    } catch (error) {
      throw staleIfReused(reads, error);
    }
  }

  return {
    source: canonicalSourceDocument(parsed),
    output: parsed.output,
    ...fallbackWordsOf(parsed),
    sourceId,
    sourceIdBytes: Buffer.from(sourceId, "hex"),
    signaturesRequired,
    registryVersion: registry.registryVersion,
    network,
    programId,
    pricing,
    priceAtomic,
    maxAgeMs
  };
}

interface PreparedPayment {
  endpoint: string;
  required: unknown;
  verified: VerifiedPayment;
  accounts: PaymentAccounts;
}

async function preparePayment(ctx: X402RoundContext, plan: RoundPlan, payer: Address, reads: Reads): Promise<PreparedPayment> {
  const { endpoint, required } = await quoteRound(ctx.config.gatewayEndpoints, executeBody(plan), ctx.lifecycle?.signal, reads);
  const authority = await gatewayAuthority(ctx, endpoint);
  const accounts = await readPaymentAccounts(ctx.connection, {
    programId: plan.programId,
    usdcMint: plan.pricing.usdcMint,
    payer,
    authority
  });

  let verified: VerifiedPayment;
  try {
    verified = verifyPaymentRequirements(
      required,
      {
        network: plan.network,
        payTo: accounts.payTo,
        asset: plan.pricing.usdcMint,
        amount: plan.priceAtomic,
        payer,
        memo: x402RequestMemo({
          programId: plan.programId,
          gatewayPda: accounts.gatewayPda,
          sourceId: plan.sourceIdBytes,
          signaturesRequired: plan.signaturesRequired,
          registryVersion: plan.registryVersion
        })
      },
      plan.maxAgeMs > 0
        ? {
            maxAgeMs: plan.maxAgeMs,
            programId: plan.programId,
            gatewayPda: accounts.gatewayPda,
            sourceId: plan.sourceIdBytes,
            signaturesRequired: plan.signaturesRequired,
            registryVersion: plan.registryVersion
          }
        : undefined
    );
  } catch (error) {
    // A reused quote or price that no longer agrees with the other (a price or fee payer change).
    throw staleIfReused(reads, error);
  }
  if (ctx.config.x402.dailyCapsEnabled !== false) {
    checkX402SpendCap(verified.amount, ctx.config.x402.maxPriceUsdcAtomic, ctx.config.x402.maxSpendPerDayUsdcAtomic);
  } else {
    checkX402PerRoundCap(verified.amount, ctx.config.x402.maxPriceUsdcAtomic);
  }

  return { endpoint, required, verified, accounts };
}

/** The verified quote as a payable round, with the unsigned transaction that pays for it. */
async function buildPayableRound(ctx: X402RoundContext, plan: RoundPlan, payer: Address, reads: Reads): Promise<PreparedX402Round> {
  // Read alongside the quote and the payment accounts rather than after them: the blockhash stays valid
  // for about a minute, far longer than either takes.
  const latest = ctx.connection.getLatestBlockhash();
  latest.catch(() => undefined);
  const { endpoint, required, verified, accounts } = await preparePayment(ctx, plan, payer, reads);
  if (accounts.payerBalance < verified.amount) {
    throw new Error(
      `insufficient USDC for this x402 round: ${payer} holds ${formatUsdcAtomic(accounts.payerBalance)} USDC in ${accounts.payerAta}, the round costs ${formatUsdcAtomic(verified.amount)} USDC`
    );
  }

  const { blockhash, lastValidBlockHeight } = await latest;
  const transaction = buildPaymentTransaction({
    payer,
    feePayer: verified.feePayer,
    payerAta: accounts.payerAta,
    payToAta: accounts.payToAta,
    mint: verified.asset,
    decimals: accounts.decimals,
    amount: verified.amount,
    memo: verified.memo,
    recentBlockhash: blockhash
  });
  const resource = describedResource(required);

  return {
    round: {
      endpoint,
      network: plan.network,
      gatewayPda: accounts.gatewayPda,
      payer,
      feePayer: verified.feePayer,
      payTo: verified.payTo,
      asset: verified.asset,
      amountAtomicUsdc: verified.amount.toString(),
      memo: verified.memo,
      accepted: verified.accepted,
      ...(resource ? { resource } : {}),
      body: executeBody(plan),
      sourceId: plan.sourceId,
      output: plan.output,
      ...(plan.fallbackWords ? { fallbackWords: plan.fallbackWords } : {}),
      signaturesRequired: plan.signaturesRequired,
      registryVersion: plan.registryVersion,
      messageSha256: paymentMessageSha256(transaction),
      lastValidBlockHeight,
      ...(verified.reuse ? { reuse: verified.reuse } : {})
    },
    transaction,
    payerAta: accounts.payerAta,
    payToAta: accounts.payToAta,
    payerBalanceAtomicUsdc: accounts.payerBalance.toString()
  };
}

/**
 * Posts the paid request and returns the round. From here on the payment may
 * settle, so the request's lifecycle carries what is needed to find it.
 */
async function submitPaidRound(
  lifecycle: RequestLifecycle | undefined,
  round: X402PaidRound,
  signed: VersionedTransaction
): Promise<X402RoundResult> {
  const paymentHeader = Buffer.from(
    JSON.stringify({
      x402Version: 2,
      ...(round.resource ? { resource: round.resource } : {}),
      accepted: round.accepted,
      payload: { transaction: Buffer.from(signed.serialize()).toString("base64") }
    })
  ).toString("base64");
  const reconciliation: X402Reconciliation = {
    endpoint: round.endpoint,
    payer: round.payer,
    payTo: round.payTo,
    asset: round.asset,
    amountAtomicUsdc: round.amountAtomicUsdc,
    memo: round.memo,
    sourceId: round.sourceId,
    payerSignature: getBase58Decoder().decode(signed.signatures[1] ?? new Uint8Array(64)),
    lastValidBlockHeight: round.lastValidBlockHeight
  };
  if (lifecycle) {
    lifecycle.effectStarted = true;
    lifecycle.reconciliation = { ...reconciliation };
  }

  const startedAtMs = Date.now();
  let outcome = await postPaidExecute(round.endpoint, round.body, paymentHeader, lifecycle?.signal);
  if (outcome.kind === "conflict") {
    // The gateway reserves a payment and its round together and raises 409 at that step, before
    // any node is asked to work: nothing was reserved, so the payment is unspent. If this payer
    // already has a round for the feed in the current tick, the same payment authorizes a retry
    // one tick later. One retry only: a second 409 means the payer has a round in that tick too,
    // or the payment itself already reserved a round.
    await delay(conflictRetryDelayMs(), undefined, lifecycle ? { signal: lifecycle.signal } : undefined);
    outcome = await postPaidExecute(round.endpoint, round.body, paymentHeader, lifecycle?.signal);
  }

  if (outcome.kind === "ok") {
    return completeRound(round, outcome, startedAtMs);
  }
  // Whatever went wrong, the next round reads everything afresh: a 400 or 402 may mean a reused quote or
  // registry version the gateway no longer serves, and a 503 or no answer may mean the endpoint that gave
  // the reused quote is down, while a fresh quote tries every configured gateway. This only drops reuse;
  // the failed payment itself is never resent.
  forgetX402Reads();
  throw paidOutcomeError(reconciliation, outcome);
}

type PaidOutcome =
  | { kind: "ok"; body: Record<string, unknown>; receipt: Record<string, unknown> | undefined }
  | { kind: "payment_rejected"; status: 402; message: string; required: unknown }
  | { kind: "rejected" | "conflict"; status: number; message: string }
  | { kind: "unknown"; status?: number; message: string };

/**
 * Only 400, 402, and 409 are raised before the gateway asks its facilitator to
 * settle. Any other answer, or none, can follow a settled payment.
 *
 * The same payment is resent only after a 409, which is raised before anything is
 * reserved. Once the gateway has asked the nodes to work, the payment authorization is
 * spent even when the round fails (too few nodes accepted it, a timeout, a paywalled
 * source), so every other retry is a new call that signs a new payment. A 503 from the
 * gateway's own capacity limit is answered before the request is read and spends nothing,
 * but a status alone does not tell it from a 503 after dispatch, so it is not resent either.
 */
async function postPaidExecute(
  endpoint: string,
  body: Record<string, unknown>,
  paymentHeader: string,
  signal?: AbortSignal
): Promise<PaidOutcome> {
  let res: Response;
  try {
    res = await postExecute(endpoint, body, paymentHeader, signal);
  } catch (error) {
    return { kind: "unknown", message: errorMessage(error) };
  }

  if (res.status === 200) {
    try {
      return { kind: "ok", body: asRecord(await res.json()) ?? {}, receipt: decodeHeader(res.headers.get("PAYMENT-RESPONSE")) };
    } catch (error) {
      return { kind: "unknown", status: 200, message: `unreadable response: ${errorMessage(error)}` };
    }
  }
  if (res.status === 402) {
    const required = await readPaymentRequired(res);
    const reason = asRecord(required)?.error;
    return { kind: "payment_rejected", status: 402, message: typeof reason === "string" && reason ? reason : "payment rejected", required };
  }

  const message = await readErrorMessage(res);
  if (res.status === 409) {
    return { kind: "conflict", status: 409, message };
  }
  if (res.status === 400) {
    return { kind: "rejected", status: 400, message };
  }
  return { kind: "unknown", status: res.status, message };
}

function paidOutcomeError(reconciliation: X402Reconciliation, outcome: Exclude<PaidOutcome, { kind: "ok" }>): Error {
  switch (outcome.kind) {
    case "payment_rejected":
      return new X402PaymentRequiredError(`x402 payment rejected by the gateway: ${outcome.message}`, outcome.required);
    case "rejected":
      return Object.assign(new Error(`x402 execute rejected: ${outcome.message}`), { status: 400 });
    case "conflict":
      return Object.assign(
        new Error(
          `the gateway refused this x402 payment twice as a duplicate (${outcome.message}): this payer already has a round for the feed in each ${ROUND_TICK_MS} ms tick it was sent in, or the payment already reserved a round and cannot pay for another, so a new round needs a new payment`
        ),
        { status: 409 }
      );
    case "unknown": {
      const response = outcome.status === undefined ? "no response" : `HTTP ${outcome.status}`;
      return new X402PaymentOutcomeUnknownError(
        `x402 round failed after its payment was sent (${response}: ${outcome.message}); the payment may have settled`,
        {
          ...reconciliation,
          ...(outcome.status !== undefined ? { httpStatus: outcome.status } : {}),
          gatewayMessage: outcome.message
        }
      );
    }
  }
}

function completeRound(
  round: X402PaidRound,
  outcome: Extract<PaidOutcome, { kind: "ok" }>,
  startedAtMs: number
): X402RoundResult {
  const transaction = outcome.receipt?.transaction;
  const receipt: X402PaymentReceipt = {
    endpoint: round.endpoint,
    network: round.network,
    payer: round.payer,
    payTo: round.payTo,
    asset: round.asset,
    amountAtomicUsdc: round.amountAtomicUsdc,
    feePayer: round.feePayer,
    memo: round.memo,
    ...(typeof transaction === "string" && transaction ? { transaction } : {})
  };

  let response: ReturnType<typeof readRoundResponse>;
  try {
    response = readRoundResponse(
      outcome.body,
      {
        sourceId: round.sourceId,
        registryVersion: round.registryVersion,
        signaturesRequired: round.signaturesRequired,
        ...(round.output ? { output: round.output } : {}),
        ...(round.fallbackWords ? { fallbackWords: round.fallbackWords } : {}),
        ...(round.reuse ? { keptRound: { roundId: round.reuse.roundId, timestamp: round.reuse.timestamp } } : {})
      },
      startedAtMs
    );
  } catch (error) {
    // Paid for by now: say so, rather than losing the settled payment behind a bare validation error.
    throw new Error(
      `the gateway settled x402 payment ${receipt.transaction ?? `(memo ${receipt.memo})`} but returned an invalid result: ${errorMessage(error)}`
    );
  }
  const { matches, result } = response;
  if (!matches && round.reuse) {
    // Paid for by now: report the settled payment instead of returning another round than the one bought.
    throw new Error(
      `the gateway settled x402 payment ${receipt.transaction ?? `(memo ${receipt.memo})`} for kept round ${round.reuse.roundId} (timestamp ${round.reuse.timestamp}) but returned another (roundId ${String(asRecord(outcome.body.data)?.roundId)}, sourceId ${String(result.sourceId)}, timestamp ${String(result.timestamp)})`
    );
  }
  if (!matches) {
    // Paid for by now: report the settled payment instead of returning a foreign aggregate.
    throw new Error(
      `the gateway settled x402 payment ${receipt.transaction ?? `(memo ${receipt.memo})`} but returned an aggregate for a different round (sourceId ${String(result.sourceId)}, timestamp ${String(result.timestamp)})`
    );
  }

  return { result, payment: receipt, ...(round.reuse ? { reuse: round.reuse } : {}) };
}

/** The first endpoint that quotes the round; the paid request goes to that endpoint only. */
async function requestQuote(
  endpoints: string[],
  body: Record<string, unknown>,
  signal?: AbortSignal
): Promise<{ endpoint: string; required: unknown }> {
  let lastError = "no gateway endpoint configured";

  for (const endpoint of endpoints) {
    let res: Response;
    try {
      signal?.throwIfAborted();
      res = await postExecute(endpoint, body, undefined, signal);
    } catch (error) {
      lastError = `${endpoint}: ${errorMessage(error)}`;
      continue;
    }
    if (res.status === 402) {
      return { endpoint, required: await readPaymentRequired(res) };
    }
    const message = await readErrorMessage(res);
    if (res.status === 400) {
      // Stale registry version, a malformed or non-canonical source: every gateway agrees.
      throw Object.assign(new Error(`x402 execute rejected: ${message}`), { status: 400 });
    }
    lastError = `${endpoint}: HTTP ${res.status}: ${message}`;
  }

  throw new Error(`no gateway returned an x402 payment quote (${lastError})`);
}

// Cache only public resolved addresses, never promises closing over request clients.
const discoveredAuthorities = new Map<string, Address>();

/** The authority whose Gateway PDA an endpoint serves: pinned in config, else read once from its `GET /v1/info`. */
export async function gatewayAuthority(
  ctx: Pick<X402RoundContext, "config" | "gateway">,
  endpoint: string
): Promise<Address> {
  const pinned = ctx.config.gatewayAuthorities[ctx.config.gatewayEndpoints.indexOf(endpoint)];
  if (pinned) return address(pinned);
  const cached = discoveredAuthorities.get(endpoint);
  if (cached) return cached;
  const info = await requireMethod<[string], Promise<{ gatewayAuthority: string }>>(ctx.gateway, "fetchGatewayInfo")(endpoint);
  const authority = parseSolanaPubkey(info.gatewayAuthority, "gateway authority");
  discoveredAuthorities.set(endpoint, authority);
  return authority;
}

/**
 * A round's chain reads (registry selection, ProtocolConfig pricing) are reused for PLAN_READS_TTL_MS
 * and a gateway's 402 quote for the same request body for QUOTE_TTL_MS, so a repeat round goes
 * straight to the paid request. Nothing reused can cost money: the gateway verifies the payment
 * against its own current terms before anything is reserved, a stale registry version is a 400 and
 * a stale quote fails verification here or at the gateway (402). Such a failure before signing
 * runs the round once more on fresh reads (`withFreshReads`); any failed paid request drops them all.
 */
const PLAN_READS_TTL_MS = 30_000;
const QUOTE_TTL_MS = 5 * 60_000;
const MAX_REUSED_QUOTES = 256;

interface RegistrySelection {
  registryVersion: number;
  redundancyBuffer: number;
  /** The lowest quorum a round of this version may have. ProtocolConfig's `min_signers` is the next version's. */
  minSignatures: number;
  /** Nodes the committee is drawn over; empty slots are not counted. */
  liveNodes: number;
}
interface Reused<T> {
  at: number;
  value: Promise<T>;
}

let reusedRegistries = new WeakMap<object, Reused<RegistrySelection>>();
let reusedPricing = new WeakMap<object, Map<string, Reused<X402Pricing>>>();
const reusedQuotes = new Map<string, { at: number; endpoint: string; required: unknown }>();

/** Whether this attempt may reuse earlier reads (`fresh` false), and whether it did (`reused`). */
interface Reads {
  fresh: boolean;
  reused: boolean;
}

/** Drops every reused read and quote. */
export function forgetX402Reads(): void {
  reusedRegistries = new WeakMap();
  reusedPricing = new WeakMap();
  reusedQuotes.clear();
}

function reuse<T>(entry: Reused<T> | undefined, ttlMs: number, reads: Reads): Promise<T> | undefined {
  if (reads.fresh || !entry || Date.now() - entry.at >= ttlMs) return undefined;
  reads.reused = true;
  return entry.value;
}

function remember<T>(value: Promise<T>, store: (entry: Reused<T>) => void, drop: (entry: Reused<T>) => void): Promise<T> {
  const entry = { at: Date.now(), value };
  store(entry);
  value.catch(() => drop(entry));
  return value;
}

/** What this server reads from the SDK's `RegistryView`. */
interface RegistryRead {
  version: number;
  redundancyBuffer: number;
  minSignatures: number;
  nodes: unknown[];
}

function readRegistrySelection(solana: Record<string, unknown>, reads: Reads): Promise<RegistrySelection> {
  const registries = reusedRegistries;
  return (
    reuse(registries.get(solana), PLAN_READS_TTL_MS, reads) ??
    remember(
      requireMethod<[], Promise<RegistryRead>>(solana, "readRegistry")().then((registry) => ({
        registryVersion: registry.version,
        redundancyBuffer: registry.redundancyBuffer,
        minSignatures: registry.minSignatures,
        liveNodes: registry.nodes.filter((node) => node !== null).length
      })),
      (entry) => registries.set(solana, entry),
      (entry) => registries.get(solana) === entry && registries.delete(solana)
    )
  );
}

function readPricing(connection: X402RoundContext["connection"], programId: Address, reads: Reads): Promise<X402Pricing> {
  let byProgram = reusedPricing.get(connection);
  if (!byProgram) {
    byProgram = new Map();
    reusedPricing.set(connection, byProgram);
  }
  const pricing = byProgram;
  return (
    reuse(pricing.get(programId), PLAN_READS_TTL_MS, reads) ??
    remember(
      readX402Pricing(connection, programId),
      (entry) => pricing.set(programId, entry),
      (entry) => pricing.get(programId) === entry && pricing.delete(programId)
    )
  );
}

/** The gateway's 402 quote for `body`, reused for QUOTE_TTL_MS. */
async function quoteRound(
  endpoints: string[],
  body: Record<string, unknown>,
  signal: AbortSignal | undefined,
  reads: Reads
): Promise<{ endpoint: string; required: unknown }> {
  // A request that accepts an older value is quoted whatever the gateway keeps at that moment, so its
  // quote is never reused: a reused one would offer a round that has aged since, or miss a newer one.
  if (body.max_age_ms !== undefined) return requestQuote(endpoints, body, signal);
  const key = JSON.stringify([endpoints, body]);
  const cached = reusedQuotes.get(key);
  if (!reads.fresh && cached && Date.now() - cached.at < QUOTE_TTL_MS) {
    reads.reused = true;
    return { endpoint: cached.endpoint, required: structuredClone(cached.required) };
  }
  const quote = await requestQuote(endpoints, body, signal);
  reusedQuotes.delete(key);
  reusedQuotes.set(key, { at: Date.now(), endpoint: quote.endpoint, required: structuredClone(quote.required) });
  if (reusedQuotes.size > MAX_REUSED_QUOTES) {
    const oldest = reusedQuotes.keys().next().value;
    if (oldest !== undefined) reusedQuotes.delete(oldest);
  }
  return quote;
}

const STALE_READ = Symbol("x402 stale read");

/** Marks an error raised on reused reads as one that fresh reads may not raise. */
function staleIfReused(reads: Reads, error: unknown): unknown {
  if (reads.reused && error instanceof Error) Object.defineProperty(error, STALE_READ, { value: true });
  return error;
}

/**
 * Runs `attempt` on reused reads, and once more on fresh ones when it failed in a way a stale read
 * explains: a check here marked by `staleIfReused`, or the gateway refusing the request (HTTP 400, a
 * registry version it no longer serves). Only for work before signing: nothing is spent by then.
 */
async function withFreshReads<T>(ctx: Pick<X402RoundContext, "lifecycle">, attempt: (reads: Reads) => Promise<T>): Promise<T> {
  const reads: Reads = { fresh: false, reused: false };
  try {
    return await attempt(reads);
  } catch (error) {
    const stale =
      error instanceof Error && ((error as { [STALE_READ]?: boolean })[STALE_READ] === true || (error as { status?: unknown }).status === 400);
    if (!reads.reused || !stale || ctx.lifecycle?.signal.aborted) throw error;
    forgetX402Reads();
    return attempt({ fresh: true, reused: false });
  }
}

const clusterNetworks = new WeakMap<object, Promise<string>>();

/** CAIP-2 id of the SOLANA_RPC cluster: `solana:` + the first 32 chars of its genesis hash. */
export function clusterNetwork(connection: Pick<Connection, "getGenesisHash">): Promise<string> {
  let pending = clusterNetworks.get(connection);
  if (!pending) {
    pending = connection.getGenesisHash().then((hash) => `solana:${hash.slice(0, 32)}`);
    pending.catch(() => clusterNetworks.delete(connection));
    clusterNetworks.set(connection, pending);
  }
  return pending;
}

/**
 * The gateway assigns the round's timestamp; a caller sends none. `sourceId` is the optional guard: the
 * gateway derives the ID itself and refuses the request (400, canonicalization mismatch) if it differs
 * from the one derived here, so the payment memo below can never name a different source.
 */
function executeBody(plan: RoundPlan): Record<string, unknown> {
  return {
    signatures_required: plan.signaturesRequired,
    registry_version: plan.registryVersion,
    source: plan.source,
    sourceId: `0x${plan.sourceId}`,
    ...(plan.maxAgeMs > 0 ? { max_age_ms: plan.maxAgeMs } : {})
  };
}

function postExecute(endpoint: string, body: Record<string, unknown>, paymentHeader?: string, signal?: AbortSignal): Promise<Response> {
  return fetch(`${trimSlash(endpoint)}/v1/x402/execute`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(paymentHeader ? { "PAYMENT-SIGNATURE": paymentHeader } : {})
    },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {})
  });
}

/** The PAYMENT-REQUIRED header is canonical; the body carries the same object. */
async function readPaymentRequired(res: Response): Promise<unknown> {
  const fromHeader = decodeHeader(res.headers.get("PAYMENT-REQUIRED"));
  if (fromHeader) {
    return fromHeader;
  }
  try {
    return await res.json();
  } catch {
    return undefined;
  }
}

function decodeHeader(value: string | null): Record<string, unknown> | undefined {
  if (!value) {
    return undefined;
  }
  try {
    return asRecord(JSON.parse(Buffer.from(value, "base64").toString("utf8")));
  } catch {
    return undefined;
  }
}

/** The kept round an unverified quote names (`extensions.reuse`), shape-checked only. */
function quotedKeptRound(envelope: Record<string, unknown>): Record<string, unknown> | undefined {
  const reuse = asRecord(asRecord(envelope.extensions)?.reuse);
  if (!reuse) return undefined;
  const { roundId, timestamp, ageMs } = reuse;
  if (typeof roundId !== "string" || !/^[0-9a-fA-F]{64}$/.test(roundId) || !Number.isSafeInteger(timestamp)) {
    throw new Error("Invalid kept-round quote (extensions.reuse)");
  }
  return {
    roundId: `0x${roundId.toLowerCase()}`,
    timestamp,
    ...(Number.isSafeInteger(ageMs) ? { gatewayAgeMs: ageMs } : {})
  };
}

/** A verified kept-round quote as the tools report it. */
export function reuseSummary(reuse: VerifiedReuse, freshPriceAtomic?: bigint): Record<string, unknown> {
  return {
    roundId: `0x${reuse.roundId}`,
    timestamp: reuse.timestamp,
    ageMs: reuse.ageMs,
    maxAgeMs: reuse.maxAgeMs,
    ...(freshPriceAtomic !== undefined ? { freshRoundPriceAtomicUsdc: freshPriceAtomic.toString() } : {})
  };
}

/** The 402's resource description, echoed in the payload; descriptive only. */
function describedResource(required: unknown): Record<string, string> | undefined {
  const resource = asRecord(asRecord(required)?.resource);
  if (typeof resource?.url !== "string") {
    return undefined;
  }
  const out: Record<string, string> = { url: resource.url };
  for (const field of ["description", "mimeType"]) {
    const value = resource[field];
    if (typeof value === "string") out[field] = value;
  }
  return out;
}

function parseGatewayStatus(raw: unknown): X402GatewayStatus {
  const record = asRecord(raw) ?? {};
  const text = (field: string): string => {
    const value = record[field];
    if (typeof value !== "string" || value.length === 0) {
      throw new Error(`GET /v1/x402/status returned a malformed ${field}`);
    }
    return value;
  };
  const quotedNextPrice = text("quotedNextPrice");
  if (!/^\d+$/.test(quotedNextPrice)) {
    throw new Error("GET /v1/x402/status returned a malformed quotedNextPrice");
  }
  const pendingTickets = record.pendingTickets;
  if (typeof pendingTickets !== "number" || !Number.isInteger(pendingTickets) || pendingTickets < 0) {
    throw new Error("GET /v1/x402/status returned a malformed pendingTickets");
  }

  return {
    gateway: text("gateway"),
    authority: text("authority"),
    payTo: text("payTo"),
    treasuryAta: text("treasuryAta"),
    quotedNextPrice,
    pendingTickets
  };
}

async function readErrorMessage(res: Response): Promise<string> {
  try {
    const text = (await res.text()).trim();
    if (!text) return `HTTP ${res.status}`;
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      const message = parsed.error ?? parsed.message ?? parsed.detail;
      if (typeof message === "string" && message.trim()) return message.trim();
    } catch {
      // fall back to raw body
    }
    return text;
  } catch {
    return `HTTP ${res.status}`;
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function trimSlash(endpoint: string): string {
  return endpoint.replace(/\/$/, "");
}
