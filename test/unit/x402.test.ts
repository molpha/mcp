import { BN, BorshAccountsCoder, type Idl } from "@anchor-lang/core";
import { address, type Address } from "@solana/kit";
import {
  AccountState,
  findAssociatedTokenPda,
  getMintEncoder,
  getTokenEncoder,
  TOKEN_PROGRAM_ADDRESS
} from "@solana-program/token";
import { Keypair, PublicKey, Transaction, VersionedTransaction, type AccountInfo } from "@solana/web3.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getMolphaContext, getMolphaProgramId, type MolphaContext } from "../../src/clients.js";
import { type MolphaConfig } from "../../src/config.js";
import { normalizeError } from "../../src/errors.js";
import { recordX402Spend, resetGuardrailCounters, x402SpentToday } from "../../src/guardrails.js";
import { ROUND_TICK_MS } from "../../src/protocol.js";
import { requireSdkExport } from "../../src/sdk.js";
import { type MolphaSigner } from "../../src/signer/types.js";
import {
  conflictRetryDelayMs,
  executePreparedX402Round,
  executeX402Round,
  forgetX402Reads,
  fetchX402Status,
  prepareX402Round,
  previewX402Round,
  quoteX402Round,
  X402PaymentOutcomeUnknownError,
  X402PaymentRequiredError,
  type X402PaidRound,
  type X402SignerContext
} from "../../src/x402.js";
import {
  computeX402Price,
  deriveGatewayPda,
  deriveProtocolConfigPda,
  pullRoundId,
  verifyPaymentRequirements,
  x402RequestMemo,
  x402ReuseMemo,
  type ExpectedPayment,
  type ExpectedReuse
} from "../../src/x402-payment.js";
import { loadChallengeKeys, sealChallenge } from "../../src/challenge.js";
import { GOLDEN_SOURCE_ID, GOLDEN_CANONICAL, parseTestSource, priceSource, word, type TestSource } from "./sources.js";
import { callTool, callToolError, collectTools } from "./tool-harness.js";

vi.mock("../../src/clients.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/clients.js")>()),
  getMolphaContext: vi.fn()
}));

const programId = getMolphaProgramId();
const GENESIS_HASH = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const NETWORK = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
const COMPUTE_BUDGET = "ComputeBudget111111111111111111111111111111";
const MEMO_PROGRAM = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
const SETTLEMENT_TX = "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW";
const feedSource = priceSource({ url: "https://api.example.com/v1/finalized/rate", path: "$.rate" });
const source = feedSource.doc;
/** Bare lowercase hex, as the gateway's responses and request bodies spell it. */
const sourceId = feedSource.bareId;
const accountsCoder = new BorshAccountsCoder(requireSdkExport<Idl>("MOLPHA_IDL"));
// x402RoundBase 50_000 + (2 signatures + 1 redundancy) * 5
const PRICE = 50_015n;
/** The gateway's default reuse price (reuse.price_atomic). */
const REUSE_PRICE = "10000";

const randomAddress = (): Address => address(Keypair.generate().publicKey.toBase58());
const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64");

/** Registry version 3 as the SDK's `readRegistry` gives it: three live nodes and an empty slot. */
const registryView = (over: Record<string, unknown> = {}) => ({
  version: 3, nodeCount: 4, redundancyBuffer: 1, minSignatures: 2, nodes: [{ memberId: 1 }, null, { memberId: 2 }, { memberId: 3 }], ...over
});

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

function makeSigner(keypair: Keypair): MolphaSigner {
  const sign = <T extends Transaction | VersionedTransaction>(tx: T): T => {
    if (tx instanceof VersionedTransaction) tx.sign([keypair]);
    else tx.partialSign(keypair);
    return tx;
  };
  return {
    publicKey: address(keypair.publicKey.toBase58()),
    isAvailable: async () => true,
    signTransaction: async (tx) => sign(tx),
    signAllTransactions: async (txs) => txs.map(sign),
    signMessage: async () => new Uint8Array(64)
  };
}

async function programAccount(name: string, fields: Record<string, unknown>): Promise<AccountInfo<Buffer>> {
  const data = await accountsCoder.encode(name, fields);
  return { data, owner: new PublicKey(programId), lamports: 1, executable: false, rentEpoch: 0 };
}

function tokenProgramAccount(bytes: Uint8Array): AccountInfo<Buffer> {
  return { data: Buffer.from(bytes), owner: new PublicKey(TOKEN_PROGRAM_ADDRESS), lamports: 1, executable: false, rentEpoch: 0 };
}

function usdcAccount(mint: Address, owner: Address, amount: bigint): AccountInfo<Buffer> {
  return tokenProgramAccount(
    getTokenEncoder().encode({
      mint,
      owner,
      amount,
      delegate: null,
      state: AccountState.Initialized,
      isNative: null,
      delegatedAmount: 0,
      closeAuthority: null
    }) as Uint8Array
  );
}

interface FakeGatewayOptions {
  /** Mutates the advertised `accepts[0]`, as an untrusted gateway could. */
  tamper?: (offer: Record<string, unknown>) => void;
  /** Answers the unpaid request with this instead of a 402 quote. */
  quote?: () => Response;
  /** Overrides the answer to the Nth paid request. */
  onPaid?: (attempt: number) => Response | undefined;
  /** Overrides fields of the returned attestation payload. */
  data?: Record<string, unknown>;
  /** Extra fields of the returned `data`, beside `attestation`, `value` and `fresh` (for example `valuePreimage`). */
  top?: Record<string, unknown>;
  /** The packed value the gateway signs. Defaults to 42 at 8 decimals. */
  value?: string;
  /** Keeps one signed round and quotes it to a request with max_age_ms (signed-value reuse). */
  kept?: KeptRoundOptions;
}

interface KeptRoundOptions {
  /** The kept round's signed timestamp, unix ms. Defaults to 5 s before setup, on the tick grid. */
  timestamp?: number;
  /** The gateway's reuse price. Defaults to REUSE_PRICE. */
  price?: string;
  /** Quotes the kept round even to a request that sent no max_age_ms. */
  always?: boolean;
  /** Mutates the kept round's 402 body (`accepts[0]`, `extensions.reuse`), as an untrusted gateway could. */
  tamper?: (required: { accepts: Array<Record<string, unknown>>; extensions: { reuse: Record<string, unknown> } }) => void;
  /** Overrides fields of the served attestation payload, or of `data` beside it (for example `roundId`). */
  served?: { payload?: Record<string, unknown>; top?: Record<string, unknown> };
}

interface Env {
  ctx: X402SignerContext;
  payerKeypair: Keypair;
  endpoint: string;
  authority: Address;
  mint: Address;
  feePayer: Address;
  payer: Address;
  payerAta: Address;
  payToAta: Address;
  treasuryOwner: Address;
  gatewayPda: Address;
  fetch: ReturnType<typeof vi.fn>;
  connection: {
    getLatestBlockhash: ReturnType<typeof vi.fn>;
    getAccountInfo: ReturnType<typeof vi.fn>;
    getMultipleAccountsInfo: ReturnType<typeof vi.fn>;
    getBlockHeight: ReturnType<typeof vi.fn>;
  };
  quotes: Array<Record<string, unknown>>;
  payments: Array<{ endpoint: string; body: Record<string, unknown>; payload: Record<string, unknown>; tx: VersionedTransaction }>;
  memo: string;
  /** The kept round, when `gateway.kept` is set: its timestamp, ID (bare hex) and memo, as the gateway derives them. */
  kept?: { timestamp: number; roundId: string; memo: string; price: string };
}

let endpointCounter = 0;

async function setup(
  options: {
    pinned?: boolean;
    gatewayStatus?: "Active" | "Deactivated" | null;
    payerBalance?: bigint;
    caps?: Partial<MolphaConfig["x402"]>;
    unreachableFirst?: boolean;
    gateway?: FakeGatewayOptions;
    /** The source the fake gateway expects. Defaults to the module's price feed. */
    feed?: TestSource;
  } = {}
): Promise<Env> {
  const feed = options.feed ?? feedSource;
  const sourceId = feed.bareId;
  const { pinned = true, gatewayStatus = "Active", payerBalance = 5_000_000n } = options;
  endpointCounter += 1;
  const endpoint = `http://gateway-${endpointCounter}.test`;
  const unreachable = `http://unreachable-${endpointCounter}.test`;
  const payerKeypair = Keypair.generate();
  const signer = makeSigner(payerKeypair);
  const payer = signer.publicKey;
  const authority = randomAddress();
  const mint = randomAddress();
  const feePayer = randomAddress();
  const gatewayPda = await deriveGatewayPda(authority, programId);
  const [payerAta] = await findAssociatedTokenPda({ owner: payer, mint, tokenProgram: TOKEN_PROGRAM_ADDRESS });
  const treasuryOwner = await deriveProtocolConfigPda(programId);
  const [payToAta] = await findAssociatedTokenPda({ owner: treasuryOwner, mint, tokenProgram: TOKEN_PROGRAM_ADDRESS });

  const accounts = new Map<string, AccountInfo<Buffer>>();
  accounts.set(
    requireSdkExport<(program: string) => string>("protocolConfigPda")(programId),
    await programAccount("ProtocolConfig", {
      authority: new PublicKey(randomAddress()),
      usdc_mint: new PublicKey(mint),
      reward_per_signature: new BN(5),
      max_settlement_delay_seconds: new BN(300),
      challenger_bounty_bps: 100,
      minimum_node_deposit: new BN(1),
      withdrawal_cooldown_slots: new BN(1),
      x402_round_base: new BN(50_000),
      reward_liability: new BN(0),
      // Another value than the registry version's: this one is only for the next version.
      min_signers: 9,
      redundancy_buffer: 9,
      epoch_len_seconds: new BN(3600),
      ticket_grace_seconds: new BN(600),
      target_tickets_per_epoch: 2000,
      min_availability_bps: 8000,
      min_availability_samples: 50,
      protocol_fee_bps: 1000,
      pool_liability: new BN(0),
      protocol_reserved: new BN(0),
      bump: 255
    })
  );
  accounts.set(
    mint,
    tokenProgramAccount(
      getMintEncoder().encode({ mintAuthority: null, supply: 1_000_000_000n, decimals: 6, isInitialized: true, freezeAuthority: null }) as Uint8Array
    )
  );
  if (gatewayStatus) {
    accounts.set(
      gatewayPda,
      await programAccount("Gateway", {
        authority: new PublicKey(authority),
        ip: [127, 0, 0, 1],
        port: 8080,
        status: { [gatewayStatus]: {} },
        registered_at: new BN(1),
        bump: 255
      })
    );
  }
  accounts.set(payToAta, usdcAccount(mint, treasuryOwner, 1_000_000n));
  accounts.set(payerAta, usdcAccount(mint, payer, payerBalance));

  const connection = {
    getGenesisHash: vi.fn(async () => GENESIS_HASH),
    getLatestBlockhash: vi.fn(async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 100 })),
    getBlockHeight: vi.fn(async () => 40),
    getAccountInfo: vi.fn(async (key: PublicKey) => accounts.get(key.toBase58()) ?? null),
    getMultipleAccountsInfo: vi.fn(async (keys: PublicKey[]) => keys.map((key) => accounts.get(key.toBase58()) ?? null))
  };

  const memo = x402RequestMemo({
    programId,
    gatewayPda,
    sourceId: Buffer.from(sourceId, "hex"),
    signaturesRequired: 2,
    registryVersion: 3
  });

  const quotes: Env["quotes"] = [];
  const payments: Env["payments"] = [];
  const gw = options.gateway ?? {};
  let kept: Env["kept"];
  if (gw.kept) {
    const timestamp = gw.kept.timestamp ?? Math.floor((Date.now() - 5_000) / ROUND_TICK_MS) * ROUND_TICK_MS;
    const roundId = pullRoundId({ sourceId: Buffer.from(sourceId, "hex"), signaturesRequired: 2, registryVersion: 3, timestamp });
    kept = { timestamp, roundId, memo: x402ReuseMemo({ programId, gatewayPda, roundId }), price: gw.kept.price ?? REUSE_PRICE };
  }
  const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
    const href = String(url);
    if (href.startsWith(unreachable)) throw new TypeError("fetch failed");
    if (href.startsWith(`${endpoint}/v1/x402/status`)) {
      return jsonResponse(200, {
        gateway: gatewayPda,
        authority,
        payTo: treasuryOwner,
        treasuryAta: payToAta,
        quotedNextPrice: String(PRICE),
        pendingTickets: 0
      });
    }
    expect(href).toBe(`${endpoint}/v1/x402/execute`);

    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    // The gateway assigns the round's timestamp; a body that names one is from the old protocol.
    expect(Object.keys(body).filter((key) => key !== "max_age_ms").sort()).toEqual([
      "registry_version",
      "signatures_required",
      "source",
      "sourceId"
    ]);
    if (body.max_age_ms !== undefined) expect(Number.isInteger(body.max_age_ms) && Number(body.max_age_ms) > 0).toBe(true);
    // The gateway derives the ID itself and refuses a body whose sourceId differs, so the memo cannot name another source.
    expect(body.sourceId).toBe(`0x${sourceId}`);
    expect(body.source).toEqual(JSON.parse(feed.canonical));
    // What the gateway's service advertises for this body.
    const requirements = {
      scheme: "exact",
      network: NETWORK,
      amount: String(PRICE),
      asset: mint,
      payTo: treasuryOwner,
      maxTimeoutSeconds: 60,
      extra: { feePayer, memo }
    };
    const paymentHeader = (init?.headers as Record<string, string> | undefined)?.["PAYMENT-SIGNATURE"];
    // agentexec serveKept: a request with max_age_ms is quoted the kept round, at the reuse price, its memo naming it.
    const keptRequirements = kept && { ...requirements, amount: kept.price, extra: { feePayer, memo: kept.memo } };
    const quotesKept = kept !== undefined && (gw.kept?.always === true || body.max_age_ms !== undefined);

    if (!paymentHeader && quotesKept) {
      quotes.push(body);
      const required = {
        x402Version: 2,
        resource: { url: `${endpoint}/v1/x402/execute`, description: `Molpha signed value: kept round ${kept!.roundId}`, mimeType: "application/json" },
        accepts: [structuredClone(keptRequirements!) as Record<string, unknown>],
        extensions: { reuse: { roundId: kept!.roundId, timestamp: kept!.timestamp, ageMs: Math.max(0, Date.now() - kept!.timestamp) } as Record<string, unknown> }
      };
      gw.kept!.tamper?.(required);
      return jsonResponse(402, required, { "PAYMENT-REQUIRED": b64(required) });
    }

    if (!paymentHeader) {
      quotes.push(body);
      if (gw.quote) return gw.quote();
      const offer: Record<string, unknown> = structuredClone(requirements);
      gw.tamper?.(offer);
      const required = {
        x402Version: 2,
        resource: { url: `${endpoint}/v1/x402/execute`, description: "Molpha oracle round", mimeType: "application/json" },
        accepts: [offer]
      };
      return jsonResponse(402, required, { "PAYMENT-REQUIRED": b64(required) });
    }

    const payload = JSON.parse(Buffer.from(paymentHeader, "base64").toString("utf8")) as Record<string, unknown>;
    const tx = VersionedTransaction.deserialize(
      Buffer.from((payload.payload as { transaction: string }).transaction, "base64")
    );
    payments.push({ endpoint, body, payload, tx });
    const override = gw.onPaid?.(payments.length);
    if (override) return override;

    const acceptedMemo = (payload.accepted as { extra?: { memo?: string } }).extra?.memo;
    if (kept && acceptedMemo !== memo) {
      // A payment whose memo names the kept round buys that round's own attestation; nothing is dispatched.
      expect(payload.accepted).toEqual(keptRequirements);
      return jsonResponse(
        200,
        {
          status: "completed",
          data: {
            roundId: kept.roundId,
            attestation: {
              payload: {
                value: gw.value ?? word(42n * 10n ** 8n),
                sourceId,
                registryVersion: body.registry_version,
                signaturesRequired: body.signatures_required,
                timestamp: kept.timestamp,
                ...gw.kept?.served?.payload
              },
              signature: { signature: "11".repeat(32), commitment: "22".repeat(20), signersBitmap: "3", providerKeyId: 0 }
            },
            value: "42",
            fresh: false,
            ageMs: Math.max(0, Date.now() - kept.timestamp),
            ...gw.kept?.served?.top
          }
        },
        { "PAYMENT-RESPONSE": b64({ success: true, transaction: SETTLEMENT_TX, network: NETWORK, payer }) }
      );
    }

    // payment.Decode: the echoed requirements must equal the server's exactly.
    expect(payload.accepted).toEqual(requirements);
    return jsonResponse(
      200,
      {
        status: "completed",
        // The gateway's AttestationData: the signed struct is nested under `attestation`.
        data: {
          attestation: {
            payload: {
              value: gw.value ?? word(42n * 10n ** 8n),
              sourceId,
              registryVersion: body.registry_version,
              signaturesRequired: body.signatures_required,
              // Stamped by the gateway from its own clock, in unix milliseconds on the round tick grid.
              timestamp: Math.floor(Date.now() / ROUND_TICK_MS) * ROUND_TICK_MS,
              ...gw.data
            },
            signature: { signature: "11".repeat(32), commitment: "22".repeat(20), signersBitmap: "3", providerKeyId: 0 }
          },
          value: "42",
          fresh: true,
          ...gw.top
        }
      },
      { "PAYMENT-RESPONSE": b64({ success: true, transaction: SETTLEMENT_TX, network: NETWORK, payer }) }
    );
  });
  vi.stubGlobal("fetch", fetchMock);

  const endpoints = options.unreachableFirst ? [unreachable, endpoint] : [endpoint];
  const config: MolphaConfig = {
    gatewayEndpoints: endpoints,
    gatewayAuthorities: endpoints.map((url) => (pinned && url === endpoint ? authority : undefined)),
    solanaRpc: "http://solana.test",
    ownerKeypair: undefined,
    evmNetworks: [],
    starknetNetworks: [],
    guardrails: { maxExecutesPerDay: 100, dryRunDefault: false },
    x402: { maxPriceUsdcAtomic: 1_000_000n, maxSpendPerDayUsdcAtomic: 10_000_000n, ...options.caps }
  };

  const ctx: X402SignerContext = {
    config,
    connection: connection as unknown as X402SignerContext["connection"],
    signer,
    solana: { readRegistry: vi.fn(async () => registryView()) },
    gateway: { fetchGatewayInfo: vi.fn(async () => ({ gatewayAuthority: authority })) }
  };

  return {
    ctx,
    payerKeypair,
    endpoint,
    authority,
    mint,
    feePayer,
    payer,
    payerAta,
    payToAta,
    treasuryOwner,
    gatewayPda,
    fetch: fetchMock,
    connection,
    quotes,
    payments,
    memo,
    ...(kept ? { kept } : {})
  };
}

const round = { source, signaturesRequired: 2 };

beforeEach(() => {
  resetGuardrailCounters();
  forgetX402Reads();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("x402RequestMemo", () => {
  it("matches the memo the gateway advertises for its service-test fixture", async () => {
    // gateway internal/gateway/features/agentexec/service_test.go TestPaymentMemoGoldenVector:
    // authority PublicKey{4}, source sourcetest.New("https://example.com") (the canonical JSON below),
    // quorum 2, registry version 3, program MoLFnEbuMS5gWnXNfUMLAYSqRM3eQZKWRzjeMQfqbT3.
    const fixture = parseTestSource({
      v: "1",
      inputs: {
        px: {
          kind: "http",
          read: { method: "GET", url: "https://example.com", headers: {}, body: null },
          decode: { format: "json", fields: { price: { path: "$.price" } } }
        }
      },
      transform: { op: "rescale", args: [{ ref: "px.price" }], scale: "8", round: "halfEven" },
      assert: [],
      output: { type: "int256", decimals: "8" },
      aggregation: null
    });
    // The Go reference's bytes, not this SDK's own idea of them.
    expect(fixture.canonical).toBe(GOLDEN_CANONICAL);
    expect(fixture.sourceId).toBe(GOLDEN_SOURCE_ID);
    // The gateway's fake chain program id; independent of the SDK's default program address.
    const fixtureProgramId = address("MoLFnEbuMS5gWnXNfUMLAYSqRM3eQZKWRzjeMQfqbT3");
    const gatewayPda = await deriveGatewayPda(address("GcdayuLaLyrdmUu324nahyv33G5poQdLUEZ1nEytDeP"), fixtureProgramId);
    expect(gatewayPda).toBe("H6DDMmWivXh8GdBaxwsZQbwWXwKwPSx3SdmSyJV24yXd");

    expect(
      x402RequestMemo({
        programId: fixtureProgramId,
        gatewayPda,
        sourceId: Buffer.from(fixture.bareId, "hex"),
        signaturesRequired: 2,
        registryVersion: 3
      })
    ).toBe("da76b03111b932a5c6d137d7597fdce8fe7b09f36b6c0de6f19903fce1919ef6");
  });

  it("commits to the deployment, gateway, source, quorum, and registry version", () => {
    const base = {
      programId,
      gatewayPda: randomAddress(),
      sourceId: Buffer.from(sourceId, "hex"),
      signaturesRequired: 2,
      registryVersion: 3
    };
    const memos = [
      base,
      { ...base, programId: randomAddress() },
      { ...base, gatewayPda: randomAddress() },
      { ...base, sourceId: Buffer.alloc(32, 1) },
      { ...base, signaturesRequired: 3 },
      { ...base, registryVersion: 4 }
    ].map(x402RequestMemo);
    expect(new Set(memos).size).toBe(memos.length);
  });
});

describe("computeX402Price", () => {
  it("funds the whole selection, as settle_x402_round and the gateway quote do", () => {
    // gateway service_test.go: base 1000, reward 10, quorum 2, redundancy 1 → "1030".
    expect(computeX402Price({ x402RoundBase: 1000n, rewardPerSignature: 10n }, 2, 1)).toBe(1030n);
  });
});

describe("verifyPaymentRequirements", () => {
  const payer = randomAddress();
  const expected: ExpectedPayment = {
    network: NETWORK,
    payTo: randomAddress(),
    asset: randomAddress(),
    amount: 1030n,
    memo: "ab".repeat(32),
    payer
  };
  const feePayer = randomAddress();
  const offer = (): Record<string, unknown> => ({
    scheme: "exact",
    network: NETWORK,
    amount: "1030",
    asset: expected.asset,
    payTo: expected.payTo,
    maxTimeoutSeconds: 60,
    extra: { feePayer, memo: expected.memo }
  });
  const required = (mutate: (offer: Record<string, unknown>) => void = () => {}) => {
    const entry = offer();
    mutate(entry);
    return { x402Version: 2, resource: { url: "/v1/x402/execute" }, accepts: [entry] };
  };

  it("accepts the protocol payment and echoes the offer unchanged", () => {
    const verified = verifyPaymentRequirements(required(), expected);
    expect(verified.accepted).toEqual(offer());
    expect(verified.feePayer).toBe(feePayer);
    expect(verified.amount).toBe(1030n);
  });

  it.each<[string, (entry: Record<string, unknown>) => void, RegExp]>([
    ["another network", (entry) => (entry.network = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"), /no "exact" payment on/],
    ["another scheme", (entry) => (entry.scheme = "upto"), /no "exact" payment on/],
    ["another payTo", (entry) => (entry.payTo = randomAddress()), /payTo mismatch/],
    ["another asset", (entry) => (entry.asset = randomAddress()), /asset mismatch/],
    ["a higher amount", (entry) => (entry.amount = "1031"), /amount mismatch/],
    ["a lower amount", (entry) => (entry.amount = "1029"), /amount mismatch/],
    ["a non-decimal amount", (entry) => (entry.amount = "0x406"), /amount mismatch/],
    ["another round's memo", (entry) => (entry.extra = { feePayer, memo: "cd".repeat(32) }), /extra\.memo mismatch/],
    ["the signer as fee payer", (entry) => (entry.extra = { feePayer: payer, memo: expected.memo }), /must sponsor the fee/],
    ["no fee payer", (entry) => (entry.extra = { memo: expected.memo }), /extra\.feePayer is not a Solana address/],
    ["a non-string extra", (entry) => (entry.extra = { feePayer, memo: expected.memo, n: 1 }), /malformed extra/],
    ["no timeout", (entry) => delete entry.maxTimeoutSeconds, /malformed maxTimeoutSeconds/]
  ])("rejects %s", (_label, mutate, error) => {
    expect(() => verifyPaymentRequirements(required(mutate), expected)).toThrow(error);
  });

  it("rejects any x402Version other than 2", () => {
    expect(() => verifyPaymentRequirements({ ...required(), x402Version: 1 }, expected)).toThrow(/unsupported x402Version/);
    expect(() => verifyPaymentRequirements(undefined, expected)).toThrow(/unsupported x402Version/);
  });
});

describe("executeX402Round", () => {
  it("pays the verified quote with an exact-SVM transfer and returns the round with its receipt", async () => {
    const env = await setup();

    const { result, payment } = await executeX402Round(env.ctx, round);

    expect(result).toMatchObject({ sourceId, value: "42", registryVersion: 3, signaturesRequired: 2 });
    expect(env.quotes).toHaveLength(1);
    expect(env.payments).toHaveLength(1);
    const [paid] = env.payments;
    expect(paid!.body).toEqual(env.quotes[0]);
    expect(env.quotes[0]).toMatchObject({ signatures_required: 2, registry_version: 3 });
    expect(payment).toEqual({
      endpoint: env.endpoint,
      network: NETWORK,
      payer: env.payer,
      payTo: env.treasuryOwner,
      asset: env.mint,
      amountAtomicUsdc: String(PRICE),
      feePayer: env.feePayer,
      memo: env.memo,
      transaction: SETTLEMENT_TX
    });
    expect(paid!.payload).toMatchObject({ x402Version: 2, resource: { url: `${env.endpoint}/v1/x402/execute` } });

    // The facilitator's exact-SVM checks: v0, it pays the fee and has not signed yet,
    // only it and the payer sign, and the layout is limit, price, TransferChecked, memo.
    const { tx } = paid!;
    const keys = tx.message.staticAccountKeys.map((key) => key.toBase58());
    expect(tx.version).toBe(0);
    expect(tx.message.header.numRequiredSignatures).toBe(2);
    expect(keys.slice(0, 2)).toEqual([env.feePayer, env.payer]);
    expect(tx.signatures[0]!.every((byte) => byte === 0)).toBe(true);
    expect(tx.signatures[1]!.some((byte) => byte !== 0)).toBe(true);

    const instructions = tx.message.compiledInstructions.map((ix) => ({
      program: keys[ix.programIdIndex],
      accounts: ix.accountKeyIndexes.map((index) => keys[index]),
      data: Buffer.from(ix.data)
    }));
    expect(instructions.map((ix) => ix.program)).toEqual([COMPUTE_BUDGET, COMPUTE_BUDGET, TOKEN_PROGRAM_ADDRESS, MEMO_PROGRAM]);
    expect(instructions[0]!.data[0]).toBe(2);
    expect(instructions[1]!.data[0]).toBe(3);
    expect(instructions[1]!.data.readBigUInt64LE(1)).toBeLessThanOrEqual(5_000_000n);
    const transfer = instructions[2]!;
    expect(transfer.data[0]).toBe(12); // TransferChecked
    expect(transfer.data.readBigUInt64LE(1)).toBe(PRICE);
    expect(transfer.data[9]).toBe(6);
    expect(transfer.accounts).toEqual([env.payerAta, env.mint, env.payToAta, env.payer]);
    expect(instructions[3]!.accounts).toEqual([]);
    expect(instructions[3]!.data.toString("utf8")).toBe(env.memo);

    expect(x402SpentToday()).toBe(PRICE);
  });

  it("discovers an unpinned gateway authority and pays it once its Gateway account is Active", async () => {
    const env = await setup({ pinned: false });

    await executeX402Round(env.ctx, round);

    expect(env.ctx.gateway.fetchGatewayInfo).toHaveBeenCalledWith(env.endpoint);
    expect(env.payments).toHaveLength(1);
  });

  it.each([
    ["unregistered", null, /no registered Molpha gateway/],
    ["deactivated", "Deactivated", /not an Active gateway/]
  ] as const)("refuses to pay an unpinned %s gateway authority", async (_label, gatewayStatus, error) => {
    const env = await setup({ pinned: false, gatewayStatus });

    await expect(executeX402Round(env.ctx, round)).rejects.toThrow(error);
    expect(env.payments).toHaveLength(0);
  });

  it.each<[string, (offer: Record<string, unknown>) => void, RegExp]>([
    ["a payTo other than the protocol treasury (e.g. the gateway authority)", (offer) => (offer.payTo = randomAddress()), /payTo mismatch/],
    ["another asset", (offer) => (offer.asset = randomAddress()), /asset mismatch/],
    ["a price above the protocol price", (offer) => (offer.amount = String(PRICE + 1n)), /amount mismatch/],
    ["another network", (offer) => (offer.network = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"), /no "exact" payment/],
    [
      "a memo for another round",
      (offer) => ((offer.extra as Record<string, string>).memo = "cd".repeat(32)),
      /extra\.memo mismatch/
    ]
  ])("signs nothing for a 402 with %s", async (_label, tamper, error) => {
    const env = await setup({ gateway: { tamper } });

    await expect(executeX402Round(env.ctx, round)).rejects.toThrow(error);
    expect(env.payments).toHaveLength(0);
    expect(x402SpentToday()).toBe(0n);
    // Nothing was reused, so a mismatch is the gateway's answer, not a stale read: asked once.
    expect(env.quotes).toHaveLength(1);
  });

  it("refuses a round above the per-round cap before contacting any gateway", async () => {
    const env = await setup({ caps: { maxPriceUsdcAtomic: PRICE - 1n } });

    await expect(executeX402Round(env.ctx, round)).rejects.toThrow(/per-round price cap reached/);
    expect(env.fetch).not.toHaveBeenCalled();
  });

  it("refuses once the daily spend cap is used up", async () => {
    recordX402Spend(10_000_000n);
    const env = await setup();

    await expect(executeX402Round(env.ctx, round)).rejects.toThrow(/daily spend cap reached/);
    expect(env.payments).toHaveLength(0);
  });

  it("refuses a quorum below the registry version's minimum before contacting any gateway", async () => {
    const env = await setup();

    await expect(executeX402Round(env.ctx, { source, signaturesRequired: 1 })).rejects.toThrow(/below the minimum of 2 for registry version 3/);
    expect(env.fetch).not.toHaveBeenCalled();
  });

  it("counts live nodes, not slots, when it refuses a quorum that is too high", async () => {
    const env = await setup();

    // Four slots, one of them empty.
    await expect(executeX402Round(env.ctx, { source, signaturesRequired: 4 })).rejects.toThrow(/exceeds the 3 nodes of registry version 3/);
    expect(env.fetch).not.toHaveBeenCalled();
  });

  it("refuses before signing when the signer's USDC does not cover the round", async () => {
    const env = await setup({ payerBalance: PRICE - 1n });

    await expect(executeX402Round(env.ctx, round)).rejects.toThrow(/insufficient USDC/);
    expect(env.payments).toHaveLength(0);
    expect(x402SpentToday()).toBe(0n);
  });

  it("does not pay again when the gateway rejects the payment", async () => {
    const env = await setup({
      gateway: {
        onPaid: () => jsonResponse(402, { x402Version: 2, error: "invalid payment: facilitator rejected payment", accepts: [] })
      }
    });

    const error = await executeX402Round(env.ctx, round).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(X402PaymentRequiredError);
    expect((error as Error).message).toMatch(/facilitator rejected payment/);
    expect(env.payments).toHaveLength(1);
    // A signed transfer is counted whether or not the round completed.
    expect(x402SpentToday()).toBe(PRICE);
  });

  it("pays for every call: two in a row both succeed, each with its own payment, the second on the first's quote", async () => {
    const env = await setup();

    const first = await executeX402Round(env.ctx, round);
    const second = await executeX402Round(env.ctx, round);

    expect(first.payment.memo).toBe(env.memo);
    expect(second.payment.memo).toBe(env.memo);
    expect(env.quotes).toHaveLength(1);
    expect(env.payments).toHaveLength(2);
    expect(env.payments[0]!.tx.message.recentBlockhash).not.toBe(env.payments[1]!.tx.message.recentBlockhash);
    expect(x402SpentToday()).toBe(2n * PRICE);
    // The registry and ProtocolConfig were read once; the payer's accounts and a blockhash every round.
    expect(env.ctx.solana.readRegistry).toHaveBeenCalledTimes(1);
    expect(env.connection.getAccountInfo).toHaveBeenCalledTimes(1);
    expect(env.connection.getMultipleAccountsInfo).toHaveBeenCalledTimes(2);
    expect(env.connection.getLatestBlockhash).toHaveBeenCalledTimes(2);
  });

  it("reads the registry, the price and a quote again once they are older than their reuse time", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const env = await setup();

    await executeX402Round(env.ctx, round);
    vi.setSystemTime(Date.now() + 31_000);
    await executeX402Round(env.ctx, round);
    expect(env.ctx.solana.readRegistry).toHaveBeenCalledTimes(2);
    expect(env.quotes).toHaveLength(1);
    vi.setSystemTime(Date.now() + 5 * 60_000);
    await executeX402Round(env.ctx, round);
    expect(env.quotes).toHaveLength(2);
    expect(env.payments).toHaveLength(3);
  });

  it("retries a reused quote that the current price contradicts once on fresh reads, before signing", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const env = await setup();
    await executeX402Round(env.ctx, round);

    // The registry's redundancy buffer grows, so the protocol price grows; the gateway still quotes PRICE.
    vi.setSystemTime(Date.now() + 31_000);
    env.ctx.solana.readRegistry = vi.fn(async () => registryView({ redundancyBuffer: 2 }));

    await expect(executeX402Round(env.ctx, round)).rejects.toThrow(/amount mismatch/);
    // The reused quote failed, the retry asked the gateway (one new quote), and that failed too: one retry only.
    expect(env.quotes).toHaveLength(2);
    expect(env.ctx.solana.readRegistry).toHaveBeenCalledTimes(2);
    expect(env.payments).toHaveLength(1);
    expect(x402SpentToday()).toBe(PRICE);
  });

  it.each([
    ["a payment (402)", () => jsonResponse(402, { x402Version: 2, error: "invalid payment: facilitator rejected payment", accepts: [] }), X402PaymentRequiredError],
    ["the request (400, e.g. a registry version it no longer serves)", () => jsonResponse(400, { error: "registry version or quorum does not match current snapshot" }), Error],
    // The endpoint that gave the reused quote may be down: a fresh quote tries every configured gateway.
    ["the request with 503 (a round that may have settled)", () => jsonResponse(503, { error: "service unavailable" }), X402PaymentOutcomeUnknownError]
  ] as const)("asks for a new quote after the gateway refused %s made on a reused quote", async (_label, answer, errorType) => {
    let refuse = false;
    const env = await setup({ gateway: { onPaid: () => (refuse ? answer() : undefined) } });
    await executeX402Round(env.ctx, round);
    refuse = true;
    await expect(executeX402Round(env.ctx, round)).rejects.toBeInstanceOf(errorType);
    expect(env.quotes).toHaveLength(1);
    refuse = false;
    await executeX402Round(env.ctx, round);
    expect(env.quotes).toHaveLength(2);
    expect(env.payments).toHaveLength(3);
  });

  it("waits one full round tick plus a small jitter before repeating a request answered with 409", () => {
    expect(conflictRetryDelayMs(() => 0)).toBe(ROUND_TICK_MS);
    expect(conflictRetryDelayMs(() => 0.5)).toBe(110);
    expect(conflictRetryDelayMs(() => 0.999)).toBeLessThan(120);
    for (let i = 0; i < 100; i++) {
      const wait = conflictRetryDelayMs();
      expect(wait).toBeGreaterThanOrEqual(ROUND_TICK_MS);
      expect(wait).toBeLessThan(120);
    }
  });

  it("resends the same payment once, a full tick after a 409, without quoting or signing again", async () => {
    const paidAt: number[] = [];
    const env = await setup({
      gateway: {
        onPaid: (attempt) => {
          paidAt.push(performance.now());
          return attempt === 1 ? jsonResponse(409, { error: "round or payment already reserved" }) : undefined;
        }
      }
    });
    const sign = vi.spyOn(env.ctx.signer, "signTransaction");

    const { payment } = await executeX402Round(env.ctx, round);

    // About one tick apart. The margin allows for timer granularity, not for a shorter wait.
    expect(paidAt[1]! - paidAt[0]!).toBeGreaterThan(ROUND_TICK_MS - 10);
    expect(env.quotes).toHaveLength(1);
    expect(sign).toHaveBeenCalledTimes(1);
    expect(env.payments).toHaveLength(2);
    expect(env.payments[1]!.payload).toEqual(env.payments[0]!.payload);
    expect(env.payments[1]!.body).toEqual(env.payments[0]!.body);
    expect(payment.memo).toBe(env.memo);
    // One signed transfer, however many times it was posted.
    expect(x402SpentToday()).toBe(PRICE);
  });

  it("stops after a second 409: one retry, then the tool fails with round_conflict", async () => {
    const env = await setup({ gateway: { onPaid: () => jsonResponse(409, { error: "round or payment already reserved" }) } });

    const error = await executeX402Round(env.ctx, round).catch((caught: unknown) => caught);

    expect(error).toMatchObject({ status: 409 });
    expect((error as Error).message).toMatch(/refused this x402 payment twice as a duplicate/);
    expect((error as Error).message).toMatch(/a new round needs a new payment/);
    const normalized = normalizeError(error);
    expect(normalized).toMatchObject({ code: "round_conflict", status: 409 });
    expect(normalized.remediation).toMatch(/already has a round for this feed \(the same source and quorum\) in the current 100 ms tick/);
    expect(env.payments).toHaveLength(2);
    expect(x402SpentToday()).toBe(PRICE);
  });

  it.each([
    // Refused by the gateway's capacity limit before the request was read: nothing was reserved.
    ["the gateway was at capacity", "gateway at capacity, retry shortly"],
    // The round was dispatched and failed: the gateway keeps the payment spent without settling it.
    ["too few nodes accepted the round", "nodes busy: node directory unavailable: 1 of 3 dispatched nodes accepted, need 2 (gateway rate budget exhausted)"],
    // The round ran and the settlement's outcome is not known.
    ["settlement was not confirmed", "payment settlement not confirmed; retain payment proof for reconciliation"]
  ])("reports an unknown payment outcome and never resends the payment after a 503 (%s)", async (_label, message) => {
    const env = await setup({ gateway: { onPaid: () => jsonResponse(503, { error: message }) } });

    const error = await executeX402Round(env.ctx, round).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(X402PaymentOutcomeUnknownError);
    const reconciliation = (error as X402PaymentOutcomeUnknownError).reconciliation;
    expect(reconciliation).toMatchObject({
      endpoint: env.endpoint,
      payTo: env.treasuryOwner,
      amountAtomicUsdc: String(PRICE),
      memo: env.memo,
      payerSignature: expect.stringMatching(/^[1-9A-HJ-NP-Za-km-z]{64,88}$/),
      lastValidBlockHeight: 100,
      httpStatus: 503,
      gatewayMessage: message
    });
    const normalized = normalizeError(error);
    expect(normalized).toMatchObject({ code: "payment_outcome_unknown", details: reconciliation });
    expect(normalized.remediation).toMatch(/A retry is a new round and signs a new payment/);
    expect(normalized.remediation).toMatch(/`gateway at capacity` is the gateway's own capacity limit, which refuses a request before reading it/);
    expect(env.quotes).toHaveLength(1);
    expect(env.payments).toHaveLength(1);
  });

  it("fails over to the next endpoint for the quote and pays only the endpoint that quoted", async () => {
    const env = await setup({ unreachableFirst: true });

    await executeX402Round(env.ctx, round);

    expect(env.payments.map((paid) => paid.endpoint)).toEqual([env.endpoint]);
  });

  it("stops at a 400 from the quote without paying", async () => {
    const env = await setup({
      gateway: { quote: () => jsonResponse(400, { error: "registry_version: registry version or quorum does not match current snapshot" }) }
    });

    await expect(executeX402Round(env.ctx, round)).rejects.toThrow(/x402 execute rejected: registry_version/);
    expect(env.payments).toHaveLength(0);
  });

  it("rejects a caller sourceId that does not match source before any network call", async () => {
    const env = await setup();

    await expect(executeX402Round(env.ctx, { ...round, sourceId: "ff".repeat(32) })).rejects.toThrow(
      /sourceId does not match source/
    );
    expect(env.fetch).not.toHaveBeenCalled();
  });

  it("accepts a caller sourceId that matches source, with or without 0x", async () => {
    const env = await setup();

    await executeX402Round(env.ctx, { ...round, sourceId: `0x${sourceId.toUpperCase()}` });
    expect(env.payments).toHaveLength(1);
  });

  it("refuses a source the SDK rejects, with the path of the offending field, before any network call", async () => {
    const env = await setup();
    const bad = structuredClone(source) as { output: { decimals: unknown } };
    bad.output.decimals = 8; // a JSON number: every number in a source is a string

    const error = await executeX402Round(env.ctx, { ...round, source: bad }).catch((e: unknown) => e);

    expect(error).toMatchObject({ code: "invalid_source", path: "output.decimals", errorClass: "number" });
    expect(normalizeError(error)).toMatchObject({ code: "invalid_source", details: { path: "output.decimals", errorClass: "number" } });
    expect(env.fetch).not.toHaveBeenCalled();
  });

  it("refuses a tolerance source below three signatures before any network call", async () => {
    const env = await setup();
    const tolerance = priceSource({ url: "https://api.example.com/rate", tolerance: { maxDeviationBps: "50", maxAgeMs: "2000" } });

    await expect(executeX402Round(env.ctx, { source: tolerance.doc, signaturesRequired: 2 })).rejects.toThrow(/signaturesRequired >= 3/);
    expect(env.fetch).not.toHaveBeenCalled();
  });

  it("renders the value from the source's output, not the gateway's display string", async () => {
    // 12.345 at 3 decimals, while the gateway's display says something else.
    const feed = priceSource({ url: "https://api.example.com/v1/finalized/rate", path: "$.rate", decimals: 3 });
    const env = await setup({ feed, gateway: { value: word(12_345n) } });

    const { result } = await executeX402Round(env.ctx, { source: feed.doc, signaturesRequired: 2 });

    expect(result).toMatchObject({ value: "12.345", valuePacked: word(12_345n) });
    expect(result).not.toHaveProperty("valuePreimage");
  });

  describe("a keccak256 output", () => {
    const preimage = "0x68656c6c6f";
    const keccakSource = parseTestSource({
      v: "1",
      inputs: {
        t: {
          kind: "http",
          read: { method: "GET", url: "https://x.example.com/t", headers: {}, body: null },
          decode: { format: "text", fields: { sig: { regex: "sig=([0-9a-f]+)" } } }
        }
      },
      transform: { op: "hexBytes", args: [{ ref: "t.sig" }] },
      assert: [],
      output: { type: "keccak256", decimals: null },
      aggregation: null
    });
    // keccak256("hello")
    const hash = "0x1c8aff950685c2ed4bc3174f3472287b56d9517b9c948127319a09a7a36deac8";

    it("passes the preimage the gateway returned through, once it hashes to the signed value", async () => {
      const env = await setup({ feed: keccakSource, gateway: { value: hash, top: { valuePreimage: preimage } } });

      const { result } = await executeX402Round(env.ctx, { source: keccakSource.doc, signaturesRequired: 2 });

      expect(result).toMatchObject({ valuePacked: hash, valuePreimage: preimage, value: hash });
    });

    it("reports the settled payment when the preimage does not hash to the signed value", async () => {
      const env = await setup({ feed: keccakSource, gateway: { value: hash, top: { valuePreimage: "0x68656c6c6f21" } } });

      await expect(executeX402Round(env.ctx, { source: keccakSource.doc, signaturesRequired: 2 })).rejects.toThrow(
        new RegExp(`settled x402 payment ${SETTLEMENT_TX}.*does not hash to the signed value`)
      );
    });

    it("refuses a preimage for an output that is not keccak256", async () => {
      const env = await setup({ gateway: { top: { valuePreimage: preimage } } });

      await expect(executeX402Round(env.ctx, round)).rejects.toThrow(/settled x402 payment.*not keccak256/);
    });
  });

  it("refuses to return an aggregate for a different round", async () => {
    const env = await setup({ gateway: { data: { sourceId: "cd".repeat(32) } } });

    await expect(executeX402Round(env.ctx, round)).rejects.toThrow(new RegExp(`settled x402 payment ${SETTLEMENT_TX}.*different round`));
  });

  it.each([
    ["in unix seconds, as the old protocol stamped it", () => Math.floor(Date.now() / 1000)],
    ["from ten minutes ago", () => Date.now() - 600_000],
    ["from ten minutes ahead", () => Date.now() + 600_000],
    ["missing", () => undefined]
  ])("refuses an aggregate whose timestamp is %s", async (_label, timestamp) => {
    const env = await setup({ gateway: { data: { timestamp: timestamp() } } });

    await expect(executeX402Round(env.ctx, round)).rejects.toThrow(/different round/);
  });
});

describe("prepareX402Round and executePreparedX402Round", () => {
  // The hosted path: no signer in the context, and the prepared round crosses the wire as JSON.
  const keyless = (env: Env) => {
    const { signer: _signer, ...ctx } = env.ctx;
    return ctx;
  };
  const overTheWire = (prepared: { round: X402PaidRound; transaction: VersionedTransaction }) => ({
    round: JSON.parse(JSON.stringify(prepared.round)) as X402PaidRound,
    transaction: VersionedTransaction.deserialize(prepared.transaction.serialize())
  });

  it("builds an unsigned payment for the payer, then runs the round once the payer has signed it", async () => {
    const env = await setup();
    const ctx = keyless(env);

    const prepared = await prepareX402Round(ctx, round, env.payer);

    expect(prepared.transaction.signatures.every((signature) => signature.every((byte) => byte === 0))).toBe(true);
    expect(prepared.round).toMatchObject({
      endpoint: env.endpoint,
      network: NETWORK,
      gatewayPda: env.gatewayPda,
      payer: env.payer,
      feePayer: env.feePayer,
      payTo: env.treasuryOwner,
      asset: env.mint,
      amountAtomicUsdc: String(PRICE),
      memo: env.memo,
      sourceId,
      lastValidBlockHeight: 100
    });
    expect(prepared).toMatchObject({ payerAta: env.payerAta, payToAta: env.payToAta, payerBalanceAtomicUsdc: "5000000" });
    expect(env.payments).toHaveLength(0);
    expect(x402SpentToday()).toBe(0n);

    const { round: paidRound, transaction } = overTheWire(prepared);
    transaction.sign([env.payerKeypair]);
    const { result, payment } = await executePreparedX402Round(ctx, paidRound, transaction);

    expect(result).toMatchObject({ sourceId, value: "42", registryVersion: 3, signaturesRequired: 2 });
    expect(payment).toMatchObject({ payer: env.payer, memo: env.memo, transaction: SETTLEMENT_TX });
    expect(env.quotes).toHaveLength(1);
    expect(env.payments).toHaveLength(1);
    expect(env.payments[0]!.body).toEqual(env.quotes[0]);
    expect(x402SpentToday()).toBe(PRICE);
  });

  it.each<[string, (env: Env, tx: VersionedTransaction) => VersionedTransaction | Promise<VersionedTransaction>, RegExp]>([
    ["an unsigned transaction", (_env, tx) => tx, /not signed by its payer/],
    [
      "a signature that is not the payer's",
      (_env, tx) => {
        tx.signatures[1] = Keypair.generate().secretKey.slice(0, 64);
        return tx;
      },
      /not signed by its payer/
    ],
    [
      "a different transaction signed by the payer",
      async (env) => {
        const other = (await prepareX402Round(keyless(env), round, env.payer)).transaction;
        other.sign([env.payerKeypair]);
        return other;
      },
      /not the one that was prepared/
    ]
  ])("sends nothing for %s", async (_label, tamper, error) => {
    const env = await setup();
    const { round: paidRound, transaction } = overTheWire(await prepareX402Round(keyless(env), round, env.payer));

    const failure = await executePreparedX402Round(keyless(env), paidRound, await tamper(env, transaction)).catch(
      (caught: unknown) => caught
    );

    expect(failure).toMatchObject({ code: "signed_transaction_mismatch" });
    expect((failure as Error).message).toMatch(error);
    expect(env.payments).toHaveLength(0);
    expect(x402SpentToday()).toBe(0n);
  });

  it("refuses a round prepared for an endpoint that is not configured", async () => {
    const env = await setup();
    const { round: paidRound, transaction } = overTheWire(await prepareX402Round(keyless(env), round, env.payer));
    transaction.sign([env.payerKeypair]);

    await expect(
      executePreparedX402Round(keyless(env), { ...paidRound, endpoint: "http://elsewhere.test" }, transaction)
    ).rejects.toThrow(/not a configured gateway endpoint/);
    expect(env.payments).toHaveLength(0);
  });

  it("applies the per-round cap again when the payment comes back", async () => {
    const env = await setup({ caps: { dailyCapsEnabled: false } });
    const { round: paidRound, transaction } = overTheWire(await prepareX402Round(keyless(env), round, env.payer));
    transaction.sign([env.payerKeypair]);
    const ctx = keyless(env);
    ctx.config = { ...ctx.config, x402: { ...ctx.config.x402, maxPriceUsdcAtomic: PRICE - 1n } };

    await expect(executePreparedX402Round(ctx, paidRound, transaction)).rejects.toThrow(/per-round price cap reached/);
    expect(env.payments).toHaveLength(0);
  });

  it("refuses to prepare a payment the payer cannot cover", async () => {
    const env = await setup({ payerBalance: PRICE - 1n });

    await expect(prepareX402Round(keyless(env), round, env.payer)).rejects.toThrow(/insufficient USDC/);
    expect(env.payments).toHaveLength(0);
  });
});

describe("previewX402Round", () => {
  it("quotes and verifies the payment without signing or spending", async () => {
    const env = await setup();

    const preview = await previewX402Round(env.ctx, round);

    expect(preview).toMatchObject({
      dryRun: true,
      sourceId: `0x${sourceId}`,
      gateway: { endpoint: env.endpoint, authority: env.authority, pda: env.gatewayPda },
      payTo: env.treasuryOwner,
      network: NETWORK,
      asset: env.mint,
      priceAtomicUsdc: String(PRICE),
      feePayer: env.feePayer,
      memo: env.memo,
      payerUsdcAta: env.payerAta,
      payerBalanceAtomicUsdc: "5000000",
      shortfallAtomicUsdc: "0"
    });
    expect(env.payments).toHaveLength(0);
    expect(env.connection.getLatestBlockhash).not.toHaveBeenCalled();
    expect(x402SpentToday()).toBe(0n);
  });

  it("reports the shortfall when the signer's USDC does not cover the round", async () => {
    const env = await setup({ payerBalance: 15n });

    const preview = await previewX402Round(env.ctx, round);

    expect(preview.shortfallAtomicUsdc).toBe(String(PRICE - 15n));
    expect(preview.note).toMatch(/refuse before signing/);
  });

  it("applies the same verification as a live round", async () => {
    const env = await setup({ gateway: { tamper: (offer) => (offer.payTo = randomAddress()) } });

    await expect(previewX402Round(env.ctx, round)).rejects.toThrow(/payTo mismatch/);
  });
});

describe("fetchX402Status", () => {
  const floatStatus = {
    gateway: randomAddress(),
    authority: randomAddress(),
    payTo: randomAddress(),
    treasuryAta: randomAddress(),
    quotedNextPrice: "1030",
    pendingTickets: 1
  };
  const config = (endpoints: string[]): MolphaConfig => ({
    gatewayEndpoints: endpoints,
    gatewayAuthorities: endpoints.map(() => undefined),
    solanaRpc: "http://solana.test",
    ownerKeypair: undefined,
    evmNetworks: [],
    starknetNetworks: [],
    guardrails: { maxExecutesPerDay: 100, dryRunDefault: false },
    x402: { maxPriceUsdcAtomic: 1_000_000n, maxSpendPerDayUsdcAtomic: 10_000_000n }
  });

  it("reads the gateway status, quoting the protocol minimum unless a quorum is given", async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL) => {
        urls.push(String(url));
        return jsonResponse(200, floatStatus);
      })
    );

    expect(await fetchX402Status(config(["http://one.test/"]))).toEqual({ endpoint: "http://one.test/", status: floatStatus });
    await fetchX402Status(config(["http://one.test"]), 3);
    expect(urls).toEqual(["http://one.test/v1/x402/status", "http://one.test/v1/x402/status?signatures_required=3"]);
  });

  it("falls through unreachable gateways but surfaces a rejected quorum", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL) => {
        if (String(url).startsWith("http://down.test")) throw new TypeError("fetch failed");
        return jsonResponse(400, { error: "signatures_required: outside current protocol quorum limits" });
      })
    );

    await expect(fetchX402Status(config(["http://down.test", "http://up.test"]), 9)).rejects.toThrow(
      /rejected: signatures_required: outside current protocol quorum limits/
    );
  });
});

describe("execute_x402_round and get_x402_status tools", () => {
  it("previews, then pays, returning output that matches the advertised schema", async () => {
    const env = await setup();
    vi.mocked(getMolphaContext).mockResolvedValue(env.ctx as unknown as MolphaContext);

    const preview = await callTool("execute_x402_round", { ...round, chains: ["evm"], dryRun: true });
    expect(preview).toMatchObject({
      payment: "x402",
      dryRun: true,
      action: "execute_x402_round",
      sourceId: `0x${sourceId}`,
      payTo: env.treasuryOwner,
      priceAtomicUsdc: String(PRICE)
    });
    expect(env.payments).toHaveLength(0);

    const live = await callTool("execute_x402_round", { ...round, chains: ["evm"] });
    expect(live).toMatchObject({
      payment: "x402",
      value: "42",
      attestation: { payload: { sourceId: `0x${sourceId}`, registryVersion: 3, signaturesRequired: 2 } },
      verifierArgs: { evm: { args: {} } },
      paymentReceipt: { payTo: env.treasuryOwner, amountAtomicUsdc: String(PRICE), transaction: SETTLEMENT_TX }
    });
    expect(env.payments).toHaveLength(1);
  });

  it("get_x402_status reports the quote, the treasury, the signer's USDC, and the budget", async () => {
    const env = await setup();
    vi.mocked(getMolphaContext).mockResolvedValue(env.ctx as unknown as MolphaContext);

    expect(await callTool("get_x402_status", { signaturesRequired: 2 })).toMatchObject({
      endpoint: env.endpoint,
      signaturesRequired: 2,
      quotedNextPriceAtomicUsdc: String(PRICE),
      withinPerRoundCap: true,
      gateway: { authority: env.authority, payTo: env.treasuryOwner, treasuryAta: env.payToAta, pendingTickets: 0 },
      payer: env.payer,
      payerUsdc: { ata: env.payerAta, exists: true, balanceAtomicUsdc: "5000000" },
      caps: { spentTodayUsdcAtomic: "0", remainingTodayUsdcAtomic: "10000000" }
    });
    expect(env.payments).toHaveLength(0);
  });
});


describe("hosted x402 policies", () => {
  it("returns the real unpaid 402 quote without accessing payer accounts", async () => {
    const env = await setup();
    const { signer, ...unsigned } = env.ctx;
    const sign = vi.spyOn(signer, "signTransaction");
    const result = await quoteX402Round(unsigned, { source, signaturesRequired: 2 });
    expect(result).toMatchObject({ payment: "x402", quoteOnly: true, dryRun: true,
      paymentRequired: { x402Version: 2, accepts: [{ amount: String(PRICE), payTo: env.treasuryOwner }] } });
    expect(env.payments).toHaveLength(0);
    expect(env.connection.getMultipleAccountsInfo).not.toHaveBeenCalled();
    expect(sign).not.toHaveBeenCalled();
  });
  it("ignores and never increments process daily spend when hosted caps are disabled", async () => {
    const env = await setup({ caps: { dailyCapsEnabled: false, maxSpendPerDayUsdcAtomic: 1n } });
    recordX402Spend(7n);
    await executeX402Round(env.ctx, { source, signaturesRequired: 2 });
    expect(env.payments).toHaveLength(1);
    expect(x402SpentToday()).toBe(7n);
    expect(await previewX402Round(env.ctx, { source, signaturesRequired: 2 })).not.toHaveProperty("spentTodayAtomicUsdc");
  });
  it("retains the per-round limit with daily caps disabled", async () => {
    const env = await setup({ caps: { dailyCapsEnabled: false, maxPriceUsdcAtomic: 1n } });
    await expect(executeX402Round(env.ctx, { source, signaturesRequired: 2 })).rejects.toThrow("per-round");
    expect(env.payments).toHaveLength(0);
  });
  it("does not start a cancelled round", async () => {
    const env = await setup();
    const controller = new AbortController(); controller.abort();
    env.ctx.lifecycle = { signal: controller.signal };
    await expect(executeX402Round(env.ctx, { source, signaturesRequired: 2 })).rejects.toThrow();
    expect(env.quotes).toHaveLength(0);
    expect(env.payments).toHaveLength(0);
  });
});

describe("hosted prepare_x402_round and execute_x402_round tools", () => {
  const challengeKeys = loadChallengeKeys({ MOLPHA_HTTP_CHALLENGE_SECRET: "5a".repeat(32) })!;
  const args = (env: Env) => ({ ...round, chains: ["evm"], payer: env.payer });
  // The hosted server's context: chain and gateway access, no signer.
  const hosted = (env: Env, keys: typeof challengeKeys | null = challengeKeys) => {
    const { signer: _signer, ...ctx } = env.ctx;
    return { getContext: async () => ({ ...ctx, hosted: true }) as unknown as MolphaContext, hosted: keys ? { challengeKeys: keys } : {} };
  };
  const sign = (env: Env, unsignedTransaction: unknown): string => {
    const tx = VersionedTransaction.deserialize(Buffer.from(String(unsignedTransaction), "base64"));
    tx.sign([env.payerKeypair]);
    return Buffer.from(tx.serialize()).toString("base64");
  };

  it("replaces the one-shot tool: the hosted server never signs", () => {
    const names = (dependencies?: Parameters<typeof collectTools>[0]) => collectTools(dependencies).map((tool) => tool.name);
    expect(names()).toContain("execute_x402_round");
    expect(names()).not.toContain("prepare_x402_round");
    expect(names({ hosted: {} })).toEqual(expect.arrayContaining(["prepare_x402_round", "execute_x402_round"]));
    const execute = collectTools({ hosted: {} }).find((tool) => tool.name === "execute_x402_round")!;
    expect(Object.keys(execute.config.inputSchema).sort()).toEqual(["challenge", "signedTransaction"]);
  });

  it("prepares an unsigned payment, then runs the round once the caller's wallet has signed it", async () => {
    const env = await setup({ caps: { dailyCapsEnabled: false } });

    const prepared = await callTool("prepare_x402_round", args(env), hosted(env));

    expect(prepared).toMatchObject({
      payment: "x402",
      summary: {
        amountAtomicUsdc: String(PRICE),
        mint: env.mint,
        payTo: env.treasuryOwner,
        payToAta: env.payToAta,
        payer: env.payer,
        payerAta: env.payerAta,
        feePayer: env.feePayer,
        memo: env.memo,
        network: NETWORK,
        gateway: { endpoint: env.endpoint, pda: env.gatewayPda },
        sourceId: `0x${sourceId}`
      },
      payerBalanceAtomicUsdc: "5000000",
      lastValidBlockHeight: 100
    });
    expect(prepared.expiresAt).toBeGreaterThan(Date.now() / 1000);
    expect(prepared.expiresAt).toBeLessThanOrEqual(Date.now() / 1000 + 60);
    expect(env.payments).toHaveLength(0);

    const live = await callTool(
      "execute_x402_round",
      { challenge: prepared.challenge, signedTransaction: sign(env, prepared.unsignedTransaction) },
      hosted(env)
    );

    expect(live).toMatchObject({
      payment: "x402",
      value: "42",
      attestation: { payload: { sourceId: `0x${sourceId}`, registryVersion: 3, signaturesRequired: 2 } },
      verifierArgs: { evm: { args: {} } },
      paymentReceipt: { payer: env.payer, payTo: env.treasuryOwner, amountAtomicUsdc: String(PRICE), transaction: SETTLEMENT_TX }
    });
    expect(env.quotes).toHaveLength(1);
    expect(env.payments).toHaveLength(1);
  });

  it("is unavailable, rather than insecure, without a challenge secret", async () => {
    const env = await setup();

    expect(await callToolError("prepare_x402_round", args(env), hosted(env, null))).toMatchObject({ code: "missing_config" });
    expect(
      await callToolError("execute_x402_round", { challenge: "mc1.x.y.z", signedTransaction: "AA==" }, hosted(env, null))
    ).toMatchObject({ code: "missing_config" });
    expect(env.fetch).not.toHaveBeenCalled();
  });

  it("sends nothing for a challenge this server did not seal", async () => {
    const env = await setup();
    const prepared = await callTool("prepare_x402_round", args(env), hosted(env));
    const signedTransaction = sign(env, prepared.unsignedTransaction);
    const otherKeys = loadChallengeKeys({ MOLPHA_HTTP_CHALLENGE_SECRET: "6b".repeat(32) })!;

    for (const challenge of [
      `${String(prepared.challenge).slice(0, -2)}AA`,
      sealChallenge(otherKeys, "x402", { round: { endpoint: "http://attacker.test" }, chains: ["evm"] }, Date.now() / 1000 + 60),
      sealChallenge(challengeKeys, "submit", {}, Date.now() / 1000 + 60)
    ]) {
      expect(await callToolError("execute_x402_round", { challenge, signedTransaction }, hosted(env))).toMatchObject({
        code: "invalid_challenge"
      });
    }
    expect(env.payments).toHaveLength(0);
  });

  it("answers payment_expired once the challenge or its blockhash has lapsed", async () => {
    const env = await setup();
    const prepared = await callTool("prepare_x402_round", args(env), hosted(env));
    const call = { challenge: prepared.challenge, signedTransaction: sign(env, prepared.unsignedTransaction) };

    env.connection.getBlockHeight.mockResolvedValueOnce(101);
    expect(await callToolError("execute_x402_round", call, hosted(env))).toMatchObject({ code: "payment_expired" });

    vi.useFakeTimers({ now: Date.now() + 61_000, toFake: ["Date"] });
    try {
      expect(await callToolError("execute_x402_round", call, hosted(env))).toMatchObject({ code: "payment_expired" });
    } finally {
      vi.useRealTimers();
    }
    expect(env.payments).toHaveLength(0);
  });

  it.each([
    ["the unsigned transaction", (_env: Env, unsigned: string) => unsigned],
    ["something that is not a transaction", () => Buffer.from("not a transaction").toString("base64")],
    [
      "the transaction signed by another wallet",
      (_env: Env, unsigned: string) => {
        const tx = VersionedTransaction.deserialize(Buffer.from(unsigned, "base64"));
        tx.signatures[1] = Keypair.generate().secretKey.slice(0, 64);
        return Buffer.from(tx.serialize()).toString("base64");
      }
    ]
  ])("sends nothing for %s", async (_label, forge) => {
    const env = await setup();
    const prepared = await callTool("prepare_x402_round", args(env), hosted(env));

    expect(
      await callToolError(
        "execute_x402_round",
        { challenge: prepared.challenge, signedTransaction: forge(env, String(prepared.unsignedTransaction)) },
        hosted(env)
      )
    ).toMatchObject({ code: "signed_transaction_mismatch" });
    expect(env.payments).toHaveLength(0);
  });

  it("lets the gateway refuse a second round on one payment", async () => {
    const env = await setup({
      gateway: { onPaid: (attempt) => (attempt === 1 ? undefined : jsonResponse(409, { error: "round or payment already reserved" })) }
    });
    const prepared = await callTool("prepare_x402_round", args(env), hosted(env));
    const call = { challenge: prepared.challenge, signedTransaction: sign(env, prepared.unsignedTransaction) };

    await callTool("execute_x402_round", call, hosted(env));
    expect(await callToolError("execute_x402_round", call, hosted(env))).toMatchObject({ code: "round_conflict", status: 409 });
  });
});

describe("signed-value reuse (maxAgeMs)", () => {
  describe("pullRoundId and x402ReuseMemo", () => {
    it("matches the gateway's and node client's round ID golden vector", () => {
      // gateway internal/gateway/features/execute/mapping/mapping_test.go TestRoundIDGoldenVector, locked with the node client.
      expect(
        pullRoundId({ sourceId: Buffer.alloc(32, 0x11), signaturesRequired: 3, registryVersion: 4, timestamp: 1_700_000_000_000 })
      ).toBe("9037b9929cbb82f82a5f4f31438e749186f9e79fc6743ccb14074cc9b4ad1e99");
    });

    it("matches the gateway's reuse.PaymentMemo", () => {
      // Printed by the gateway's reuse.PaymentMemo (feat/signed-value-reuse) for the program and gateway PDA of
      // the x402RequestMemo golden vector above, and the round ID golden vector.
      expect(
        x402ReuseMemo({
          programId: address("MoLFnEbuMS5gWnXNfUMLAYSqRM3eQZKWRzjeMQfqbT3"),
          gatewayPda: address("H6DDMmWivXh8GdBaxwsZQbwWXwKwPSx3SdmSyJV24yXd"),
          roundId: "9037b9929cbb82f82a5f4f31438e749186f9e79fc6743ccb14074cc9b4ad1e99"
        })
      ).toBe("e9c91158fb165ad8b02d8a4ded0754e8d9068f661b952567e2c3dae9283da740");
    });

    it("commits to the source, quorum, registry version and timestamp", () => {
      const base = { sourceId: Buffer.alloc(32, 1), signaturesRequired: 2, registryVersion: 3, timestamp: 1_750_000_000_000 };
      const ids = [
        base,
        { ...base, sourceId: Buffer.alloc(32, 2) },
        { ...base, signaturesRequired: 3 },
        { ...base, registryVersion: 4 },
        { ...base, timestamp: base.timestamp + 100 }
      ].map(pullRoundId);
      expect(new Set(ids).size).toBe(ids.length);
    });
  });

  describe("verifyPaymentRequirements on a kept-round quote", () => {
    const NOW = 1_750_000_010_000;
    const TIMESTAMP = 1_750_000_005_000;
    const payer = randomAddress();
    const feePayer = randomAddress();
    const gatewayPda = randomAddress();
    const reuse: ExpectedReuse = {
      maxAgeMs: 10_000,
      programId,
      gatewayPda,
      sourceId: Buffer.from(sourceId, "hex"),
      signaturesRequired: 2,
      registryVersion: 3,
      nowMs: NOW
    };
    const roundId = pullRoundId({ ...reuse, timestamp: TIMESTAMP });
    const keptMemo = x402ReuseMemo({ programId, gatewayPda, roundId });
    const expected: ExpectedPayment = {
      network: NETWORK,
      payTo: randomAddress(),
      asset: randomAddress(),
      amount: PRICE,
      memo: x402RequestMemo({ programId, gatewayPda, sourceId: reuse.sourceId, signaturesRequired: 2, registryVersion: 3 }),
      payer
    };
    const required = (mutate: (body: { accepts: Array<Record<string, unknown>>; extensions: { reuse: Record<string, unknown> } }) => void = () => {}) => {
      const body = {
        x402Version: 2,
        accepts: [
          {
            scheme: "exact",
            network: NETWORK,
            amount: REUSE_PRICE,
            asset: expected.asset,
            payTo: expected.payTo,
            maxTimeoutSeconds: 60,
            extra: { feePayer, memo: keptMemo }
          } as Record<string, unknown>
        ],
        extensions: { reuse: { roundId, timestamp: TIMESTAMP, ageMs: 5_000 } as Record<string, unknown> }
      };
      mutate(body);
      return body;
    };

    it("accepts it, with the round rebuilt here and its age by this clock", () => {
      const verified = verifyPaymentRequirements(required(), expected, reuse);
      expect(verified).toMatchObject({ amount: 10_000n, memo: keptMemo, feePayer, payTo: expected.payTo, asset: expected.asset });
      expect(verified.reuse).toEqual({ roundId, timestamp: TIMESTAMP, ageMs: 5_000, maxAgeMs: 10_000 });
      // Uppercase hex is the same round.
      expect(
        verifyPaymentRequirements(required((body) => (body.extensions.reuse.roundId = roundId.toUpperCase())), expected, reuse).reuse?.roundId
      ).toBe(roundId);
    });

    it("leaves a new round's quote to the usual checks", () => {
      const fresh = {
        x402Version: 2,
        accepts: [{ ...required().accepts[0], amount: String(PRICE), extra: { feePayer, memo: expected.memo } }]
      };
      const verified = verifyPaymentRequirements(fresh, expected, reuse);
      expect(verified.reuse).toBeUndefined();
      expect(verified.amount).toBe(PRICE);
    });

    it.each<[string, Parameters<typeof required>[0], RegExp]>([
      ["a tampered roundId", (body) => (body.extensions.reuse.roundId = "ab".repeat(32)), /extensions\.reuse\.roundId mismatch/],
      [
        "another tick's timestamp under the same roundId",
        (body) => (body.extensions.reuse.timestamp = TIMESTAMP + ROUND_TICK_MS),
        /extensions\.reuse\.roundId mismatch/
      ],
      [
        "a timestamp and roundId of another round, under this round's memo",
        (body) => {
          body.extensions.reuse.timestamp = TIMESTAMP + ROUND_TICK_MS;
          body.extensions.reuse.roundId = pullRoundId({ ...reuse, timestamp: TIMESTAMP + ROUND_TICK_MS });
        },
        /extra\.memo mismatch/
      ],
      ["a tampered memo", (body) => (body.accepts[0]!.extra = { feePayer, memo: "cd".repeat(32) }), /extra\.memo mismatch/],
      ["a new round's memo", (body) => (body.accepts[0]!.extra = { feePayer, memo: expected.memo }), /extra\.memo mismatch/],
      [
        "another quorum's round",
        (body) => (body.extensions.reuse.roundId = pullRoundId({ ...reuse, signaturesRequired: 3, timestamp: TIMESTAMP })),
        /extensions\.reuse\.roundId mismatch/
      ],
      ["a roundId with 0x", (body) => (body.extensions.reuse.roundId = `0x${roundId}`), /malformed extensions\.reuse\.roundId/],
      ["no timestamp", (body) => delete body.extensions.reuse.timestamp, /malformed extensions\.reuse\.timestamp/],
      ["a timestamp in seconds as a string", (body) => (body.extensions.reuse.timestamp = "1750000005"), /malformed extensions\.reuse\.timestamp/],
      ["a timestamp off the tick grid", (body) => (body.extensions.reuse.timestamp = TIMESTAMP + 1), /round grid/],
      ["a malformed extension", (body) => ((body.extensions as { reuse: unknown }).reuse = "kept"), /malformed extensions\.reuse/],
      ["another payTo", (body) => (body.accepts[0]!.payTo = randomAddress()), /payTo mismatch/],
      ["another asset", (body) => (body.accepts[0]!.asset = randomAddress()), /asset mismatch/],
      ["another network", (body) => (body.accepts[0]!.network = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"), /no "exact" payment on/],
      ["the payer as fee payer", (body) => (body.accepts[0]!.extra = { feePayer: payer, memo: keptMemo }), /must sponsor the fee/],
      ["a zero amount", (body) => (body.accepts[0]!.amount = "0"), /malformed amount for a kept round/],
      ["a non-decimal amount", (body) => (body.accepts[0]!.amount = "0x2710"), /malformed amount for a kept round/]
    ])("refuses %s", (_label, mutate, error) => {
      expect(() => verifyPaymentRequirements(required(mutate), expected, reuse)).toThrow(error);
    });

    it("refuses a round older than the max age, by this host's clock", () => {
      // 5 s old: within 10 s, and within 4 s plus the 1 s clock allowance only up to 5 s.
      expect(() => verifyPaymentRequirements(required(), expected, { ...reuse, maxAgeMs: 4_000 })).not.toThrow();
      expect(() => verifyPaymentRequirements(required(), expected, { ...reuse, maxAgeMs: 3_900 })).toThrow(
        /signed 5000 ms ago by this host's clock, older than maxAgeMs 3900/
      );
      // The gateway's own ageMs is not believed.
      expect(() =>
        verifyPaymentRequirements(required((body) => (body.extensions.reuse.ageMs = 0)), expected, { ...reuse, nowMs: NOW + 60_000 })
      ).toThrow(/older than maxAgeMs/);
    });

    it("refuses a round stamped in the future beyond the clock allowance", () => {
      expect(() => verifyPaymentRequirements(required(), expected, { ...reuse, nowMs: TIMESTAMP - 900 })).not.toThrow();
      expect(() => verifyPaymentRequirements(required(), expected, { ...reuse, nowMs: TIMESTAMP - 1_100 })).toThrow(/in the future/);
    });

    it("refuses a kept-round quote to a request that asked for a new round", () => {
      expect(() => verifyPaymentRequirements(required(), expected)).toThrow(/asked for a new round \(no maxAgeMs\)/);
      expect(() => verifyPaymentRequirements(required(), expected, { ...reuse, maxAgeMs: 0 })).toThrow(/asked for a new round/);
    });
  });

  describe("executeX402Round", () => {
    const reuseRound = { ...round, maxAgeMs: 30_000 };

    it("pays the gateway's reuse price for a verified kept round and returns that round", async () => {
      const env = await setup({ gateway: { kept: {} } });
      const kept = env.kept!;

      const { result, payment, reuse } = await executeX402Round(env.ctx, reuseRound);

      expect(env.quotes).toHaveLength(1);
      expect(env.quotes[0]).toMatchObject({ max_age_ms: 30_000 });
      expect(env.payments).toHaveLength(1);
      expect(env.payments[0]!.payload.accepted).toMatchObject({ amount: REUSE_PRICE, extra: { memo: kept.memo } });
      const instructions = env.payments[0]!.tx.message.compiledInstructions;
      expect(Buffer.from(instructions[instructions.length - 1]!.data).toString("utf8")).toBe(kept.memo);
      expect(payment).toMatchObject({ amountAtomicUsdc: REUSE_PRICE, memo: kept.memo, transaction: SETTLEMENT_TX });
      expect(reuse).toMatchObject({ roundId: kept.roundId, timestamp: kept.timestamp, maxAgeMs: 30_000 });
      expect(result).toMatchObject({ sourceId, timestamp: kept.timestamp, registryVersion: 3, signaturesRequired: 2, fresh: false });
      expect(result.ageMs).toBeGreaterThanOrEqual(5_000);
      expect(x402SpentToday()).toBe(10_000n);
    });

    it("pays a new round at the protocol price when the gateway keeps nothing young enough", async () => {
      const env = await setup();

      const { result, payment, reuse } = await executeX402Round(env.ctx, reuseRound);

      expect(env.quotes[0]).toMatchObject({ max_age_ms: 30_000 });
      expect(payment).toMatchObject({ amountAtomicUsdc: String(PRICE), memo: env.memo });
      expect(reuse).toBeUndefined();
      expect(result.fresh).toBe(true);
      expect(result).not.toHaveProperty("ageMs");
    });

    it("leaves a request without maxAgeMs unchanged", async () => {
      const env = await setup({ gateway: { kept: {} } });

      const { result, payment, reuse } = await executeX402Round(env.ctx, { ...round, maxAgeMs: 0 });

      expect(env.quotes[0]).not.toHaveProperty("max_age_ms");
      expect(payment).toMatchObject({ amountAtomicUsdc: String(PRICE), memo: env.memo });
      expect(reuse).toBeUndefined();
      expect(result.fresh).toBe(true);
    });

    it("never reuses a quote when a max age is set", async () => {
      const env = await setup({ gateway: { kept: {} } });

      await executeX402Round(env.ctx, reuseRound);
      await executeX402Round(env.ctx, reuseRound);

      expect(env.quotes).toHaveLength(2);
    });

    it.each<[string, KeptRoundOptions, RegExp]>([
      ["a tampered roundId", { tamper: (body) => (body.extensions.reuse.roundId = "ab".repeat(32)) }, /extensions\.reuse\.roundId mismatch/],
      ["a tampered timestamp", { tamper: (body) => (body.extensions.reuse.timestamp = Number(body.extensions.reuse.timestamp) + 100) }, /roundId mismatch/],
      ["a tampered memo", { tamper: (body) => ((body.accepts[0]!.extra as Record<string, string>).memo = "cd".repeat(32)) }, /extra\.memo mismatch/],
      ["a round older than maxAgeMs", { timestamp: Math.floor((Date.now() - 60_000) / ROUND_TICK_MS) * ROUND_TICK_MS }, /older than maxAgeMs 30000/],
      ["a price over the per-round cap", { price: "1000001" }, /per-round price cap reached/],
      ["another treasury", { tamper: (body) => (body.accepts[0]!.payTo = randomAddress()) }, /payTo mismatch/]
    ])("refuses %s before signing", async (_label, kept, error) => {
      const env = await setup({ gateway: { kept } });

      await expect(executeX402Round(env.ctx, reuseRound)).rejects.toThrow(error);
      expect(env.payments).toHaveLength(0);
      expect(x402SpentToday()).toBe(0n);
    });

    it("refuses a reuse price over what is left of the daily cap", async () => {
      const env = await setup({ gateway: { kept: {} }, caps: { maxSpendPerDayUsdcAtomic: 15_000n } });
      recordX402Spend(10_000n);

      await expect(executeX402Round(env.ctx, reuseRound)).rejects.toThrow(/daily spend cap reached/);
      expect(env.payments).toHaveLength(0);
    });

    it("asks the gateway for a kept round even when a new round would be over the per-round cap", async () => {
      const env = await setup({ gateway: { kept: {} }, caps: { maxPriceUsdcAtomic: 20_000n } });

      const { reuse } = await executeX402Round(env.ctx, reuseRound);

      expect(reuse?.roundId).toBe(env.kept!.roundId);
      // Without a max age the over-cap round is refused before any gateway is asked.
      await expect(executeX402Round(env.ctx, round)).rejects.toThrow(/per-round price cap reached/);
      expect(env.quotes).toHaveLength(1);
    });

    it("refuses a kept-round quote to a request that asked for a new round", async () => {
      const env = await setup({ gateway: { kept: { always: true } } });

      await expect(executeX402Round(env.ctx, round)).rejects.toThrow(/asked for a new round \(no maxAgeMs\)/);
      expect(env.payments).toHaveLength(0);
      expect(x402SpentToday()).toBe(0n);
    });

    it.each<[string, NonNullable<KeptRoundOptions["served"]>]>([
      ["another round's timestamp", { payload: { timestamp: Math.floor(Date.now() / ROUND_TICK_MS) * ROUND_TICK_MS } }],
      ["another round ID", { top: { roundId: "ab".repeat(32) } }],
      ["no round ID", { top: { roundId: undefined } }],
      ["another quorum", { payload: { signaturesRequired: 3 } }],
      ["another source", { payload: { sourceId: "ab".repeat(32) } }]
    ])("reports the settled payment when the paid answer has %s", async (_label, served) => {
      const env = await setup({ gateway: { kept: { served } } });

      await expect(executeX402Round(env.ctx, reuseRound)).rejects.toThrow(
        new RegExp(`settled x402 payment ${SETTLEMENT_TX} for kept round ${env.kept!.roundId}.*but returned another`)
      );
      expect(env.payments).toHaveLength(1);
    });
  });

  describe("previewX402Round", () => {
    it("reports the verified kept round and what a new round would cost", async () => {
      const env = await setup({ gateway: { kept: {} } });

      const preview = await previewX402Round(env.ctx, { ...round, maxAgeMs: 30_000 });

      expect(preview).toMatchObject({
        priceAtomicUsdc: REUSE_PRICE,
        memo: env.kept!.memo,
        reuse: { roundId: `0x${env.kept!.roundId}`, timestamp: env.kept!.timestamp, maxAgeMs: 30_000, freshRoundPriceAtomicUsdc: String(PRICE) }
      });
      expect(env.payments).toHaveLength(0);
    });
  });

  describe("prepareX402Round and executePreparedX402Round", () => {
    const keyless = (env: Env) => {
      const { signer: _signer, ...ctx } = env.ctx;
      return ctx;
    };

    it("prepares a kept round, then buys it once the payer has signed", async () => {
      const env = await setup({ gateway: { kept: {} } });
      const prepared = await prepareX402Round(keyless(env), { ...round, maxAgeMs: 30_000 }, env.payer);
      expect(prepared.round).toMatchObject({ amountAtomicUsdc: REUSE_PRICE, memo: env.kept!.memo, reuse: { roundId: env.kept!.roundId } });

      const paidRound = JSON.parse(JSON.stringify(prepared.round)) as X402PaidRound;
      prepared.transaction.sign([env.payerKeypair]);
      const { result, reuse } = await executePreparedX402Round(keyless(env), paidRound, prepared.transaction);

      expect(reuse?.roundId).toBe(env.kept!.roundId);
      expect(result).toMatchObject({ timestamp: env.kept!.timestamp, fresh: false });
      expect(x402SpentToday()).toBe(10_000n);
    });

    it("sends nothing when the kept round has aged past maxAgeMs since it was prepared", async () => {
      const env = await setup({ gateway: { kept: {} } });
      const prepared = await prepareX402Round(keyless(env), { ...round, maxAgeMs: 6_000 }, env.payer);
      prepared.transaction.sign([env.payerKeypair]);

      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 5_000 });
      const failure = await executePreparedX402Round(keyless(env), prepared.round, prepared.transaction).catch((caught: unknown) => caught);

      expect(failure).toMatchObject({ code: "payment_expired" });
      expect((failure as Error).message).toMatch(/past maxAgeMs 6000; nothing was sent/);
      expect(env.payments).toHaveLength(0);
      expect(x402SpentToday()).toBe(0n);
    });
  });

  describe("tools", () => {
    const challengeKeys = loadChallengeKeys({ MOLPHA_HTTP_CHALLENGE_SECRET: "5a".repeat(32) })!;
    const hosted = (env: Env) => {
      const { signer: _signer, ...ctx } = env.ctx;
      return { getContext: async () => ({ ...ctx, hosted: true }) as unknown as MolphaContext, hosted: { challengeKeys } };
    };

    it("execute_x402_round takes maxAgeMs and reports fresh, ageMs and the kept round", async () => {
      const env = await setup({ gateway: { kept: {} } });
      vi.mocked(getMolphaContext).mockResolvedValue(env.ctx as unknown as MolphaContext);

      const preview = await callTool("execute_x402_round", { ...round, chains: ["evm"], maxAgeMs: 30_000, dryRun: true });
      expect(preview).toMatchObject({ priceAtomicUsdc: REUSE_PRICE, reuse: { roundId: `0x${env.kept!.roundId}` } });

      const live = await callTool("execute_x402_round", { ...round, chains: ["evm"], maxAgeMs: 30_000 });
      expect(live).toMatchObject({
        payment: "x402",
        fresh: false,
        attestation: { payload: { timestamp: env.kept!.timestamp, signaturesRequired: 2, registryVersion: 3 } },
        paymentReceipt: { amountAtomicUsdc: REUSE_PRICE, memo: env.kept!.memo },
        reuse: { roundId: `0x${env.kept!.roundId}`, timestamp: env.kept!.timestamp, maxAgeMs: 30_000 }
      });
      expect(live.ageMs).toBeGreaterThanOrEqual(5_000);
    });

    it("execute_x402_round without a signer passes maxAgeMs and shows the gateway's kept round, unverified", async () => {
      const env = await setup({ gateway: { kept: {} } });
      const { signer: _signer, ...ctx } = env.ctx;
      vi.mocked(getMolphaContext).mockResolvedValue(ctx as unknown as MolphaContext);

      const quote = await callTool("execute_x402_round", { ...round, chains: ["evm"], maxAgeMs: 30_000 });

      expect(env.quotes[0]).toMatchObject({ max_age_ms: 30_000 });
      expect(quote).toMatchObject({ quoteOnly: true, reuse: { roundId: `0x${env.kept!.roundId}`, timestamp: env.kept!.timestamp } });
    });

    it("hosted prepare_x402_round and execute_x402_round buy a kept round", async () => {
      const env = await setup({ gateway: { kept: {} }, caps: { dailyCapsEnabled: false } });

      const prepared = await callTool("prepare_x402_round", { ...round, chains: ["evm"], payer: env.payer, maxAgeMs: 30_000 }, hosted(env));
      expect(prepared).toMatchObject({
        summary: { amountAtomicUsdc: REUSE_PRICE, memo: env.kept!.memo, reuse: { roundId: `0x${env.kept!.roundId}`, maxAgeMs: 30_000 } }
      });

      const tx = VersionedTransaction.deserialize(Buffer.from(String(prepared.unsignedTransaction), "base64"));
      tx.sign([env.payerKeypair]);
      const live = await callTool(
        "execute_x402_round",
        { challenge: prepared.challenge, signedTransaction: Buffer.from(tx.serialize()).toString("base64") },
        hosted(env)
      );
      expect(live).toMatchObject({ fresh: false, reuse: { roundId: `0x${env.kept!.roundId}` }, paymentReceipt: { amountAtomicUsdc: REUSE_PRICE } });
    });

    it("execute_data_round refuses maxAgeMs on the subscription path", async () => {
      const env = await setup();
      vi.mocked(getMolphaContext).mockResolvedValue(env.ctx as unknown as MolphaContext);

      const error = await callToolError("execute_data_round", { source, chains: ["evm"], maxAgeMs: 30_000 });

      expect(error.message).toMatch(/only supported with payment: "x402"/);
      expect(env.quotes).toHaveLength(0);
    });

    it("execute_data_round passes maxAgeMs to an x402 round", async () => {
      const env = await setup({ gateway: { kept: {} } });
      env.ctx.config = { ...env.ctx.config, dataUrl: "http://data.test" };
      vi.mocked(getMolphaContext).mockResolvedValue(env.ctx as unknown as MolphaContext);
      const gateway = env.fetch.getMockImplementation()!;
      // Molpha Data derives a raw source back unchanged; the round itself goes to the fake gateway.
      env.fetch.mockImplementation(async (url: string | URL, init?: RequestInit) =>
        String(url) === "http://data.test/derive"
          ? jsonResponse(200, { source: JSON.parse(feedSource.canonical), sourceId: `0x${sourceId}` })
          : gateway(url, init)
      );

      const out = await callTool("execute_data_round", { source, payment: "x402", signaturesRequired: 2, chains: ["evm"], maxAgeMs: 30_000 });

      expect(env.quotes[0]).toMatchObject({ max_age_ms: 30_000 });
      expect(out).toMatchObject({ round: { fresh: false, reuse: { roundId: `0x${env.kept!.roundId}` } } });
    });
  });
});
