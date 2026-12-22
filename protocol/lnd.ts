import { hex } from '@scure/base';
import { PublicError, type SwapNetwork } from '../shared.js';

export interface LndConfig {
  url: string;
  macaroonHex: string;
  network: SwapNetwork;
}

export interface LndInfo {
  identityPubkey: string;
  alias: string;
  network: string;
  blockHeight: number;
}

const NETWORK_MAP: Record<SwapNetwork, string[]> = {
  mainnet: ['mainnet'],
  testnet: ['testnet', 'testnet3', 'testnet4'],
  signet: ['signet'],
  regtest: ['regtest'],
};

/** Narrowly scoped browser/Node LND REST adapter for optional automated swap execution. */
export class LndRestWallet {
  private readonly baseUrl: string;
  private macaroonHex: string;
  private readonly network: SwapNetwork;

  constructor(config: LndConfig) {
    this.baseUrl = config.url.trim().replace(/\/+$/, '');
    this.macaroonHex = config.macaroonHex.trim().toLowerCase();
    this.network = config.network;
    if (!/^[0-9a-f]+$/.test(this.macaroonHex) || this.macaroonHex.length < 32) {
      throw new PublicError('Enter a valid hex-encoded scoped LND macaroon.');
    }
  }

  private async call<T>(path: string, init?: RequestInit): Promise<T> {
    if (!this.macaroonHex) throw new PublicError('LND wallet session is closed.');
    const res = await fetch(this.baseUrl + path, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        'Grpc-Metadata-macaroon': this.macaroonHex,
        ...(init?.headers ?? {}),
      },
    });
    const text = await res.text();
    if (!res.ok) {
      throw new PublicError('LND REST error (' + res.status + '): ' + text.slice(0, 120));
    }
    return JSON.parse(text) as T;
  }

  async connect(): Promise<LndInfo> {
    const info = await this.call<{
      identity_pubkey: string;
      alias?: string;
      block_height?: number;
      chains?: Array<{ chain: string; network: string }>;
    }>('/v1/getinfo');
    const btcChain = info.chains?.find(c => c.chain === 'bitcoin');
    const nodeNet = btcChain?.network?.toLowerCase() ?? '';
    if (!NETWORK_MAP[this.network].includes(nodeNet)) {
      throw new PublicError('LND node is on ' + (nodeNet || 'unknown') + ', expected ' + this.network + '.');
    }
    return {
      identityPubkey: info.identity_pubkey,
      alias: info.alias ?? '',
      network: nodeNet,
      blockHeight: Number(info.block_height ?? 0),
    };
  }

  async newAddress(): Promise<string> {
    const res = await this.call<{ address: string }>('/v1/newaddress?type=WITNESS_PUBKEY_HASH');
    return res.address;
  }

  async createInvoice(amountSat: number, memo: string, expirySecs = 3600): Promise<{ bolt11: string; paymentHashHex: string }> {
    const res = await this.call<{ payment_request: string; r_hash: string }>('/v1/invoices', {
      method: 'POST',
      body: JSON.stringify({ value: String(amountSat), memo, expiry: String(expirySecs) }),
    });
    const raw = Uint8Array.from(atob(res.r_hash), c => c.charCodeAt(0));
    return { bolt11: res.payment_request, paymentHashHex: hex.encode(raw) };
  }

  async payInvoice(bolt11: string, maxFeeSat: number): Promise<{ preimageHex: string }> {
    const res = await this.call<{ payment_error?: string; payment_preimage?: string }>('/v1/channels/transactions', {
      method: 'POST',
      body: JSON.stringify({
        payment_request: bolt11,
        fee_limit: { fixed: String(maxFeeSat) },
      }),
    });
    if (res.payment_error) throw new PublicError('LND payment error: ' + res.payment_error);
    const raw = res.payment_preimage ? Uint8Array.from(atob(res.payment_preimage), c => c.charCodeAt(0)) : new Uint8Array();
    return { preimageHex: hex.encode(raw) };
  }

  async sendCoins(address: string, amountSat: number, satPerVbyte?: number): Promise<string> {
    const res = await this.call<{ txid: string }>('/v1/transactions', {
      method: 'POST',
      body: JSON.stringify({
        addr: address,
        amount: String(amountSat),
        ...(satPerVbyte ? { sat_per_vbyte: String(satPerVbyte) } : {}),
      }),
    });
    return res.txid;
  }

  close(): void {
    this.macaroonHex = '';
  }
}
