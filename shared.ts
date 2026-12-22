export type SwapNetwork = 'mainnet' | 'testnet' | 'signet' | 'regtest';
export type WireNetwork = 'bitcoin' | 'testnet' | 'signet' | 'regtest';
export type Direction = 'reverse' | 'submarine';
export type Mode = 'demo' | 'quotes' | 'wallet' | 'external';
export type NegotiationMode = 'auto' | 'paykit-cap-core' | 'paykit-cap' | 'native';

export const DEFAULT_MAINNET_PROVIDER = 'q9x5sfjbpajdebk45b9jashgb86iem7rnwpmu16px3ens63xzwro';
export const DEFAULT_PAYKIT_GATEWAY = 'https://pkarr.pubky.org';

export function toWireNetwork(network: SwapNetwork): WireNetwork {
  return network === 'mainnet' ? 'bitcoin' : network;
}

export function fromWireNetwork(network: string): SwapNetwork {
  if (network === 'bitcoin' || network === 'mainnet') return 'mainnet';
  if (network === 'testnet' || network === 'signet' || network === 'regtest') return network;
  throw new PublicError('Unsupported Bitcoin network: ' + network);
}

export interface Connection {
  mode: Mode;
  network: SwapNetwork;
  node: 'lnd' | 'standalone' | 'demo';
  provider: string; // bare z32 pubky or label
  providerUri?: string;
  connected: boolean;
  transport: string;
  negotiation: NegotiationMode;
  clientPubky?: string;
  features?: string[];
}

export interface Terms {
  direction: Direction;
  amountSat: number; // on-chain output (reverse) or lightning invoice amount (submarine)
  onchainAmountSat: number; // exact on-chain HTLC lockup
  invoiceSat: number; // exact Lightning invoice amount
  feeSat: number;
  serviceFeeSat: number;
  onchainFeeSat: number;
  confirmations: number;
  timeoutBlocks: number;
  fundWithinSecs?: number;
}

export interface Quote extends Terms {
  quoteId: string;
  offerId: string;
  validUntilUnix: number;
  minSat: number;
  maxSat: number;
  allowed: boolean;
  reason?: string;
  paykitSigned?: boolean;
  termsHash?: string;
}

export interface PaykitProof {
  wire: 'paykit-cap-core' | 'paykit-cap';
  termsHash: string;
  commitHash: string;
  contractHash: string;
  signerKey: string;
  quoteSig: string;
  contractSig: string;
  keyGeneration?: number;
  verified: boolean;
  rawTerms?: unknown;
  rawContract?: unknown;
}

export interface Swap extends Terms {
  id: string;
  quoteId: string;
  createdAt: number; // milliseconds
  state: string;
  expiresAt: number; // milliseconds
  refundHeight: number;
  txid?: string;
  lightningSettlement?: 'provider' | 'wallet';
  action?: 'confirm' | 'checkFunding' | 'attention';
  paykitProof?: PaykitProof;
  payeePubky?: string;
}

export interface Snapshot {
  connection: Connection;
  swaps: Swap[];
}

export interface Engine {
  snapshot(): Snapshot;
  quote(direction: Direction, amountSat: number): Promise<Quote>;
  prepare(direction: Direction, amountSat: number, maxFeeSat: number): Promise<Swap>;
  confirm(id: string): Promise<void>;
  reconnect(): Promise<void>;
  close(): Promise<void>;
}

export class PublicError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}
