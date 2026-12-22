import {
  DEFAULT_PAYKIT_GATEWAY,
  PublicError,
  type NegotiationMode,
  type SwapNetwork,
} from '../shared.js';
import { parseProviderAddress } from '../protocol/z32.js';

export const networks: SwapNetwork[] = ['mainnet', 'testnet', 'signet', 'regtest'];
export const negotiationModes: Array<{ value: NegotiationMode; label: string; detail: string }> = [
  { value: 'auto', label: 'Auto (Paykit preferred)', detail: 'Uses signed Paykit Capabilities swap/1 if advertised, otherwise native' },
  { value: 'paykit-cap-core', label: 'Paykit Capabilities v1', detail: 'Requires signed Capabilities §13.1 quotes and contracts' },
  { value: 'paykit-cap', label: 'Paykit Capabilities (legacy)', detail: 'Requires signed legacy paykit-cap.* quotes and contracts' },
  { value: 'native', label: 'Native Pubky Swap', detail: 'Plain SwapMessage over Iroh direct/1' },
];

export const hostedPages =
  typeof location !== 'undefined' && location.hostname.endsWith('.github.io');

export function openedAsFile(): boolean {
  return typeof location !== 'undefined' && location.protocol === 'file:';
}

export function validateEndpoint(url: string, label: string, allowLoopbackHttp: boolean): string {
  const trimmed = url.trim();
  if (!trimmed) throw new PublicError('Enter a ' + label + ' URL.');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new PublicError('Enter a valid ' + label + ' URL.');
  }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname);
  const ok = parsed.protocol === 'https:' || (allowLoopbackHttp && parsed.protocol === 'http:' && loopback);
  if (!ok) {
    throw new PublicError(
      label + ' URL must use https://' + (allowLoopbackHttp ? ' (or http:// on loopback for regtest).' : '.')
    );
  }
  if (parsed.username || parsed.password || parsed.hash) {
    throw new PublicError(label + ' URL must not contain credentials or a fragment.');
  }
  return parsed.href.replace(/\/+$/, '');
}

export interface SwapConfig {
  network: SwapNetwork;
  provider: string; // bare z32 or z32@relay
  negotiation: NegotiationMode;
  chainUrl: string;
  backupChainUrl?: string;
  paykitGateway: string;
  reverseConfirmations?: number;
}

export function validateSwapConfig(config: SwapConfig): void {
  if (!networks.includes(config.network)) {
    throw new PublicError('Choose mainnet, testnet, signet, or regtest.');
  }
  if (config.provider.trim()) {
    parseProviderAddress(config.provider);
  }
  validateEndpoint(config.chainUrl, 'Esplora API', config.network === 'regtest');
  if (config.backupChainUrl?.trim()) {
    validateEndpoint(config.backupChainUrl, 'Backup Esplora API', config.network === 'regtest');
  }
  if (config.paykitGateway.trim()) {
    validateEndpoint(config.paykitGateway, 'Paykit gateway', true);
  }
  if (
    config.reverseConfirmations !== undefined &&
    (!Number.isInteger(config.reverseConfirmations) ||
      config.reverseConfirmations < 1 ||
      config.reverseConfirmations > 12)
  ) {
    throw new PublicError('Reverse claim confirmations must be between 1 and 12.');
  }
}

export function defaultGateway(): string {
  return DEFAULT_PAYKIT_GATEWAY;
}
