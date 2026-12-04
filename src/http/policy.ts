import { z } from "zod";
import type { RequestLifecycle } from "../clients.js";
import type { JsonToolResult } from "../mcp.js";
import { ROUND_TICK_MS } from "../protocol.js";
import type { ToolServer } from "../tools/types.js";

const messages: Record<string, string> = {
  authentication_required: "This operation needs a signer the hosted server does not hold. Use the prepare/sign/execute tools, or npx @molpha/mcp locally.",
  submitter_required: "Pass submitter explicitly: the hosted server has no wallet of its own to default to.",
  invalid_request: "Invalid tool request. Check the tool input schema.",
  guardrail_exceeded: "The configured execution or spending limit was exceeded.",
  determinism_rejected: "Source configuration did not pass determinism checks.",
  invalid_source: "The source document was rejected. Fix the field named by details.path: every key of every object must be present (an absent optional is null) and every number must be a string.",
  invalid_config: "Server configuration is unavailable or invalid.",
  missing_config: "Required server configuration is unavailable.",
  invalid_challenge: "The challenge was not issued by this server or has been altered. Call the prepare tool again.",
  payment_expired: "The prepared payment has expired. Call prepare_x402_round again and sign the new transaction.",
  invalid_signature: "The signature is not the address's Ed25519 signature over the exact sign-in message. Sign the message as returned, as UTF-8 text with no prefix or envelope.",
  sign_in_rejected: "The gateway refused the sign-in message: it expired, was already used, or is not this gateway's. Call begin_session again.",
  session_invalid: "The gateway does not recognize the session token: it is unknown, expired or revoked. Call begin_session again.",
  sessions_unavailable: "This gateway does not offer sign-in sessions.",
  transaction_expired: "The prepared transaction has expired. Call prepare_submit_attestation again and sign the new transaction.",
  signed_transaction_mismatch: "The signed transaction is not the prepared one signed by its payer. Sign the prepared transaction unchanged, without broadcasting it.",
  subscription_inactive: "The subscription is unavailable or inactive.",
  payment_required: "The gateway rejected the payment requirements.",
  payment_outcome_unknown: "A payment may have settled. Reconcile the transfer before retrying.",
  round_conflict: `This wallet already has a round for this feed (the same source and quorum) in the current ${ROUND_TICK_MS} ms tick. Nothing was reserved. Requests for one feed in the same tick share a round, and a feed runs at most ${1000 / ROUND_TICK_MS} rounds per second. Wait at least ${ROUND_TICK_MS} ms, then call again for a new round.`,
  source_failed: "The nodes could not produce a value from this source (the message names the stage and the input). The same request fails the same way until the source or its data changes; fix the source or wait for the upstream. Nothing was settled.",
  round_timeout: "The upstream was at capacity or timed out. A gateway answers this way when it reaches its own capacity limit (nothing was reserved), or when too few nodes completed the round. A submitted operation may still complete; wait, and do not retry blindly.",
  unauthorized: "The gateway refused the request's authentication.",
  forbidden: "The gateway denied this operation: the subscription is missing, expired or out of quota, or the delegate has no access. See describe_access.",
  rate_limited: "The upstream service rate limited this request.",
  internal_error: "The upstream service is unavailable or the operation failed.",
  output_schema_mismatch: "The upstream result did not match the expected output schema. Do not retry a paid operation without reconciliation."
};

/** A source path (`inputs.px.read.url`, `transform.args[0]`): the caller's own field names, safe to hand back. */
const SOURCE_PATH = /^[A-Za-z0-9_.$\[\]-]{0,200}$/;

export function safeError(error: unknown): Record<string, unknown> {
  const value = record(error);
  const status = typeof value?.status === "number" ? value.status : undefined;
  const code = status === 429 ? "rate_limited" : typeof value?.code === "string" && Object.hasOwn(messages, value.code) ? value.code : "internal_error";
  const sourcePath = code === "invalid_source" ? record(value?.details)?.path : undefined;
  return { code, message: messages[code], ...(status ? { status } : {}),
    ...(typeof sourcePath === "string" && SOURCE_PATH.test(sourcePath) ? { details: { path: sourcePath } } : {}),
    ...(code === "payment_outcome_unknown" ? {
      details: safeReconciliation(record(value?.details)),
      remediation: "Check the payer's transfers for this memo before attempting another payment."
    } : {}) };
}

export function safeReconciliation(value: Record<string, unknown> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of ["payer", "payTo", "asset"]) {
    if (typeof value?.[key] === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value[key])) out[key] = value[key];
  }
  for (const key of ["memo", "sourceId"]) {
    if (typeof value?.[key] === "string" && /^(?:0x)?[a-fA-F0-9]{64}$/.test(value[key])) out[key] = value[key];
  }
  if (typeof value?.amountAtomicUsdc === "string" && /^\d+$/.test(value.amountAtomicUsdc)) out.amountAtomicUsdc = value.amountAtomicUsdc;
  if (typeof value?.payerSignature === "string" && /^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(value.payerSignature)) out.payerSignature = value.payerSignature;
  if (typeof value?.lastValidBlockHeight === "number" && Number.isSafeInteger(value.lastValidBlockHeight)) out.lastValidBlockHeight = value.lastValidBlockHeight;
  return out;
}

function sanitizeNested(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeNested);
  const obj = record(value);
  if (!obj) return value;
  if (typeof obj.code === "string" && typeof obj.message === "string") {
    return { ...safeError(obj), ...(obj.ok === false ? { ok: false } : {}),
      ...(obj.retry !== undefined ? { retry: "Reconcile any submitted operation before retrying." } : {}) };
  }
  return Object.fromEntries(Object.entries(obj).map(([key, item]) => [key,
    key === "error" && typeof item === "string" ? "Upstream details unavailable."
      : key === "errors" && Array.isArray(item) ? item.map(() => ({ target: "verifier", message: "Verifier arguments unavailable." })) : sanitizeNested(item)]));
}

export function sanitizeToolResult(result: JsonToolResult, lifecycle?: RequestLifecycle): JsonToolResult {
  if (result.isError) {
    let error: unknown;
    try { error = JSON.parse(result.content[result.content.length - 1]?.text ?? "{}"); } catch { /* generic error */ }
    let sanitized = safeError(error);
    // A payment was sent. A paid request refused twice with 409 may carry a payment that already reserved a round, which may have settled.
    if (lifecycle?.reconciliation && ["internal_error", "output_schema_mismatch", "round_timeout", "round_conflict"].includes(String(sanitized.code))) {
      sanitized = safeError({ code: "payment_outcome_unknown", details: lifecycle.reconciliation });
    }
    return { isError: true, content: [{ type: "text", text: JSON.stringify(sanitized) }] };
  }
  const structured = sanitizeNested(result.structuredContent) as Record<string, unknown>;
  return { content: [{ type: "text", text: JSON.stringify(structured) }], structuredContent: structured };
}

/**
 * Whether any http input of the source sets a header that looks like a credential. The source is the caller's
 * own, unvalidated here (the tool validates it), so every step tolerates any shape. Header names are the
 * format's lowercase tokens; the match is case-insensitive anyway.
 */
function sourceHasCredentialHeaders(source: unknown): boolean {
  const inputs = record(record(source)?.inputs);
  if (!inputs) return false;
  return Object.values(inputs).some(input => {
    const read = record(record(input)?.read);
    const headers = record(read?.headers);
    return record(input)?.kind === "http" && headers !== undefined
      && Object.keys(headers).some(key => /authorization|cookie|api[-_]?key|token|secret/i.test(key));
  });
}

/** Whether the source carries a `{{secret.NAME}}` placeholder anywhere. The source is the caller's own, unvalidated here. */
function sourceHasSecretPlaceholders(source: unknown): boolean {
  try {
    return JSON.stringify(source ?? null).includes("{{secret.");
  } catch {
    return false;
  }
}

export function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export interface HostedTool {
  schema: z.AnyZodObject;
}
export function hostedToolServer(server: ToolServer, catalog: Map<string, HostedTool>, onResult: (name: string, result: JsonToolResult) => void, lifecycle?: RequestLifecycle): ToolServer {
  return { registerTool(name, config, handler) {
    catalog.set(name, { schema: z.object(config.inputSchema) });
    // The hosted notes are plain strings. A tool with its own `warnings` (analyze_source: {code, path, meaning}[])
    // keeps them, and the notes go under `hostedWarnings`: extending the schema would replace the tool's field and
    // fail every result that carries it.
    const warningsKey = "warnings" in config.outputSchema.shape ? "hostedWarnings" : "warnings";
    return server.registerTool(name, {
      ...config,
      description: `${config.description}\nHosted mode: this server holds no keys and accepts no credentials. Anything that needs a signature is returned for the caller's own wallet to sign. Daily caps are disabled by default; set limits in the wallet's own policy.`,
      outputSchema: config.outputSchema.extend({ [warningsKey]: z.array(z.string()).optional() })
    }, async (args: Record<string, unknown>) => {
      let result: JsonToolResult;
      try { result = sanitizeToolResult(await handler(args), lifecycle); }
      catch { result = { isError: true, content: [{ type: "text", text: JSON.stringify(safeError(undefined)) }] }; }
      const warnings: string[] = [];
      if (!result.isError && sourceHasCredentialHeaders(args.source)) {
        warnings.push("Source API credentials in headers are exposed to the hosted server and downstream hops. Use self-hosted mode for private APIs.");
      }
      if (!result.isError && sourceHasSecretPlaceholders(args.source)) {
        warnings.push("This source has {{secret.*}} placeholders, but the hosted server accepts no secrets (no encryptSecrets): a round run here would send them unfilled. Use self-hosted mode with a signer for private sources.");
      }
      if (warnings.length > 0) {
        result.structuredContent = { ...result.structuredContent, [warningsKey]: warnings };
        result.content = [{ type: "text", text: JSON.stringify(result.structuredContent) }];
      }
      onResult(name, result);
      return result;
    });
  } };
}
