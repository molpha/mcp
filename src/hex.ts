/**
 * sourceIds cross the tool boundary in both forms — the SDK and gateway use
 * bare hex, this server's artifacts carry a `0x` prefix — so compare them
 * through this rather than as raw strings.
 */
export function normalizeSourceId(sourceId: string): string {
  const bare = sourceId.startsWith("0x") || sourceId.startsWith("0X") ? sourceId.slice(2) : sourceId;
  return bare.toLowerCase();
}

/**
 * A fixed-width field can arrive as minimal hex, a one-signer bitmap as `"4"`
 * and not 8 zero-padded bytes, and with or without `0x`. Every consumer
 * downstream is strict: the SDK's `toFixedHex`/`toFixedBytes` reject anything
 * whose hex length is not exactly `bytes * 2`.
 *
 * The fields are big-endian, so left-zero-padding is the canonical widening.
 * Do it at the server boundary — on everything emitted and everything ingested —
 * rather than making callers memorize a width the server already knows.
 */
export function toCanonicalHex(value: string, bytes: number, label: string): string {
  const clean = stripQuotes(String(value))
    .replace(/^0[xX]/, "")
    .toLowerCase();

  if (clean.length === 0) {
    throw new Error(`${label}: expected ${bytes} bytes of hex, got an empty value`);
  }

  if (!/^[0-9a-f]+$/.test(clean)) {
    throw new Error(`${label}: expected hex, got "${value}"`);
  }

  // Over-width is corruption (wrong field, wrong encoding), not a format nit.
  if (clean.length > bytes * 2) {
    throw new Error(
      `${label}: expected at most ${bytes} bytes (${bytes * 2} hex chars), got ${clean.length / 2}`
    );
  }

  return `0x${clean.padStart(bytes * 2, "0")}`;
}

function stripQuotes(value: string): string {
  const trimmed = value.trim();
  const quoted =
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'));
  return quoted ? trimmed.slice(1, -1).trim() : trimmed;
}
