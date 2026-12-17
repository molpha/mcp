/**
 * Molpha Data tools (decision D12, named verb-first like every tool here).
 *
 * Reading and signing are separate tools, so every server offers the same read tools with the same
 * annotations:
 *
 * - list_data_templates, read_data and one tool per template of the catalog snapshot this release was
 *   built with (src/data-catalog.generated.ts) are read-only everywhere. Molpha Data lives on the gateway
 *   (`/v1/data`) and gives no unsigned value, so a read tool derives the source (re-hashed here), and
 *   dry-runs it on nodes: whether it would succeed now, per input, never the value.
 * - execute_data_round, on a server that signs, runs a template (or a raw source) as a threshold-signed
 *   round: the only way to get the value. The template is derived at the gateway, the source is re-hashed here, and the round runs
 *   through this server's own execute_subscription_round or execute_x402_round, so their dry-run lock,
 *   spend caps and treasury checks apply unchanged. Where the server cannot sign, the read tools' `source`
 *   goes to the session or x402 tools instead.
 */
import { z } from "zod";
import { getMolphaContext, type ToolDependencies } from "../clients.js";
import { DATA_CATALOG } from "../data-catalog.generated.js";
import { deriveSource, dryRun, listTemplates, type DataRequest, type DataTemplate } from "../data.js";
import { errorResult, jsonResult, type JsonToolResult } from "../mcp.js";
import { registerExecuteSubscriptionRoundTool } from "./execute_subscription_round.js";
import { registerExecuteX402RoundTool } from "./execute_x402_round.js";
import { maxAgeMsSchema } from "./round.js";
import { type ToolServer } from "./types.js";

/** Tool names for the catalog's templates; a template not listed gets `data_<id>`. */
const TOOL_NAMES: Record<string, string> = {
  "account.balance": "get_balance",
  "chain.head": "get_chain_head",
  "curve.priceOracle": "get_curve_oracle_price",
  "dex.ekubo.price": "get_ekubo_price",
  "dex.pool.price": "get_pool_price",
  "dex.pool.reserves": "get_pool_reserve",
  "dex.pool.snapshot": "get_pool_snapshot",
  "dex.pool.twap": "get_pool_twap",
  "dex.pool.twapDeviation": "get_pool_twap_deviation",
  "energy.eia": "get_eia_series",
  "erc4626.sharePrice": "get_vault_share_price",
  "evm.storage": "get_storage_slot",
  "fx.reference": "get_fx_reference_rate",
  "lei.status": "get_lei_status",
  "lending.aave.reserve": "get_aave_reserve",
  "lending.aave.totals": "get_aave_totals",
  "lending.aave4.hub": "get_aave4_hub",
  "lending.aave4.spoke": "get_aave4_spoke",
  "lending.compound.market": "get_compound_market",
  "lending.euler.vault": "get_euler_vault",
  "lending.fluid.token": "get_fluid_token",
  "lending.kamino.reserve": "get_kamino_reserve",
  "lending.marginfi.bank": "get_marginfi_bank",
  "lending.morpho.market": "get_morpho_market",
  "lending.vesu.market": "get_vesu_market",
  "lst.marketDeviation": "get_lst_market_deviation",
  "lst.rate": "get_lst_rate",
  "macro.bea": "get_bea_series",
  "macro.bls": "get_bls_series",
  "oracle.compare": "compare_oracles",
  "oracle.staleness": "get_oracle_staleness",
  "perp.gmx.funding": "get_gmx_funding",
  "perp.gmx.openInterest": "get_gmx_open_interest",
  "perp.hyperliquid.funding": "get_hyperliquid_funding",
  "perp.hyperliquid.openInterest": "get_hyperliquid_open_interest",
  "perp.hyperliquid.positionHealth": "get_hyperliquid_position_health",
  "perp.hyperliquid.price": "get_hyperliquid_price",
  "position.aave.health": "get_aave_health_factor",
  "position.aave.liquidationDistance": "get_aave_liquidation_distance",
  "position.aave4.health": "get_aave4_health_factor",
  "position.morpho.health": "get_morpho_health_factor",
  "price.median": "get_median_price",
  "random.drand": "get_drand_randomness",
  "rates.fomcTarget": "get_fomc_target",
  "rates.reference": "get_reference_rate",
  "savings.sky": "get_sky_savings_rate",
  "stable.depeg": "get_stablecoin_depeg",
  "supply.reconcile": "reconcile_supply",
  "token.controls": "get_token_controls",
  "token.snapshot": "get_token_snapshot",
  "token.supply": "get_token_supply",
  "treasury.avgRate": "get_treasury_avg_rate",
  "treasury.debt": "get_treasury_debt",
  "treasury.parYield": "get_treasury_par_yield"
};

export function dataToolName(id: string): string {
  return TOOL_NAMES[id] ?? `data_${id.replace(/[^A-Za-z0-9]/g, "_")}`;
}

/** D8: one default quorum, the tolerance minimum. */
const DEFAULT_SIGNATURES = 3;

const readOnlyAnnotations = { readOnlyHint: true, idempotentHint: true, openWorldHint: true };

const readOutput = z.object({
  template: z.string().nullable().optional(),
  params: z.record(z.unknown()).nullable().optional(),
  sourceId: z.string(),
  source: z.record(z.unknown()).describe("The canonical source document, re-hashed here to sourceId. Pass it unchanged to sign it."),
  facts: z.record(z.string()).nullable().optional().describe("What the template read when it derived the source (decimals, tokens)."),
  mode: z.string().optional().describe("exact or tolerance: how the nodes will agree on the value."),
  chain: z.string().nullable().optional(),
  layout: z.array(z.unknown()).optional().describe("For a snapshot template: how the signed preimage is laid out."),
  dryRun: z
    .object({ status: z.string(), error: z.string().optional(), inputs: z.array(z.record(z.unknown())).optional() })
    .describe("Whether the nodes could produce this value now, per input (block, timing, decoded field names). Never the value."),
  next: z.string()
});

const signedOutput = z.object({
  template: z.string().nullable().optional(),
  params: z.record(z.unknown()).nullable().optional(),
  sourceId: z.string(),
  source: z.record(z.unknown()),
  facts: z.record(z.string()).nullable().optional(),
  round: z.record(z.unknown()).describe("The round tool's full output: the signed attestation, verifierArgs, payment, or a dryRun preview.")
});

const NO_VALUE = "Molpha Data gives no unsigned value: this is the source and a dry-run (would it succeed now), not the value.";

function nextFor(dependencies: ToolDependencies): string {
  if (dependencies.hosted) {
    return `${NO_VALUE} To get the signed value, pass \`source\` unchanged to execute_subscription_round (after begin_session/complete_session) or prepare_x402_round.`;
  }
  if (dependencies.readOnly) {
    return `${NO_VALUE} This server holds no signer; to get the signed value, run \`source\` on a server that has one.`;
  }
  return `${NO_VALUE} For the signed value, call execute_data_round with the same template and params (or pass \`source\` to execute_subscription_round). Each live round is paid.`;
}

async function derivedWithDryRun(req: DataRequest, dependencies: ToolDependencies): Promise<JsonToolResult> {
  const { config } = await (dependencies.getContext ?? getMolphaContext)();
  const d = await dryRun(config, req);
  return jsonResult(
    {
      template: d.template ?? null,
      params: d.params ?? null,
      sourceId: d.sourceId,
      source: d.source,
      facts: d.facts ?? null,
      mode: d.mode,
      chain: d.chain ?? null,
      ...(d.layout ? { layout: d.layout } : {}),
      dryRun: d.dryRun,
      next: nextFor(dependencies)
    },
    readOutput
  );
}

type RoundTool = { inputSchema: Record<string, z.ZodTypeAny>; handler: (args: Record<string, unknown>) => Promise<JsonToolResult> };

/** The round tool's own registration, captured, so a signed read runs exactly that tool's code. */
function roundTool(payment: "subscription" | "x402", dependencies: ToolDependencies): RoundTool {
  let captured: RoundTool | undefined;
  const capture: ToolServer = {
    registerTool: (_name: string, config: { inputSchema: Record<string, z.ZodTypeAny> }, handler: RoundTool["handler"]) => {
      captured = { inputSchema: config.inputSchema, handler };
    }
  };
  if (payment === "x402") registerExecuteX402RoundTool(capture, dependencies);
  else registerExecuteSubscriptionRoundTool(capture, dependencies);
  return captured!;
}

function handle<T>(fn: (args: T) => Promise<JsonToolResult>): (args: T) => Promise<JsonToolResult> {
  return async (args) => {
    try {
      return await fn(args);
    } catch (error) {
      return errorResult(error);
    }
  };
}

function paramSchema(p: DataTemplate["params"][number]): z.ZodTypeAny {
  const s = p.enum && p.enum.length > 0 ? z.enum(p.enum as [string, ...string[]]) : z.string().min(1);
  const doc = p.default ? `${p.doc} (default ${p.default})` : p.doc;
  return (p.required ? s : s.optional()).describe(doc);
}

function requestOf(args: { template?: string; params?: Record<string, string>; source?: Record<string, unknown> }): DataRequest {
  if ((args.template ? 1 : 0) + (args.source ? 1 : 0) !== 1) throw new Error("Send either template (with params) or source.");
  return args.template ? { template: args.template, params: args.params ?? {} } : { source: args.source! };
}

const requestInput = {
  template: z.string().optional().describe("Template id from list_data_templates, e.g. \"dex.pool.price\" (optionally @version)."),
  params: z.record(z.string()).optional().describe("The template's parameters, all strings, e.g. {chain: \"ethereum\", pool: \"0x…\"}."),
  source: z.record(z.unknown()).optional().describe("A raw source document instead of a template (see derive_source_id).")
};

export function registerDataTools(server: ToolServer, dependencies: ToolDependencies = {}): void {
  const catalogOutput = z.object({
    from: z.enum(["service", "snapshot"]).describe("service: the gateway's live catalog; snapshot: this release's copy, when the gateway did not answer."),
    templates: z.array(z.record(z.unknown())),
    note: z.string().optional()
  });
  server.registerTool(
    "list_data_templates",
    {
      title: "List Molpha Data templates",
      description:
        "List the on-chain data templates Molpha Data offers: token supply and balances, pool prices, TWAPs and reserves, LST rates, vault share prices, lending rates, totals and health factors, oracle cross-checks and more. Each has a tool of its own (named in `tool`) and parameters; read_data takes any of them by id, or a raw source. Reads the gateway's Molpha Data catalog; signs and spends nothing.",
      inputSchema: {
        chain: z.string().optional().describe("Only templates for this chain: alias (ethereum, base, solana, starknet) or CAIP-2 id."),
        class: z.string().optional().describe("Only templates whose class contains this text, e.g. \"lending\".")
      },
      outputSchema: catalogOutput,
      annotations: readOnlyAnnotations
    },
    handle(async (args: { chain?: string; class?: string }) => {
      const { config } = await (dependencies.getContext ?? getMolphaContext)();
      const withTool = (t: DataTemplate) => ({ ...t, tool: dataToolName(t.id) });
      try {
        const templates = await listTemplates(config, args);
        return jsonResult({ from: "service", templates: templates.map(withTool) }, catalogOutput);
      } catch (error) {
        if (args.chain) throw error;
        const cls = args.class?.toLowerCase();
        const templates = DATA_CATALOG.filter((t) => !cls || t.class.toLowerCase().includes(cls)).map(withTool);
        return jsonResult(
          { from: "snapshot", templates, note: `Molpha Data did not answer (${error instanceof Error ? error.message : String(error)}); this is this release's copy of the catalog.` },
          catalogOutput
        );
      }
    })
  );

  server.registerTool(
    "read_data",
    {
      title: "Derive and check a Molpha Data source",
      description:
        "Derive the source for a Molpha Data template (see list_data_templates) or take a raw source document, and dry-run it on the nodes: free and rate limited, it returns the exact source and sourceId and whether the nodes could produce the value now, per input. It never returns the value: Molpha Data values only come signed. Every source the gateway returns is re-hashed here and refused if it does not match its sourceId. For the value, call execute_data_round with the same input. Signs and spends nothing.",
      inputSchema: requestInput,
      outputSchema: readOutput,
      annotations: readOnlyAnnotations
    },
    handle(async (args: { template?: string; params?: Record<string, string>; source?: Record<string, unknown> }) =>
      derivedWithDryRun(requestOf(args), dependencies)
    )
  );

  for (const t of DATA_CATALOG) {
    const inputSchema: Record<string, z.ZodTypeAny> = {};
    for (const p of t.params) inputSchema[p.name] = paramSchema(p);
    const caveats = t.caveats?.length ? ` Caveats: ${t.caveats.join(" ")}` : "";
    server.registerTool(
      dataToolName(t.id),
      {
        title: t.title,
        description: `${t.summary} The signed value is ${t.returns}.${caveats} Template ${t.ref} (Molpha Data). Returns the derived source, its sourceId and a dry-run (whether the nodes could produce the value now), never the value itself; for the signed value call execute_data_round with template "${t.id}" and the same params. Signs and spends nothing.`,
        inputSchema,
        outputSchema: readOutput,
        annotations: readOnlyAnnotations
      },
      handle(async (args: Record<string, unknown>) => {
        const params: Record<string, string> = {};
        for (const p of t.params) {
          const v = args[p.name];
          if (typeof v === "string" && v !== "") params[p.name] = v;
        }
        return derivedWithDryRun({ template: t.ref, params }, dependencies);
      })
    );
  }

  // Signing needs a signer held by this server.
  if (dependencies.hosted || dependencies.readOnly) return;

  server.registerTool(
    "execute_data_round",
    {
      title: "Sign a Molpha Data template",
      description:
        "Run a Molpha Data template (or a raw source) as a threshold-signed round and return the signed attestation and verifier arguments. The gateway derives the source from the template and params; this server re-hashes it (a mismatch is refused before anything is signed) and runs it through execute_subscription_round (default) or execute_x402_round (payment: \"x402\"), with their dry-run lock, spend caps and treasury checks. Each live call spends a round of subscription quota or an x402 payment. `round` is that tool's output: pass it to submit_attestation or build_verifier_calldata unmodified.",
      inputSchema: {
        ...requestInput,
        payment: z.enum(["subscription", "x402"]).optional().describe("Pay from this signer's subscription (default) or per round with x402 USDC."),
        signaturesRequired: z.number().int().min(1).max(255).optional().describe(`The quorum (default ${DEFAULT_SIGNATURES}).`),
        chains: z.array(z.enum(["evm", "starknet", "solana"])).min(1).optional().describe("Build verifier arguments for these chains (default all three)."),
        autoSubmit: z.boolean().optional().describe("Also submit the attestation to Solana (needs \"solana\" in chains)."),
        maxAge: z.number().int().nonnegative().optional().describe("The verifier freshness window in seconds, as in execute_subscription_round. Not a template parameter: those go in `params`."),
        maxAgeMs: maxAgeMsSchema.describe(
          "payment \"x402\" only: accept a value the gateway signed up to this many milliseconds ago instead of a new round, as in execute_x402_round (the server verifies the kept round before paying). Omitted or 0: a new round. Not a template parameter."
        ),
        dryRun: z.boolean().optional().describe("Preview the round without signing or paying.")
      },
      outputSchema: signedOutput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }
    },
    handle(
      async (
        args: {
          template?: string;
          params?: Record<string, string>;
          source?: Record<string, unknown>;
          payment?: "subscription" | "x402";
          signaturesRequired?: number;
          chains?: Array<"evm" | "starknet" | "solana">;
          autoSubmit?: boolean;
          maxAge?: number;
          maxAgeMs?: number;
          dryRun?: boolean;
        }
      ) => {
        const payment = args.payment ?? "subscription";
        if (args.maxAgeMs && payment !== "x402") {
          throw new Error('maxAgeMs (signed-value reuse) is only supported with payment: "x402" for now. Omit it, or set payment: "x402".');
        }
        const req = requestOf(args);
        const { config } = await (dependencies.getContext ?? getMolphaContext)();
        const derived = await deriveSource(config, req);
        const tool = roundTool(payment, dependencies);
        const roundArgs = z.object(tool.inputSchema).parse({
          source: derived.source,
          sourceId: derived.sourceId,
          signaturesRequired: args.signaturesRequired ?? DEFAULT_SIGNATURES,
          chains: args.chains ?? ["evm", "starknet", "solana"],
          ...(args.autoSubmit !== undefined ? { autoSubmit: args.autoSubmit } : {}),
          ...(args.maxAge !== undefined ? { maxAge: args.maxAge } : {}),
          ...(args.maxAgeMs ? { maxAgeMs: args.maxAgeMs } : {}),
          ...(args.dryRun !== undefined ? { dryRun: args.dryRun } : {})
        });
        const result = await tool.handler(roundArgs);
        // A failed round is the round tool's own error, with whatever it already did (a paid round keeps its artifact).
        if (result.isError || !result.structuredContent) return result;
        return jsonResult(
          {
            template: derived.template ?? ("template" in req ? req.template : null),
            params: derived.params ?? null,
            sourceId: derived.sourceId,
            source: derived.source,
            facts: derived.facts ?? null,
            round: result.structuredContent
          },
          signedOutput
        );
      }
    )
  );
}
