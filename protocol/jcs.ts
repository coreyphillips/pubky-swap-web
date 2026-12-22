import { sha256 } from '@noble/hashes/sha2.js';

const encoder = new TextEncoder();

/**
 * RFC 8785 JSON Canonicalization Scheme (JCS) serialization.
 * Matches `swap-common/src/paykit_cap.rs` (`jcs`) for objects, arrays, strings, booleans,
 * null, and safe finite integers.
 */
export function jcs(value: unknown): string {
  if (value === null) return 'null';
  const kind = typeof value;
  if (kind === 'boolean') return value ? 'true' : 'false';
  if (kind === 'number') {
    if (!Number.isFinite(value)) throw new Error('JCS cannot encode non-finite number');
    return Object.is(value, -0) ? '0' : String(value);
  }
  if (kind === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return '[' + value.map(item => jcs(item)).join(',') + ']';
  }
  if (kind === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter(key => obj[key] !== undefined)
      .sort((a, b) => {
        // RFC 8785 sorts by UTF-16 code units, matching JavaScript's default `<` / `>`.
        if (a < b) return -1;
        if (a > b) return 1;
        return 0;
      });
    return '{' + keys.map(key => JSON.stringify(key) + ':' + jcs(obj[key])).join(',') + '}';
  }
  throw new Error('JCS cannot encode value of type ' + kind);
}

/** Encode a JCS value to UTF-8 bytes. */
export function jcsBytes(value: unknown): Uint8Array {
  return encoder.encode(jcs(value));
}

/**
 * Domain-separated SHA-256 hash over JCS bytes:
 * `SHA-256(domainBytes || JCS(value))`.
 * Note: callers pass domain prefixes that already include their trailing `\0` byte.
 */
export function domainHash(domain: string | Uint8Array, value: unknown): Uint8Array {
  const prefix = typeof domain === 'string' ? encoder.encode(domain) : domain;
  const payload = jcsBytes(value);
  const input = new Uint8Array(prefix.length + payload.length);
  input.set(prefix, 0);
  input.set(payload, prefix.length);
  return sha256(input);
}

/** Concatenate domain bytes and JCS bytes (for direct Ed25519 signing, e.g. descriptor / subkey). */
export function domainInput(domain: string | Uint8Array, value: unknown): Uint8Array {
  const prefix = typeof domain === 'string' ? encoder.encode(domain) : domain;
  const payload = jcsBytes(value);
  const input = new Uint8Array(prefix.length + payload.length);
  input.set(prefix, 0);
  input.set(payload, prefix.length);
  return input;
}
