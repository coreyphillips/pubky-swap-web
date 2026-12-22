import {
  DEFAULT_MAINNET_PROVIDER,
  DEFAULT_PAYKIT_GATEWAY,
  type NegotiationMode,
  type SwapNetwork,
} from '../shared.js';
import { esploraDefaults } from '../protocol/esplora.js';
import { PubkySwapRpcClient } from '../protocol/iroh.js';
import { effectiveMinAmountSat, type SwapOffer } from '../protocol/messages.js';
import { parseProviderAddress } from '../protocol/z32.js';
import { validateSwapConfig, type SwapConfig } from './browserSettings.js';

export interface SavedProvider {
  name: string;
  provider: string;
  network: SwapNetwork;
}

const CONFIG_KEY = 'pubky-swap-web:config:v1';
const SAVED_KEY = 'pubky-swap-web:providers:v1';

let memoryConfig: SwapConfig | undefined;
let storageBlocked = false;

export const defaultConfig: SwapConfig = {
  network: 'mainnet',
  provider: DEFAULT_MAINNET_PROVIDER,
  negotiation: 'auto',
  chainUrl: esploraDefaults.mainnet.chainUrl,
  backupChainUrl: esploraDefaults.mainnet.backupChainUrl,
  paykitGateway: DEFAULT_PAYKIT_GATEWAY,
  reverseConfirmations: 1,
};

export function sessionOnly(): boolean {
  return storageBlocked;
}

export function preferredConfig(): SwapConfig {
  if (memoryConfig) return { ...memoryConfig };
  try {
    const raw = localStorage.getItem(CONFIG_KEY);
    if (!raw) return { ...defaultConfig };
    const parsed = JSON.parse(raw) as Partial<SwapConfig>;
    const network: SwapNetwork =
      parsed.network === 'mainnet' || parsed.network === 'testnet' || parsed.network === 'signet' || parsed.network === 'regtest'
        ? parsed.network
        : defaultConfig.network;
    const negotiation: NegotiationMode =
      parsed.negotiation === 'auto' || parsed.negotiation === 'paykit-cap-core' || parsed.negotiation === 'paykit-cap' || parsed.negotiation === 'native'
        ? parsed.negotiation
        : 'auto';
    return {
      network,
      provider:
        typeof parsed.provider === 'string' && parsed.provider.trim()
          ? parsed.provider
          : network === 'mainnet'
            ? DEFAULT_MAINNET_PROVIDER
            : '',
      negotiation,
      chainUrl: typeof parsed.chainUrl === 'string' && parsed.chainUrl ? parsed.chainUrl : esploraDefaults[network].chainUrl,
      backupChainUrl: typeof parsed.backupChainUrl === 'string' && parsed.backupChainUrl ? parsed.backupChainUrl : esploraDefaults[network].backupChainUrl,
      paykitGateway: typeof parsed.paykitGateway === 'string' && parsed.paykitGateway ? parsed.paykitGateway : DEFAULT_PAYKIT_GATEWAY,
      reverseConfirmations:
        typeof parsed.reverseConfirmations === 'number' &&
        Number.isInteger(parsed.reverseConfirmations) &&
        parsed.reverseConfirmations >= 1 &&
        parsed.reverseConfirmations <= 12
          ? parsed.reverseConfirmations
          : 1,
    };
  } catch {
    storageBlocked = true;
    return { ...defaultConfig };
  }
}

export function rememberConfig(next: SwapConfig): SwapConfig {
  validateSwapConfig(next);
  const clean: SwapConfig = {
    network: next.network,
    provider: next.provider.trim(),
    negotiation: next.negotiation,
    chainUrl: next.chainUrl.trim().replace(/\/+$/, ''),
    ...(next.backupChainUrl?.trim() ? { backupChainUrl: next.backupChainUrl.trim().replace(/\/+$/, '') } : {}),
    paykitGateway: next.paykitGateway.trim().replace(/\/+$/, '') || DEFAULT_PAYKIT_GATEWAY,
    reverseConfirmations: next.reverseConfirmations ?? 1,
  };
  memoryConfig = clean;
  try {
    localStorage.setItem(CONFIG_KEY, JSON.stringify(clean));
    storageBlocked = false;
  } catch {
    storageBlocked = true;
  }
  return clean;
}

export function savedProviders(network?: SwapNetwork): SavedProvider[] {
  try {
    const raw = localStorage.getItem(SAVED_KEY);
    if (!raw) return [];
    const list = JSON.parse(raw) as SavedProvider[];
    if (!Array.isArray(list)) return [];
    return network ? list.filter(p => p.network === network) : list;
  } catch {
    return [];
  }
}

export function saveProvider(entry: SavedProvider): SavedProvider[] {
  parseProviderAddress(entry.provider);
  const list = savedProviders();
  const cleanName = entry.name.trim() || entry.provider.slice(0, 10) + '...';
  const next = list.filter(item => !(item.network === entry.network && item.provider === entry.provider.trim()));
  next.unshift({ name: cleanName, provider: entry.provider.trim(), network: entry.network });
  try {
    localStorage.setItem(SAVED_KEY, JSON.stringify(next.slice(0, 32)));
  } catch {
    storageBlocked = true;
  }
  return next;
}

export function removeProvider(network: SwapNetwork, provider: string): SavedProvider[] {
  const next = savedProviders().filter(item => !(item.network === network && item.provider === provider));
  try {
    localStorage.setItem(SAVED_KEY, JSON.stringify(next));
  } catch {
    storageBlocked = true;
  }
  return next;
}

export interface ProviderTestResult {
  pubky: string;
  offer: SwapOffer;
  effectiveMinSat: number;
  supportsPaykitCap: boolean;
  supportsTaproot: boolean;
  supportsSwapList: boolean;
}

/** Open a temporary ephemeral Iroh connection to inspect a provider's live SwapOffer. */
export async function testProviderConnection(network: SwapNetwork, providerUri: string): Promise<ProviderTestResult> {
  const client = new PubkySwapRpcClient({ providerUri, network });
  try {
    const offer = await client.fetchOffer();
    const features = offer.features ?? [];
    return {
      pubky: client.provider.pubky,
      offer,
      effectiveMinSat: effectiveMinAmountSat(offer),
      supportsPaykitCap: features.includes('paykit-cap-v1'),
      supportsTaproot: features.includes('boltz-taproot-v1'),
      supportsSwapList: features.includes('swap-list-v1'),
    };
  } finally {
    await client.close();
  }
}
