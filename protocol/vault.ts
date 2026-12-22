import { ed25519 } from '@noble/curves/ed25519';
import { base64urlnopad, hex } from '@scure/base';
import { PublicError, type Direction, type PaykitProof, type SwapNetwork } from '../shared.js';
import { z32Encode } from './z32.js';

export interface VaultSwapRecord {
  id: string;
  quoteId: string;
  providerPubky: string;
  network: SwapNetwork;
  direction: Direction;
  createdAt: number;
  state: string;
  amountSat: number;
  onchainAmountSat: number;
  invoiceSat: number;
  feeSat: number;
  serviceFeeSat: number;
  onchainFeeSat: number;
  confirmations: number;
  timeoutBlocks: number;
  refundHeight: number;
  expiresAt: number;
  paymentHashHex: string;
  preimageHex?: string; // reverse only
  branchSecretHex: string; // claim key (reverse) or refund key (submarine)
  branchPubkeyHex: string;
  providerPubkeyHex: string;
  htlcScriptHex: string;
  htlcAddress: string;
  destinationAddress: string; // receive address (reverse) or refund address (submarine)
  invoice: string; // hold invoice (reverse) or receiving invoice (submarine)
  fundingTxid?: string;
  fundingVout?: number;
  fundingValueSat?: number;
  fundingHeight?: number;
  claimTxid?: string;
  claimFeeSat?: number;
  claimHeight?: number;
  refundTxid?: string;
  refundHeightConfirmed?: number;
  providerRefunded?: boolean;
  paymentSent?: boolean;
  previouslyFunded?: boolean;
  lastError?: string;
  payeePubky?: string;
  paykitProof?: PaykitProof;
}

export interface VaultState {
  version: 1;
  network: SwapNetwork;
  provider: string; // bare z32 pubky
  identitySecretHex: string; // 32-byte Ed25519 Pubky / Iroh identity secret
  swaps: VaultSwapRecord[];
}

interface EncryptedVaultEnvelope {
  v: 1;
  app: 'pubky-swap-web';
  network: SwapNetwork;
  provider: string;
  salt: string;
  iv: string;
  iterations: number;
  ciphertext: string;
}

const PBKDF2_ITERATIONS = 600_000;
const STORAGE_PREFIX = 'pubky-swap-web:vault:v1:';
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function vaultStorageKey(network: SwapNetwork, providerPubky: string): string {
  return STORAGE_PREFIX + network + ':' + providerPubky.toLowerCase();
}

async function deriveAesKey(passphrase: string, salt: Uint8Array, iterations: number): Promise<CryptoKey> {
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    encoder.encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: new Uint8Array(salt), iterations, hash: 'SHA-256' },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export async function encryptVaultState(state: VaultState, passphrase: string): Promise<string> {
  if (passphrase.length < 12) {
    throw new PublicError('Recovery passphrase must be at least 12 characters.');
  }
  const salt = new Uint8Array(16);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(salt);
  crypto.getRandomValues(iv);
  const key = await deriveAesKey(passphrase, salt, PBKDF2_ITERATIONS);
  const plaintext = encoder.encode(JSON.stringify(state));
  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv: new Uint8Array(iv) }, key, plaintext)
  );
  const envelope: EncryptedVaultEnvelope = {
    v: 1,
    app: 'pubky-swap-web',
    network: state.network,
    provider: state.provider,
    salt: base64urlnopad.encode(salt),
    iv: base64urlnopad.encode(iv),
    iterations: PBKDF2_ITERATIONS,
    ciphertext: base64urlnopad.encode(encrypted),
  };
  return JSON.stringify(envelope);
}

export async function decryptVaultState(
  serialized: string,
  passphrase: string,
  expected: { network: SwapNetwork; provider: string }
): Promise<VaultState> {
  let envelope: EncryptedVaultEnvelope;
  try {
    envelope = JSON.parse(serialized) as EncryptedVaultEnvelope;
  } catch {
    throw new PublicError('The encrypted backup file is malformed.');
  }
  if (envelope.v !== 1 || envelope.app !== 'pubky-swap-web') {
    throw new PublicError('Unrecognized vault backup format.');
  }
  if (envelope.network !== expected.network || envelope.provider.toLowerCase() !== expected.provider.toLowerCase()) {
    throw new PublicError(
      'This vault belongs to ' + envelope.network + ' and provider ' + envelope.provider.slice(0, 10) + '... Switch network/provider in Advanced first.'
    );
  }
  const salt = base64urlnopad.decode(envelope.salt);
  const iv = base64urlnopad.decode(envelope.iv);
  const ciphertext = base64urlnopad.decode(envelope.ciphertext);
  const key = await deriveAesKey(passphrase, salt, envelope.iterations || PBKDF2_ITERATIONS);
  let decrypted: ArrayBuffer;
  try {
    decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: new Uint8Array(iv) }, key, new Uint8Array(ciphertext));
  } catch {
    throw new PublicError('Wrong recovery passphrase or corrupted vault.');
  }
  const state = JSON.parse(decoder.decode(decrypted)) as VaultState;
  if (state.version !== 1 || !state.identitySecretHex || !Array.isArray(state.swaps)) {
    throw new PublicError('Corrupted vault contents.');
  }
  return state;
}

export class EncryptedVault {
  private state: VaultState;
  private passphrase: string;
  private storage?: Storage;
  private lastSerialized: string;

  private constructor(state: VaultState, passphrase: string, serialized: string, storage?: Storage) {
    this.state = state;
    this.passphrase = passphrase;
    this.lastSerialized = serialized;
    this.storage = storage;
  }

  static hasSaved(network: SwapNetwork, provider: string, storage: Storage | undefined = globalThis.localStorage): boolean {
    if (!storage) return false;
    try {
      return storage.getItem(vaultStorageKey(network, provider)) !== null;
    } catch {
      return false;
    }
  }

  static async create(
    params: { network: SwapNetwork; provider: string; passphrase: string; identitySecretHex?: string },
    storage: Storage | undefined = globalThis.localStorage
  ): Promise<EncryptedVault> {
    let secretHex = params.identitySecretHex;
    if (!secretHex) {
      const secret = new Uint8Array(32);
      crypto.getRandomValues(secret);
      secretHex = hex.encode(secret);
    }
    const state: VaultState = {
      version: 1,
      network: params.network,
      provider: params.provider.toLowerCase(),
      identitySecretHex: secretHex,
      swaps: [],
    };
    const serialized = await encryptVaultState(state, params.passphrase);
    if (storage) {
      storage.setItem(vaultStorageKey(params.network, params.provider), serialized);
    }
    return new EncryptedVault(state, params.passphrase, serialized, storage);
  }

  static async open(
    params: { network: SwapNetwork; provider: string; passphrase: string },
    storage: Storage | undefined = globalThis.localStorage
  ): Promise<EncryptedVault> {
    if (!storage) throw new PublicError('Browser storage is unavailable.');
    const serialized = storage.getItem(vaultStorageKey(params.network, params.provider));
    if (!serialized) throw new PublicError('No saved swaps found for this network and provider.');
    const state = await decryptVaultState(serialized, params.passphrase, params);
    return new EncryptedVault(state, params.passphrase, serialized, storage);
  }

  static async restore(
    params: { network: SwapNetwork; provider: string; passphrase: string; backup: string },
    storage: Storage | undefined = globalThis.localStorage
  ): Promise<EncryptedVault> {
    const state = await decryptVaultState(params.backup, params.passphrase, params);
    const serialized = await encryptVaultState(state, params.passphrase);
    if (storage) {
      storage.setItem(vaultStorageKey(params.network, params.provider), serialized);
    }
    return new EncryptedVault(state, params.passphrase, serialized, storage);
  }

  identitySecret(): Uint8Array {
    return hex.decode(this.state.identitySecretHex);
  }

  identityPubky(): string {
    return z32Encode(ed25519.getPublicKey(this.identitySecret()));
  }

  swaps(): VaultSwapRecord[] {
    return this.state.swaps.map(s => ({ ...s }));
  }

  getSwap(id: string): VaultSwapRecord | undefined {
    const found = this.state.swaps.find(s => s.id === id);
    return found ? { ...found } : undefined;
  }

  async upsertSwap(record: VaultSwapRecord): Promise<void> {
    const idx = this.state.swaps.findIndex(s => s.id === record.id);
    if (idx === -1) this.state.swaps.unshift({ ...record });
    else this.state.swaps[idx] = { ...record };
    await this.persist();
  }

  private async persist(): Promise<void> {
    const serialized = await encryptVaultState(this.state, this.passphrase);
    this.lastSerialized = serialized;
    if (this.storage) {
      this.storage.setItem(vaultStorageKey(this.state.network, this.state.provider), serialized);
    }
  }

  exportBackup(): string {
    return this.lastSerialized;
  }

  close(): void {
    this.passphrase = '';
    this.state = { ...this.state, identitySecretHex: '', swaps: [] };
  }
}
