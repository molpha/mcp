/**
 * Prediction markets on the hosted server, which holds no wallet: each write is prepared here for the
 * caller's wallet, signed there, and sent back through send_market_transaction, which sends only a
 * transaction this server prepared (same message bytes, valid signatures from the named signers).
 */
import { sha256 } from "@noble/hashes/sha256";
import {
  allSignaturesValid,
  buildCreateMarket,
  buildRedeem,
  buildTrade,
  decodeWire,
  fromBase64,
  HL_INTERVAL_MS,
  quoteTrade,
  readPosition,
  RULE_SYMBOL,
  toBase64,
  type UnsignedTransaction
} from "@molpha/pm-markets";
import { z } from "zod";
import { openChallenge, requireChallengeKeys, sealChallenge } from "../../challenge.js";
import { getMolphaContext, type RequestContext, type ToolDependencies } from "../../clients.js";
import {
  buildResolveFor,
  checkRound,
  fromAtomic,
  loadMarket,
  marketsFor,
  mintDecimals,
  pubkey,
  requirePinned,
  requireResolvable,
  sendAndConfirm,
  toAtomic,
  toGatewayAttestation
} from "../../markets.js";
import { toolHandler } from "../../mcp.js";
import { prepareSignedResult } from "../../submit.js";
import { createInputs, specFor, type CreateArgs } from "../markets.js";
import { walletAddressSchema } from "../schemas.js";
import { signedResultSchema } from "../submit_attestation.js";
import { type ToolServer } from "../types.js";

export const MARKET_TX_CHALLENGE = "market_tx";
/** A blockhash is good for about a minute; a challenge that outlived it would be useless. */
const CHALLENGE_SECONDS = 90;

type MarketAction = "create_market" | "trade_market" | "resolve_market" | "redeem_market";

/** What send_market_transaction needs, sealed into the challenge instead of kept here. */
interface PreparedMarketTx {
  action: MarketAction;
  messageSha256: string;
  signers: string[];
  lastValidBlockHeight: number;
  summary: Record<string, unknown>;
}

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

const preparedOutput = () =>
  z.object({
    action: z.enum(["create_market", "trade_market", "resolve_market", "redeem_market"]),
    unsignedTransaction: z
      .string()
      .describe("Base64 wire transaction with empty signature slots. Sign it with the wallet, then call send_market_transaction, or broadcast it yourself."),
    messageBytes: z
      .string()
      .describe("Base64 of the message the wallet signs (ed25519). For wallets that sign raw bytes: put the 64-byte signature in the first slot."),
    version: z.union([z.literal("legacy"), z.literal(0), z.literal(1)]).describe("1 for create: wallets must support v1 messages (or sign messageBytes)."),
    challenge: z.string().describe("Opaque; pass it to send_market_transaction unchanged."),
    expiresAt: z.number().int(),
    lastValidBlockHeight: z.number().int(),
    summary: z.record(z.unknown()),
    next: z.string()
  });

async function contextOf(dependencies: ToolDependencies): Promise<RequestContext> {
  return (dependencies.getContext ?? getMolphaContext)();
}

async function prepared(
  dependencies: ToolDependencies,
  action: MarketAction,
  tx: UnsignedTransaction,
  lastValidBlockHeight: number,
  summary: Record<string, unknown>
) {
  const keys = requireChallengeKeys(dependencies.hosted?.challengeKeys);
  const expiresAt = Math.floor(Date.now() / 1000) + CHALLENGE_SECONDS;
  const sealed: PreparedMarketTx = { action, messageSha256: hex(sha256(tx.messageBytes)), signers: tx.signers, lastValidBlockHeight, summary };
  return {
    action,
    unsignedTransaction: toBase64(tx.unsignedWire),
    messageBytes: toBase64(tx.messageBytes),
    version: tx.version,
    challenge: sealChallenge(keys, MARKET_TX_CHALLENGE, sealed, expiresAt),
    expiresAt,
    lastValidBlockHeight,
    summary,
    next: "Sign unsignedTransaction (or messageBytes) with the wallet, then call send_market_transaction with this challenge and the signed transaction, base64."
  };
}

const walletInput = walletAddressSchema.describe("Base58 wallet that signs and pays the fee.");

function registerPrepareCreateMarket(server: ToolServer, dependencies: ToolDependencies): void {
  const outputSchema = preparedOutput();
  server.registerTool(
    "prepare_create_market",
    {
      title: "Prepare a prediction market from a template",
      description:
        "Step 1 of create_market for a wallet this server does not hold. Builds the market from template parameters only (a Hyperliquid perp, a candle and a rule), so its source is pinned to that one candle's close, and returns the single v1 transaction (bind source, create market, optional liquidity) for `wallet` to sign. `wallet` pays about 0.1 SOL of rent budget (mostly returned) and the liquidity, and is the default fallback resolver. Nothing is signed or sent here; this server's market caps do not apply to the caller's own wallet.",
      inputSchema: {
        ...createInputs,
        liquidityUsdc: z.string().optional().describe('Collateral to deposit as liquidity, e.g. "50". Default none.'),
        wallet: walletInput
      },
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true }
    },
    toolHandler(outputSchema, async (args: CreateArgs & { liquidityUsdc?: string; wallet: string }) => {
      const context = await contextOf(dependencies);
      const markets = await marketsFor(context);
      const creator = pubkey(args.wallet, "wallet");
      const spec = specFor(args, creator, markets);
      const decimals = await mintDecimals(context.connection, markets.collateralMint);
      const liquidity = args.liquidityUsdc ? toAtomic(args.liquidityUsdc, decimals, "liquidityUsdc") : 0n;
      const { blockhash, lastValidBlockHeight } = await context.connection.getLatestBlockhash("confirmed");
      const tx = await buildCreateMarket(
        context.connection,
        markets.resolverProgram,
        creator,
        spec,
        { blockhash, lastValidBlockHeight: BigInt(lastValidBlockHeight) },
        liquidity
      );
      return prepared(dependencies, "create_market", tx, lastValidBlockHeight, {
        market: tx.market,
        marketId: tx.marketId,
        binding: tx.binding,
        sourceId: tx.sourceId,
        name: tx.name,
        rule: `value ${RULE_SYMBOL[args.op]} ${args.threshold.trim()}`,
        template: "hl.candle.close@1",
        templateParams: { coin: args.coin, interval: args.interval, candleStartMs: tx.endTs * 1000 - HL_INTERVAL_MS[args.interval] },
        closesAt: new Date(tx.endTs * 1000).toISOString(),
        resolvableFrom: new Date(tx.observeAfter * 1000).toISOString(),
        fallbackResolver: tx.fallbackResolver,
        creator: creator.toBase58(),
        liquidityUsdc: fromAtomic(liquidity, decimals)
      });
    })
  );
}

function registerPrepareTradeMarket(server: ToolServer, dependencies: ToolDependencies): void {
  const outputSchema = preparedOutput();
  server.registerTool(
    "prepare_trade_market",
    {
      title: "Prepare a prediction-market trade",
      description:
        "Step 1 of trade_market for a wallet this server does not hold: quotes the swap for `wallet`, sets the minimum output from `maxSlippageBps` (default 100), and returns the v0 transaction to sign. Refuses an unpinned market (unpinned_market) and a closed one. Nothing is signed or sent here.",
      inputSchema: {
        market: z.string().describe("pm-AMM market address."),
        side: z.enum(["yes", "no"]),
        mode: z.enum(["buy", "sell"]),
        amount: z.string().describe('What is spent, decimal: USDC on a buy, shares on a sell.'),
        maxSlippageBps: z.number().int().min(0).max(5000).optional(),
        wallet: walletInput
      },
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true }
    },
    toolHandler(
      outputSchema,
      async (args: { market: string; side: "yes" | "no"; mode: "buy" | "sell"; amount: string; maxSlippageBps?: number; wallet: string }) => {
        const context = await contextOf(dependencies);
        const markets = await marketsFor(context);
        const m = await loadMarket(context, markets, args.market);
        requirePinned(m);
        const owner = pubkey(args.wallet, "wallet");
        const inMint = args.mode === "buy" ? m.account.collateralMint : m.account.yesMint;
        const outMint = args.mode === "buy" ? m.account.yesMint : m.account.collateralMint;
        const [inDecimals, outDecimals] = [await mintDecimals(context.connection, inMint), await mintDecimals(context.connection, outMint)];
        const amountIn = toAtomic(args.amount, inDecimals, "amount");
        const q = await quoteTrade(context.connection, m.account, { owner, market: m.binding.market, side: args.side, mode: args.mode, amountIn });
        const minOutput = (q.expectedOut * BigInt(10_000 - (args.maxSlippageBps ?? 100))) / 10_000n;
        const { lastValidBlockHeight } = await context.connection.getLatestBlockhash("confirmed");
        const tx = await buildTrade(context.connection, m.account, { owner, market: m.binding.market, side: args.side, mode: args.mode, amountIn, minOutput });
        return prepared(dependencies, "trade_market", tx, lastValidBlockHeight, {
          market: m.summary.market,
          side: args.side,
          mode: args.mode,
          amountIn: fromAtomic(amountIn, inDecimals),
          expectedOut: fromAtomic(q.expectedOut, outDecimals),
          minOutput: fromAtomic(minOutput, outDecimals),
          quoteMethod: q.method,
          yesPriceBefore: m.summary.yesPrice
        });
      }
    )
  );
}

function registerPrepareResolveMarket(server: ToolServer, dependencies: ToolDependencies): void {
  const outputSchema = preparedOutput();
  server.registerTool(
    "prepare_resolve_market",
    {
      title: "Prepare a prediction-market resolve",
      description:
        "Step 1 of resolve_market for a wallet this server does not hold. First run a round on the market's bound source (describe_market `source`, quorum `signaturesRequiredToResolve`) with prepare_x402_round + execute_x402_round, then pass its output as `result` unmodified. This checks the signed round against the market's binding as the program will (source, quorum, observe_after, void values) and returns the `resolve` transaction for `wallet` to sign; the program verifies the threshold signature and decides the side. Refuses an unpinned market or one not yet resolvable. Nothing is signed or sent here.",
      inputSchema: { market: z.string().describe("pm-AMM market address."), result: signedResultSchema, wallet: walletInput },
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true }
    },
    toolHandler(outputSchema, async (args: { market: string; result: Record<string, unknown>; wallet: string }) => {
      const context = await contextOf(dependencies);
      const markets = await marketsFor(context);
      const m = await loadMarket(context, markets, args.market);
      requirePinned(m);
      requireResolvable(m);
      const attestation = toGatewayAttestation(prepareSignedResult(args.result));
      const side = checkRound(m, attestation);
      const { lastValidBlockHeight } = await context.connection.getLatestBlockhash("confirmed");
      const tx = await buildResolveFor(context, markets, pubkey(args.wallet, "wallet"), m, attestation);
      return prepared(dependencies, "resolve_market", tx, lastValidBlockHeight, {
        market: m.summary.market,
        rule: m.summary.rule,
        side,
        value: attestation.payload.value,
        roundTimestampMs: String(attestation.payload.timestamp),
        registry: tx.registry
      });
    })
  );
}

function registerPrepareRedeemMarket(server: ToolServer, dependencies: ToolDependencies): void {
  const outputSchema = preparedOutput();
  server.registerTool(
    "prepare_redeem_market",
    {
      title: "Prepare a prediction-market redeem",
      description:
        "Step 1 of redeem_market for a wallet this server does not hold: after resolution, claim the wallet's winning shares; before it, burn its matched YES+NO pairs. Returns the v0 transaction to sign. Refuses when there is nothing to redeem or the market is unpinned. Nothing is signed or sent here.",
      inputSchema: { market: z.string().describe("pm-AMM market address."), wallet: walletInput },
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true }
    },
    toolHandler(outputSchema, async (args: { market: string; wallet: string }) => {
      const context = await contextOf(dependencies);
      const markets = await marketsFor(context);
      const m = await loadMarket(context, markets, args.market);
      requirePinned(m);
      const owner = pubkey(args.wallet, "wallet");
      const p = await readPosition(context.connection, owner, m.account);
      const { lastValidBlockHeight } = await context.connection.getLatestBlockhash("confirmed");
      const tx = await buildRedeem(context.connection, m.account, owner, m.binding.market, { yes: BigInt(p.yes), no: BigInt(p.no) });
      const shares = await mintDecimals(context.connection, m.account.yesMint);
      return prepared(dependencies, "redeem_market", tx, lastValidBlockHeight, {
        market: m.summary.market,
        redeem: tx.action,
        amount: fromAtomic(tx.amount, shares)
      });
    })
  );
}

const sendOutput = z.object({
  action: z.enum(["create_market", "trade_market", "resolve_market", "redeem_market"]),
  signature: z.string(),
  summary: z.record(z.unknown())
});

/** Checks a signed wire transaction against the prepared one; returns its bytes to send. */
export async function checkSignedMarketTx(prepared: PreparedMarketTx, signedTransaction: string): Promise<Uint8Array> {
  const mismatch = (text: string) => Object.assign(new Error(text), { code: "signed_transaction_mismatch" });
  let wire: Uint8Array;
  let decoded: ReturnType<typeof decodeWire>;
  try {
    wire = fromBase64(signedTransaction);
    decoded = decodeWire(wire);
  } catch {
    throw mismatch("signedTransaction is not a base64-encoded Solana transaction");
  }
  if (hex(sha256(decoded.messageBytes)) !== prepared.messageSha256) {
    throw mismatch("the signed transaction is not the one that was prepared; refusing to send it");
  }
  const signers = decoded.signers;
  if (signers.length !== prepared.signers.length || signers.some((s, i) => s !== prepared.signers[i])) {
    throw mismatch("the signed transaction's signers differ from the prepared ones");
  }
  if (!(await allSignaturesValid(decoded))) {
    throw mismatch(`the transaction is not validly signed by ${prepared.signers.join(", ")}`);
  }
  return wire;
}

function registerSendMarketTransaction(server: ToolServer, dependencies: ToolDependencies): void {
  server.registerTool(
    "send_market_transaction",
    {
      title: "Send a prepared, signed market transaction",
      description:
        "Step 2 of prepare_create_market, prepare_trade_market, prepare_resolve_market and prepare_redeem_market, for a wallet that can sign but not broadcast: sends the prepared transaction once signed, waits for confirmation, and returns its signature. It sends only a transaction this server prepared, byte for byte, with valid signatures from the prepared signers; it is not a general relay. `transaction_expired` means the challenge or its blockhash lapsed (about a minute): prepare again.",
      inputSchema: {
        challenge: z.string().min(1).describe("The `challenge` the prepare tool returned, unchanged."),
        signedTransaction: z.string().min(1).describe("The prepared `unsignedTransaction`, signed, base64 encoded.")
      },
      outputSchema: sendOutput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }
    },
    toolHandler(sendOutput, async (args: { challenge: string; signedTransaction: string }) => {
      const keys = requireChallengeKeys(dependencies.hosted?.challengeKeys);
      const sealed = openChallenge<PreparedMarketTx>(keys, MARKET_TX_CHALLENGE, args.challenge, "transaction_expired");
      const wire = await checkSignedMarketTx(sealed, args.signedTransaction);
      const context = await contextOf(dependencies);
      if ((await context.connection.getBlockHeight("confirmed")) > sealed.lastValidBlockHeight) {
        throw Object.assign(new Error("the prepared transaction's blockhash has expired; prepare it again"), { code: "transaction_expired" });
      }
      const signature = await sendAndConfirm(context, wire, sealed.action);
      return { action: sealed.action, signature, summary: sealed.summary };
    })
  );
}

export function registerHostedMarketTools(server: ToolServer, dependencies: ToolDependencies = {}): void {
  registerPrepareCreateMarket(server, dependencies);
  registerPrepareTradeMarket(server, dependencies);
  registerPrepareResolveMarket(server, dependencies);
  registerPrepareRedeemMarket(server, dependencies);
  registerSendMarketTransaction(server, dependencies);
}

export type { PreparedMarketTx };
