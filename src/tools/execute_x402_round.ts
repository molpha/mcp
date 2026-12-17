import { z } from "zod";
import { getMolphaContext, requireSigner, type ToolDependencies } from "../clients.js";
import { resolveDryRun } from "../guardrails.js";
import { toolHandler } from "../mcp.js";
import { executeX402Round, previewX402Round, quoteX402Round, reuseSummary } from "../x402.js";
import { buildRoundResult, maxAgeMsSchema, prepareRound, roundInputSchema, roundOutputShape, type RoundArgs } from "./round.js";
import { x402PaymentReceipt } from "./outputs.js";
import { type ToolServer } from "./types.js";

const outputSchema = z.object({
  ...roundOutputShape("x402"),
  paymentReceipt: x402PaymentReceipt().optional().describe("Live rounds: the USDC payment the round settled."),
  reuse: z
    .object({
      roundId: z.string().describe("The kept round's ID, rebuilt here from this request and the quoted timestamp."),
      timestamp: z.number().int().describe("The kept round's signed timestamp, unix ms."),
      ageMs: z.number().int().optional().describe("Its age by this server's clock when the quote was checked."),
      maxAgeMs: z.number().int().optional().describe("The max age it was checked against."),
      freshRoundPriceAtomicUsdc: z.string().optional().describe("Preview only: what a new round would cost instead."),
      gatewayAgeMs: z.number().int().optional().describe("Quote-only: the age the gateway reports, not checked.")
    })
    .optional()
    .describe("Set when the quote, and on a live call the payment, is for a round the gateway signed earlier (maxAgeMs), not a new one."),
  // Preview only: the verified quote, nothing signed.
  action: z.literal("execute_x402_round").optional(),
  sourceId: z.string().optional().describe("Preview only; a live round carries it in attestation.payload."),
  gateway: z.object({ endpoint: z.string(), authority: z.string(), pda: z.string() }).optional(),
  payTo: z
    .string()
    .optional()
    .describe("Preview only: verified USDC recipient — the protocol treasury owner (ProtocolConfig PDA), not the gateway."),
  network: z.string().optional(),
  asset: z.string().optional(),
  priceAtomicUsdc: z.string().optional(),
  feePayer: z.string().optional(),
  memo: z.string().optional(),
  payer: z.string().optional(),
  payerUsdcAta: z.string().optional(),
  payerBalanceAtomicUsdc: z.string().optional(),
  shortfallAtomicUsdc: z.string().optional(),
  spentTodayAtomicUsdc: z.string().optional(),
  note: z.string().optional(),
  quoteOnly: z.literal(true).optional(),
  endpoint: z.string().optional(),
  paymentRequired: z.object({ x402Version: z.literal(2), accepts: z.array(z.record(z.unknown())) }).optional()
});

export function registerExecuteX402RoundTool(server: ToolServer, dependencies: ToolDependencies = {}): void {
  server.registerTool(
    "execute_x402_round",
    {
      title: "Execute x402-paid Molpha round",
      description:
        "Run a threshold-signing round paid per request with an x402 USDC payment — no subscription needed — and return the self-contained signed attestation PLUS prebuilt verifier arguments for each requested chain, and the payment receipt. Before signing, the server checks the gateway's payment requirements against its own chain reads (payTo is the protocol treasury owner — the ProtocolConfig PDA, not the gateway authority; asset the protocol USDC mint; amount the protocol round price; network the SOLANA_RPC cluster; memo this request's commitment); it then signs a USDC transfer from the signer's own token account to that treasury, refusing above the MOLPHA_X402_MAX_PRICE_USDC per-round and MOLPHA_X402_MAX_SPEND_PER_DAY_USDC daily caps. The gateway's facilitator pays the network fee. Each live call pays for a new round; `dryRun: true` quotes and verifies the payment without signing and returns `payTo` for the verified treasury recipient. Call get_x402_status first to see the quoted price. The round is keyed by sourceId, derived here from the `source` document (see derive_source_id); the payment memo commits to that sourceId, the quorum and the registry version, and the gateway refuses the request if it derives a different sourceId. With `maxAgeMs` the gateway may instead quote a round it signed for the same source, quorum and registry version within that many milliseconds, at its reuse price: the server rebuilds that round's ID and memo and checks its age before paying, and the result has `fresh: false`, `ageMs` and `reuse`. The signed payload is the trust anchor — do not consume `value` alone. Only the `solana` leg can be settled from this server (via `autoSubmit`, or submit_attestation); `evm` and `starknet` return calldata only (see build_verifier_calldata). Private API secrets are not supported on this path — use execute_subscription_round.",
      inputSchema: { ...roundInputSchema, maxAgeMs: maxAgeMsSchema },
      outputSchema,
      // Irreversibly transfers USDC, and each call pays for a new round.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }
    },
    toolHandler(outputSchema, async (args: RoundArgs) => {
      const { source, signaturesRequired, maxAge, maxAgeMs, chains, autoSubmit = false, dryRun } = args;
      const context = await (dependencies.getContext ?? getMolphaContext)();
      const isDryRun = resolveDryRun(dryRun, context.config.guardrails);
      const round = {
        source,
        signaturesRequired,
        sourceId: prepareRound(args),
        ...(maxAge !== undefined ? { maxAge } : {}),
        ...(maxAgeMs ? { maxAgeMs } : {})
      };

      if (!context.signer) return quoteX402Round(context, round);
      requireSigner(context);

      if (isDryRun) {
        return {
          payment: "x402",
          ...(await previewX402Round(context, round)),
          ...(autoSubmit ? { autoSubmit: "would submit the signed attestation to Solana" } : {})
        };
      }

      const { result, payment, reuse } = await executeX402Round(context, round);
      return {
        ...(await buildRoundResult(result, chains, context.config, "x402", autoSubmit, context, maxAge)),
        paymentReceipt: payment,
        ...(reuse ? { reuse: reuseSummary(reuse) } : {})
      };
    })
  );
}
