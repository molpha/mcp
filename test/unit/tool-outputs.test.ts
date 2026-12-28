/**
 * Every tool's real output, checked against the outputSchema it advertises
 * (callTool fails on any mismatch), with the chain and gateway faked.
 */
import { Keypair, PublicKey } from "@solana/web3.js";
import BN from "bn.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getMolphaContext, type MolphaContext } from "../../src/clients.js";
import { loadConfig } from "../../src/config.js";
import { resetGuardrailCounters } from "../../src/guardrails.js";
import { signedResultSchema } from "../../src/tools/submit_attestation.js";
import { priceSource, word } from "./sources.js";
import { callTool } from "./tool-harness.js";

vi.mock("../../src/clients.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/clients.js")>()),
  getMolphaContext: vi.fn()
}));

const signer = Keypair.generate().publicKey.toBase58();
const feedPda = Keypair.generate().publicKey.toBase58();
// int256 at 8 decimals: the scale is declared by the source, so it is part of the sourceId.
const feedSource = priceSource({ url: "https://api.example.com/v1/finalized/rate", path: "$.rate", decimals: 8 });
const source = feedSource.doc;

const flatResult = {
  sourceId: "1".repeat(64),
  value: "66285",
  valuePacked: "2".repeat(64),
  timestamp: 1714300000,
  registryVersion: 7,
  signaturesRequired: 1,
  signersBitmap: "4", providerKeyId: 0,
  s: "3".repeat(64),
  commitmentAddr: "4".repeat(40),
  fresh: true
};

/** What `requestSignedData` returns: the SDK's nested `Attestation`. */
const sdkAttestation = {
  payload: {
    value: flatResult.valuePacked,
    sourceId: flatResult.sourceId,
    registryVersion: flatResult.registryVersion,
    signaturesRequired: flatResult.signaturesRequired,
    timestamp: flatResult.timestamp
  },
  signature: { s: flatResult.s, commitmentAddr: flatResult.commitmentAddr, nodeBitmap: flatResult.signersBitmap, providerKeyId: 0 },
  value: flatResult.value,
  fresh: true
};

/** A feed account as the SDK's Anchor decoder returns it. */
const feedAccount = {
  sourceId: Array(32).fill(0x11),
  value: new Uint8Array(32).fill(0x22),
  valueKind: { value: {} },
  timestamp: new BN(1714300000),
  signaturesRequired: 1,
  nodeBitmap: new BN(4),
  providerKeyId: 0,
  registryVersion: 7,
  bump: 254
};

function fakeContext() {
  const solana = {
    readRegistry: vi.fn(async () => ({ version: 7, minSignatures: 3 })),
    readFeed: vi.fn(async (): Promise<unknown> => feedAccount),
    readSubscription: vi.fn(async () => ({
      owner: new PublicKey(signer),
      planType: { basic: {} },
      validUntil: BigInt(Math.floor(Date.now() / 1000) + 3600),
      maxRounds: 100n
    })),
    submitAttestation: vi.fn(async () => ({ signature: "5".repeat(88), feed: new PublicKey(feedPda) }))
  };
  const gateway = {
    getNodes: vi.fn(async (): Promise<unknown> => [
      { index: 0, peerId: "12D3KooW", address: "0x1234", signingKey: "02ab" }
    ]),
    requestSignedData: vi.fn(async () => sdkAttestation)
  };
  const context = {
    config: loadConfig({ GATEWAY_ENDPOINTS: "http://gateway.test", SOLANA_RPC: "http://solana.test" }),
    solana,
    gateway,
    signer: { publicKey: signer }
  };
  vi.mocked(getMolphaContext).mockResolvedValue(context as unknown as MolphaContext);
  return { solana, gateway };
}

beforeEach(() => {
  resetGuardrailCounters();
});

describe("get_capabilities", () => {
  it("matches its outputSchema, with the node set or the read that failed", async () => {
    const { gateway } = fakeContext();

    expect(await callTool("get_capabilities", { includeAbi: true })).toMatchObject({
      registryVersion: 7,
      minSignatures: 3,
      nodeCount: 1,
      runLevel: "live",
      payment: { subscription: "execute_subscription_round", x402: "execute_x402_round", signing: "server" }
    });

    gateway.getNodes.mockRejectedValueOnce(new Error("gateway down"));
    expect(await callTool("get_capabilities", {})).toMatchObject({
      nodeCount: 0,
      nodes: { ok: false, label: "gateway.getNodes", error: { message: "gateway down" } }
    });
  });
});

describe("feed reads", () => {
  it("get_latest_value presents the feed account, or null before the first submit", async () => {
    const { solana } = fakeContext();

    expect(await callTool("get_latest_value", { sourceId: flatResult.sourceId, signaturesRequired: 1 })).toMatchObject({
      submitter: signer,
      feed: { sourceId: `0x${"11".repeat(32)}`, valueKind: "value", timestamp: "1714300000" }
    });

    solana.readFeed.mockResolvedValueOnce(null);
    expect(await callTool("get_latest_value", { sourceId: flatResult.sourceId, signaturesRequired: 1 })).toMatchObject({
      feed: null
    });
  });

  it("get_latest_value presents a feed from a program that stores `timestamp` in milliseconds", async () => {
    const { solana } = fakeContext();
    const { timestamp: _seconds, ...rest } = feedAccount;
    solana.readFeed.mockResolvedValueOnce({ ...rest, timestamp: new BN("1791397718000") });

    const out = await callTool("get_latest_value", { sourceId: flatResult.sourceId, signaturesRequired: 1 });
    expect(out).toMatchObject({ feed: { timestamp: "1791397718000", valueKind: "value" } });
  });

  it("describe_feed reports the feed, the attested value encoding from the source's output, and the subscription", async () => {
    const { solana } = fakeContext();
    solana.readFeed.mockResolvedValueOnce({ ...feedAccount, value: Buffer.from(word(10_001_500_000n).slice(2), "hex") });

    expect(await callTool("describe_feed", { source, signaturesRequired: 1 })).toMatchObject({
      sourceId: feedSource.sourceId,
      feed: { valueKind: "value" },
      valueEncoding: { attested: true, encoding: "int256", decimals: 8, decodedValue: "100.015" },
      subscription: { active: true, maxRounds: 100 }
    });

    solana.readFeed.mockRejectedValueOnce(new Error("rpc down"));
    expect(await callTool("describe_feed", { sourceId: flatResult.sourceId, signaturesRequired: 1 })).toMatchObject({
      feed: { ok: false, label: "solana.readFeed" }
    });
  });

  it("describe_feed and get_latest_value say nothing about the scale without a source, and read it from the source with one", async () => {
    fakeContext();

    expect(await callTool("describe_feed", { sourceId: flatResult.sourceId, signaturesRequired: 1 })).not.toHaveProperty("valueEncoding");
    expect(await callTool("get_latest_value", { sourceId: flatResult.sourceId, signaturesRequired: 1 })).not.toHaveProperty("valueEncoding");
    expect(await callTool("get_latest_value", { source, signaturesRequired: 1 })).toMatchObject({
      sourceId: feedSource.sourceId,
      valueEncoding: { attested: true, encoding: "int256", decimals: 8 }
    });
  });

  it("describe_feed and get_latest_value refuse a sourceId that is not the source's, and need one of the two", async () => {
    fakeContext();
    const { callToolError } = await import("./tool-harness.js");

    for (const tool of ["describe_feed", "get_latest_value"]) {
      expect(await callToolError(tool, { source, sourceId: flatResult.sourceId, signaturesRequired: 1 }), tool).toMatchObject({
        message: expect.stringContaining("sourceId does not match source")
      });
      expect(await callToolError(tool, { signaturesRequired: 1 }), tool).toMatchObject({
        message: expect.stringContaining("either sourceId or source is required")
      });
    }
  });

  it("renders each declared output type of the stored value", async () => {
    const { solana } = fakeContext();
    const boolSource = priceSource({ url: "https://api.example.com/p" }).doc as { output: unknown; transform: unknown };
    const asBool = { ...boolSource, output: { type: "bool", decimals: null }, transform: { op: "gt", args: [{ ref: "px.value" }, { const: "0" }] } };
    solana.readFeed.mockResolvedValue({ ...feedAccount, value: Buffer.from(word(1n).slice(2), "hex") });

    expect(await callTool("get_latest_value", { source: asBool, signaturesRequired: 1 })).toMatchObject({
      valueEncoding: { encoding: "bool", decodedValue: "true" }
    });
    expect((await callTool("get_latest_value", { source: asBool, signaturesRequired: 1 })).valueEncoding).not.toHaveProperty("decimals");
  });
});

describe("execute_subscription_round", () => {
  const args = { source, chains: ["evm", "starknet", "solana"] };

  it("previews without requesting a round", async () => {
    const { gateway } = fakeContext();

    expect(await callTool("execute_subscription_round", { ...args, dryRun: true, autoSubmit: true })).toMatchObject({
      dryRun: true,
      action: "execute_subscription_round",
      payment: "subscription",
      // The default is the registries' minimum: a lower one would always be refused.
      signaturesRequired: 3
    });
    expect(gateway.requestSignedData).not.toHaveBeenCalled();
  });

  it("returns the canonical artifact, verifier args, and the autoSubmit outcome", async () => {
    const { solana } = fakeContext();

    const out = await callTool("execute_subscription_round", { ...args, autoSubmit: true });

    expect(out).toMatchObject({
      payment: "subscription",
      value: "66285",
      attestation: {
        payload: { sourceId: `0x${flatResult.sourceId}`, value: `0x${flatResult.valuePacked}` },
        signature: { signersBitmap: `0x${"0".repeat(15)}4`, providerKeyId: 0 }
      },
      // No maxAge given: the round's verifier args carry the default freshness window, not 0 (no check).
      verifierArgs: { evm: { args: { maxAge: "3600" } }, starknet: { args: { maxAge: 3600 } } },
      submitted: { chain: "solana", action: "submit_attestation", submitter: signer, feed: feedPda }
    });
    expect(solana.submitAttestation).toHaveBeenCalledOnce();
    // The SDK takes its nested Attestation, not the flat shape this server works with.
    expect(solana.submitAttestation).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({
          value: `0x${flatResult.valuePacked}`,
          sourceId: `0x${flatResult.sourceId}`,
          timestamp: flatResult.timestamp
        }),
        signature: expect.objectContaining({ s: `0x${flatResult.s}`, nodeBitmap: `0x${"0".repeat(15)}4`, providerKeyId: 0 })
      })
    );
  });

  it("keeps a keccak256 output's preimage in the artifact and hands it to the Solana submit", async () => {
    const { gateway, solana } = fakeContext();
    gateway.requestSignedData.mockResolvedValue({ ...sdkAttestation, valuePreimage: "0x68656C6C6F" } as typeof sdkAttestation);

    const out = await callTool("execute_subscription_round", { ...args, autoSubmit: true });

    // The gateway keeps no copy of the preimage: this response is the only one.
    expect(out).toMatchObject({ valuePreimage: "0x68656c6c6f", attestation: { payload: { sourceId: `0x${flatResult.sourceId}` } } });
    expect(solana.submitAttestation).toHaveBeenCalledWith(expect.objectContaining({ valuePreimage: "0x68656c6c6f" }));

    // And a later submit_attestation of the same output still carries it.
    solana.submitAttestation.mockClear();
    await callTool("submit_attestation", { result: out });
    expect(solana.submitAttestation).toHaveBeenCalledWith(expect.objectContaining({ valuePreimage: "0x68656c6c6f" }));
  });

  it("carries no preimage for any other output", async () => {
    const { solana } = fakeContext();

    const out = await callTool("execute_subscription_round", { ...args, autoSubmit: true });

    expect(out).not.toHaveProperty("valuePreimage");
    expect((solana.submitAttestation.mock.calls[0] as unknown[])[0]).not.toHaveProperty("valuePreimage");
  });

  it("keeps the artifact when autoSubmit fails", async () => {
    const { solana } = fakeContext();
    solana.submitAttestation.mockRejectedValueOnce(new Error("FeedNotNewer"));

    const out = await callTool("execute_subscription_round", { ...args, autoSubmit: true });

    expect(out.attestation).toBeDefined();
    expect(out.submitted).toMatchObject({ ok: false, message: "FeedNotNewer", retry: expect.any(String) });
  });
});

describe("a round's output, passed on verbatim", () => {
  it("is accepted by submit_attestation and build_verifier_calldata", async () => {
    const { solana } = fakeContext();
    const round = await callTool("execute_subscription_round", { source, chains: ["solana"] });

    expect(await callTool("submit_attestation", { result: round, dryRun: true })).toMatchObject({
      dryRun: true,
      action: "submit_attestation",
      summary: { chain: "solana", sourceId: `0x${flatResult.sourceId}`, registryVersion: 7, submitter: signer }
    });
    expect(solana.submitAttestation).not.toHaveBeenCalled();

    expect(await callTool("submit_attestation", { result: round })).toEqual({
      chain: "solana",
      action: "submit_attestation",
      sourceId: `0x${flatResult.sourceId}`,
      signaturesRequired: 1,
      submitter: signer,
      feed: feedPda,
      signature: "5".repeat(88)
    });

    expect(
      await callTool("build_verifier_calldata", { attestation: round.attestation, chain: "evm" })
    ).toMatchObject({ verifierArgs: { evm: { args: {} } } });
  });

  it("is the gateway's attestation body, and the retired dataUpdate shape is refused", async () => {
    fakeContext();
    const round = await callTool("execute_subscription_round", { source, chains: ["solana"] });
    const { payload, signature } = round.attestation as { payload: Record<string, unknown>; signature: Record<string, unknown> };

    expect(Object.keys(payload).sort()).toEqual(["registryVersion", "signaturesRequired", "sourceId", "timestamp", "value"]);
    expect(Object.keys(signature).sort()).toEqual(["commitment", "providerKeyId", "signature", "signersBitmap"]);
    expect(round.dataUpdate).toBeUndefined();
    expect(round.signature).toBeUndefined();

    const retired = { dataUpdate: { ...payload, valuePacked: payload.value }, signature };
    expect(signedResultSchema.safeParse(retired).success).toBe(false);
    expect(signedResultSchema.safeParse(round).success).toBe(true);
  });
});
