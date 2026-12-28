/**
 * What execute_subscription_round and execute_x402_round share: the round's
 * inputs, the sourceId guard, and the signed-artifact response (with the
 * optional Solana autoSubmit leg). Only how the round is paid for differs.
 */
import { z } from "zod";
import type { RequestContext } from "../clients.js";
import { assertToleranceQuorum, guardSourceId, parseSource } from "../source.js";
import { normalizeSignedResult, signedArtifactSchema, toAttestationArtifact } from "../artifacts.js";
import { type MolphaConfig } from "../config.js";
import { settle } from "../errors.js";
import { prepareSignedResult, submitSignedResult } from "../submit.js";
import { DEFAULT_VERIFIER_MAX_AGE_SECONDS, buildVerifierArgsForChains, type ChainTarget } from "../verifiers.js";
import { submitFailure, submitOutcome, verifierArgs } from "./outputs.js";
import { DEFAULT_SIGNATURES, signaturesRequiredSchema, sourceIdSchema, sourceSchema } from "./schemas.js";

export type RoundPayment = "subscription" | "x402";

/**
 * A round tool's response. outputSchema must be a single object, so the live
 * response and the dryRun preview share it: on a live round the signed-artifact
 * fields (signedArtifactSchema) are all present; on a preview, `dryRun` is.
 */
export function roundOutputShape<P extends RoundPayment>(payment: P) {
  return {
    payment: z.literal(payment),
    dryRun: z
      .literal(true)
      .optional()
      .describe("Present on a preview: nothing was signed, paid for, or submitted, and there is no signed artifact."),
    ...signedArtifactSchema.partial().shape,
    trustAnchor: z.string().optional(),
    verifierArgs: verifierArgs().optional(),
    submitted: z
      .union([submitOutcome(), submitFailure()])
      .optional()
      .describe("autoSubmit's Solana submit. A failure keeps the signed artifact above for a submit_attestation retry."),
    autoSubmit: z.string().optional().describe("Preview only: what autoSubmit would do.")
  };
}

export const roundInputSchema = {
  source: sourceSchema,
  signaturesRequired: signaturesRequiredSchema
    .default(DEFAULT_SIGNATURES)
    .describe(`The quorum. Each registry version sets a minimum (get_capabilities: minSignatures), and a lower one is refused. Default ${DEFAULT_SIGNATURES}.`),
  sourceId: sourceIdSchema
    .optional()
    .describe("Optional guard: the round is refused unless source derives to this sourceId."),
  maxAge: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe(
      `verify(attestation, maxAge) freshness window in seconds that the returned EVM and Starknet verifier args carry. Omitted: ${DEFAULT_VERIFIER_MAX_AGE_SECONDS} (one hour), so forwarded calldata refuses an older attestation as stale. 0 disables the check: the stateless verifier then accepts a correctly signed attestation of any age. Set it to your own freshness policy.`
    ),
  chains: z.array(z.enum(["evm", "starknet", "solana"])).min(1),
  autoSubmit: z
    .boolean()
    .optional()
    .describe(
      "Submit the signed attestation to Solana in the same call, so a round-trip settle is one call instead of two. Requires \"solana\" in chains. Honours dryRun and the daily execute cap; a failed submit still returns the signed artifact so it can be retried via submit_attestation."
    ),
  dryRun: z.boolean().optional()
};

/**
 * The x402 round tools' signed-value reuse input. Not on the subscription path yet: that goes through
 * `@molpha/sdk`, which does not send it.
 */
export const maxAgeMsSchema = z
  .number()
  .int()
  .nonnegative()
  .max(86_400_000)
  .optional()
  .describe(
    "Accept a value the gateway already signed up to this many milliseconds ago (signed-value reuse), instead of running a new round. The gateway may then quote one of the public rounds it kept for this source, quorum and registry version, at its reuse price, and the payment buys that round's own attestation (`fresh: false`, `ageMs` set). Before signing, this server rebuilds the round ID from this request and the quoted timestamp, rebuilds the memo that names that round, checks the round's age against its own clock (1 s clock allowance) and holds payTo, asset, network and fee payer to a new round's rules; the price must fit MOLPHA_X402_MAX_PRICE_USDC and the daily cap. When nothing kept is young enough the round runs fresh at the protocol price. Omitted or 0: always a new round. Unrelated to `maxAge`, the verifier window in seconds."
  );

export interface RoundArgs {
  source: z.infer<typeof sourceSchema>;
  signaturesRequired: number;
  sourceId?: string;
  maxAge?: number;
  chains: ChainTarget[];
  autoSubmit?: boolean;
  dryRun?: boolean;
  /** x402 rounds only: see {@link maxAgeMsSchema}. */
  maxAgeMs?: number;
}

/**
 * Validates the round's source (the SDK's parseSource: a rejection names the field's path), derives its
 * sourceId (checking the caller's guard), checks the tolerance quorum and validates autoSubmit.
 */
export function prepareRound({ source, signaturesRequired, sourceId, chains, autoSubmit = false }: RoundArgs): string {
  const parsed = parseSource(source);
  const resolvedSourceId = guardSourceId(sourceId, parsed);
  assertToleranceQuorum(parsed, signaturesRequired);

  if (autoSubmit && !chains.includes("solana")) {
    throw new Error(
      "autoSubmit settles on Solana; include \"solana\" in chains (EVM/Starknet have no in-MCP execution path)."
    );
  }

  return resolvedSourceId;
}

export async function buildRoundResult(
  result: Record<string, unknown>,
  chains: ChainTarget[],
  config: MolphaConfig,
  payment: RoundPayment,
  autoSubmit: boolean,
  context?: RequestContext,
  maxAge?: number
): Promise<Record<string, unknown>> {
  // Canonicalize once: the verifier-arg builders and submit_attestation reject
  // hex that is not exactly its field's width.
  const normalized = normalizeSignedResult(result);
  const artifact = toAttestationArtifact(normalized);

  const out: Record<string, unknown> = {
    payment,
    ...artifact,
    trustAnchor:
      "Consume the signed attestation (payload + signature), and verify or forward it. Do not trust `value` alone.",
    verifierArgs: buildVerifierArgsForChains(normalized, chains, config, { maxAge })
  };

  if (autoSubmit) {
    // A failed submit must not discard the signed artifact — the caller can
    // retry submit_attestation with the payload it is already holding.
    const submitted = await settle("solana.submitAttestation", async () =>
      submitSignedResult(prepareSignedResult(normalized), context)
    );
    out.submitted = submitted.ok
      ? submitted.value
      : {
          ok: false,
          ...submitted.error,
          retry: "Pass this response to submit_attestation unmodified to retry the Solana submit."
        };
  }

  return out;
}
