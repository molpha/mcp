import { web3 } from "@anchor-lang/core";
import {
  allSignaturesValid,
  checkBinding,
  decodeWire,
  fromBase64,
  marketPda,
  bindingPda,
  nextCandleStart,
  RESOLVER_PROGRAM_ID,
  signedWire,
  summarize,
  templateMarketSpec,
  toBase64,
  type BindingView
} from "@molpha/pm-markets";
import type { MarketAccount } from "@pm-amm/sdk";
import { createKeyPairFromBytes, signBytes } from "@solana/kit";
import { Connection, Keypair } from "@solana/web3.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadChallengeKeys } from "../../src/challenge.js";
import type { RequestContext, ToolDependencies } from "../../src/clients.js";
import { loadConfig } from "../../src/config.js";
import { normalizeError } from "../../src/errors.js";
import { DEVNET_GENESIS, resetMarketCounters, signUnsigned, toGatewayAttestation, checkRound, type LoadedMarket } from "../../src/markets.js";
import { MemorySigner } from "../../src/signer/backends/memory.js";
import { parseClosesAt, specFor } from "../../src/tools/markets.js";
import { callTool, callToolError } from "./tool-harness.js";

const loaded = vi.hoisted(() => ({ market: undefined as unknown }));
vi.mock("@molpha/pm-markets", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@molpha/pm-markets")>();
  return { ...actual, readMarket: vi.fn(async () => loaded.market ?? null) };
});

const BN = (await import("@anchor-lang/core")).default.BN;
const NOW = Math.floor(Date.now() / 1000);
const MINT = new web3.PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
const keypair = Keypair.generate();
const signer = await MemorySigner.fromSecretKey(keypair.secretKey);
const creator = new web3.PublicKey(signer.publicKey);

interface Sent {
  wires: Uint8Array[];
  simulated: unknown[];
}

/** A connection that answers what the market tools read, and records what they send. */
function fakeConnection(sent: Sent, genesis = DEVNET_GENESIS): Connection {
  const connection = new Connection("http://rpc.test", "confirmed");
  const mint = Buffer.alloc(82);
  mint[44] = 6;
  Object.assign(connection, {
    getGenesisHash: async () => genesis,
    getAccountInfo: async () => ({ data: mint, owner: web3.SystemProgram.programId, lamports: 1, executable: false }),
    getMultipleAccountsInfo: async (keys: web3.PublicKey[]) => keys.map(() => null),
    getLatestBlockhash: async () => ({ blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1_000 }),
    getBlockHeight: async () => 10,
    sendRawTransaction: async (wire: Uint8Array) => {
      sent.wires.push(Uint8Array.from(wire));
      return "sig-" + sent.wires.length;
    },
    getSignatureStatuses: async () => ({ value: [{ confirmationStatus: "confirmed", err: null }] })
  });
  return connection;
}

function contextFor(connection: Connection, withSigner = true): RequestContext {
  return {
    config: loadConfig({ SOLANA_RPC: "http://rpc.test", GATEWAY_ENDPOINTS: "http://gateway.test" }),
    connection,
    gateway: {},
    solana: {},
    ...(withSigner ? { signer } : {})
  } as RequestContext;
}

/** A market as the chain would hold it: a template's source, or (unpinned) an edited copy. */
function marketFixture(opts: { pinned: boolean; closesInSecs?: number }): LoadedMarket {
  const closes = Math.floor((NOW + (opts.closesInSecs ?? 7200)) / 3600) * 3600;
  const spec = templateMarketSpec(
    { coin: "SOL", interval: "1h", closesAt: closes, op: "gt", threshold: "67.16", fallbackResolver: creator, collateralMint: MINT, marketId: 7n },
    closes - 3600 - 600 < NOW ? closes - 3600 : NOW
  );
  const market = marketPda(spec.marketId);
  const preimage = opts.pinned ? spec.source.bytes : new TextEncoder().encode(new TextDecoder().decode(spec.source.bytes).replace("startTime", "endTime"));
  const binding: BindingView = {
    address: bindingPda(RESOLVER_PROGRAM_ID, market),
    market,
    creator,
    sourceId: spec.source.id,
    marketId: spec.marketId,
    endTs: spec.endTs,
    valueKind: "int256",
    ruleOp: "gt",
    ruleThreshold: spec.threshold,
    minSignatures: 3,
    observeAfter: spec.endTs + 60,
    fallbackResolver: creator,
    fallbackAfter: spec.endTs + 60 + 86_400,
    status: "live",
    voidValues: [],
    preimage
  };
  const account = {
    authority: creator,
    marketId: new BN(7),
    collateralMint: MINT,
    yesMint: web3.Keypair.generate().publicKey,
    noMint: web3.Keypair.generate().publicKey,
    vault: web3.Keypair.generate().publicKey,
    startTs: new BN(NOW - 60),
    endTs: new BN(spec.endTs),
    lZero: new BN(1),
    reserveYes: new BN(1),
    reserveNo: new BN(1),
    lastAccrualTs: new BN(NOW),
    resolved: false,
    winningSide: 0,
    initialPriceBps: 5000,
    name: Array.from(Buffer.from(spec.name.padEnd(64, "\0")))
  } as unknown as MarketAccount;
  return { summary: summarize(binding, account, NOW), binding, account };
}

let sent: Sent;
let deps: ToolDependencies;
const fetchMock = vi.fn();

beforeEach(() => {
  sent = { wires: [], simulated: [] };
  const connection = fakeConnection(sent);
  deps = { getContext: async () => contextFor(connection) };
  loaded.market = undefined;
  resetMarketCounters();
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (_url: string, init?: { body?: string }) => {
    sent.simulated.push(JSON.parse(init?.body ?? "{}"));
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { value: { err: null, logs: ["Program log: ok"], unitsConsumed: 171_000 } } }));
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  delete process.env.MOLPHA_MARKET_MAX_CREATES_PER_DAY;
  delete process.env.MOLPHA_MARKET_MAX_LIQUIDITY_USDC;
});

describe("market specs come from template parameters only", () => {
  const markets = { resolverProgram: RESOLVER_PROGRAM_ID, collateralMint: MINT, explicit: false, maxTradeAtomic: 0n, maxLiquidityAtomic: 0n, maxCreatesPerDay: 5 };

  it("with no close given, picks the next candle closing at least 10 minutes ahead, and the source is pinned", () => {
    const now = 1_796_383_000; // 10:56:40 UTC: the 10:00 candle closes in 3m20s, too soon
    const spec = specFor({ coin: "SOL", interval: "1h", op: "gt", threshold: "67.16" }, creator, markets, now);
    expect(spec.endTs).toBe(nextCandleStart("1h", now * 1000) / 1000 + 3600);
    expect(spec.endTs - now).toBeGreaterThanOrEqual(600);
    expect(checkBinding({ preimage: spec.source.bytes, endTs: spec.endTs, valueKind: "int256", voidValues: [] }).pinned).toBe(true);
    expect(spec.fallbackResolver.equals(creator)).toBe(true);
  });

  it("takes closesAt as unix seconds or ISO 8601", () => {
    expect(parseClosesAt("2026-12-05T15:00:00Z")).toBe(Date.parse("2026-12-05T15:00:00Z") / 1000);
    expect(parseClosesAt("1796385600")).toBe(1_796_385_600);
    expect(parseClosesAt(1_796_385_600)).toBe(1_796_385_600);
    expect(() => parseClosesAt("tomorrow")).toThrow(/ISO 8601/);
  });

  it("refuses what the program or pm-AMM would, as invalid_input", () => {
    const err = (() => {
      try {
        specFor({ coin: "SOL", interval: "1h", op: "gt", threshold: "67.123456" }, creator, markets);
      } catch (e) {
        return normalizeError(e);
      }
    })();
    expect(err).toMatchObject({ code: "invalid_input", message: expect.stringContaining("4 decimals") });
  });
});

describe("the pinning gate", () => {
  it("lists a template market as pinned and an edited source as not", () => {
    expect(marketFixture({ pinned: true }).summary).toMatchObject({ pinned: true, template: "hl.candle.close@1" });
    expect(marketFixture({ pinned: false }).summary).toMatchObject({ pinned: false, template: null });
  });

  it("trade_market, resolve_market and redeem_market refuse an unpinned market before reading prices or paying", async () => {
    loaded.market = marketFixture({ pinned: false });
    const market = (loaded.market as LoadedMarket).summary.market;
    for (const [tool, args] of [
      ["trade_market", { market, side: "yes", mode: "buy", amount: "1" }],
      ["resolve_market", { market }],
      ["redeem_market", { market }]
    ] as const) {
      const error = await callToolError(tool, args, deps);
      expect(error, tool).toMatchObject({ code: "unpinned_market", remediation: expect.stringContaining("pinned") });
    }
    expect(sent.wires).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("the hosted prepare tools refuse it too", async () => {
    loaded.market = marketFixture({ pinned: false });
    const market = (loaded.market as LoadedMarket).summary.market;
    const hosted = { ...deps, hosted: { challengeKeys: loadChallengeKeys({ MOLPHA_HTTP_CHALLENGE_SECRET: "ab".repeat(32) })! } };
    const wallet = creator.toBase58();
    expect(await callToolError("prepare_trade_market", { market, side: "no", mode: "buy", amount: "1", wallet }, hosted)).toMatchObject({ code: "unpinned_market" });
    expect(await callToolError("prepare_redeem_market", { market, wallet }, hosted)).toMatchObject({ code: "unpinned_market" });
  });

  it("resolve_market refuses a pinned market before its resolvable-from time, without asking the gateway", async () => {
    loaded.market = marketFixture({ pinned: true });
    const error = await callToolError("resolve_market", { market: (loaded.market as LoadedMarket).summary.market }, deps);
    expect(error).toMatchObject({ code: "market_not_resolvable" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("create_market", () => {
  const args = { coin: "SOL", interval: "1h", op: "gt", threshold: "67.16" };

  it("dry run: builds the one v1 transaction and simulates it, signing nothing", async () => {
    const out = await callTool("create_market", { ...args, dryRun: true }, deps);
    expect(out).toMatchObject({
      dryRun: true,
      template: "hl.candle.close@1",
      rule: "value > 67.16",
      creator: creator.toBase58(),
      fallbackResolver: creator.toBase58(),
      transaction: { version: 1, signers: [creator.toBase58()] },
      simulation: { ok: true, unitsConsumed: 171_000 }
    });
    expect(sent.wires).toHaveLength(0);
    expect(sent.simulated[0]).toMatchObject({ method: "simulateTransaction", params: [expect.any(String), { sigVerify: false }] });
  });

  it("live: sends the transaction signed over its v1 message, and the signature verifies", async () => {
    const out = await callTool("create_market", { ...args, liquidityUsdc: "10", dryRun: false }, deps);
    expect(out).toMatchObject({ dryRun: false, signature: "sig-1", liquidityUsdc: "10", createsToday: 1 });
    const decoded = decodeWire(sent.wires[0]!);
    expect(decoded.signers).toEqual([creator.toBase58()]);
    expect(await allSignaturesValid(decoded)).toBe(true);
  });

  it("refuses liquidity above the cap and creates past the daily cap, before signing", async () => {
    process.env.MOLPHA_MARKET_MAX_LIQUIDITY_USDC = "5";
    expect(await callToolError("create_market", { ...args, liquidityUsdc: "6", dryRun: false }, deps)).toMatchObject({ code: "market_cap_exceeded" });
    delete process.env.MOLPHA_MARKET_MAX_LIQUIDITY_USDC;
    process.env.MOLPHA_MARKET_MAX_CREATES_PER_DAY = "1";
    await callTool("create_market", { ...args, dryRun: false }, deps);
    expect(await callToolError("create_market", { ...args, dryRun: false }, deps)).toMatchObject({ code: "market_cap_exceeded" });
    expect(sent.wires).toHaveLength(1);
  });

  it("refuses to run off devnet unless the program ids are set", async () => {
    const offDevnet = { getContext: async () => contextFor(fakeConnection(sent, "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d")) };
    expect(await callToolError("create_market", { ...args, dryRun: true }, offDevnet)).toMatchObject({ code: "markets_unavailable" });
  });

  it("is locked to previews by MOLPHA_DRY_RUN", async () => {
    const connection = fakeConnection(sent);
    const locked = {
      getContext: async () => ({ ...contextFor(connection), config: loadConfig({ SOLANA_RPC: "http://rpc.test", MOLPHA_DRY_RUN: "true" }) }) as RequestContext
    };
    expect(await callToolError("create_market", { ...args, dryRun: false }, locked)).toMatchObject({ code: "dry_run_locked" });
  });
});

describe("signatures are checked before anything is sent", () => {
  it("a signer whose message signature is not ed25519 over the bytes is refused", async () => {
    const spec = specFor({ coin: "SOL", interval: "1h", op: "gt", threshold: "1" }, creator, {
      resolverProgram: RESOLVER_PROGRAM_ID, collateralMint: MINT, explicit: true, maxTradeAtomic: 0n, maxLiquidityAtomic: 0n, maxCreatesPerDay: 1
    });
    const { buildCreateMarket } = await import("@molpha/pm-markets");
    const tx = await buildCreateMarket(new Connection("http://rpc.test"), RESOLVER_PROGRAM_ID, creator, spec, { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1n });
    const wrong = { ...signer, publicKey: signer.publicKey, signMessage: async () => new Uint8Array(64).fill(7) };
    await expect(signUnsigned(wrong as never, tx)).rejects.toMatchObject({ code: "invalid_signature" });
    const wire = await signUnsigned(signer, tx);
    expect(await allSignaturesValid(decodeWire(wire))).toBe(true);
  });
});

describe("a paid round is checked against the binding before resolve is built", () => {
  const flat = (patch: Record<string, unknown>) => ({
    sourceId: "",
    valuePacked: `0x${"00".repeat(28)}000a3f00`,
    timestamp: 0,
    registryVersion: 5,
    signaturesRequired: 3,
    signersBitmap: `0x${"00".repeat(31)}07`,
    s: `0x${"11".repeat(32)}`,
    commitmentAddr: `0x${"22".repeat(20)}`,
    ...patch
  });

  it("maps MCP's flat result to the resolver's attestation, and refuses another source or a short quorum", () => {
    const m = marketFixture({ pinned: true, closesInSecs: -7200 });
    const sourceId = `0x${Buffer.from(m.binding.sourceId).toString("hex")}`;
    const ts = (m.binding.observeAfter + 5) * 1000;
    const a = toGatewayAttestation(flat({ sourceId, timestamp: ts }));
    expect(a.payload).toMatchObject({ registryVersion: 5, signaturesRequired: 3, timestamp: ts });
    expect(a.signature.commitment).toBe(`0x${"22".repeat(20)}`);
    expect(["yes", "no"]).toContain(checkRound(m, a, m.binding.observeAfter + 10));
    expect(() => checkRound(m, toGatewayAttestation(flat({ sourceId: `0x${"33".repeat(32)}`, timestamp: ts })), m.binding.observeAfter + 10)).toThrow(/WrongSource/);
    const short = toGatewayAttestation(flat({ sourceId, timestamp: ts, signersBitmap: `0x${"00".repeat(31)}03` }));
    expect(() => checkRound(m, short, m.binding.observeAfter + 10)).toThrow(expect.objectContaining({ code: "round_not_usable" }));
  });
});

describe("hosted prepare and send", () => {
  const keys = loadChallengeKeys({ MOLPHA_HTTP_CHALLENGE_SECRET: "cd".repeat(32) })!;
  const hostedDeps = () => ({ getContext: deps.getContext!, hosted: { challengeKeys: keys } });
  const create = { coin: "BTC", interval: "4h", op: "lt", threshold: "90000", wallet: creator.toBase58() };

  async function signPrepared(prepared: Record<string, unknown>, sk = keypair.secretKey) {
    const kp = await createKeyPairFromBytes(sk);
    const message = fromBase64(String(prepared.messageBytes));
    const sig = new Uint8Array(await signBytes(kp.privateKey, message));
    return toBase64(signedWire({ messageBytes: message, signers: [creator.toBase58()] }, { [creator.toBase58()]: sig }));
  }

  it("prepare_create_market returns the v1 create and a challenge; send_market_transaction sends exactly it", async () => {
    const prepared = await callTool("prepare_create_market", create, hostedDeps());
    expect(prepared).toMatchObject({ action: "create_market", version: 1, summary: { rule: "value < 90000", template: "hl.candle.close@1" } });
    const signedTransaction = await signPrepared(prepared);
    const out = await callTool("send_market_transaction", { challenge: prepared.challenge, signedTransaction }, hostedDeps());
    expect(out).toMatchObject({ action: "create_market", signature: "sig-1" });
    expect(toBase64(sent.wires[0]!)).toBe(signedTransaction);
  });

  it("refuses another transaction, a bad signature, and an expired challenge", async () => {
    const prepared = await callTool("prepare_create_market", create, hostedDeps());
    const other = await callTool("prepare_create_market", { ...create, threshold: "80000" }, hostedDeps());
    expect(await callToolError("send_market_transaction", { challenge: prepared.challenge, signedTransaction: await signPrepared(other) }, hostedDeps())).toMatchObject({
      code: "signed_transaction_mismatch"
    });
    const unsigned = String(prepared.unsignedTransaction);
    expect(await callToolError("send_market_transaction", { challenge: prepared.challenge, signedTransaction: unsigned }, hostedDeps())).toMatchObject({
      code: "signed_transaction_mismatch"
    });
    const signedTransaction = await signPrepared(prepared);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 120_000);
    expect(await callToolError("send_market_transaction", { challenge: prepared.challenge, signedTransaction }, hostedDeps())).toMatchObject({
      code: "transaction_expired"
    });
    expect(sent.wires).toHaveLength(0);
  });
});
