import {
  buildCreateMarket,
  buildRedeem,
  buildTrade,
  DEFAULT_MIN_SIGNATURES,
  evaluateRule,
  HL_INTERVAL_MS,
  listMarkets,
  MARKET_INTERVALS,
  MAX_HORIZON_SECS,
  MIN_FALLBACK_DELAY_SECS,
  MIN_LEAD_SECS,
  MIN_SETTLE_SECS,
  MIN_SIGNATURES_FLOOR,
  nextCandleStart,
  PM_AMM_PROGRAM_ID,
  quoteTrade,
  readPosition,
  readResolution,
  RULE_LABEL,
  RULE_OPS,
  RULE_SYMBOL,
  TEMPLATES,
  templateMarketSpec,
  type MarketSummary
} from "@molpha/pm-markets";
import { web3 } from "@anchor-lang/core";
import { z } from "zod";
import { getMolphaContext, requireSigner, type RequestContext, type ToolDependencies } from "../clients.js";
import { resolveDryRun } from "../guardrails.js";
import {
  boundSource,
  buildResolveFor,
  checkAmountCap,
  checkCreateCap,
  checkRound,
  createsToday,
  fromAtomic,
  loadMarket,
  marketsFor,
  mintDecimals,
  notResolvable,
  previewSource,
  pubkey,
  requirePinned,
  requireResolvable,
  resolveQuorum,
  sendAndConfirm,
  signUnsigned,
  simulateWire,
  toAtomic,
  toGatewayAttestation,
  type LoadedMarket,
  type MarketsConfig
} from "../markets.js";
import { toolHandler } from "../mcp.js";
import { executeX402Round, previewX402Round } from "../x402.js";
import { x402PaymentReceipt } from "./outputs.js";
import { type ToolServer } from "./types.js";

// ---- Shared schemas -----------------------------------------------------------------------------

const marketStatus = z.enum(["trading", "settling", "resolvable", "resolved"]);

export const marketSummarySchema = () =>
  z.object({
    market: z.string().describe("pm-AMM market address: what every market tool takes."),
    marketId: z.string(),
    name: z.string(),
    binding: z.string().describe("The resolver's binding account for this market."),
    creator: z.string(),
    status: marketStatus.describe(
      "trading: open. settling: closed, waiting for observe_after. resolvable: a round signed now may settle it. resolved: settled."
    ),
    resolved: z.boolean(),
    winningSide: z.enum(["yes", "no"]).nullable(),
    yesPrice: z.number().describe("Mid YES price 0..1 at the last accrual; the implied probability."),
    endTs: z.number().int().describe("Trading closes, unix seconds."),
    observeAfter: z.number().int().describe("A resolving round must be signed at or after this, unix seconds."),
    fallbackAfter: z.number().int().describe("From this time the fallback resolver may settle either side, unix seconds."),
    fallbackResolver: z.string().nullable(),
    collateralMint: z.string(),
    yesMint: z.string(),
    noMint: z.string(),
    rule: z.string().describe("The settlement rule, e.g. `value > 67.16` (the candle close): YES when it holds."),
    ruleOp: z.enum(["gt", "gte", "lt", "lte", "eq"]),
    threshold: z.string(),
    minSignatures: z.number().int(),
    sourceId: z.string(),
    template: z.string().nullable().describe("The template the bound source re-derives from, or null."),
    templateParams: z.record(z.unknown()).nullable(),
    pinned: z
      .boolean()
      .describe("True when the source is a template's, byte for byte, and trading closes by the time its data point is fixed. The write tools refuse a market that is not."),
    issues: z.array(z.string()).describe("Why pinned is false.")
  });

const transactionSummary = () =>
  z.object({
    version: z.union([z.literal("legacy"), z.literal(0), z.literal(1)]),
    size: z.number().int(),
    signers: z.array(z.string())
  });

const simulationSchema = () =>
  z.object({
    ok: z.boolean(),
    error: z.unknown().optional(),
    unitsConsumed: z.number().int().optional(),
    logs: z.array(z.string()).describe("The last program log lines.")
  });

const marketInput = z.string().describe("pm-AMM market address (list_markets `market`).");
const dryRunInput = z
  .boolean()
  .optional()
  .describe("true: build and simulate, sign nothing. Defaults to live unless the server is locked to dry-run (MOLPHA_DRY_RUN).");

async function contextOf(dependencies: ToolDependencies): Promise<RequestContext> {
  return (dependencies.getContext ?? getMolphaContext)();
}

const txSummary = (tx: { version: "legacy" | 0 | 1; size: number; signers: string[] }) => ({
  version: tx.version,
  size: tx.size,
  signers: tx.signers
});

async function simulate(context: RequestContext, wire: Uint8Array) {
  const sim = await simulateWire(context.connection, wire);
  return {
    ok: sim.err === null,
    ...(sim.err !== null ? { error: sim.err } : {}),
    ...(sim.unitsConsumed !== undefined ? { unitsConsumed: sim.unitsConsumed } : {}),
    logs: sim.logs.slice(-12)
  };
}

const iso = (secs: number) => new Date(secs * 1000).toISOString();

/** An amount of a collateral with `decimals` in 6-decimal USDC units, as the caps are. */
const asUsdcAtomic = (atomic: bigint, decimals: number) =>
  decimals >= 6 ? atomic / 10n ** BigInt(decimals - 6) : atomic * 10n ** BigInt(6 - decimals);

// ---- Read tools ---------------------------------------------------------------------------------

const templatesOutput = z.object({
  templates: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      description: z.string(),
      value: z.object({ type: z.string(), decimals: z.number().int() }),
      params: z.array(z.object({ name: z.string(), description: z.string() }))
    })
  ),
  rules: z.object({
    intervals: z.array(z.string()),
    ops: z.array(z.object({ op: z.string(), meaning: z.string() })),
    minLeadSecs: z.number().int(),
    maxHorizonSecs: z.number().int(),
    minSignatures: z.object({ floor: z.number().int(), default: z.number().int(), max: z.number().int() }),
    initialYesPct: z.object({ min: z.number(), max: z.number(), default: z.number() }),
    settleDelaySecs: z.number().int().describe("observe_after = close + this."),
    fallbackDelaySecs: z.number().int().describe("fallback_after = observe_after + this.")
  }),
  deployment: z.object({ resolverProgram: z.string(), pmAmmProgram: z.string(), collateralMint: z.string() }),
  caps: z.object({
    maxTradeUsdc: z.string(),
    maxLiquidityUsdc: z.string(),
    maxCreatesPerDay: z.number().int(),
    createsToday: z.number().int()
  })
});

function registerListMarketTemplates(server: ToolServer, dependencies: ToolDependencies): void {
  server.registerTool(
    "list_market_templates",
    {
      title: "List prediction-market templates",
      description:
        "The templates create_market builds markets from, the limits a new market must meet, and this server's market caps. Each template's source names the exact data point (e.g. one Hyperliquid candle by its start time), so the outcome cannot depend on when the market is resolved. No network calls besides the cluster check.",
      inputSchema: {},
      outputSchema: templatesOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    },
    toolHandler(templatesOutput, async () => {
      const markets = await marketsFor(await contextOf(dependencies));
      return {
        templates: TEMPLATES.map((t) => ({ ...t, value: { ...t.value }, params: t.params.map((p) => ({ ...p })) })),
        rules: {
          intervals: [...MARKET_INTERVALS],
          ops: RULE_OPS.map((op) => ({ op, meaning: RULE_LABEL[op] })),
          minLeadSecs: MIN_LEAD_SECS,
          maxHorizonSecs: MAX_HORIZON_SECS,
          minSignatures: { floor: MIN_SIGNATURES_FLOOR, default: DEFAULT_MIN_SIGNATURES, max: 64 },
          initialYesPct: { min: 1, max: 99, default: 50 },
          settleDelaySecs: MIN_SETTLE_SECS,
          fallbackDelaySecs: MIN_FALLBACK_DELAY_SECS
        },
        deployment: deployment(markets),
        caps: caps(markets)
      };
    })
  );
}

const deployment = (markets: MarketsConfig) => ({
  resolverProgram: markets.resolverProgram.toBase58(),
  pmAmmProgram: PM_AMM_PROGRAM_ID.toBase58(),
  collateralMint: markets.collateralMint.toBase58()
});

const caps = (markets: MarketsConfig) => ({
  maxTradeUsdc: fromAtomic(markets.maxTradeAtomic, 6),
  maxLiquidityUsdc: fromAtomic(markets.maxLiquidityAtomic, 6),
  maxCreatesPerDay: markets.maxCreatesPerDay,
  createsToday: createsToday()
});

const listOutput = z.object({
  resolverProgram: z.string(),
  count: z.number().int(),
  markets: z.array(marketSummarySchema())
});

function registerListMarkets(server: ToolServer, dependencies: ToolDependencies): void {
  server.registerTool(
    "list_markets",
    {
      title: "List prediction markets",
      description:
        "Live pm-AMM markets bound to the Molpha resolver, newest close first: status, YES price, rule, close and resolvable-from times, and whether each is pinned (its source is a template's, so the outcome is fixed by a data point in time). Read only.",
      inputSchema: {
        status: marketStatus.optional().describe("Only markets in this status."),
        pinnedOnly: z.boolean().optional().describe("Only pinned markets (the ones the write tools accept). Default false."),
        limit: z.number().int().min(1).max(200).optional().describe("Default 50.")
      },
      outputSchema: listOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }
    },
    toolHandler(listOutput, async (args: { status?: MarketSummary["status"]; pinnedOnly?: boolean; limit?: number }) => {
      const context = await contextOf(dependencies);
      const markets = await marketsFor(context);
      const all = await listMarkets(context.connection, markets.resolverProgram);
      const picked = all.filter((m) => (!args.status || m.status === args.status) && (!args.pinnedOnly || m.pinned));
      return { resolverProgram: markets.resolverProgram.toBase58(), count: picked.length, markets: picked.slice(0, args.limit ?? 50) };
    })
  );
}

const positionSchema = () =>
  z.object({
    owner: z.string(),
    collateral: z.string().describe("Collateral (USDC) balance, decimal."),
    yes: z.string().describe("YES shares, decimal."),
    no: z.string().describe("NO shares, decimal.")
  });

const resolutionSchema = () =>
  z.object({
    kind: z.enum(["molpha", "fallback"]),
    signature: z.string(),
    blockTime: z.number().int().nullable(),
    side: z.enum(["yes", "no"]),
    sourceId: z.string().optional(),
    value: z.string().optional().describe("Hex of the signed 32-byte value."),
    timestampMs: z.string().optional(),
    registryVersion: z.number().int().optional(),
    signaturesRequired: z.number().int().optional(),
    cranker: z.string().optional(),
    resolver: z.string().optional()
  });

const describeOutput = z.object({
  market: marketSummarySchema(),
  closesAt: z.string(),
  resolvableFrom: z.string(),
  resolvableNow: z.boolean(),
  notResolvableReason: z.string().optional(),
  source: z.record(z.unknown()).describe("The bound source document; its hash is the market's sourceId. A resolving round runs on exactly this."),
  signaturesRequiredToResolve: z
    .number()
    .int()
    .describe("The quorum a resolving round must be bought at: the market's minSignatures, at least the protocol's x402 minimum."),
  position: positionSchema().optional(),
  resolution: resolutionSchema().nullable().optional()
});

async function displayPosition(context: RequestContext, owner: web3.PublicKey, m: LoadedMarket) {
  const p = await readPosition(context.connection, owner, m.account);
  const decimals = await mintDecimals(context.connection, m.account.collateralMint);
  const shares = await mintDecimals(context.connection, m.account.yesMint);
  return {
    owner: p.owner,
    collateral: fromAtomic(BigInt(p.collateral), decimals),
    yes: fromAtomic(BigInt(p.yes), shares),
    no: fromAtomic(BigInt(p.no), shares)
  };
}

function registerDescribeMarket(server: ToolServer, dependencies: ToolDependencies): void {
  server.registerTool(
    "describe_market",
    {
      title: "Describe a prediction market",
      description:
        "One market: its rule, the bound source document, whether it is pinned, YES price, close and resolvable-from times, the settling event once resolved, and a wallet's position (`owner`, or this server's signer). Read only.",
      inputSchema: {
        market: marketInput,
        owner: z.string().optional().describe("Wallet whose position to include. Default: this server's signer, when it has one.")
      },
      outputSchema: describeOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }
    },
    toolHandler(describeOutput, async (args: { market: string; owner?: string }) => {
      const context = await contextOf(dependencies);
      const markets = await marketsFor(context);
      const m = await loadMarket(context, markets, args.market);
      const owner = args.owner ? pubkey(args.owner, "owner") : context.signer ? new web3.PublicKey(context.signer.publicKey) : undefined;
      const why = notResolvable(m);
      return {
        market: m.summary,
        closesAt: iso(m.summary.endTs),
        resolvableFrom: iso(m.summary.observeAfter),
        resolvableNow: why === null,
        ...(why ? { notResolvableReason: why } : {}),
        source: boundSource(m),
        signaturesRequiredToResolve: await resolveQuorum(context, m),
        ...(owner ? { position: await displayPosition(context, owner, m) } : {}),
        ...(m.summary.resolved ? { resolution: await readResolution(context.connection, m.binding.address) } : {})
      };
    })
  );
}

const tradeInputs = {
  market: marketInput,
  side: z.enum(["yes", "no"]),
  mode: z.enum(["buy", "sell"]).describe("buy: spend collateral for shares. sell: spend shares for collateral."),
  amount: z.string().describe('What is spent, decimal: USDC on a buy, shares on a sell. E.g. "5".')
};

const quoteOutput = z.object({
  market: z.string(),
  side: z.enum(["yes", "no"]),
  mode: z.enum(["buy", "sell"]),
  amountIn: z.string(),
  expectedOut: z.string().describe("Shares on a buy, USDC on a sell, decimal, after the swap fee."),
  method: z.enum(["simulation", "estimate"]).describe("simulation: this wallet's swap was simulated. estimate: pm-AMM's client-side math."),
  feeBps: z.number().int(),
  yesPrice: z.number(),
  pinned: z.boolean()
});

interface TradeArgs {
  market: string;
  side: "yes" | "no";
  mode: "buy" | "sell";
  amount: string;
}

async function quote(context: RequestContext, m: LoadedMarket, args: TradeArgs, owner: web3.PublicKey) {
  const decimals = await mintDecimals(context.connection, args.mode === "buy" ? m.account.collateralMint : m.account.yesMint);
  const outDecimals = await mintDecimals(context.connection, args.mode === "buy" ? m.account.yesMint : m.account.collateralMint);
  const amountIn = toAtomic(args.amount, decimals, "amount");
  if (amountIn === 0n) throw Object.assign(new Error("amount must be more than 0"), { code: "invalid_input" });
  const q = await quoteTrade(context.connection, m.account, { owner, market: m.binding.market, side: args.side, mode: args.mode, amountIn });
  return { amountIn, decimals, outDecimals, q };
}

function registerQuoteMarketTrade(server: ToolServer, dependencies: ToolDependencies): void {
  server.registerTool(
    "quote_market_trade",
    {
      title: "Quote a prediction-market trade",
      description:
        "Expected output and fee for buying or selling YES/NO shares of one market. With a wallet (`owner`, or this server's signer) the swap is simulated; otherwise pm-AMM's estimate is used. Read only; signs nothing.",
      inputSchema: { ...tradeInputs, owner: z.string().optional().describe("Wallet to simulate as. Default: this server's signer.") },
      outputSchema: quoteOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }
    },
    toolHandler(quoteOutput, async (args: TradeArgs & { owner?: string }) => {
      const context = await contextOf(dependencies);
      const markets = await marketsFor(context);
      const m = await loadMarket(context, markets, args.market);
      const owner = args.owner
        ? pubkey(args.owner, "owner")
        : context.signer
          ? new web3.PublicKey(context.signer.publicKey)
          : web3.PublicKey.default;
      const { amountIn, decimals, outDecimals, q } = await quote(context, m, args, owner);
      return {
        market: m.summary.market,
        side: args.side,
        mode: args.mode,
        amountIn: fromAtomic(amountIn, decimals),
        expectedOut: fromAtomic(q.expectedOut, outDecimals),
        method: q.method,
        feeBps: q.feeBps,
        yesPrice: m.summary.yesPrice,
        pinned: m.summary.pinned
      };
    })
  );
}

// ---- Write tools (a signer held by this server) --------------------------------------------------

export const createInputs = {
  coin: z.string().describe("Hyperliquid perp name, e.g. SOL, BTC, ETH."),
  interval: z.enum(MARKET_INTERVALS).describe("Candle length. The market settles on this candle's close."),
  closesAt: z
    .union([z.number().int(), z.string()])
    .optional()
    .describe(
      "When the candle closes (and trading stops): unix seconds or an ISO 8601 time, on the interval grid (e.g. 15:00Z for 1h). Omit for the next candle that closes at least 10 minutes from now."
    ),
  op: z.enum(RULE_OPS).describe("gt: close above threshold. gte, lt, lte, eq likewise. YES when the rule holds."),
  threshold: z.string().describe('Price threshold in USD, at most 4 decimals, e.g. "67.16".'),
  minSignatures: z.number().int().min(MIN_SIGNATURES_FLOOR).max(64).optional().describe(`Node signatures a resolving round needs. Default ${DEFAULT_MIN_SIGNATURES}.`),
  initialYesPct: z.number().min(1).max(99).optional().describe("Starting YES price in percent. Default 50."),
  name: z.string().optional().describe("Market name, 64 bytes at most. Default e.g. `SOL 1h close above 67.16?`."),
  fallbackResolver: z
    .string()
    .optional()
    .describe("Wallet that may settle either side if no round resolves the market within a day of observe_after. Default: the creating wallet.")
};

export interface CreateArgs {
  coin: string;
  interval: (typeof MARKET_INTERVALS)[number];
  closesAt?: number | string;
  op: (typeof RULE_OPS)[number];
  threshold: string;
  minSignatures?: number;
  initialYesPct?: number;
  name?: string;
  fallbackResolver?: string;
}

/** The candle's close, unix seconds, from `closesAt` (unix s or ISO); undefined for the next candle. */
export function parseClosesAt(value: number | string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "number") return value;
  if (/^\d+$/.test(value.trim())) return Number(value.trim());
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) throw Object.assign(new Error("closesAt: unix seconds or an ISO 8601 time"), { code: "invalid_input" });
  return ms / 1000;
}

/** A market spec from template parameters only: nothing else can reach the bound source. */
export function specFor(args: CreateArgs, creator: web3.PublicKey, markets: MarketsConfig, nowSecs = Math.floor(Date.now() / 1000)) {
  const closesAt = parseClosesAt(args.closesAt);
  let candleStartMs: number | undefined;
  if (closesAt === undefined) {
    // The next candle that closes at least MIN_LEAD_SECS from now.
    candleStartMs = nextCandleStart(args.interval, nowSecs * 1000);
    while ((candleStartMs + HL_INTERVAL_MS[args.interval]) / 1000 < nowSecs + MIN_LEAD_SECS) candleStartMs += HL_INTERVAL_MS[args.interval];
  }
  try {
    return templateMarketSpec(
      {
        coin: args.coin,
        interval: args.interval,
        ...(closesAt !== undefined ? { closesAt } : { candleStartMs: candleStartMs! }),
        op: args.op,
        threshold: args.threshold,
        ...(args.minSignatures !== undefined ? { minSignatures: args.minSignatures } : {}),
        ...(args.initialYesPct !== undefined ? { initialPriceBps: Math.round(args.initialYesPct * 100) } : {}),
        ...(args.name !== undefined ? { name: args.name } : {}),
        fallbackResolver: args.fallbackResolver ? pubkey(args.fallbackResolver, "fallbackResolver") : creator,
        collateralMint: markets.collateralMint
      },
      nowSecs
    );
  } catch (error) {
    if (error instanceof Error && !("code" in error)) Object.assign(error, { code: "invalid_input" });
    throw error;
  }
}

const createOutput = z.object({
  dryRun: z.boolean(),
  market: z.string(),
  marketId: z.string(),
  binding: z.string(),
  sourceId: z.string(),
  name: z.string(),
  rule: z.string(),
  template: z.string(),
  templateParams: z.record(z.unknown()),
  closesAt: z.string(),
  resolvableFrom: z.string(),
  fallbackAfter: z.string(),
  fallbackResolver: z.string(),
  creator: z.string(),
  liquidityUsdc: z.string(),
  transaction: transactionSummary(),
  simulation: simulationSchema().optional(),
  signature: z.string().optional().describe("Live only: the create transaction."),
  createsToday: z.number().int(),
  note: z.string().optional()
});

function registerCreateMarket(server: ToolServer, dependencies: ToolDependencies): void {
  server.registerTool(
    "create_market",
    {
      title: "Create a prediction market from a template",
      description:
        "Create a YES/NO pm-AMM market settled by Molpha, from template parameters only: a Hyperliquid perp (`coin`), a candle (`interval`, `closesAt`) and a rule (`op`, `threshold`). The template builds the source with the candle's start time inside it, so the market settles on that one candle's close and cannot be left unpinned. Trading stops when the candle closes; anyone (resolve_market) can settle it from a minute later with a paid Molpha round. One v1 transaction, signed by this server's signer, binds the source, creates the market and optionally seeds liquidity (`liquidityUsdc`). It costs about 0.1 SOL of rent budget, mostly returned, plus the liquidity. The fallback resolver (default: the creating wallet) may settle either side if no one resolves it within a day of the close. Capped by MOLPHA_MARKET_MAX_LIQUIDITY_USDC and MOLPHA_MARKET_MAX_CREATES_PER_DAY. `dryRun: true` builds and simulates without signing.",
      inputSchema: {
        ...createInputs,
        liquidityUsdc: z.string().optional().describe('Collateral to deposit as liquidity in the same transaction, e.g. "50". Default none.'),
        dryRun: dryRunInput
      },
      outputSchema: createOutput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }
    },
    toolHandler(createOutput, async (args: CreateArgs & { liquidityUsdc?: string; dryRun?: boolean }) => {
      const context = await contextOf(dependencies);
      requireSigner(context);
      const isDryRun = resolveDryRun(args.dryRun, context.config.guardrails);
      const markets = await marketsFor(context);
      const creator = new web3.PublicKey(context.signer.publicKey);
      const spec = specFor(args, creator, markets);
      const decimals = await mintDecimals(context.connection, markets.collateralMint);
      const liquidity = args.liquidityUsdc ? toAtomic(args.liquidityUsdc, decimals, "liquidityUsdc") : 0n;
      checkAmountCap(asUsdcAtomic(liquidity, decimals), markets.maxLiquidityAtomic, "liquidity", "MOLPHA_MARKET_MAX_LIQUIDITY_USDC");
      checkCreateCap(markets, false);

      const { blockhash, lastValidBlockHeight } = await context.connection.getLatestBlockhash("confirmed");
      const tx = await buildCreateMarket(
        context.connection,
        markets.resolverProgram,
        creator,
        spec,
        { blockhash, lastValidBlockHeight: BigInt(lastValidBlockHeight) },
        liquidity
      );
      const base = {
        market: tx.market,
        marketId: tx.marketId,
        binding: tx.binding,
        sourceId: tx.sourceId,
        name: tx.name,
        rule: `value ${RULE_SYMBOL[args.op]} ${args.threshold.trim()}`,
        template: "hl.candle.close@1",
        templateParams: { coin: args.coin, interval: args.interval, candleStartMs: tx.endTs * 1000 - HL_INTERVAL_MS[args.interval] },
        closesAt: iso(tx.endTs),
        resolvableFrom: iso(tx.observeAfter),
        fallbackAfter: iso(tx.fallbackAfter),
        fallbackResolver: tx.fallbackResolver,
        creator: creator.toBase58(),
        liquidityUsdc: fromAtomic(liquidity, decimals),
        transaction: txSummary(tx)
      };

      if (isDryRun) {
        return {
          dryRun: true,
          ...base,
          simulation: await simulate(context, tx.unsignedWire),
          createsToday: createsToday(),
          note: "Nothing was signed. A live call signs this transaction with the server's signer and sends it."
        };
      }

      checkCreateCap(markets, true);
      const wire = await signUnsigned(context.signer, tx);
      const signature = await sendAndConfirm(context, wire, "create_market");
      return { dryRun: false, ...base, signature, createsToday: createsToday() };
    })
  );
}

const tradeOutput = z.object({
  dryRun: z.boolean(),
  market: z.string(),
  side: z.enum(["yes", "no"]),
  mode: z.enum(["buy", "sell"]),
  amountIn: z.string(),
  expectedOut: z.string(),
  minOutput: z.string().describe("The swap fails below this."),
  quoteMethod: z.enum(["simulation", "estimate"]),
  yesPriceBefore: z.number(),
  transaction: transactionSummary(),
  simulation: simulationSchema().optional(),
  signature: z.string().optional(),
  position: positionSchema().optional().describe("Live only: the wallet's balances after the trade.")
});

function registerTradeMarket(server: ToolServer, dependencies: ToolDependencies): void {
  server.registerTool(
    "trade_market",
    {
      title: "Trade a prediction market",
      description:
        "Buy or sell YES/NO shares of a pinned market with this server's signer: quotes the swap, sets the minimum output from `maxSlippageBps` (default 100 = 1%), and sends one transaction that also opens any token accounts the trade needs. Refuses a market whose source is not pinned to a data point (unpinned_market), a closed market, and a trade above MOLPHA_MARKET_MAX_TRADE_USDC. `dryRun: true` builds and simulates without signing.",
      inputSchema: {
        ...tradeInputs,
        maxSlippageBps: z.number().int().min(0).max(5000).optional().describe("Allowed shortfall from the quote, basis points. Default 100."),
        dryRun: dryRunInput
      },
      outputSchema: tradeOutput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }
    },
    toolHandler(tradeOutput, async (args: TradeArgs & { maxSlippageBps?: number; dryRun?: boolean }) => {
      const context = await contextOf(dependencies);
      requireSigner(context);
      const isDryRun = resolveDryRun(args.dryRun, context.config.guardrails);
      const markets = await marketsFor(context);
      const m = await loadMarket(context, markets, args.market);
      requirePinned(m);
      const owner = new web3.PublicKey(context.signer.publicKey);
      const { amountIn, decimals, outDecimals, q } = await quote(context, m, args, owner);
      const collateralSide = args.mode === "buy" ? amountIn : q.expectedOut;
      const collateralDecimals = args.mode === "buy" ? decimals : outDecimals;
      checkAmountCap(asUsdcAtomic(collateralSide, collateralDecimals), markets.maxTradeAtomic, "trade", "MOLPHA_MARKET_MAX_TRADE_USDC");
      const minOutput = (q.expectedOut * BigInt(10_000 - (args.maxSlippageBps ?? 100))) / 10_000n;
      const tx = await buildTrade(context.connection, m.account, { owner, market: m.binding.market, side: args.side, mode: args.mode, amountIn, minOutput });
      const base = {
        market: m.summary.market,
        side: args.side,
        mode: args.mode,
        amountIn: fromAtomic(amountIn, decimals),
        expectedOut: fromAtomic(q.expectedOut, outDecimals),
        minOutput: fromAtomic(minOutput, outDecimals),
        quoteMethod: q.method,
        yesPriceBefore: m.summary.yesPrice,
        transaction: txSummary(tx)
      };
      if (isDryRun) return { dryRun: true, ...base, simulation: await simulate(context, tx.unsignedWire) };
      const signature = await sendAndConfirm(context, await signUnsigned(context.signer, tx), "trade_market");
      return { dryRun: false, ...base, signature, position: await displayPosition(context, owner, m) };
    })
  );
}

const resolveOutput = z.object({
  dryRun: z.boolean(),
  market: z.string(),
  rule: z.string(),
  preview: z.object({ display: z.string(), encoded: z.string() }).describe("The gateway's free, unsigned read of the source now."),
  expectedSide: z.enum(["yes", "no"]).optional().describe("Dry run: the side the previewed value gives."),
  signaturesRequired: z.number().int(),
  roundQuote: z.record(z.unknown()).optional().describe("Dry run: the verified x402 quote for the round; nothing paid."),
  side: z.enum(["yes", "no"]).optional().describe("Live: the side the signed round settled."),
  value: z.string().optional().describe("Live: the signed value, hex."),
  roundTimestampMs: z.string().optional(),
  signature: z.string().optional().describe("Live: the resolve transaction."),
  paymentReceipt: x402PaymentReceipt().optional(),
  attestation: z.record(z.unknown()).optional().describe("Live: the signed round the market settled on.")
});

function registerResolveMarket(server: ToolServer, dependencies: ToolDependencies): void {
  server.registerTool(
    "resolve_market",
    {
      title: "Resolve a prediction market with a Molpha round",
      description:
        "Settle a pinned market whose candle has closed: previews the source through the gateway for free, pays for one Molpha round over x402 (quorum: the market's minSignatures, at least the protocol minimum; capped by MOLPHA_X402_MAX_PRICE_USDC), checks the signed round against the market's binding as the program will, and sends `resolve` signed by this server's signer. The program verifies the threshold signature and decides the side itself; anyone may resolve, and the cranker gains nothing either way. Refuses an unpinned market, one already resolved, and one before its resolvable-from time. `dryRun: true` previews and quotes without paying.",
      inputSchema: { market: marketInput, dryRun: dryRunInput },
      outputSchema: resolveOutput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }
    },
    toolHandler(resolveOutput, async (args: { market: string; dryRun?: boolean }) => {
      const context = await contextOf(dependencies);
      requireSigner(context);
      const isDryRun = resolveDryRun(args.dryRun, context.config.guardrails);
      const markets = await marketsFor(context);
      const m = await loadMarket(context, markets, args.market);
      requirePinned(m);
      requireResolvable(m);
      const gateway = context.config.gatewayEndpoints[0];
      if (!gateway) throw new Error("no gateway endpoint is configured");
      const preview = await previewSource(gateway, m);
      if (!preview.ok) {
        throw Object.assign(new Error(`Not paying for a round: ${preview.reason}.`), { code: "market_not_resolvable" });
      }
      const signaturesRequired = await resolveQuorum(context, m);
      const round = { source: boundSource(m), signaturesRequired };
      const base = { market: m.summary.market, rule: m.summary.rule, preview: { display: preview.display, encoded: preview.encoded }, signaturesRequired };

      if (isDryRun) {
        const value = Uint8Array.from(Buffer.from(preview.encoded.slice(2), "hex"));
        const expectedSide = evaluateRule(m.binding.valueKind, m.binding.ruleOp, value, m.binding.ruleThreshold) ? "yes" : "no";
        return {
          dryRun: true,
          ...base,
          expectedSide,
          roundQuote: await previewX402Round(context, round)
        };
      }

      const { result, payment } = await executeX402Round(context, round);
      const attestation = toGatewayAttestation(result);
      const side = checkRound(m, attestation);
      const cranker = new web3.PublicKey(context.signer.publicKey);
      const tx = await buildResolveFor(context, markets, cranker, m, attestation);
      const signature = await sendAndConfirm(context, await signUnsigned(context.signer, tx), "resolve_market");
      return {
        dryRun: false,
        ...base,
        side,
        value: attestation.payload.value,
        roundTimestampMs: String(attestation.payload.timestamp),
        signature,
        paymentReceipt: payment,
        attestation: attestation as unknown as Record<string, unknown>
      };
    })
  );
}

const redeemOutput = z.object({
  dryRun: z.boolean(),
  market: z.string(),
  action: z.enum(["claim_winnings", "redeem_pairs"]),
  amount: z.string().describe("Shares redeemed: winning shares, or YES+NO pairs, decimal."),
  transaction: transactionSummary(),
  simulation: simulationSchema().optional(),
  signature: z.string().optional(),
  position: positionSchema().optional()
});

function registerRedeemMarket(server: ToolServer, dependencies: ToolDependencies): void {
  server.registerTool(
    "redeem_market",
    {
      title: "Redeem prediction-market shares",
      description:
        "Turn this server's signer's shares of a pinned market back into collateral: after resolution, claim the winning side 1:1; before it, burn matched YES+NO pairs. Refuses when there is nothing to redeem (nothing_to_redeem) or the market is unpinned. `dryRun: true` builds and simulates without signing.",
      inputSchema: { market: marketInput, dryRun: dryRunInput },
      outputSchema: redeemOutput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }
    },
    toolHandler(redeemOutput, async (args: { market: string; dryRun?: boolean }) => {
      const context = await contextOf(dependencies);
      requireSigner(context);
      const isDryRun = resolveDryRun(args.dryRun, context.config.guardrails);
      const markets = await marketsFor(context);
      const m = await loadMarket(context, markets, args.market);
      requirePinned(m);
      const owner = new web3.PublicKey(context.signer.publicKey);
      const p = await readPosition(context.connection, owner, m.account);
      const tx = await buildRedeem(context.connection, m.account, owner, m.binding.market, { yes: BigInt(p.yes), no: BigInt(p.no) });
      const shares = await mintDecimals(context.connection, m.account.yesMint);
      const base = { market: m.summary.market, action: tx.action, amount: fromAtomic(tx.amount, shares), transaction: txSummary(tx) };
      if (isDryRun) return { dryRun: true, ...base, simulation: await simulate(context, tx.unsignedWire) };
      const signature = await sendAndConfirm(context, await signUnsigned(context.signer, tx), "redeem_market");
      return { dryRun: false, ...base, signature, position: await displayPosition(context, owner, m) };
    })
  );
}

/** Reads, on every server: no wallet needed. */
export function registerMarketReadTools(server: ToolServer, dependencies: ToolDependencies = {}): void {
  registerListMarketTemplates(server, dependencies);
  registerListMarkets(server, dependencies);
  registerDescribeMarket(server, dependencies);
  registerQuoteMarketTrade(server, dependencies);
}

/** The stdio server's one-call writes, signed by its own signer. */
export function registerMarketWriteTools(server: ToolServer, dependencies: ToolDependencies = {}): void {
  registerCreateMarket(server, dependencies);
  registerTradeMarket(server, dependencies);
  registerResolveMarket(server, dependencies);
  registerRedeemMarket(server, dependencies);
}
