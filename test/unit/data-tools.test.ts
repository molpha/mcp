/**
 * Molpha Data tools. The gateway's /v1/data routes are faked with a stubbed fetch answering with real responses
 * of gateway.molpha.io (test/fixtures/data, 2026-12-01: derive and dry-run, free); signed reads run the real
 * execute_subscription_round with a faked SDK gateway.
 */
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RequestContext } from "../../src/clients.js";
import { loadConfig } from "../../src/config.js";
import { DATA_CATALOG } from "../../src/data-catalog.generated.js";
import { dataToolName } from "../../src/tools/data.js";
import { callTool, callToolError, callToolRaw, collectTools } from "./tool-harness.js";

const fixture = (name: string): Record<string, any> =>
  JSON.parse(readFileSync(new URL(`../fixtures/data/${name}`, import.meta.url), "utf8"));

const priceDryRun = fixture("dry-run-pool-price.json");
const derived = fixture("derive-aave-reserve.json");
const snapshotDryRun = fixture("dry-run-token-snapshot.json");

type Answer = { status?: number; body: unknown };

function useService(answer: (path: string, body: any) => Answer) {
  const calls: Array<{ url: string; body: any; headers: Record<string, string> }> = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, body, headers: init.headers as Record<string, string> });
    const a = answer(new URL(url).pathname, body);
    return new Response(JSON.stringify(a.body), { status: a.status ?? 200 });
  }));
  return calls;
}

const attestation = {
  payload: { value: "2".repeat(64), sourceId: derived.sourceId.slice(2), registryVersion: 5, signaturesRequired: 3, timestamp: 1_791_381_703_000 },
  signature: { s: "3".repeat(64), commitmentAddr: "4".repeat(40), signersBitmap: "7", providerKeyId: 0 },
  value: "0.04",
  fresh: true
};

function context(env: Record<string, string> = {}) {
  const gateway = { requestSignedData: vi.fn(async (_: Record<string, unknown>) => attestation) };
  const ctx = {
    config: loadConfig({ GATEWAY_ENDPOINTS: "http://gateway.test", SOLANA_RPC: "http://solana.test", MOLPHA_DATA_URL: "http://data.test", ...env }),
    gateway,
    solana: {},
    signer: { publicKey: "11111111111111111111111111111112" }
  };
  return { dependencies: { getContext: async () => ctx as unknown as RequestContext }, gateway };
}

afterEach(() => vi.unstubAllGlobals());

describe("the data tool surface", () => {
  it("has one tool per catalog template, each with the template's parameters", () => {
    const tools = collectTools();
    for (const t of DATA_CATALOG) {
      const tool = tools.find((x) => x.name === dataToolName(t.id));
      expect(tool, t.id).toBeDefined();
      for (const p of t.params) expect(Object.keys(tool!.config.inputSchema), `${t.id}.${p.name}`).toContain(p.name);
      expect(tool!.config.description).toContain(t.ref);
    }
    expect(new Set(DATA_CATALOG.map((t) => dataToolName(t.id))).size).toBe(DATA_CATALOG.length);
  });
});

describe("the Molpha Data URL", () => {
  it("defaults to the first gateway's /v1/data, and MOLPHA_DATA_URL replaces it", () => {
    expect(loadConfig({ GATEWAY_ENDPOINTS: "https://gw.test/,https://other.test" }).dataUrl).toBe("https://gw.test/v1/data");
    expect(loadConfig({ GATEWAY_ENDPOINTS: "https://gw.test", MOLPHA_DATA_URL: "http://data.test/v1/data/" }).dataUrl).toBe("http://data.test/v1/data");
  });
});

describe("read tools: the derived source and a dry-run, never a value", () => {
  it("returns the gateway's derived source, re-hashed, and the nodes' dry-run status", async () => {
    const { dependencies } = context({ MOLPHA_DATA_API_KEY: "client-key-0000000001" });
    const calls = useService(() => ({ body: priceDryRun }));
    const out = await callTool("get_pool_price", { chain: "ethereum", pool: "0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640" }, dependencies);
    expect(out).toMatchObject({
      template: "dex.pool.price@2",
      sourceId: priceDryRun.sourceId,
      dryRun: { status: "ok" },
      next: expect.stringContaining("execute_data_round")
    });
    expect(out).not.toHaveProperty("value");
    expect(String(out.next)).toMatch(/no unsigned value/);
    expect(calls[0]!.url).toBe("http://data.test/dry-run");
    expect(calls[0]!.body).toEqual({ template: "dex.pool.price@2", params: { chain: "ethereum", pool: "0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640" } });
    expect(calls[0]!.headers["x-api-key"]).toBe("client-key-0000000001");
  });

  it("passes a template's own maxAge to the gateway as a parameter, as a string", async () => {
    // compare_oracles has a feed-staleness parameter named maxAge; it must reach the template, never a signing option.
    const { dependencies } = context();
    const calls = useService(() => ({ body: priceDryRun }));
    await callToolRaw("compare_oracles", { chain: "base", a: "chainlink:0x71", b: "pyth:0xff", maxAge: "3600" }, dependencies);
    expect(calls[0]!.body.params).toMatchObject({ maxAge: "3600" });
    for (const t of DATA_CATALOG) {
      const tool = collectTools().find((x) => x.name === dataToolName(t.id))!;
      expect(Object.keys(tool.config.inputSchema).sort(), t.id).toEqual(t.params.map((p) => p.name).sort());
    }
  });

  it("returns a snapshot template's layout", async () => {
    const { dependencies } = context();
    useService(() => ({ body: snapshotDryRun }));
    const out = await callTool("get_token_snapshot", { chain: "solana", token: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" }, dependencies);
    expect(out).toMatchObject({ sourceId: snapshotDryRun.sourceId, layout: snapshotDryRun.layout, dryRun: { status: "ok" } });
  });

  it("read_data takes a template by id, and refuses a source that does not hash to its sourceId", async () => {
    const { dependencies } = context();
    useService(() => ({ body: priceDryRun }));
    expect(await callTool("read_data", { template: "dex.pool.price", params: { chain: "ethereum" } }, dependencies)).toMatchObject({ sourceId: priceDryRun.sourceId });
    const bad = structuredClone(priceDryRun);
    bad.source.output.decimals = bad.source.output.decimals === "17" ? "16" : "17";
    useService(() => ({ body: bad }));
    expect(JSON.stringify(await callToolError("get_pool_price", { chain: "ethereum", pool: "0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640" }, dependencies))).toMatch(/hashes to/);
  });

  it("maps the service's refusals to this server's codes", async () => {
    const { dependencies } = context();
    useService(() => ({ status: 424, body: { error: { code: "ASSERTION_FAILED", message: "source assertion: assertion 0 failed", stage: "source assertion" } } }));
    expect(await callToolError("read_data", { template: "lending.aave.reserve", params: { chain: "ethereum", asset: "0xdead" } }, dependencies)).toMatchObject({
      code: "source_failed",
      details: { service: "molpha-data", serviceCode: "ASSERTION_FAILED", stage: "source assertion" }
    });
    useService(() => ({ status: 422, body: { error: { code: "PARAM_INVALID", message: "dex.pool.price: pool: not an EVM address" } } }));
    expect(await callToolError("get_pool_price", { chain: "ethereum", pool: "0x1" }, dependencies)).toMatchObject({ code: "invalid_data_request" });
    useService(() => ({ status: 429, body: { error: { code: "RATE_LIMITED", message: "rate limit exceeded" } } }));
    expect(await callToolError("get_pool_price", { chain: "ethereum", pool: "0x1" }, dependencies)).toMatchObject({ code: "data_unavailable" });
  });
});

describe("execute_data_round", () => {
  it("derives at the service, then runs the round through execute_subscription_round", async () => {
    const { dependencies, gateway } = context();
    const calls = useService((path) => (path === "/derive" ? { body: derived } : { status: 500, body: {} }));
    const out = await callTool(
      "execute_data_round",
      { template: "lending.aave.reserve", params: { chain: "ethereum", asset: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48" }, chains: ["solana"], maxAge: 60 },
      dependencies
    );
    expect(calls.map((c) => c.url)).toEqual(["http://data.test/derive"]);
    expect(calls[0]!.body).toEqual({ template: "lending.aave.reserve", params: { chain: "ethereum", asset: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48" } });
    expect(out).toMatchObject({ sourceId: derived.sourceId, template: "lending.aave.reserve@1" });
    expect((out.round as Record<string, unknown>).payment).toBe("subscription");
    // The SDK got the source this server parsed, at the default quorum; maxAge went to the round only.
    const sent = gateway.requestSignedData.mock.calls[0]![0] as { source: { idHex: string }; signaturesRequired: number; maxAge?: number };
    expect(sent.source.idHex).toBe(derived.sourceId);
    expect(sent.signaturesRequired).toBe(3);
    expect(sent.maxAge).toBe(60);
  });

  it("keeps the round tool's dry-run lock", async () => {
    const { dependencies, gateway } = context({ MOLPHA_DRY_RUN: "true" });
    useService(() => ({ body: derived }));
    const out = await callTool("execute_data_round", { template: "lending.aave.reserve", params: {}, chains: ["solana"] }, dependencies);
    expect(out).toMatchObject({ round: { dryRun: true, payment: "subscription" } });
    expect(gateway.requestSignedData).not.toHaveBeenCalled();
    expect(await callToolError("execute_data_round", { template: "lending.aave.reserve", params: {}, chains: ["solana"], dryRun: false }, dependencies)).toMatchObject({ code: "dry_run_locked" });
  });

  it("refuses a derived source that does not hash to its sourceId before anything is signed", async () => {
    const { dependencies, gateway } = context();
    useService(() => ({ body: { ...derived, sourceId: "0x" + "00".repeat(32) } }));
    await callToolError("execute_data_round", { template: "lending.aave.reserve", params: {}, chains: ["solana"] }, dependencies);
    expect(gateway.requestSignedData).not.toHaveBeenCalled();
  });

  it("is offered only where the server signs, and the read tools are read-only everywhere", () => {
    for (const deps of [{}, { readOnly: { reason: "no signer" } }, { hosted: {} }]) {
      const tools = collectTools(deps);
      expect(tools.some((t) => t.name === "execute_data_round")).toBe(Object.keys(deps).length === 0);
      for (const t of tools.filter((x) => x.name === "read_data" || x.name === "list_data_templates" || DATA_CATALOG.some((c) => dataToolName(c.id) === x.name))) {
        expect(t.config.annotations.readOnlyHint, t.name).toBe(true);
      }
    }
  });
});

describe("list_data_templates", () => {
  it("falls back to this release's snapshot when the service does not answer", async () => {
    const { dependencies } = context();
    useService(() => ({ status: 503, body: { error: { code: "BUSY", message: "busy" } } }));
    const out = await callTool("list_data_templates", { class: "lending" }, dependencies);
    expect(out.from).toBe("snapshot");
    expect((out.templates as Array<{ tool: string }>).map((t) => t.tool)).toContain("get_aave_reserve");
  });
});
