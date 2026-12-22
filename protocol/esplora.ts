import { sha256 } from '@noble/hashes/sha2.js';
import { hex } from '@scure/base';
import { PublicError, type SwapNetwork } from '../shared.js';

export const esploraDefaults: Record<SwapNetwork, { chainUrl: string; backupChainUrl?: string }> = {
  mainnet: { chainUrl: 'https://mempool.space/api', backupChainUrl: 'https://blockstream.info/api' },
  testnet: { chainUrl: 'https://mempool.space/testnet/api', backupChainUrl: 'https://blockstream.info/testnet/api' },
  signet: { chainUrl: 'https://mempool.space/signet/api' },
  regtest: { chainUrl: '' },
};

const GENESIS_HASHES: Partial<Record<SwapNetwork, string>> = {
  mainnet: '000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f',
  testnet: '000000000933ea01ad0ee984209779baaec3ced90fa3f408719526f8d77f4943',
  signet: '00000008819873e925422c1ff0f99f7cc9bbb232af63a077a480a3633bee1ef6',
};

export interface EsploraUtxo {
  txid: string;
  vout: number;
  value: number;
  confirmed: boolean;
  blockHeight?: number;
}

export interface EsploraSpend {
  spent: boolean;
  txid?: string;
  confirmed?: boolean;
  blockHeight?: number;
}

export interface EsploraChain {
  verifyNetwork(): Promise<void>;
  currentHeight(): Promise<number>;
  findOutputs(scriptPubKey: Uint8Array): Promise<EsploraUtxo[]>;
  findSpender(txid: string, vout: number): Promise<EsploraSpend>;
  getTxStatus(txid: string): Promise<{ confirmed: boolean; blockHeight?: number }>;
  estimateFeeRateSatPerVb(targetBlocks?: number): Promise<number | null>;
  broadcast(rawTxHex: string): Promise<string>;
  invalidateHeight(): void;
  close(): void;
}

interface Backend {
  url: string;
  cooldownUntil: number;
}

function scripthashHex(scriptPubKey: Uint8Array): string {
  const digest = sha256(scriptPubKey);
  const reversed = new Uint8Array(digest.length);
  for (let i = 0; i < digest.length; i++) reversed[i] = digest[digest.length - 1 - i];
  return hex.encode(reversed);
}

class HttpStatusError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

async function fetchText(url: string, init?: RequestInit, timeoutMs = 15_000): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    const text = await res.text();
    if (!res.ok) throw new HttpStatusError(res.status, 'Esplora HTTP ' + res.status + ': ' + text.slice(0, 120));
    return text;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJson<T>(url: string, timeoutMs = 15_000): Promise<T> {
  const text = await fetchText(url, undefined, timeoutMs);
  return JSON.parse(text) as T;
}

export function createEsploraChain(
  urls: string[],
  network: SwapNetwork,
  options: { onHeight?: (height: number) => void; heightCacheMs?: number } = {}
): EsploraChain {
  const cleanUrls = [...new Set(urls.map(u => u.trim().replace(/\/+$/, '')).filter(Boolean))];
  if (!cleanUrls.length) throw new PublicError('At least one Esplora API URL is required.');

  const backends: Backend[] = cleanUrls.map(url => ({ url, cooldownUntil: 0 }));
  const heightCacheMs = options.heightCacheMs ?? 5_000;
  let activeIndex = 0;
  let closed = false;
  let cachedHeight: number | undefined;
  let cachedAt = 0;
  let inFlightHeight: Promise<number> | undefined;

  function invalidateHeight() {
    cachedHeight = undefined;
    cachedAt = 0;
  }

  function order(): number[] {
    const now = Date.now();
    const indices = backends.map((_, i) => (activeIndex + i) % backends.length);
    const ready = indices.filter(i => now >= backends[i].cooldownUntil);
    const cooling = indices
      .filter(i => now < backends[i].cooldownUntil)
      .sort((a, b) => backends[a].cooldownUntil - backends[b].cooldownUntil);
    return [...ready, ...cooling];
  }

  async function run<T>(op: (baseUrl: string) => Promise<T>): Promise<T> {
    if (closed) throw new PublicError('Chain client closed.');
    let lastError: unknown;
    for (const idx of order()) {
      const backend = backends[idx];
      try {
        const result = await op(backend.url);
        activeIndex = idx;
        backend.cooldownUntil = 0;
        return result;
      } catch (err) {
        if (closed) throw err;
        lastError = err;
        invalidateHeight();
        const is429 = err instanceof HttpStatusError && err.status === 429;
        backend.cooldownUntil = Date.now() + (is429 ? 60_000 : 15_000);
      }
    }
    throw lastError;
  }

  function currentHeight(): Promise<number> {
    if (cachedHeight !== undefined && Date.now() - cachedAt < heightCacheMs) {
      return Promise.resolve(cachedHeight);
    }
    if (inFlightHeight) return inFlightHeight;
    const pending = run(async base => {
      const text = await fetchText(base + '/blocks/tip/height');
      const height = Number(text.trim());
      if (!Number.isSafeInteger(height) || height < 0) throw new Error('Invalid block height');
      return height;
    }).then(height => {
      if (!closed) {
        cachedHeight = height;
        cachedAt = Date.now();
        options.onHeight?.(height);
      }
      return height;
    }).finally(() => {
      if (inFlightHeight === pending) inFlightHeight = undefined;
    });
    inFlightHeight = pending;
    return pending;
  }

  return {
    async verifyNetwork() {
      const expectedGenesis = GENESIS_HASHES[network];
      const hash = (await run(base => fetchText(base + '/block-height/0'))).trim().toLowerCase();
      if (expectedGenesis && hash !== expectedGenesis) {
        throw new PublicError('Esplora endpoint is on a different Bitcoin network than ' + network + '.');
      }
      await currentHeight();
    },
    currentHeight,
    async findOutputs(scriptPubKey: Uint8Array): Promise<EsploraUtxo[]> {
      const hash = scripthashHex(scriptPubKey);
      const txs = await run(base =>
        fetchJson<Array<{
          txid: string;
          status?: { confirmed?: boolean; block_height?: number };
          vout: Array<{ scriptpubkey: string; value: number }>;
        }>>(base + '/scripthash/' + hash + '/txs')
      );
      const targetSpkHex = hex.encode(scriptPubKey);
      const results: EsploraUtxo[] = [];
      for (const tx of txs) {
        for (let vout = 0; vout < tx.vout.length; vout++) {
          const out = tx.vout[vout];
          if (out.scriptpubkey.toLowerCase() === targetSpkHex) {
            results.push({
              txid: tx.txid,
              vout,
              value: out.value,
              confirmed: Boolean(tx.status?.confirmed),
              blockHeight: tx.status?.block_height,
            });
          }
        }
      }
      return results;
    },
    async findSpender(txid: string, vout: number): Promise<EsploraSpend> {
      const data = await run(base =>
        fetchJson<{ spent: boolean; txid?: string; status?: { confirmed?: boolean; block_height?: number } }>(
          base + '/tx/' + txid + '/outspend/' + vout
        )
      );
      return {
        spent: Boolean(data.spent),
        txid: data.txid,
        confirmed: data.status?.confirmed,
        blockHeight: data.status?.block_height,
      };
    },
    async getTxStatus(txid: string) {
      const data = await run(base =>
        fetchJson<{ confirmed?: boolean; block_height?: number }>(base + '/tx/' + txid + '/status')
      );
      return { confirmed: Boolean(data.confirmed), blockHeight: data.block_height };
    },
    async estimateFeeRateSatPerVb(targetBlocks = 2): Promise<number | null> {
      try {
        const estimates = await run(base => fetchJson<Record<string, number>>(base + '/fee-estimates'));
        const rate = estimates[String(targetBlocks)] ?? estimates['3'] ?? estimates['6'];
        if (typeof rate === 'number' && Number.isFinite(rate) && rate > 0) {
          return Math.max(1, Math.ceil(rate));
        }
        return null;
      } catch {
        return null;
      }
    },
    async broadcast(rawTxHex: string): Promise<string> {
      const txid = (
        await run(base =>
          fetchText(base + '/tx', { method: 'POST', body: rawTxHex, headers: { 'Content-Type': 'text/plain' } })
        )
      ).trim();
      if (!/^[0-9a-f]{64}$/i.test(txid)) {
        throw new PublicError('Unexpected broadcast response from Esplora.');
      }
      return txid.toLowerCase();
    },
    invalidateHeight,
    close() {
      closed = true;
      invalidateHeight();
      inFlightHeight = undefined;
    },
  };
}
