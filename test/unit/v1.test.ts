import BN from "bn.js";
import { describe, expect, it } from "vitest";
import { normalizeSignedResult, toAttestationArtifact } from "../../src/artifacts.js";
import { loadConfig, type MolphaConfig } from "../../src/config.js";
import { checkSourceDeterminism } from "../../src/determinism.js";
import { normalizeError } from "../../src/errors.js";
import { decodeFeedValueKind, presentFeed } from "../../src/feed.js";
import { toCanonicalHex } from "../../src/hex.js";
import {
  checkX402DailySpendCap,
  checkX402PerRoundCap,
  checkX402SpendCap,
  enforceExecuteCap,
  recordX402Spend,
  resetGuardrailCounters,
  withX402DailySpendSerialization,
  x402SpentToday
} from "../../src/guardrails.js";
import { parseSource } from "../../src/source.js";
import { buildVerifierArgsForChains } from "../../src/verifiers.js";
import { CANONICAL_VECTORS } from "./source-vectors.js";
import { priceSource } from "./sources.js";

describe("loadConfig", () => {
  it("parses endpoint, verifier networks, and guardrails", () => {
    const config = loadConfig({
      GATEWAY_ENDPOINTS: "http://one.test, http://two.test",
      SOLANA_RPC: "http://solana.test",
      OWNER_KEYPAIR: "./owner.json",
      MOLPHA_EVM_NETWORKS: "evm-sepolia,arbitrum-sepolia",
      MOLPHA_STARKNET_NETWORKS: "starknet-sepolia",
      MOLPHA_MAX_EXECUTES_PER_DAY: "20",
      MOLPHA_DRY_RUN: "true"
    });

    expect(config.gatewayEndpoints).toEqual(["http://one.test", "http://two.test"]);
    expect(config.solanaRpc).toBe("http://solana.test");
    expect(config.ownerKeypair).toBe("./owner.json");
    expect(config.evmNetworks).toEqual(["evm-sepolia", "arbitrum-sepolia"]);
    expect(config.starknetNetworks).toEqual(["starknet-sepolia"]);
    expect(config.guardrails).toEqual({
      maxExecutesPerDay: 20,
      dryRunDefault: true
    });
  });

  it("accepts AGENT_KEYPAIR as deprecated alias for OWNER_KEYPAIR", () => {
    const config = loadConfig({ AGENT_KEYPAIR: "./legacy.json" });
    expect(config.ownerKeypair).toBe("./legacy.json");
  });

  it("parses x402 caps as decimal USDC and defaults GATEWAY_ENDPOINTS when blank", () => {
    const config = loadConfig({
      GATEWAY_ENDPOINTS: "",
      MOLPHA_X402_MAX_PRICE_USDC: "2.5",
      MOLPHA_X402_MAX_SPEND_PER_DAY_USDC: "20"
    });

    expect(config.gatewayEndpoints.length).toBeGreaterThan(0);
    expect(config.x402.maxPriceUsdcAtomic).toBe(2_500_000n);
    expect(config.x402.maxSpendPerDayUsdcAtomic).toBe(20_000_000n);
  });
});

describe("toCanonicalHex", () => {
  it("left-pads the gateway's minimal hex to the fixed width", () => {
    expect(toCanonicalHex("4", 8, "signersBitmap")).toBe(`0x${"0".repeat(15)}4`);
    expect(toCanonicalHex("0x04", 8, "signersBitmap")).toBe(`0x${"0".repeat(15)}4`);
    expect(toCanonicalHex("0XAB", 20, "commitmentAddr")).toBe(`0x${"0".repeat(38)}ab`);
  });

  it("passes an already-canonical value through unchanged", () => {
    const full = `0x${"a".repeat(64)}`;
    expect(toCanonicalHex(full, 32, "s")).toBe(full);
  });

  it("rejects over-width and non-hex input", () => {
    expect(() => toCanonicalHex("0x" + "a".repeat(66), 32, "s")).toThrow(/at most 32 bytes/);
    expect(() => toCanonicalHex("0xnothex", 32, "s")).toThrow(/expected hex/);
    expect(() => toCanonicalHex("", 32, "s")).toThrow(/empty/);
  });
});

describe("toAttestationArtifact", () => {
  it("shapes a flat signed result into the gateway's attestation body", () => {
    const artifact = toAttestationArtifact({
      sourceId: "0xabc",
      value: "123",
      valuePacked: "0x7b",
      fresh: true,
      registryVersion: 42,
      signaturesRequired: 3,
      timestamp: 1714300000,
      s: "0x5165",
      commitmentAddr: "0xc0b",
      signersBitmap: "4", providerKeyId: 0
    });

    expect(artifact).toEqual({
      value: "123",
      fresh: true,
      attestation: {
        payload: {
          value: `0x${"0".repeat(62)}7b`,
          sourceId: `0x${"0".repeat(61)}abc`,
          registryVersion: 42,
          signaturesRequired: 3,
          timestamp: 1714300000
        },
        signature: {
          signature: `0x${"0".repeat(60)}5165`,
          commitment: `0x${"0".repeat(37)}c0b`,
          signersBitmap: `0x${"0".repeat(15)}4`,
          providerKeyId: 0
        }
      }
    });
  });
});

describe("normalizeSignedResult", () => {
  const flat = {
    sourceId: `0x${"1".repeat(64)}`,
    value: "66285",
    valuePacked: `0x${"2".repeat(64)}`,
    timestamp: 1714300000,
    registryVersion: 7,
    signaturesRequired: 1,
    signersBitmap: "4", providerKeyId: 0,
    s: `0x${"3".repeat(64)}`,
    commitmentAddr: `0x${"4".repeat(40)}`,
    fresh: true
  };

  it("accepts the round artifact and the flat shape interchangeably", () => {
    const artifact = toAttestationArtifact(flat);

    expect(normalizeSignedResult(artifact as unknown as Record<string, unknown>)).toEqual(
      normalizeSignedResult(flat)
    );
  });

  it("canonicalizes the bitmap on both paths", () => {
    expect(normalizeSignedResult(flat).signersBitmap).toBe(`0x${"0".repeat(15)}4`);
  });

  it("ignores extra keys carried along from a pasted round response", () => {
    const pasted = {
      ...(toAttestationArtifact(flat) as unknown as Record<string, unknown>),
      payment: "x402",
      trustAnchor: "…",
      verifierArgs: { evm: {} }
    };

    expect(normalizeSignedResult(pasted).s).toBe(flat.s);
  });
});

describe("decodeFeedValueKind", () => {
  it("flattens the Anchor enum variant object", () => {
    expect(decodeFeedValueKind({ valueKind: { value: {} } })).toBe("value");
    expect(decodeFeedValueKind({ valueKind: { hash: {} } })).toBe("hash");
    expect(decodeFeedValueKind({ value_kind: { hash: {} } })).toBe("hash");
    expect(decodeFeedValueKind(null)).toBeNull();
  });

  it("annotates the feed without dropping other fields", () => {
    const feed = presentFeed({ valueKind: { value: {} }, registryVersion: 7 });
    expect(feed).toMatchObject({ valueKind: "value", registryVersion: 7 });
    expect(String(feed?.valueKindMeaning)).toContain("raw oracle payload");
  });

  it("renders the feed's byte arrays as 0x hex so they compare against sourceIds", () => {
    const feed = presentFeed({
      sourceId: [0xab, ...new Array<number>(31).fill(0)],
      value: new Uint8Array([0, 42]),
      nodeBitmap: new BN("8000000000000007", 16),
      providerKeyId: 0,
      valueKind: { value: {} }
    });

    expect(feed?.sourceId).toBe(`0xab${"00".repeat(31)}`);
    expect(feed?.value).toBe("0x002a");
    // The program stores a u64; it is shown under the attestation's name and width.
    expect(feed?.signersBitmap).toBe("0x8000000000000007");
    expect(feed).not.toHaveProperty("nodeBitmap");
    expect(feed?.providerKeyId).toBe(0);
  });
});

describe("checkSourceDeterminism", () => {
  const check = (source: { doc: Record<string, unknown> }) => checkSourceDeterminism(parseSource(source.doc));

  it("warns on live-drifting URLs, naming the input", async () => {
    const result = await check(priceSource({ url: "https://api.example.com/ticker/BTC" }));

    expect(result.ok).toBe(false);
    expect(result.warnings).toEqual([expect.stringContaining('Input "px"')]);
  });

  it("passes settled sources", async () => {
    const result = await check(priceSource({ url: "https://api.example.com/v1/finalized/rate" }));

    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([]);
  });

  it("checks every http input, and nothing about a pinned chain read", async () => {
    const chainOnly = parseSource(JSON.parse(CANONICAL_VECTORS.find((v) => v.name === "evm-call-sig")!.input));

    expect(await checkSourceDeterminism(chainOnly)).toEqual({ ok: true, warnings: [] });
  });

  it("flags an svm account read through the SDK's lint, in exact mode only", async () => {
    const svm = JSON.parse(CANONICAL_VECTORS.find((v) => v.name === "svm-layout")!.input) as Record<string, unknown>;

    const exact = await checkSourceDeterminism(parseSource(svm));
    expect(exact.ok).toBe(false);
    expect(exact.warnings[0]).toContain("written every slot");

    // Tolerance needs an int256 output, which this source has.
    const median = { ...svm, aggregation: { mode: "tolerance", rule: "median", maxDeviationBps: "50", maxAgeMs: "2000" } };
    expect(await checkSourceDeterminism(parseSource(median))).toEqual({ ok: true, warnings: [] });
  });
});

describe("guardrails", () => {
  it("enforces the daily execute cap", () => {
    resetGuardrailCounters();
    const guardrails = { maxExecutesPerDay: 1, dryRunDefault: false };

    enforceExecuteCap(guardrails);
    expect(() => enforceExecuteCap(guardrails)).toThrow(/cap reached/);
  });

  it("enforces the x402 per-round price cap", () => {
    resetGuardrailCounters();
    expect(() => checkX402SpendCap(2_000_000n, 1_000_000n, 10_000_000n)).toThrow(/cap reached/);
  });

  it("enforces the x402 daily spend cap across calls without recording spend on check alone", () => {
    resetGuardrailCounters();
    // checkX402SpendCap never records spend itself — repeated checks at the same
    // price never accumulate.
    checkX402SpendCap(1_000_000n, 1_000_000n, 1_000_000n);
    expect(() => checkX402SpendCap(1_000_000n, 1_000_000n, 1_000_000n)).not.toThrow();
  });

  it("enforces the x402 per-round cap independently of daily spend", () => {
    resetGuardrailCounters();
    expect(() => checkX402PerRoundCap(2_000_000n, 1_000_000n)).toThrow(/cap reached/);
    expect(() => checkX402PerRoundCap(1_000_000n, 1_000_000n)).not.toThrow();
  });

  it("serializes concurrent x402 spend cap checks through signing", async () => {
    resetGuardrailCounters();
    const amount = 600_000n;
    const max = 1_000_000n;
    const run = () =>
      withX402DailySpendSerialization(true, async () => {
        checkX402DailySpendCap(amount, max);
        await new Promise((resolve) => setTimeout(resolve, 25));
        recordX402Spend(amount);
      });

    const [first, second] = await Promise.allSettled([run(), run()]);
    const rejected = [first, second].filter((result) => result.status === "rejected");
    expect(rejected).toHaveLength(1);
    expect(String((rejected[0] as PromiseRejectedResult).reason)).toMatch(/daily spend cap reached/);
    expect(x402SpentToday()).toBe(amount);
  });
});

describe("normalizeError", () => {
  it("maps subscription, payment, and config errors with remediation", () => {
    expect(normalizeError(new Error("OWNER_KEYPAIR is required")).code).toBe("missing_config");
    expect(normalizeError(new Error("Subscription expired")).remediation).toContain("execute_x402_round");
    expect(normalizeError(new Error("execute cap reached (10 per day)")).code).toBe("guardrail_exceeded");
    expect(
      normalizeError(new Error("x402 per-round price cap reached: round price (2 USDC) exceeds MOLPHA_X402_MAX_PRICE_USDC (1 USDC).")).code
    ).toBe("guardrail_exceeded");
  });

  it("maps a 402 status to payment_required with remediation", () => {
    const error = Object.assign(new Error("x402 payment rejected by the gateway: invalid payment"), { status: 402 });
    const normalized = normalizeError(error);
    expect(normalized.code).toBe("payment_required");
    expect(normalized.remediation).toContain("x402");
  });

  it("maps a gateway 403 to forbidden, pointing at the self-funded round", () => {
    const error = Object.assign(new Error("Gateway rejected request (403): subscription expired"), { status: 403 });
    const normalized = normalizeError(error);
    expect(normalized.code).toBe("forbidden");
    expect(normalized.remediation).toContain("execute_x402_round");
  });

  it("maps a node's source failure behind a 503 to source_failed, not to a capacity timeout", () => {
    for (const message of [
      "Gateway unavailable (503): node round failed: source assertion: assertion 0 failed (output 1000)",
      "Gateway unavailable (503): nodes failed to fetch API: api response status 401:  (input b)",
      'Gateway unavailable (503): nodes failed to fetch API: field value: key "nope" not found (input px)'
    ]) {
      const normalized = normalizeError(Object.assign(new Error(message), { status: 503 }));
      expect(normalized).toMatchObject({ code: "source_failed", status: 503 });
      expect(normalized.remediation).toMatch(/names the stage/);
    }
    // A capacity refusal and an unrelated node failure stay what they were.
    for (const message of ["Gateway unavailable (503): gateway at capacity", "Gateway unavailable (503): node round failed: insufficient partial sigs"]) {
      expect(normalizeError(Object.assign(new Error(message), { status: 503 })).code).toBe("round_timeout");
    }
  });

  it("maps a gateway 409 to round_conflict, although its message names the subscription", () => {
    const error = Object.assign(
      new Error("Gateway error (409): round already reserved at timestamp 1791000000100 ms for subscription 4Nd1mYw4r8kq1mJ6mX7oC1eXo3tVbUeHn7sJ9wGq2kPz; retry"),
      { status: 409 }
    );
    const normalized = normalizeError(error);
    expect(normalized).toMatchObject({ code: "round_conflict", status: 409 });
    expect(normalized.remediation).toMatch(/This consumer or payer already has a round for this feed \(the same source and quorum\) in the current 100 ms tick/);
    expect(normalized.remediation).toMatch(/requests for one feed in the same tick share a round/);
    expect(normalized.remediation).toMatch(/a feed runs at most 10 rounds per second/);
    expect(normalized.remediation).toMatch(/Wait at least 100 ms, then call again for a new round/);
    expect(normalized.remediation).not.toMatch(/millisecond/);
  });

  it("maps a gateway 503 to round_timeout and names the gateway's capacity limit as the usual cause", () => {
    const error = Object.assign(new Error("Gateway unavailable (503): gateway at capacity, retry shortly"), { status: 503 });
    const normalized = normalizeError(error);
    expect(normalized).toMatchObject({ code: "round_timeout", status: 503 });
    expect(normalized.remediation).toMatch(/The usual cause is the gateway's own capacity limit \(`gateway at capacity`\)/);
    expect(normalized.remediation).toMatch(/nothing was reserved or spent/);
    expect(normalized.remediation).toMatch(/a node refuses a gateway only as a safety limit/);
    // Nodes do not limit a source.
    expect(normalized.remediation).not.toMatch(/source/);
    expect(normalized.remediation).toMatch(/a retry is a new round/);
    // A plain timeout keeps the code and gets no capacity advice.
    expect(normalizeError(new Error("request timeout"))).toEqual({ code: "round_timeout", message: "request timeout" });
  });

  it("maps a gateway without GET /v1/info to a GATEWAY_AUTHORITIES fix", () => {
    const error = Object.assign(new Error("GET /v1/info failed (404)"), { status: 404 });
    const normalized = normalizeError(error);
    expect(normalized.code).toBe("invalid_config");
    expect(normalized.remediation).toContain("GATEWAY_AUTHORITIES");
  });
});

describe("buildVerifierArgsForChains", () => {
  const baseConfig: MolphaConfig = {
    gatewayEndpoints: ["http://gateway.test"],
    gatewayAuthorities: [undefined],
    solanaRpc: "http://solana.test",
    ownerKeypair: undefined,
    evmNetworks: ["evm-sepolia"],
    starknetNetworks: [],
    guardrails: { maxExecutesPerDay: 100, dryRunDefault: false },
    x402: {
      maxPriceUsdcAtomic: 1_000_000n,
      maxSpendPerDayUsdcAtomic: 10_000_000n
    }
  };

  it("includes evm verifier metadata when requested", () => {
    const result = {
      sourceId: "0".repeat(64),
      value: "1",
      valuePacked: "0".repeat(64),
      timestamp: 1,
      registryVersion: 1,
      signaturesRequired: 1,
      signersBitmap: "0".repeat(16),
      providerKeyId: 0,
      s: "0".repeat(64),
      commitmentAddr: "0".repeat(40),
      fresh: true
    };

    const args = buildVerifierArgsForChains(result, ["evm"], baseConfig);

    expect(args.evm).toBeDefined();
    expect((args.evm as { chainIds: number[] }).chainIds).toContain(11155111);
  });

  // A one-signer bitmap can arrive as "4"; the SDK's verifier-arg
  // builders require exactly 8 bytes. Normalizing at the boundary is what
  // keeps callers from having to zero-pad it themselves.
  it("builds args from a gateway result whose signersBitmap is unpadded", () => {
    const raw = {
      sourceId: "0".repeat(64),
      value: "66285",
      valuePacked: "0".repeat(64),
      timestamp: 1,
      registryVersion: 1,
      signaturesRequired: 1,
      signersBitmap: "4", providerKeyId: 0,
      s: "0".repeat(64),
      commitmentAddr: "0".repeat(40),
      fresh: true
    };

    const args = buildVerifierArgsForChains(normalizeSignedResult(raw), ["evm"], baseConfig);

    expect(args.errors).toBeUndefined();
    expect(args.evm).toBeDefined();
  });
});
