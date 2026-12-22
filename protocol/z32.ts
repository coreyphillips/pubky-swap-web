import { hex } from '@scure/base';
import { PublicError } from '../shared.js';

// Pkarr / Pubky z-base-32 alphabet (RFC-style 5-bit encoding used by pkarr::PublicKey).
const ALPHABET = 'ybndrfg8ejkmcpqxot1uwisza345h769';
const DECODE_MAP = new Int8Array(128).fill(-1);
for (let i = 0; i < ALPHABET.length; i++) {
  DECODE_MAP[ALPHABET.charCodeAt(i)] = i;
}

export const PUBKY_Z32_LENGTH = 52;

/** Encode raw bytes (32-byte Ed25519 public key) into bare lowercase z-base-32. */
export function z32Encode(bytes: Uint8Array): string {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < bytes.length; i++) {
    buffer = (buffer << 8) | bytes[i];
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ALPHABET[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) {
    out += ALPHABET[(buffer << (5 - bits)) & 31];
  }
  return out;
}

/** Decode a strict lowercase z-base-32 string representing a 32-byte Ed25519 public key. */
export function z32Decode(value: string): Uint8Array {
  if (value.length !== PUBKY_Z32_LENGTH) {
    throw new PublicError('Invalid Pubky ID length (expected 52 z-base-32 characters).');
  }
  const out = new Uint8Array(32);
  let outIndex = 0;
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    const val = code < 128 ? DECODE_MAP[code] : -1;
    if (val < 0) {
      throw new PublicError('Invalid character in Pubky ID.');
    }
    buffer = (buffer << 5) | val;
    bits += 5;
    if (bits >= 8 && outIndex < 32) {
      bits -= 8;
      out[outIndex++] = (buffer >>> bits) & 0xff;
    }
  }
  // 52 * 5 = 260 bits; 32 * 8 = 256 bits -> 4 trailing zero bits must be 0.
  if (outIndex !== 32 || (buffer & 0x0f) !== 0) {
    throw new PublicError('Invalid Pubky ID trailing bits.');
  }
  return out;
}

/** Check whether a string is strictly a bare 52-char lowercase z-base-32 Pubky ID. */
export function isBareZ32(value: string): boolean {
  if (value.length !== PUBKY_Z32_LENGTH) return false;
  try {
    z32Decode(value);
    return true;
  } catch {
    return false;
  }
}

/** Normalize `pubky://<z32>`, `pubky<z32>`, `pk:<z32>`, or bare `<z32>` into bare lowercase z32. */
export function normalizePubky(input: string): string {
  let raw = input.trim();
  if (raw.startsWith('pubky://')) raw = raw.slice('pubky://'.length);
  else if (raw.startsWith('pk:')) raw = raw.slice('pk:'.length);
  else if (raw.startsWith('pubky') && raw.length === PUBKY_Z32_LENGTH + 5) raw = raw.slice(5);
  const slash = raw.indexOf('/');
  if (slash !== -1) raw = raw.slice(0, slash);
  raw = raw.toLowerCase();
  z32Decode(raw);
  return raw;
}

/** Convert a bare z32 Pubky ID to its 64-char hex Iroh EndpointId (same Ed25519 key). */
export function pubkyToEndpointId(pubky: string): string {
  return hex.encode(z32Decode(normalizePubky(pubky)));
}

/** Convert a 64-char hex Iroh EndpointId to a bare z32 Pubky ID. */
export function endpointIdToPubky(endpointIdHex: string): string {
  const clean = endpointIdHex.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(clean)) {
    throw new PublicError('Invalid Iroh Endpoint ID (expected 64 hex characters).');
  }
  return z32Encode(hex.decode(clean));
}

export interface ParsedProvider {
  pubky: string; // bare z32
  endpointIdHex: string; // 64-char lowercase hex
  relayUrl?: string;
  ticket?: string;
}

/**
 * Parse a Pubky Swap provider address.
 * Accepted formats:
 * - Bare z32 Pubky ID (52 chars) or `pubky://<z32>` or `pk:<z32>`
 * - `<z32>@https://relay.example.com/` (explicit Iroh relay hint)
 * - `<z32>?relay=https%3A%2F%2F...` (query-style relay hint)
 * - 64-char hex Iroh endpoint ID, optionally with `@https://...` or `?relay=...`
 */
export function parseProviderAddress(input: string): ParsedProvider {
  const trimmed = input.trim();
  if (!trimmed) throw new PublicError('Enter a provider Pubky ID.');

  let keyPart = trimmed;
  let relayUrl: string | undefined;

  const atIndex = trimmed.indexOf('@');
  const queryIndex = trimmed.indexOf('?');

  if (atIndex !== -1 && (queryIndex === -1 || atIndex < queryIndex)) {
    keyPart = trimmed.slice(0, atIndex);
    relayUrl = trimmed.slice(atIndex + 1).trim();
  } else if (queryIndex !== -1) {
    keyPart = trimmed.slice(0, queryIndex);
    const params = new URLSearchParams(trimmed.slice(queryIndex + 1));
    relayUrl = params.get('relay')?.trim() || undefined;
  }

  let pubky: string;
  let endpointIdHex: string;
  const lowerKey = keyPart.trim().toLowerCase();
  if (/^[0-9a-f]{64}$/.test(lowerKey)) {
    endpointIdHex = lowerKey;
    pubky = endpointIdToPubky(lowerKey);
  } else {
    pubky = normalizePubky(keyPart);
    endpointIdHex = pubkyToEndpointId(pubky);
  }

  if (relayUrl) {
    let parsed: URL;
    try {
      parsed = new URL(relayUrl);
    } catch {
      throw new PublicError('Invalid Iroh relay URL.');
    }
    const isLoopback = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname);
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
      throw new PublicError('Iroh relay URL must use https:// (or http:// on loopback).');
    }
    if (parsed.username || parsed.password || parsed.hash) {
      throw new PublicError('Iroh relay URL must not contain credentials or a fragment.');
    }
    relayUrl = parsed.href;
  }

  return { pubky, endpointIdHex, relayUrl };
}
