/**
 * Prediction markets settled by Molpha (pm-AMM + the Molpha resolver), through `@molpha/pm-markets`.
 *
 * Markets are only made from templates whose source fixes the data point in time (the candle's start is
 * inside the source document, so it is part of the source ID). The resolver program cannot see that: it
 * checks that the bound preimage hashes to the source ID, and that a round is signed after `observe_after`.
 * So every tool here that trades, resolves or redeems re-derives the stored preimage from a template first
 * and refuses a market whose source is not one (`unpinned_market`).
 */
import { web3 } from "@anchor-lang/core";
import {
  allSignaturesValid,
  buildResolve,
  decodeWire,
  isGatewayAttestation,
  preflight,
  readMarket,
  RESOLVER_PROGRAM_ID,
  signedWire,
  toBase64,
  type BindingView,
  type GatewayAttestation,
  type MarketSummary,
  type UnsignedTransaction
} from "@molpha/pm-markets";
import type { MarketAccount } from "@pm-amm/sdk";
import { VersionedTransaction } from "@solana/web3.js";
import { getMolphaProgramId, type RequestContext } from "./clients.js";
import { parseUsdcAtomic } from "./config.js";
import type { MolphaSigner } from "./signer/types.js";
import { readX402Pricing } from "./x402-payment.js";
import { clusterNetwork } from "./x402.js";

/** Devnet's genesis hash: the default program ids below are deployed there and nowhere else. */
export const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
/** Devnet as `clusterNetwork` names it (CAIP-2: the genesis hash's first 32 characters). */
export const DEVNET_NETWORK = `solana:${DEVNET_GENESIS.slice(0, 32)}`;
/** The devnet mock USDC the resolver's demo markets use (6 decimals). */
export const DEVNET_COLLATERAL_MINT = "3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ";

export interface MarketsConfig {
  resolverProgram: web3.PublicKey;
  collateralMint: web3.PublicKey;
  /** True when the program ids came from the environment: the devnet check is then skipped. */
  explicit: boolean;
  /** Collateral, 6-decimal atomic units. */
  maxTradeAtomic: bigint;
  maxLiquidityAtomic: bigint;
  maxCreatesPerDay: number;
}

export function loadMarketsConfig(env: NodeJS.ProcessEnv = process.env): MarketsConfig {
  const program = env.MOLPHA_MARKETS_RESOLVER_PROGRAM?.trim();
  const mint = env.MOLPHA_MARKETS_COLLATERAL_MINT?.trim();
  const creates = env.MOLPHA_MARKET_MAX_CREATES_PER_DAY?.trim();
  const maxCreatesPerDay = creates ? Number(creates) : 5;
  if (!Number.isInteger(maxCreatesPerDay) || maxCreatesPerDay < 0) {
    throw new Error("MOLPHA_MARKET_MAX_CREATES_PER_DAY must be a whole number");
  }
  return {
    resolverProgram: program ? new web3.PublicKey(program) : RESOLVER_PROGRAM_ID,
    collateralMint: new web3.PublicKey(mint || DEVNET_COLLATERAL_MINT),
    explicit: Boolean(program && mint),
    maxTradeAtomic: parseUsdcAtomic(env.MOLPHA_MARKET_MAX_TRADE_USDC?.trim() || undefined, 25_000_000n),
    maxLiquidityAtomic: parseUsdcAtomic(env.MOLPHA_MARKET_MAX_LIQUIDITY_USDC?.trim() || undefined, 100_000_000n),
    maxCreatesPerDay
  };
}

const marketError = (code: string, message: string, details?: unknown): Error =>
  Object.assign(new Error(message), { code, ...(details !== undefined ? { details } : {}) });

const checkedNetworks = new WeakMap<object, Promise<string>>();

/**
 * The market config for this context's cluster. The default program ids are devnet's, so on any other
 * cluster both MOLPHA_MARKETS_RESOLVER_PROGRAM and MOLPHA_MARKETS_COLLATERAL_MINT must be set.
 */
export async function marketsFor(context: Pick<RequestContext, "connection">, config = loadMarketsConfig()): Promise<MarketsConfig> {
  if (config.explicit) return config;
  let network = checkedNetworks.get(context.connection);
  if (!network) {
    network = clusterNetwork(context.connection);
    checkedNetworks.set(context.connection, network);
  }
  if ((await network) !== DEVNET_NETWORK) {
    throw marketError(
      "markets_unavailable",
      "The market tools default to the devnet deployment, and SOLANA_RPC is on another cluster. Set MOLPHA_MARKETS_RESOLVER_PROGRAM and MOLPHA_MARKETS_COLLATERAL_MINT for this cluster, or point SOLANA_RPC at devnet."
    );
  }
  return config;
}

export const pubkey = (value: string, what: string): web3.PublicKey => {
  try {
    return new web3.PublicKey(value);
  } catch {
    throw marketError("invalid_input", `${what} is not a Solana address`);
  }
};

export interface LoadedMarket {
  summary: MarketSummary;
  binding: BindingView;
  account: MarketAccount;
}

export async function loadMarket(context: Pick<RequestContext, "connection">, markets: MarketsConfig, market: string): Promise<LoadedMarket> {
  const found = await readMarket(context.connection, markets.resolverProgram, pubkey(market, "market"));
  if (!found) {
    throw marketError("market_not_found", `${market} is not a pm-AMM market bound to the Molpha resolver ${markets.resolverProgram.toBase58()}`);
  }
  return found;
}

/** Trade, resolve and redeem only touch markets whose source re-derives from a template. */
export function requirePinned(m: LoadedMarket): void {
  if (!m.summary.pinned) {
    throw marketError(
      "unpinned_market",
      `Refusing market ${m.summary.market}: its settlement source is not pinned to a fixed data point (${m.summary.issues.join("; ")}). A cranker could pick the round that settles it.`,
      { issues: m.summary.issues }
    );
  }
}

/** A mint's decimals (byte 44 of an SPL mint account). */
export async function mintDecimals(connection: web3.Connection, mint: web3.PublicKey): Promise<number> {
  const info = await connection.getAccountInfo(mint, "confirmed");
  if (!info || info.data.length < 45) throw new Error(`${mint.toBase58()} is not a token mint on this cluster`);
  return info.data[44]!;
}

/** A positive decimal string in a token's atomic units. */
export function toAtomic(amount: string, decimals: number, what: string): bigint {
  const text = amount.trim();
  const match = /^(\d+)(?:\.(\d+))?$/.exec(text);
  if (!match) throw marketError("invalid_input", `${what} must be a positive decimal number, e.g. "5" or "2.5"`);
  const fraction = match[2] ?? "";
  if (fraction.length > decimals) throw marketError("invalid_input", `${what} has more than ${decimals} decimals`);
  return BigInt(match[1]!) * 10n ** BigInt(decimals) + BigInt(fraction.padEnd(decimals, "0") || "0");
}

export function fromAtomic(amount: bigint, decimals: number): string {
  const negative = amount < 0n;
  const abs = negative ? -amount : amount;
  const unit = 10n ** BigInt(decimals);
  const fraction = (abs % unit).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${negative ? "-" : ""}${abs / unit}${fraction ? `.${fraction}` : ""}`;
}

// ---- Daily create counter -----------------------------------------------------------------------

const creates = { day: "", count: 0 };

export function resetMarketCounters(): void {
  creates.day = "";
  creates.count = 0;
}

export function createsToday(): number {
  return creates.day === new Date().toISOString().slice(0, 10) ? creates.count : 0;
}

/** Each create locks about 0.1 SOL of rent budget in the market, so creates are counted per day. */
export function checkCreateCap(markets: MarketsConfig, record: boolean): void {
  const day = new Date().toISOString().slice(0, 10);
  if (creates.day !== day) {
    creates.day = day;
    creates.count = 0;
  }
  if (creates.count >= markets.maxCreatesPerDay) {
    throw marketError(
      "market_cap_exceeded",
      `This server has created ${creates.count} markets today, its cap (MOLPHA_MARKET_MAX_CREATES_PER_DAY=${markets.maxCreatesPerDay}).`
    );
  }
  if (record) creates.count += 1;
}

export function checkAmountCap(atomic: bigint, capAtomic: bigint, what: string, env: string): void {
  if (atomic > capAtomic) {
    throw marketError(
      "market_cap_exceeded",
      `${what} of ${fromAtomic(atomic, 6)} is above this server's cap of ${fromAtomic(capAtomic, 6)} (${env}). Nothing was signed.`
    );
  }
}

// ---- RPC ----------------------------------------------------------------------------------------

/**
 * Simulates an unsigned transaction of any version through JSON-RPC (web3.js cannot read v1 messages).
 * Returns the program logs and the error, if any.
 */
export async function simulateWire(
  connection: web3.Connection,
  wire: Uint8Array
): Promise<{ err: unknown; logs: string[]; unitsConsumed?: number }> {
  const response = await fetch(connection.rpcEndpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "simulateTransaction",
      params: [toBase64(wire), { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed" }]
    })
  });
  const body = (await response.json()) as {
    error?: { message?: string };
    result?: { value?: { err?: unknown; logs?: string[] | null; unitsConsumed?: number } };
  };
  if (body.error) throw new Error(`simulateTransaction: ${body.error.message ?? "RPC error"}`);
  const value = body.result?.value ?? {};
  return {
    err: value.err ?? null,
    logs: value.logs ?? [],
    ...(typeof value.unitsConsumed === "number" ? { unitsConsumed: value.unitsConsumed } : {})
  };
}

/**
 * Signs a transaction the package built with this server's signer, checks every signature against the
 * message, and returns the wire bytes. v1 messages are signed as raw bytes (`signMessage`, ed25519 in every
 * backend); older versions go through the backend's own transaction signing. A backend whose message
 * signature is not a plain ed25519 signature over the bytes fails the check, and nothing is sent.
 */
export async function signUnsigned(signer: MolphaSigner, tx: UnsignedTransaction): Promise<Uint8Array> {
  if (tx.signers.length !== 1 || tx.signers[0] !== signer.publicKey) {
    throw new Error(`the transaction needs signatures from ${tx.signers.join(", ")}; this server signs as ${signer.publicKey}`);
  }
  let wire: Uint8Array;
  if (tx.version === 1) {
    wire = signedWire(tx, { [signer.publicKey]: await signer.signMessage(tx.messageBytes) });
  } else {
    const signed = await signer.signTransaction(VersionedTransaction.deserialize(tx.unsignedWire));
    wire = signed.serialize();
  }
  const decoded = decodeWire(wire);
  if (!sameBytes(decoded.messageBytes, tx.messageBytes) || !(await allSignaturesValid(decoded))) {
    throw marketError("invalid_signature", "the signer's signature does not verify over the transaction message; nothing was sent");
  }
  return wire;
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

export const sendTiming = { pollMs: 1_000, timeoutMs: 60_000 };

/** Sends signed wire bytes and waits for confirmation, by polling (no websocket held open). */
export async function sendAndConfirm(
  context: Pick<RequestContext, "connection" | "lifecycle">,
  wire: Uint8Array,
  what: string
): Promise<string> {
  const connection = context.connection;
  const { lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  if (context.lifecycle) context.lifecycle.effectStarted = true;
  const signature = await connection.sendRawTransaction(wire, { skipPreflight: false, preflightCommitment: "confirmed" });
  const deadline = Date.now() + sendTiming.timeoutMs;
  for (;;) {
    const { value } = await connection.getSignatureStatuses([signature]);
    const status = value[0];
    if (status?.err) throw new Error(`${what} transaction ${signature} failed on chain: ${JSON.stringify(status.err)}`);
    if (status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized") return signature;
    if (!status && (await connection.getBlockHeight("confirmed")) > lastValidBlockHeight) {
      throw new Error(`${what} transaction ${signature} expired without landing; build it again`);
    }
    if (Date.now() >= deadline) {
      throw Object.assign(new Error(`${what} transaction ${signature} was sent but is not confirmed yet; check it before retrying`), {
        code: "round_timeout"
      });
    }
    await new Promise((resolve) => setTimeout(resolve, sendTiming.pollMs));
  }
}

// ---- Resolution ---------------------------------------------------------------------------------

/** The market's bound source as the document a round request carries. */
export function boundSource(m: LoadedMarket): Record<string, unknown> {
  return JSON.parse(new TextDecoder().decode(m.binding.preimage)) as Record<string, unknown>;
}

export type SourcePreview = { ok: true; display: string; encoded: string } | { ok: false; reason: string };

/**
 * The gateway's free dry run of the source (no nodes, nothing signed): whether a paid round would get a
 * conclusive value now. A candle that is not yet closed, or a fallback, is caught here before paying.
 */
export async function previewSource(gateway: string, m: LoadedMarket, fetchImpl: typeof fetch = fetch): Promise<SourcePreview> {
  const response = await fetchImpl(`${gateway.replace(/\/+$/, "")}/v1/source/preview`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ source: boundSource(m) })
  });
  if (response.status !== 200) return { ok: false, reason: `the gateway's source preview answered HTTP ${response.status}` };
  const body = (await response.json()) as { data?: Record<string, any> };
  const data = body.data ?? {};
  if (data.error) return { ok: false, reason: `source preview failed at ${String(data.error.stage)}: ${String(data.error.message)}` };
  if (data.policy?.outcome === "inconclusive") return { ok: false, reason: "the source is inconclusive now: a round would sign its fallback" };
  const encoded = typeof data.value?.encoded === "string" ? data.value.encoded.replace(/^0x/, "").toLowerCase() : undefined;
  if (!encoded) return { ok: false, reason: "the source preview returned no value" };
  const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
  if (m.binding.voidValues.some((v) => hex(v) === encoded)) return { ok: false, reason: "the preview value is one of the binding's void values" };
  return { ok: true, display: String(data.value.display ?? ""), encoded: `0x${encoded}` };
}

/** The quorum to buy: the binding's minimum, and never below the protocol's x402 minimum. */
export async function resolveQuorum(context: Pick<RequestContext, "connection">, m: LoadedMarket): Promise<number> {
  const pricing = await readX402Pricing(context.connection, getMolphaProgramId());
  return Math.max(m.binding.minSignatures, pricing.minSigners);
}

/** A flat round result (MCP's normalized gateway response) as the attestation the resolver takes. */
export function toGatewayAttestation(result: Record<string, unknown>): GatewayAttestation {
  const a = {
    payload: {
      value: String(result.valuePacked ?? ""),
      sourceId: String(result.sourceId ?? ""),
      registryVersion: Number(result.registryVersion),
      signaturesRequired: Number(result.signaturesRequired),
      timestamp: Number(result.timestamp)
    },
    signature: {
      signature: String(result.s ?? ""),
      commitment: String(result.commitmentAddr ?? ""),
      signersBitmap: String(result.signersBitmap ?? "")
    }
  };
  if (!isGatewayAttestation(a)) throw new Error("the round result is not a complete signed attestation");
  return a;
}

/** `resolve`'s own checks on a signed round; refuses before anything is sent. */
export function checkRound(m: LoadedMarket, a: GatewayAttestation, nowSecs = Math.floor(Date.now() / 1000)): "yes" | "no" {
  const pf = preflight(m.binding, a, nowSecs);
  if (!pf.ok) throw marketError("round_not_usable", `the signed round cannot resolve this market: ${pf.reason}`, { retry: pf.retry, attestation: a });
  return pf.side;
}

export async function buildResolveFor(
  context: Pick<RequestContext, "connection">,
  markets: MarketsConfig,
  cranker: web3.PublicKey,
  m: LoadedMarket,
  a: GatewayAttestation
) {
  return buildResolve(context.connection, markets.resolverProgram, cranker, m.binding.market, a);
}

/** Why a market cannot be resolved now, or null when a round signed now may settle it. */
export function notResolvable(m: LoadedMarket, nowSecs = Math.floor(Date.now() / 1000)): string | null {
  if (m.summary.resolved) return `already resolved ${m.summary.winningSide?.toUpperCase()}`;
  if (nowSecs < m.summary.observeAfter) {
    return `a round must be signed at or after ${new Date(m.summary.observeAfter * 1000).toISOString()} (observe_after); it is ${new Date(nowSecs * 1000).toISOString()}`;
  }
  return null;
}

export const requireResolvable = (m: LoadedMarket): void => {
  const why = notResolvable(m);
  if (why) throw marketError("market_not_resolvable", `Market ${m.summary.market} cannot be resolved: ${why}.`);
};
