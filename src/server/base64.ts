const DATA_URL_BASE64_PREFIX = /^data:[^;,]*(?:;[^;,]+)*;base64,/i;

/** Strips a leading `data:<type>;base64,` prefix (RFC 2397), if present. */
export function stripDataUrlPrefix(value: string): string {
  return value.replace(DATA_URL_BASE64_PREFIX, "");
}

/** Chunk size (multiple of 4 base64 chars = 48 KiB decoded) to avoid a full-file `atob()` string. */
const DECODE_CHUNK_CHARS = 65_536;

export type Base64DecodeResult =
  | { ok: true; bytes: Uint8Array<ArrayBuffer> }
  | { ok: false; reason: "invalid" | "too_large" };

/**
 * Decodes standard or URL-safe base64 in chunks into a single pre-sized Uint8Array.
 * Returns `{ ok: false, reason: "too_large" }` before decoding if `maxBytes` would be exceeded,
 * or `{ ok: false, reason: "invalid" }` for malformed base64.
 */
export function decodeBase64Strict(
  value: string,
  options: { maxBytes?: number } = {},
): Base64DecodeResult {
  const clean = value.replaceAll(/\s+/g, "").replaceAll("-", "+").replaceAll("_", "/");
  if (clean.length === 0) return { ok: true, bytes: new Uint8Array() };
  const rem = clean.length % 4;
  if (rem === 1 || (rem !== 0 && clean.includes("="))) return { ok: false, reason: "invalid" };
  const paddedLength = rem === 0 ? clean.length : clean.length + (4 - rem);
  const padding = rem !== 0 ? 4 - rem : clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
  const decodedLength = (paddedLength / 4) * 3 - padding;
  if (options.maxBytes !== undefined && decodedLength > options.maxBytes) {
    return { ok: false, reason: "too_large" };
  }

  const out = new Uint8Array(decodedLength);
  let outOffset = 0;
  try {
    for (let i = 0; i < clean.length; i += DECODE_CHUNK_CHARS) {
      let chunk = clean.slice(i, i + DECODE_CHUNK_CHARS);
      const isLast = i + DECODE_CHUNK_CHARS >= clean.length;
      if (isLast) {
        const chunkRem = chunk.length % 4;
        if (chunkRem !== 0) chunk += "=".repeat(4 - chunkRem);
      } else if (chunk.includes("=")) {
        return { ok: false, reason: "invalid" };
      }
      const bin = atob(chunk);
      for (let j = 0; j < bin.length; j++) out[outOffset++] = bin.charCodeAt(j);
    }
  } catch {
    return { ok: false, reason: "invalid" };
  }
  if (outOffset !== decodedLength) return { ok: false, reason: "invalid" };
  return { ok: true, bytes: out };
}

/**
 * Permissive base64 decoder (standard or URL-safe) kept for existing HTTP upload and statement
 * import paths. Invalid input decodes to an empty array.
 */
export function decodeBase64(value: string): Uint8Array<ArrayBuffer> {
  const clean = value.replaceAll(/\s+/g, "").replaceAll("-", "+").replaceAll("_", "/");
  try {
    const bin = atob(clean + "=".repeat((4 - (clean.length % 4)) % 4));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return new Uint8Array();
  }
}
