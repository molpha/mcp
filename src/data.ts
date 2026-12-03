/**
 * Molpha Data client, against the gateway's `/v1/data` routes: the template catalog, derivation and the
 * status-only dry-run. Molpha Data gives no unsigned value: a value only comes signed, from a round. The
 * gateway expands templates; this server never does. Every source it returns is parsed and re-hashed with
 * the SDK (`parseSource`), and a source that does not hash to its sourceId is refused, so a round is never
 * tied to a source it does not belong to. Signed reads run the derived source through this server's own
 * round tools, with their guardrails.
 */
import { type MolphaConfig } from "./config.js";
import { parseSource, type ParsedSourceLike } from "./source.js";

const REQUEST_TIMEOUT_MS = 30_000;

export interface DataTemplateParam {
  name: string;
  type: string;
  required?: boolean;
  default?: string;
  enum?: string[];
  doc: string;
}

export interface DataTemplate {
  id: string;
  version: number;
  ref: string;
  class: string;
  title: string;
  summary: string;
  kinds: string[];
  chains?: string[];
  params: DataTemplateParam[];
  returns: string;
  caveats?: string[];
  example: Record<string, string>;
  path?: string;
}

export type DataRequest = { template: string; params: Record<string, string> } | { source: Record<string, unknown> };

export interface DerivedSource {
  sourceId: string;
  source: Record<string, unknown>;
  canonical: string;
  mode: string;
  template?: string;
  params?: Record<string, string>;
  chain?: string;
  facts?: Record<string, string>;
  parsed: ParsedSourceLike;
}

/** A refusal by the service, with its stable code. */
export class DataServiceError extends Error {
  readonly code: string;
  constructor(
    readonly status: number,
    code: string,
    message: string,
    readonly detail: { stage?: string; likelyDiverged?: boolean; retryAfter?: number } = {}
  ) {
    super(message);
    this.name = "DataServiceError";
    this.code = code;
  }
}

async function call<T>(config: MolphaConfig, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (config.dataApiKey) headers["x-api-key"] = config.dataApiKey;
  if (!config.dataUrl) throw new Error("Molpha Data has no URL: set MOLPHA_DATA_URL or GATEWAY_ENDPOINTS.");
  const res = await fetch(`${config.dataUrl}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  });
  const text = await res.text();
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    throw new DataServiceError(res.status, "BAD_RESPONSE", `Molpha Data answered HTTP ${res.status} with a body that is not JSON.`);
  }
  if (res.ok) return parsed as T;
  const e = (parsed as { error?: { code?: string; message?: string; stage?: string; likelyDiverged?: boolean } } | undefined)?.error;
  const retry = Number(res.headers.get("retry-after"));
  const detail: { stage?: string; likelyDiverged?: boolean; retryAfter?: number } = {};
  if (e?.stage) detail.stage = e.stage;
  if (e?.likelyDiverged) detail.likelyDiverged = true;
  if (Number.isFinite(retry) && retry > 0) detail.retryAfter = retry;
  throw new DataServiceError(res.status, e?.code ?? "HTTP_ERROR", `Molpha Data: ${e?.message ?? `HTTP ${res.status}`}`, detail);
}

export async function listTemplates(config: MolphaConfig, filter: { chain?: string; class?: string } = {}): Promise<DataTemplate[]> {
  const q = new URLSearchParams();
  if (filter.chain) q.set("chain", filter.chain);
  if (filter.class) q.set("class", filter.class);
  const r = await call<{ templates: DataTemplate[] }>(config, `/catalog${q.size ? `?${q}` : ""}`);
  return r.templates;
}

/** Checks that `source` is a valid source whose canonical bytes hash to `sourceId`. */
export function checkSource(source: unknown, sourceId: string): ParsedSourceLike {
  const parsed = parseSource(source);
  if (parsed.idHex.toLowerCase() !== sourceId.toLowerCase()) {
    throw new Error(`Molpha Data returned a source that hashes to ${parsed.idHex}, not to its sourceId ${sourceId}; it was not used.`);
  }
  return parsed;
}

export async function deriveSource(config: MolphaConfig, req: DataRequest): Promise<DerivedSource> {
  const d = await call<Omit<DerivedSource, "parsed">>(config, "/derive", req);
  return { ...d, parsed: checkSource(d.source, d.sourceId) };
}

/** One input's outcome in a dry-run: whether a node could read and decode it, never its value. */
export interface DryRunInput {
  name: string;
  kind: string;
  ok: boolean;
  block?: number;
  observedAtMs?: number;
  durationMs?: number;
  httpStatus?: number;
  error?: string;
  fields?: Array<{ name: string; type: string }>;
}

export interface DryRunResult extends DerivedSource {
  layout?: unknown[];
  dryRun: { status: string; error?: string; inputs?: DryRunInput[] };
}

/**
 * Derive the source and run it on nodes without signing: the gateway answers whether it would succeed now,
 * per input, and never the value. The source is re-hashed here like a derived one.
 */
export async function dryRun(config: MolphaConfig, req: DataRequest): Promise<DryRunResult> {
  const d = await call<Omit<DryRunResult, "parsed">>(config, "/dry-run", req);
  return { ...d, parsed: checkSource(d.source, d.sourceId) };
}
