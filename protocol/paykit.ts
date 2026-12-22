import { chacha20poly1305 } from '@noble/ciphers/chacha';
import { ed25519 } from '@noble/curves/ed25519';
import { blake3 } from '@noble/hashes/blake3.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { base64urlnopad, hex } from '@scure/base';
import {
  DEFAULT_PAYKIT_GATEWAY,
  PublicError,
  toWireNetwork,
  type Direction,
  type SwapNetwork,
  type WireNetwork,
} from '../shared.js';
import { domainHash, domainInput, jcs } from './jcs.js';
import type {
  BoltzSwapTree,
  SwapAccept,
  SwapRequest,
  SwapScript,
  WireQuote,
} from './messages.js';
import { isBareZ32, normalizePubky, z32Decode, z32Encode } from './z32.js';

// Paykit KDF v1 context strings (paykit-rs / paykit-identity)
export const PAYKIT_IDENTITY_SECRET_CONTEXT = 'paykit/identity-secret';
export const PAYKIT_NOISE_KEY_CONTEXT = 'paykit/noise';
export const CAP_SIGNING_CONTEXT = 'paykit/cap-signing';

// Paykit Capabilities paths and domains
export const SIGNING_KEY_PATH = '/pub/paykit/ext/capabilities/v1/signing-key.json';
export const NOISE_AUTH_PATH = '/pub/paykit-authority/v0/current-key.json';
export const DESCRIPTOR_PATH = '/pub/paykit/ext/capabilities/v1/apps/pubky-swap.json';
export const DISPATCH_IDENTITY_PATH = '/pub/pubky-dispatch/v1/identity.json';
export const DISPATCH_APPS_PREFIX = '/pub/pubky-dispatch/v1/apps/';

export const SUBKEY_DOMAIN = 'paykit-cap/subkey/v1\0';
export const DESCRIPTOR_DOMAIN = 'paykit-cap/descriptor/v1\0';

// Legacy paykit-cap wire domains
export const LEGACY_TERMS_DOMAIN = 'paykit-cap/swap/1/terms_hash\0';
export const LEGACY_COMMIT_DOMAIN = 'paykit-cap/swap/1/commit_hash\0';
export const LEGACY_CONTRACT_DOMAIN = 'paykit-cap/swap/1/contract_hash\0';

// Capabilities §13.1 (v1 / paykit-cap-core) wire domains
export const V1_TERMS_DOMAIN = 'paykit-cap/terms/v1\0';
export const V1_COMMIT_DOMAIN = 'paykit-cap/commit/v1\0';
export const V1_CONTRACT_DOMAIN = 'paykit-cap/contract/v1\0';

export const SWAP_PROFILE = 'swap/1';
export const V1_VERSION = 1;
export const V1_ATOMICITY = 'hash';
export const LIGHTNING_ENDPOINT_ID = 'btc-lightning-bolt11';

export interface PaykitGenerationKeys {
  generation: number;
  ownerPubky: string;
  identitySecret: Uint8Array;
  noiseSecret: Uint8Array;
  routingPublicKey: Uint8Array;
  routingPubky: string;
  capSigningSecret: Uint8Array;
  capSigningPublicKey: Uint8Array;
  capSigningPublicKeyB64: string;
}

/**
 * Derive Paykit KDF v1 generation keys from a 32-byte Pubky Ed25519 secret key.
 * Matches `paykit-identity::GenerationKeys::derive` byte-for-byte.
 */
export function deriveGenerationKeys(identitySecret: Uint8Array, generation = 1): PaykitGenerationKeys {
  if (identitySecret.length !== 32) throw new PublicError('Identity secret must be 32 bytes.');
  if (!Number.isSafeInteger(generation) || generation < 1) {
    throw new PublicError('Paykit key generation must be a positive integer.');
  }
  const material = new Uint8Array(40);
  material.set(identitySecret, 0);
  new DataView(material.buffer).setBigUint64(32, BigInt(generation), false);

  const kg = blake3(material, { context: PAYKIT_IDENTITY_SECRET_CONTEXT });
  material.fill(0);

  const noiseSecret = blake3(kg, { context: PAYKIT_NOISE_KEY_CONTEXT });
  const routingPublicKey = ed25519.getPublicKey(noiseSecret);
  const capSigningSecret = blake3(kg, { context: CAP_SIGNING_CONTEXT });
  const capSigningPublicKey = ed25519.getPublicKey(capSigningSecret);
  const ownerPubky = z32Encode(ed25519.getPublicKey(identitySecret));

  return {
    generation,
    ownerPubky,
    identitySecret: kg,
    noiseSecret,
    routingPublicKey,
    routingPubky: z32Encode(routingPublicKey),
    capSigningSecret,
    capSigningPublicKey,
    capSigningPublicKeyB64: base64urlnopad.encode(capSigningPublicKey),
  };
}

export interface SigningKeyDelegation {
  key_generation: number;
  kind: 'paykit-cap.signing_key';
  owner: string;
  sig: string;
  signing_key: string;
  version: 1;
}

/** Build and sign a Capabilities §5 signing-key delegation using the generation's routing key. */
export function buildSigningKeyDelegation(identitySecret: Uint8Array, generation = 1): SigningKeyDelegation {
  const keys = deriveGenerationKeys(identitySecret, generation);
  const unsigned = {
    key_generation: generation,
    kind: 'paykit-cap.signing_key' as const,
    owner: keys.ownerPubky,
    signing_key: keys.capSigningPublicKeyB64,
    version: 1 as const,
  };
  const sig = ed25519.sign(domainInput(SUBKEY_DOMAIN, unsigned), keys.noiseSecret);
  return {
    key_generation: unsigned.key_generation,
    kind: unsigned.kind,
    owner: unsigned.owner,
    sig: base64urlnopad.encode(sig),
    signing_key: unsigned.signing_key,
    version: unsigned.version,
  };
}

/** Verify a Capabilities §5 signing-key delegation against the authorized routing public key. */
export function verifySigningKeyDelegation(
  delegation: unknown,
  expectedOwnerZ32: string,
  expectedGeneration: number,
  routingPublicKey: Uint8Array
): { signingKey: Uint8Array; signingKeyHex: string } {
  if (!delegation || typeof delegation !== 'object' || Array.isArray(delegation)) {
    throw new PublicError('Invalid signing-key delegation JSON.');
  }
  const obj = delegation as Record<string, unknown>;
  const allowed = new Set(['key_generation', 'kind', 'owner', 'sig', 'signing_key', 'version']);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) throw new PublicError('Unknown field in signing-key delegation: ' + key);
  }
  if (obj.version !== 1 || obj.kind !== 'paykit-cap.signing_key') {
    throw new PublicError('Not a v1 paykit-cap.signing_key delegation.');
  }
  if (typeof obj.owner !== 'string' || !isBareZ32(obj.owner) || obj.owner !== expectedOwnerZ32) {
    throw new PublicError('Delegation owner does not match expected bare z-base-32 identity.');
  }
  if (obj.key_generation !== expectedGeneration) {
    throw new PublicError('Delegation key generation does not match authorization.');
  }
  if (typeof obj.signing_key !== 'string' || obj.signing_key.includes('=')) {
    throw new PublicError('Delegation signing_key must be unpadded base64url.');
  }
  if (typeof obj.sig !== 'string' || obj.sig.includes('=')) {
    throw new PublicError('Delegation sig must be unpadded base64url.');
  }
  const signingKey = base64urlnopad.decode(obj.signing_key);
  const sig = base64urlnopad.decode(obj.sig);
  if (signingKey.length !== 32 || sig.length !== 64) {
    throw new PublicError('Delegation key or signature has invalid length.');
  }
  const unsigned = {
    key_generation: obj.key_generation,
    kind: obj.kind,
    owner: obj.owner,
    signing_key: obj.signing_key,
    version: obj.version,
  };
  const valid = ed25519.verify(sig, domainInput(SUBKEY_DOMAIN, unsigned), routingPublicKey);
  if (!valid) throw new PublicError('Delegation signature did not verify under routing key.');
  return { signingKey, signingKeyHex: hex.encode(signingKey) };
}

// ---------- Invoice Blob (ChaCha20-Poly1305 with zero 12-byte nonce) ----------

export interface InvoiceBlob {
  key: string;
  ciphertext: string;
}

const ZERO_NONCE = new Uint8Array(12);

export function sealInvoiceBlob(key: Uint8Array, invoice: string): InvoiceBlob {
  if (key.length !== 32) throw new PublicError('Invoice blob key must be 32 bytes.');
  const cipher = chacha20poly1305(key, ZERO_NONCE);
  const ciphertext = cipher.encrypt(new TextEncoder().encode(invoice));
  return { key: hex.encode(key), ciphertext: hex.encode(ciphertext) };
}

export function invoiceBlobHash(blob: InvoiceBlob): string {
  return hex.encode(sha256(hex.decode(blob.ciphertext)));
}

export function openInvoiceBlob(blob: InvoiceBlob, expectedHashHex?: string): string {
  const ct = hex.decode(blob.ciphertext);
  if (expectedHashHex) {
    const actual = hex.encode(sha256(ct));
    if (actual !== expectedHashHex.toLowerCase()) {
      throw new PublicError('Invoice blob hash does not match the signed contract.');
    }
  }
  const key = hex.decode(blob.key);
  if (key.length !== 32) throw new PublicError('Invalid invoice blob key length.');
  try {
    const plain = chacha20poly1305(key, ZERO_NONCE).decrypt(ct);
    return new TextDecoder().decode(plain);
  } catch {
    throw new PublicError('Could not decrypt sealed hold invoice blob.');
  }
}

// ---------- Legacy paykit-cap wire (swap-common::paykit_cap) ----------

export interface LegacyParties {
  owner: string;
  provider: string;
}

export interface LegacyRfqConstraints {
  offer_id: string;
  direction: Direction;
  amount_sat: number;
}

export interface LegacyRfq {
  request_id?: string;
  offer_id: string;
  direction: Direction;
  amount_sat: number;
  protocol_version: number;
  features?: string[];
}

export interface LegacySignedQuote {
  request_id?: string;
  quote: WireQuote;
  terms_hash: string;
  signer: string;
  signature: string;
}

export interface LegacyCommitBody {
  script_type: SwapScript;
  quote_id: string;
  direction: Direction;
  payment_hash_hex: string;
  client_claim_pubkey_hex?: string;
  client_refund_pubkey_hex?: string;
  invoice?: string;
  owner_ref?: string;
}

export interface LegacyContractBody {
  accept: SwapAccept;
  invoice_blob_hash?: string;
}

export interface LegacySignedContract {
  commit_hash: string;
  contract: LegacyContractBody;
  contract_hash: string;
  signer: string;
  signature: string;
}

export interface LegacyContractReply {
  signed: LegacySignedContract;
  invoice_blob?: InvoiceBlob;
}

export function legacyTermsHash(parties: LegacyParties, rfq: LegacyRfqConstraints, quote: WireQuote): Uint8Array {
  const cleanQuote = { ...quote };
  delete cleanQuote.request_id;
  return domainHash(LEGACY_TERMS_DOMAIN, {
    owner: parties.owner,
    provider: parties.provider,
    rfq: {
      offer_id: rfq.offer_id,
      direction: rfq.direction,
      amount_sat: rfq.amount_sat,
    },
    quote: cleanQuote,
  });
}

export function legacyCommitHash(termsHashHex: string, commit: LegacyCommitBody): Uint8Array {
  return domainHash(LEGACY_COMMIT_DOMAIN, {
    terms_hash: termsHashHex,
    commit,
  });
}

export function legacyContractHash(commitHashHex: string, contract: LegacyContractBody): Uint8Array {
  return domainHash(LEGACY_CONTRACT_DOMAIN, {
    commit_hash: commitHashHex,
    contract,
  });
}

export function verifyLegacyQuote(
  signed: LegacySignedQuote,
  parties: LegacyParties,
  rfq: LegacyRfqConstraints,
  allowedSignersHex: string[]
): void {
  const signer = signed.signer.toLowerCase();
  if (!allowedSignersHex.map(s => s.toLowerCase()).includes(signer)) {
    throw new PublicError('Signed quote came from an unexpected provider signing key.');
  }
  const hash = legacyTermsHash(parties, rfq, signed.quote);
  if (hex.encode(hash) !== signed.terms_hash.toLowerCase()) {
    throw new PublicError('Signed quote terms_hash does not match the quoted terms.');
  }
  const ok = ed25519.verify(hex.decode(signed.signature), hash, hex.decode(signer));
  if (!ok) throw new PublicError('Provider quote signature verification failed.');
}

export function verifyAndOpenLegacyContract(
  reply: LegacyContractReply,
  expectedCommitHashHex: string,
  allowedSignersHex: string[]
): SwapAccept {
  const { signed, invoice_blob } = reply;
  const signer = signed.signer.toLowerCase();
  if (!allowedSignersHex.map(s => s.toLowerCase()).includes(signer)) {
    throw new PublicError('Signed contract came from an unexpected provider signing key.');
  }
  if (signed.commit_hash.toLowerCase() !== expectedCommitHashHex.toLowerCase()) {
    throw new PublicError('Signed contract commit_hash does not match our commit.');
  }
  const hash = legacyContractHash(signed.commit_hash, signed.contract);
  if (hex.encode(hash) !== signed.contract_hash.toLowerCase()) {
    throw new PublicError('Signed contract contract_hash does not match its body.');
  }
  const ok = ed25519.verify(hex.decode(signed.signature), hash, hex.decode(signer));
  if (!ok) throw new PublicError('Provider contract signature verification failed.');

  const accept: SwapAccept = { ...signed.contract.accept };
  if (signed.contract.invoice_blob_hash) {
    if (!invoice_blob) throw new PublicError('Signed contract expects a sealed hold invoice blob.');
    accept.invoice = openInvoiceBlob(invoice_blob, signed.contract.invoice_blob_hash);
  }
  return accept;
}

// ---------- Capabilities §13.1 v1 wire (paykit-cap-core) ----------

export interface V1Envelope {
  version: 1;
  app_id: string;
  profile: 'swap/1';
  flow_id: string;
  key_generation: number;
}

export interface V1RfqBody {
  offer_id: string;
  dir: Direction;
  from: string;
  to: string;
  amount_sat: string;
}

export interface V1RfqTerms {
  body: V1RfqBody;
  atomicity_min: string;
  respond_by: number;
  valid_until: number;
}

export interface V1QuoteBody {
  quote_id: string;
  offer_id: string;
  dir: Direction;
  amount_sat: string;
  service_fee_sat: string;
  onchain_fee_sat: string;
  total_sat: string;
  htlc_timeout_blocks: number;
  required_confirmations: number;
  fund_within_secs: number;
  lock_profiles: SwapScript[];
}

export interface V1QuoteTerms {
  body: V1QuoteBody;
  atomicity: string;
  valid_until: number;
}

export interface V1Terms {
  owner: string;
  owner_key_generation: number;
  provider: string;
  provider_key_generation: number;
  profile: string;
  flow_id: string;
  rfq: V1RfqTerms;
  quote: V1QuoteTerms;
}

export interface V1RfqMessage extends V1Envelope {
  kind: 'paykit-cap.rfq';
  event_id: string;
  body: V1RfqBody;
  atomicity_min: string;
  respond_by: number;
  valid_until: number;
}

export interface V1QuoteMessage extends V1Envelope {
  kind: 'paykit-cap.quote';
  event_id: string;
  rfq_event_id: string;
  body: V1QuoteBody;
  atomicity: string;
  valid_until: number;
  sig: string;
}

export interface V1CommitBody {
  lock_profile: SwapScript;
  payment_hash: string;
  claim_pubkey?: string;
  refund_pubkey?: string;
  invoice?: string;
  owner_ref?: string;
}

export interface V1CommitMessage extends V1Envelope {
  kind: 'paykit-cap.commit';
  event_id: string;
  quote_event_id: string;
  terms_hash: string;
  body: V1CommitBody;
  quote?: { terms: V1Terms; sig: string };
  sig?: string;
}

export interface V1ContractBody {
  swap_id: string;
  lock_profile: SwapScript;
  onchain_amount_sat: string;
  timeout_block_height: number;
  provider_pubkey: string;
  invoice_blob?: string;
}

export interface V1Lock {
  htlc_address: string;
  htlc_script_hex: string;
  swap_tree?: BoltzSwapTree;
}

export interface V1ContractMessage extends V1Envelope {
  kind: 'paykit-cap.contract';
  event_id: string;
  commit_event_id: string;
  commit_hash: string;
  body: V1ContractBody;
  sig: string;
  invoice_blob?: InvoiceBlob;
  lock: V1Lock;
}

export function onchainEndpointId(network: SwapNetwork, format: 'p2wpkh' | 'p2tr' = 'p2wpkh'): string {
  return 'btc-' + toWireNetwork(network) + '-' + format;
}

export function v1TermsHash(terms: V1Terms): Uint8Array {
  return domainHash(V1_TERMS_DOMAIN, terms);
}

export function v1CommitHash(termsHashHex: string, body: V1CommitBody): Uint8Array {
  return domainHash(V1_COMMIT_DOMAIN, { terms_hash: termsHashHex, body });
}

export function v1ContractHash(commitHashHex: string, body: V1ContractBody): Uint8Array {
  return domainHash(V1_CONTRACT_DOMAIN, { commit_hash: commitHashHex, body });
}

export function v1SignHash(secretKey: Uint8Array, hash32: Uint8Array): string {
  return base64urlnopad.encode(ed25519.sign(hash32, secretKey));
}

export function v1VerifyHash(publicKey: Uint8Array, hash32: Uint8Array, sigB64: string): boolean {
  if (sigB64.includes('=')) return false;
  try {
    const sig = base64urlnopad.decode(sigB64);
    if (sig.length !== 64) return false;
    return ed25519.verify(sig, hash32, publicKey);
  } catch {
    return false;
  }
}

export function buildV1Terms(
  ownerZ32: string,
  rfq: V1RfqMessage,
  providerZ32: string,
  quote: V1QuoteMessage
): V1Terms {
  return {
    owner: ownerZ32,
    owner_key_generation: rfq.key_generation,
    provider: providerZ32,
    provider_key_generation: quote.key_generation,
    profile: rfq.profile,
    flow_id: rfq.flow_id,
    rfq: {
      body: rfq.body,
      atomicity_min: rfq.atomicity_min,
      respond_by: rfq.respond_by,
      valid_until: rfq.valid_until,
    },
    quote: {
      body: quote.body,
      atomicity: quote.atomicity,
      valid_until: quote.valid_until,
    },
  };
}

export function parseSatString(value: string): number {
  if (!/^(?:0|[1-9]\d*)$/.test(value)) throw new PublicError('Invalid integer amount string: ' + value);
  const n = Number(value);
  if (!Number.isSafeInteger(n)) throw new PublicError('Amount exceeds safe integer range.');
  return n;
}

export function verifyV1Quote(
  ownerZ32: string,
  providerZ32: string,
  rfq: V1RfqMessage,
  quote: V1QuoteMessage,
  allowedKeys: Uint8Array[]
): { terms: V1Terms; termsHashHex: string; native: WireQuote; signerHex: string } {
  if (quote.version !== V1_VERSION || quote.profile !== SWAP_PROFILE) {
    throw new PublicError('Unsupported Paykit Capabilities wire version or profile.');
  }
  if (quote.flow_id !== rfq.flow_id || quote.rfq_event_id !== rfq.event_id) {
    throw new PublicError('Quote does not match our RFQ flow or event ID.');
  }
  const terms = buildV1Terms(ownerZ32, rfq, providerZ32, quote);
  const hash = v1TermsHash(terms);
  const matched = allowedKeys.find(pk => v1VerifyHash(pk, hash, quote.sig));
  if (!matched) {
    throw new PublicError('Provider Paykit quote signature verification failed.');
  }
  const serviceFee = parseSatString(quote.body.service_fee_sat);
  const onchainFee = parseSatString(quote.body.onchain_fee_sat);
  const amountSat = parseSatString(quote.body.amount_sat);
  const totalSat = parseSatString(quote.body.total_sat);
  return {
    terms,
    termsHashHex: hex.encode(hash),
    signerHex: hex.encode(matched),
    native: {
      quote_id: quote.body.quote_id,
      offer_id: quote.body.offer_id,
      direction: quote.body.dir,
      amount_sat: amountSat,
      fee_sat: serviceFee + onchainFee,
      service_fee_sat: serviceFee,
      onchain_fee_sat: onchainFee,
      total_sat: totalSat,
      htlc_timeout_blocks: quote.body.htlc_timeout_blocks,
      required_confirmations: quote.body.required_confirmations,
      valid_until_unix: quote.valid_until,
      fund_within_secs: quote.body.fund_within_secs,
      protocol_version: 1,
    },
  };
}

export function verifyAndOpenV1Contract(
  commit: V1CommitMessage,
  terms: V1Terms,
  contract: V1ContractMessage,
  allowedKeys: Uint8Array[]
): { accept: SwapAccept; contractHashHex: string; commitHashHex: string; signerHex: string } {
  if (contract.version !== V1_VERSION || contract.profile !== SWAP_PROFILE) {
    throw new PublicError('Unsupported Paykit Capabilities contract version.');
  }
  if (contract.flow_id !== commit.flow_id || contract.commit_event_id !== commit.event_id) {
    throw new PublicError('Contract does not match our commit flow or event ID.');
  }
  const expectedCommitHash = hex.encode(v1CommitHash(commit.terms_hash, commit.body));
  if (contract.commit_hash.toLowerCase() !== expectedCommitHash) {
    throw new PublicError('Contract commit_hash does not match our commit.');
  }
  const hash = v1ContractHash(contract.commit_hash, contract.body);
  const matched = allowedKeys.find(pk => v1VerifyHash(pk, hash, contract.sig));
  if (!matched) {
    throw new PublicError('Provider Paykit contract signature verification failed.');
  }
  let invoice: string | undefined;
  if (contract.body.invoice_blob) {
    if (!contract.invoice_blob) throw new PublicError('Contract is missing sealed hold invoice blob.');
    invoice = openInvoiceBlob(contract.invoice_blob, contract.body.invoice_blob);
  }
  const accept: SwapAccept = {
    script_type: contract.body.lock_profile,
    swap_tree: contract.lock.swap_tree ?? null,
    quote_id: terms.quote.body.quote_id,
    swap_id: contract.body.swap_id,
    direction: terms.quote.body.dir,
    htlc_script_hex: contract.lock.htlc_script_hex,
    htlc_address: contract.lock.htlc_address,
    onchain_amount_sat: parseSatString(contract.body.onchain_amount_sat),
    timeout_block_height: contract.body.timeout_block_height,
    provider_pubkey_hex: contract.body.provider_pubkey,
    invoice: invoice ?? null,
  };
  return {
    accept,
    commitHashHex: expectedCommitHash,
    contractHashHex: hex.encode(hash),
    signerHex: hex.encode(matched),
  };
}

// ---------- Capability Descriptor & Public Paykit Endpoint Resolution ----------

export interface DescriptorEdge {
  from: string;
  to: string;
  dir: Direction;
  min: string;
  max: string;
  unit: string;
  fee: { base: string; ppm: string; onchain: string };
  atomicity: string;
  lock_profiles: string[];
  sides: string[];
  fund_within_secs: number;
}

export interface SwapCapabilityDescriptor {
  version: number;
  kind: 'paykit-cap.descriptor';
  owner: string;
  app_id: string;
  key_generation: number;
  seq: number;
  created_at: number;
  valid_until: number;
  profiles: Array<{
    profile: string;
    role: string;
    edges: DescriptorEdge[];
    terms: {
      offer_id: string;
      network: WireNetwork;
      htlc_timeout_blocks: number;
      required_confirmations: number;
    };
  }>;
  contact: {
    rfq: string[];
    intro: Array<{ type: string; alpn: string }>;
  };
  sig?: string;
}

/** Verify a signed `paykit-cap.descriptor` under the given Ed25519 public key. */
export function verifyCapabilityDescriptor(descriptor: SwapCapabilityDescriptor, signerPublicKey: Uint8Array): boolean {
  if (descriptor.version !== 1 || descriptor.kind !== 'paykit-cap.descriptor' || !descriptor.sig) {
    return false;
  }
  if (descriptor.sig.includes('=')) return false;
  const unsigned: Record<string, unknown> = { ...descriptor };
  delete unsigned.sig;
  try {
    const sig = base64urlnopad.decode(descriptor.sig);
    if (sig.length !== 64) return false;
    return ed25519.verify(sig, domainInput(DESCRIPTOR_DOMAIN, unsigned), signerPublicKey);
  } catch {
    return false;
  }
}

export function indicativeEdgeFeeSat(edge: DescriptorEdge, amountSat: number): number {
  const base = parseSatString(edge.fee.base);
  const ppm = parseSatString(edge.fee.ppm);
  const onchain = parseSatString(edge.fee.onchain);
  return base + Number((BigInt(amountSat) * BigInt(ppm)) / 1_000_000n) + onchain;
}

export interface ResolvedPaykitEndpoint {
  endpointId: string;
  payload: string;
  source: 'v0.2-app-record' | 'v0-public';
  appId?: string;
}

export interface ResolvedPaykitProfile {
  pubky: string;
  endpointIdHex: string;
  endpoints: ResolvedPaykitEndpoint[];
  swapDescriptor?: {
    descriptor: SwapCapabilityDescriptor;
    signatureVerified: boolean;
    signerSource: 'delegated' | 'root' | 'unverified';
    expired: boolean;
  };
  warnings: string[];
}

function buildPubkyUrls(pubky: string, path: string, gateway: string): string[] {
  const cleanGateway = gateway.trim().replace(/\/+$/, '');
  const cleanPath = path.startsWith('/') ? path : '/' + path;
  const urls: string[] = [];
  if (cleanGateway) {
    // Support direct Pubky homeserver gateway style `<gateway>/<z32><path>` and `https://_pubky.<z32>`
    urls.push(cleanGateway + '/' + pubky + cleanPath);
  }
  urls.push('https://_pubky.' + pubky + cleanPath);
  return [...new Set(urls)];
}

async function tryFetchJson<T>(urls: string[], timeoutMs = 8_000): Promise<T | null> {
  for (const url of urls) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok) continue;
      return (await res.json()) as T;
    } catch {
      // Try next gateway
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

async function tryFetchText(urls: string[], timeoutMs = 6_000): Promise<string | null> {
  for (const url of urls) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok) continue;
      const text = (await res.text()).trim();
      if (text) return text;
    } catch {
      // Try next gateway
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

/**
 * Resolve a Pubky identity's public Paykit endpoints (v0.2 app records + v0 public files)
 * and any signed `swap/1` Capability Descriptor from its Pubky Homeserver.
 */
export async function resolvePaykitProfile(
  rawPubky: string,
  gateway = DEFAULT_PAYKIT_GATEWAY
): Promise<ResolvedPaykitProfile> {
  const pubky = normalizePubky(rawPubky);
  const rootPublicKey = z32Decode(pubky);
  const endpointIdHex = hex.encode(rootPublicKey);
  const endpoints: ResolvedPaykitEndpoint[] = [];
  const warnings: string[] = [];

  // 1) Paykit v0.2: /pub/pubky-dispatch/v1/identity.json -> app records with protocols.paykit.public_endpoints
  const identityDoc = await tryFetchJson<{
    body?: { apps?: Array<{ app_id?: string; id?: string }> };
    apps?: Array<{ app_id?: string; id?: string }>;
  }>(buildPubkyUrls(pubky, DISPATCH_IDENTITY_PATH, gateway));

  const apps = identityDoc?.body?.apps ?? identityDoc?.apps ?? [];
  for (const entry of apps.slice(0, 12)) {
    const appId = entry.app_id ?? entry.id;
    if (!appId || !/^[a-zA-Z0-9._-]{1,64}$/.test(appId)) continue;
    const record = await tryFetchJson<{
      body?: { protocols?: { paykit?: { public_endpoints?: Record<string, string> } } };
      protocols?: { paykit?: { public_endpoints?: Record<string, string> } };
    }>(buildPubkyUrls(pubky, DISPATCH_APPS_PREFIX + appId + '.json', gateway));
    const pub = record?.body?.protocols?.paykit?.public_endpoints ?? record?.protocols?.paykit?.public_endpoints;
    if (pub && typeof pub === 'object') {
      for (const [endpointId, payload] of Object.entries(pub)) {
        if (typeof payload === 'string' && payload.trim()) {
          endpoints.push({ endpointId, payload: payload.trim(), source: 'v0.2-app-record', appId });
        }
      }
    }
  }

  // 2) Fallback: Paykit v0 public endpoint files under /pub/paykit/v0/
  if (endpoints.length === 0) {
    const v0Ids = ['btc-bitcoin-p2wpkh', 'btc-bitcoin-p2tr', 'btc-lightning-bolt11', 'onchain', 'lightning'];
    const fetched = await Promise.all(
      v0Ids.map(async id => {
        const text = await tryFetchText(buildPubkyUrls(pubky, '/pub/paykit/v0/' + id, gateway));
        return text ? { endpointId: id, payload: text, source: 'v0-public' as const } : null;
      })
    );
    for (const item of fetched) {
      if (item) endpoints.push(item);
    }
  }

  // 3) Check for signed Paykit Capabilities swap/1 Descriptor
  let swapDescriptor: ResolvedPaykitProfile['swapDescriptor'];
  const desc = await tryFetchJson<SwapCapabilityDescriptor>(buildPubkyUrls(pubky, DESCRIPTOR_PATH, gateway));
  if (desc && desc.kind === 'paykit-cap.descriptor') {
    const expired = Date.now() / 1000 >= desc.valid_until;
    let signatureVerified = false;
    let signerSource: 'delegated' | 'root' | 'unverified' = 'unverified';

    // Try delegated capability signing key first
    const [delegationRaw, authRaw] = await Promise.all([
      tryFetchJson<SigningKeyDelegation>(buildPubkyUrls(pubky, SIGNING_KEY_PATH, gateway)),
      tryFetchJson<{ noise_public_key?: string; key_generation?: number }>(
        buildPubkyUrls(pubky, NOISE_AUTH_PATH, gateway)
      ),
    ]);
    if (delegationRaw && authRaw?.noise_public_key && authRaw.key_generation === desc.key_generation) {
      try {
        const routingKey = z32Decode(normalizePubky(authRaw.noise_public_key));
        const { signingKey } = verifySigningKeyDelegation(delegationRaw, pubky, desc.key_generation, routingKey);
        if (verifyCapabilityDescriptor(desc, signingKey)) {
          signatureVerified = true;
          signerSource = 'delegated';
        }
      } catch {
        warnings.push('Provider capability signing key delegation did not verify.');
      }
    }
    if (!signatureVerified && verifyCapabilityDescriptor(desc, rootPublicKey)) {
      signatureVerified = true;
      signerSource = 'root';
    }
    swapDescriptor = { descriptor: desc, signatureVerified, signerSource, expired };
  }

  if (endpoints.length === 0 && !swapDescriptor) {
    warnings.push(
      'No public Paykit records were reachable via ' + gateway + '. The identity may not publish public endpoints or the gateway may block CORS.'
    );
  }

  return { pubky, endpointIdHex, endpoints, swapDescriptor, warnings };
}

/** Pick the best on-chain Bitcoin address from a resolved Paykit profile for a given network. */
export function selectOnchainEndpoint(
  profile: ResolvedPaykitProfile,
  network: SwapNetwork
): ResolvedPaykitEndpoint | undefined {
  const rail = toWireNetwork(network);
  const preferred = [
    'btc-' + rail + '-p2tr',
    'btc-' + rail + '-p2wpkh',
    'btc-' + rail + '-p2wsh',
    'onchain',
  ];
  for (const id of preferred) {
    const found = profile.endpoints.find(e => e.endpointId === id);
    if (found) return found;
  }
  return profile.endpoints.find(e => e.endpointId.startsWith('btc-' + rail + '-'));
}

export { jcs };
