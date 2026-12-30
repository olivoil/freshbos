/** Decodes standard or URL-safe base64. Invalid input decodes to an empty array. */
export function decodeBase64(value: string): Uint8Array {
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
