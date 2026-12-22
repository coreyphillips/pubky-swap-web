import { secp256k1 } from '@noble/curves/secp256k1';
import { sha256 } from '@noble/hashes/sha2.js';
import { bech32, bech32m, hex } from '@scure/base';
import { PublicError, type Direction, type SwapNetwork } from '../shared.js';
import type { SwapAccept } from './messages.js';

export const DUST_THRESHOLD = 546;
const SEQUENCE_RBF = 0xfffffffd;

const HRP: Record<SwapNetwork, string> = {
  mainnet: 'bc',
  testnet: 'tb',
  signet: 'tb',
  regtest: 'bcrt',
};

function concat(...arrays: Uint8Array[]): Uint8Array {
  const total = arrays.reduce((sum, arr) => sum + arr.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const arr of arrays) {
    out.set(arr, offset);
    offset += arr.length;
  }
  return out;
}

function u32le(value: number): Uint8Array {
  const buf = new Uint8Array(4);
  new DataView(buf.buffer).setUint32(0, value >>> 0, true);
  return buf;
}

function u64le(value: bigint): Uint8Array {
  const buf = new Uint8Array(8);
  new DataView(buf.buffer).setBigUint64(0, value, true);
  return buf;
}

function writeVarInt(n: number): Uint8Array {
  if (n < 0xfd) return new Uint8Array([n]);
  if (n <= 0xffff) {
    const buf = new Uint8Array(3);
    buf[0] = 0xfd;
    new DataView(buf.buffer).setUint16(1, n, true);
    return buf;
  }
  if (n <= 0xffffffff) {
    const buf = new Uint8Array(5);
    buf[0] = 0xfe;
    new DataView(buf.buffer).setUint32(1, n, true);
    return buf;
  }
  const buf = new Uint8Array(9);
  buf[0] = 0xff;
  new DataView(buf.buffer).setBigUint64(1, BigInt(n), true);
  return buf;
}

function hash256(bytes: Uint8Array): Uint8Array {
  return sha256(sha256(bytes));
}

function reverseBytes(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) out[i] = bytes[bytes.length - 1 - i];
  return out;
}

/** Minimal Bitcoin script number encoding (CScriptNum) for non-negative integers. */
export function encodeScriptNumber(value: number): Uint8Array {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new PublicError('Invalid script number.');
  }
  if (value === 0) return new Uint8Array();
  const bytes: number[] = [];
  let n = value;
  while (n > 0) {
    bytes.push(n & 0xff);
    n = Math.floor(n / 256);
  }
  if (bytes[bytes.length - 1] & 0x80) {
    bytes.push(0x00);
  }
  return new Uint8Array(bytes);
}

function pushScriptInt(value: number): Uint8Array {
  if (value === 0) return new Uint8Array([0x00]);
  if (value >= 1 && value <= 16) return new Uint8Array([0x50 + value]);
  const num = encodeScriptNumber(value);
  return concat(new Uint8Array([num.length]), num);
}

/** Generate a fresh 32-byte preimage and its SHA-256 payment hash. */
export function generatePreimage(): { preimage: Uint8Array; paymentHash: Uint8Array } {
  const preimage = new Uint8Array(32);
  crypto.getRandomValues(preimage);
  return { preimage, paymentHash: sha256(preimage) };
}

/** Generate a fresh compressed secp256k1 keypair for HTLC claim or refund. */
export function generateBranchKeypair(): { secretKey: Uint8Array; publicKey: Uint8Array } {
  const secretKey = secp256k1.utils.randomPrivateKey();
  const publicKey = secp256k1.getPublicKey(secretKey, true);
  return { secretKey, publicKey };
}

/** Compute SHA-256(preimage). */
export function paymentHashOf(preimage: Uint8Array): Uint8Array {
  return sha256(preimage);
}

/**
 * Build the exact P2WSH HTLC redeem script matching `swap-common/src/htlc.rs`:
 * OP_IF OP_SHA256 <payment_hash> OP_EQUALVERIFY <claim_pubkey> OP_CHECKSIG
 * OP_ELSE <timeout> OP_CHECKLOCKTIMEVERIFY OP_DROP <refund_pubkey> OP_CHECKSIG OP_ENDIF
 */
export function buildHtlcScript(
  paymentHash: Uint8Array,
  claimPubkey: Uint8Array,
  refundPubkey: Uint8Array,
  timeout: number
): Uint8Array {
  if (paymentHash.length !== 32) throw new PublicError('Payment hash must be 32 bytes.');
  if (claimPubkey.length !== 33) throw new PublicError('Claim public key must be 33-byte compressed.');
  if (refundPubkey.length !== 33) throw new PublicError('Refund public key must be 33-byte compressed.');
  return concat(
    new Uint8Array([0x63, 0xa8, 0x20]), // OP_IF OP_SHA256 PUSH32
    paymentHash,
    new Uint8Array([0x88, 0x21]), // OP_EQUALVERIFY PUSH33
    claimPubkey,
    new Uint8Array([0xac, 0x67]), // OP_CHECKSIG OP_ELSE
    pushScriptInt(timeout),
    new Uint8Array([0xb1, 0x75, 0x21]), // OP_CLTV OP_DROP PUSH33
    refundPubkey,
    new Uint8Array([0xac, 0x68]) // OP_CHECKSIG OP_ENDIF
  );
}

/** Derive the P2WSH scriptPubKey (OP_0 <SHA256(redeemScript)>) for an HTLC script. */
export function p2wshScriptPubKey(redeemScript: Uint8Array): Uint8Array {
  return concat(new Uint8Array([0x00, 0x20]), sha256(redeemScript));
}

/** Encode a P2WSH HTLC redeem script as a Bech32 segwit-v0 address. */
export function htlcP2wshAddress(redeemScript: Uint8Array, network: SwapNetwork): string {
  const hash = sha256(redeemScript);
  const words = [0, ...bech32.toWords(hash)];
  return bech32.encode(HRP[network], words);
}

/** Decode a native SegWit (v0 P2WPKH/P2WSH) or Taproot (v1 P2TR) address to its scriptPubKey. */
export function addressToScriptPubKey(address: string, network: SwapNetwork): Uint8Array {
  const trimmed = address.trim();
  const expectedHrp = HRP[network];
  let prefix: string;
  let words: number[];
  let isBech32m = false;
  try {
    const decoded = bech32.decode(trimmed as `${string}1${string}`);
    prefix = decoded.prefix;
    words = decoded.words;
  } catch {
    try {
      const decoded = bech32m.decode(trimmed as `${string}1${string}`);
      prefix = decoded.prefix;
      words = decoded.words;
      isBech32m = true;
    } catch {
      throw new PublicError('Enter a native SegWit (bc1q/tb1q) or Taproot (bc1p/tb1p) address for ' + network + '.');
    }
  }
  if (prefix.toLowerCase() !== expectedHrp) {
    throw new PublicError('Address is for another Bitcoin network (expected ' + expectedHrp + '1...).');
  }
  if (!words.length) throw new PublicError('Invalid SegWit address.');
  const version = words[0];
  const program = bech32.fromWords(words.slice(1));
  if (version === 0) {
    if (isBech32m) throw new PublicError('SegWit v0 addresses must use Bech32.');
    if (program.length !== 20 && program.length !== 32) throw new PublicError('Invalid SegWit v0 program length.');
    return concat(new Uint8Array([0x00, program.length]), program);
  }
  if (version === 1) {
    if (!isBech32m) throw new PublicError('Taproot addresses must use Bech32m.');
    if (program.length !== 32) throw new PublicError('Invalid Taproot program length.');
    return concat(new Uint8Array([0x51, 0x20]), program);
  }
  throw new PublicError('Unsupported SegWit witness version.');
}

/** Encode a SegWit v0/v1 scriptPubKey back to its Bech32/Bech32m address. */
export function scriptPubKeyToAddress(spk: Uint8Array, network: SwapNetwork): string {
  const hrp = HRP[network];
  if (spk.length === 22 && spk[0] === 0x00 && spk[1] === 0x14) {
    return bech32.encode(hrp, [0, ...bech32.toWords(spk.subarray(2))]);
  }
  if (spk.length === 34 && spk[0] === 0x00 && spk[1] === 0x20) {
    return bech32.encode(hrp, [0, ...bech32.toWords(spk.subarray(2))]);
  }
  if (spk.length === 34 && spk[0] === 0x51 && spk[1] === 0x20) {
    return bech32m.encode(hrp, [1, ...bech32m.toWords(spk.subarray(2))]);
  }
  throw new PublicError('Unsupported output script.');
}

/**
 * Independently derive the P2WSH contract from our own branch public key and payment hash
 * and verify any script/address the provider returned matches byte-for-byte.
 */
export function verifyP2wshContract(
  accept: SwapAccept,
  direction: Direction,
  paymentHash: Uint8Array,
  ourPubkey: Uint8Array,
  network: SwapNetwork
): { redeemScript: Uint8Array; scriptPubKey: Uint8Array; address: string } {
  if (accept.script_type && accept.script_type !== 'p2wsh') {
    throw new PublicError('Unsupported contract type: ' + accept.script_type);
  }
  let providerPubkey: Uint8Array;
  try {
    providerPubkey = hex.decode(accept.provider_pubkey_hex);
    if (providerPubkey.length !== 33) throw new Error();
    secp256k1.ProjectivePoint.fromHex(providerPubkey);
  } catch {
    throw new PublicError('Provider returned an invalid public key.');
  }
  const [claimPubkey, refundPubkey] =
    direction === 'reverse' ? [ourPubkey, providerPubkey] : [providerPubkey, ourPubkey];
  const redeemScript = buildHtlcScript(paymentHash, claimPubkey, refundPubkey, accept.timeout_block_height);
  const expectedHex = hex.encode(redeemScript);
  if (accept.htlc_script_hex && accept.htlc_script_hex.toLowerCase() !== expectedHex) {
    throw new PublicError('Provider HTLC script does not match our independently derived contract.');
  }
  const address = htlcP2wshAddress(redeemScript, network);
  if (accept.htlc_address && accept.htlc_address !== address) {
    throw new PublicError('Provider HTLC address does not match our independently derived contract.');
  }
  return { redeemScript, scriptPubKey: p2wshScriptPubKey(redeemScript), address };
}

/** Exact conservative vsize of a 1-in/1-out P2WSH HTLC spend, matching `swap-common/src/onchain.rs`. */
export function spendVsize(redeemScript: Uint8Array, destSpk: Uint8Array, isClaim: boolean): number {
  const base = 4 + 1 + 36 + 1 + 4 + 1 + 8 + 1 + destSpk.length + 4;
  const scriptLen = redeemScript.length;
  const scriptVarInt = scriptLen < 0xfd ? 1 : 3;
  let witness = 1 + 1 + 72 + scriptVarInt + scriptLen;
  witness += isClaim ? 1 + 32 + 1 + 1 : 1;
  const weight = base * 4 + witness + 2;
  return Math.ceil(weight / 4);
}

export interface SpendTxParams {
  fundingTxidHex: string;
  fundingVout: number;
  fundingValueSat: number;
  redeemScript: Uint8Array;
  destScriptPubKey: Uint8Array;
  feeSat: number;
  signingSecretKey: Uint8Array;
  spendPath: { kind: 'claim'; preimage: Uint8Array } | { kind: 'refund'; timeoutHeight: number };
}

/**
 * Construct and BIP143-sign a 1-in/1-out segwit-v0 P2WSH HTLC claim or refund transaction.
 * Signals RBF (sequence 0xfffffffd) and sets nLockTime = timeout for refund spends.
 */
export function buildSignedHtlcSpend(params: SpendTxParams): { rawHex: string; txidHex: string; outputSat: number } {
  const outputSat = params.fundingValueSat - params.feeSat;
  if (!Number.isSafeInteger(outputSat) || outputSat < DUST_THRESHOLD) {
    throw new PublicError('Output after miner fee is below dust (' + DUST_THRESHOLD + ' sats).');
  }
  const txidBytes = reverseBytes(hex.decode(params.fundingTxidHex));
  if (txidBytes.length !== 32) throw new PublicError('Invalid funding txid.');

  const version = u32le(2);
  const outpoint = concat(txidBytes, u32le(params.fundingVout));
  const sequence = u32le(SEQUENCE_RBF);
  const locktime = u32le(params.spendPath.kind === 'refund' ? params.spendPath.timeoutHeight : 0);
  const output = concat(u64le(BigInt(outputSat)), writeVarInt(params.destScriptPubKey.length), params.destScriptPubKey);

  // BIP143 segwit v0 sighash (SIGHASH_ALL = 0x01)
  const hashPrevouts = hash256(outpoint);
  const hashSequence = hash256(sequence);
  const scriptCode = concat(writeVarInt(params.redeemScript.length), params.redeemScript);
  const hashOutputs = hash256(output);
  const preimageBytes = concat(
    version,
    hashPrevouts,
    hashSequence,
    outpoint,
    scriptCode,
    u64le(BigInt(params.fundingValueSat)),
    sequence,
    hashOutputs,
    locktime,
    u32le(1) // SIGHASH_ALL
  );
  const sighash = hash256(preimageBytes);
  const sig = secp256k1.sign(sighash, params.signingSecretKey, { lowS: true });
  const derSigWithType = concat(sig.toDERRawBytes(), new Uint8Array([0x01]));

  const witnessItems =
    params.spendPath.kind === 'claim'
      ? [derSigWithType, params.spendPath.preimage, new Uint8Array([0x01]), params.redeemScript]
      : [derSigWithType, new Uint8Array(), params.redeemScript];

  const witness = concat(
    writeVarInt(witnessItems.length),
    ...witnessItems.map(item => concat(writeVarInt(item.length), item))
  );

  const txIn = concat(outpoint, new Uint8Array([0x00]), sequence);
  const nonWitness = concat(version, new Uint8Array([0x01]), txIn, new Uint8Array([0x01]), output, locktime);
  const fullTx = concat(
    version,
    new Uint8Array([0x00, 0x01]), // segwit marker + flag
    new Uint8Array([0x01]),
    txIn,
    new Uint8Array([0x01]),
    output,
    witness,
    locktime
  );
  const txidHex = hex.encode(reverseBytes(hash256(nonWitness)));
  return { rawHex: hex.encode(fullTx), txidHex, outputSat };
}

export interface DecodedBolt11 {
  network: SwapNetwork;
  amountMsat?: bigint;
  paymentHashHex: string;
  timestampUnix: number;
  expirySecs: number;
  expiresAtUnix: number;
  description?: string;
}

function wordsToInt(words: number[]): number {
  let value = 0;
  for (const w of words) value = value * 32 + w;
  return value;
}

function wordsToBytesStrict(words: number[], byteCount: number): Uint8Array {
  const out = new Uint8Array(byteCount);
  let bitBuf = 0;
  let bitLen = 0;
  let idx = 0;
  for (const w of words) {
    bitBuf = (bitBuf << 5) | w;
    bitLen += 5;
    while (bitLen >= 8 && idx < byteCount) {
      bitLen -= 8;
      out[idx++] = (bitBuf >>> bitLen) & 0xff;
    }
  }
  return out;
}

/** Pure TypeScript BOLT 11 invoice decoder (network, exact amount in msat, payment hash, expiry). */
export function decodeBolt11(raw: string): DecodedBolt11 {
  const clean = raw.trim().replace(/^lightning:/i, '').toLowerCase();
  if (!clean.startsWith('ln') || clean.length > 8192) {
    throw new PublicError('Paste a valid BOLT 11 Lightning invoice.');
  }
  let prefix: string;
  let words: number[];
  try {
    const decoded = bech32.decode(clean as `${string}1${string}`, 8192);
    prefix = decoded.prefix;
    words = decoded.words;
  } catch {
    throw new PublicError('Paste a valid BOLT 11 Lightning invoice.');
  }
  let rest = prefix.slice(2);
  let network: SwapNetwork;
  if (rest.startsWith('bcrt')) {
    network = 'regtest';
    rest = rest.slice(4);
  } else if (rest.startsWith('bc')) {
    network = 'mainnet';
    rest = rest.slice(2);
  } else if (rest.startsWith('tbs')) {
    network = 'signet';
    rest = rest.slice(3);
  } else if (rest.startsWith('tb')) {
    network = 'testnet';
    rest = rest.slice(2);
  } else {
    throw new PublicError('Unsupported Lightning invoice network prefix.');
  }

  let amountMsat: bigint | undefined;
  if (rest.length > 0) {
    const match = /^(\d+)([munp]?)$/.exec(rest);
    if (!match) throw new PublicError('Invalid BOLT 11 invoice amount.');
    const num = BigInt(match[1]);
    const mult = match[2];
    if (mult === '') amountMsat = num * 100_000_000_000n;
    else if (mult === 'm') amountMsat = num * 100_000_000n;
    else if (mult === 'u') amountMsat = num * 100_000n;
    else if (mult === 'n') amountMsat = num * 100n;
    else if (mult === 'p') {
      if (num % 10n !== 0n) throw new PublicError('Invoice amount must be in whole millisatoshis.');
      amountMsat = num / 10n;
    }
  }

  // Last 104 5-bit words = 520 bits = 65-byte recoverable signature
  if (words.length < 7 + 104) throw new PublicError('Invoice payload is too short.');
  const data = words.slice(0, words.length - 104);
  const timestampUnix = wordsToInt(data.slice(0, 7));
  let pos = 7;
  let paymentHashHex = '';
  let expirySecs = 3600;
  let description: string | undefined;

  while (pos + 3 <= data.length) {
    const tag = data[pos];
    const len = data[pos + 1] * 32 + data[pos + 2];
    pos += 3;
    if (pos + len > data.length) break;
    const field = data.slice(pos, pos + len);
    pos += len;
    if (tag === 1 && len === 52) {
      paymentHashHex = hex.encode(wordsToBytesStrict(field, 32));
    } else if (tag === 6) {
      expirySecs = wordsToInt(field);
    } else if (tag === 13) {
      const byteLen = Math.floor((len * 5) / 8);
      description = new TextDecoder().decode(wordsToBytesStrict(field, byteLen));
    }
  }

  if (paymentHashHex.length !== 64) {
    throw new PublicError('BOLT 11 invoice is missing its payment hash.');
  }
  return {
    network,
    amountMsat,
    paymentHashHex,
    timestampUnix,
    expirySecs,
    expiresAtUnix: timestampUnix + expirySecs,
    description,
  };
}

export function bitcoinUri(address: string, amountSat: number): string {
  const digits = BigInt(amountSat).toString().padStart(9, '0');
  return 'bitcoin:' + address + '?amount=' + digits.slice(0, -8) + '.' + digits.slice(-8);
}
