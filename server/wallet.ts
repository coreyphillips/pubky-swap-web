import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { hex } from '@scure/base';
import { parse as parseToml } from 'smol-toml';
import {
  DEFAULT_MAINNET_PROVIDER,
  PublicError,
  fromWireNetwork,
  type Direction,
  type Engine,
  type NegotiationMode,
  type Quote,
  type Swap,
  type SwapNetwork,
} from '../shared.js';
import { createEsploraChain, esploraDefaults, type EsploraChain } from '../protocol/esplora.js';
import {
  addressToScriptPubKey,
  buildSignedHtlcSpend,
  decodeBolt11,
  generateBranchKeypair,
  generatePreimage,
  spendVsize,
  verifyP2wshContract,
} from '../protocol/htlc.js';
import { PubkySwapRpcClient, type NegotiatedQuote } from '../protocol/iroh.js';
import { LndRestWallet } from '../protocol/lnd.js';
import {
  effectiveConfirmations,
  effectiveMinAmountSat,
  policyForNetwork,
  validateAccept,
  validateQuote,
  type SwapOffer,
} from '../protocol/messages.js';
import type { VaultSwapRecord } from '../protocol/vault.js';

interface NodeStoreData {
  identitySecretHex: string;
  swaps: VaultSwapRecord[];
}

function loadOrCreateStore(filePath: string): NodeStoreData {
  if (existsSync(filePath)) {
    return JSON.parse(readFileSync(filePath, 'utf8')) as NodeStoreData;
  }
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const secret = new Uint8Array(32);
  crypto.getRandomValues(secret);
  const initial: NodeStoreData = { identitySecretHex: hex.encode(secret), swaps: [] };
  writeStore(filePath, initial);
  return initial;
}

function writeStore(filePath: string, data: NodeStoreData) {
  const tmp = filePath + '.tmp';
  writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  renameSync(tmp, filePath);
}

function expandHome(value: string): string {
  return value.startsWith('~/') && process.env.HOME ? process.env.HOME + value.slice(1) : value;
}

export async function createServerEngine(
  env: Record<string, string | undefined>,
  mode: 'quotes' | 'wallet',
  notify: () => void
): Promise<Engine> {
  let network: SwapNetwork = 'mainnet';
  let providerUri = env.PUBKY_SWAP_PROVIDER?.trim() ?? '';
  let negotiation: NegotiationMode = (env.PUBKY_SWAP_NEGOTIATION as NegotiationMode) || 'auto';
  let storePath = '';
  let chainUrl = '';
  let backupChainUrl: string | undefined;
  let lndUrl = '';
  let macaroonHex = '';

  if (mode === 'wallet') {
    const configPath = env.PUBKY_SWAP_CONFIG;
    if (!configPath) throw new PublicError('Set PUBKY_SWAP_CONFIG to a wallet TOML file.');
    const parsed = parseToml(readFileSync(expandHome(configPath), 'utf8')) as Record<string, unknown>;
    network = fromWireNetwork(String(parsed.network ?? 'regtest'));
    if (network === 'mainnet' && env.PUBKY_SWAP_ALLOW_MAINNET !== '1') {
      throw new PublicError('Mainnet wallet mode requires PUBKY_SWAP_ALLOW_MAINNET=1.');
    }
    providerUri = String(parsed.provider ?? providerUri).trim();
    negotiation = (String(parsed.negotiation ?? negotiation) as NegotiationMode) || 'auto';
    const storage = parsed.storage as Record<string, unknown> | undefined;
    const esplora = parsed.esplora as Record<string, unknown> | undefined;
    const lnd = parsed.lnd as Record<string, unknown> | undefined;
    storePath = expandHome(String(storage?.store ?? ''));
    chainUrl = String(esplora?.url ?? esploraDefaults[network].chainUrl).trim();
    backupChainUrl = esplora?.backup_url ? String(esplora.backup_url).trim() : esploraDefaults[network].backupChainUrl;
    lndUrl = String(lnd?.url ?? '').trim();
    const macaroonFile = lnd?.macaroon_file ? expandHome(String(lnd.macaroon_file)) : '';
    if (!storePath) throw new PublicError('Configure [storage] store in wallet TOML.');
    if (!chainUrl) throw new PublicError('Configure [esplora] url in wallet TOML.');
    if (!lndUrl || !macaroonFile) throw new PublicError('Configure [lnd] url and macaroon_file in wallet TOML.');
    macaroonHex = readFileSync(macaroonFile, 'utf8').trim();
  } else {
    if (env.PUBKY_SWAP_NETWORK) network = fromWireNetwork(env.PUBKY_SWAP_NETWORK);
    if (!providerUri && network === 'mainnet') providerUri = DEFAULT_MAINNET_PROVIDER;
  }

  if (!providerUri) {
    throw new PublicError('Set PUBKY_SWAP_PROVIDER to a Pubky Swap provider z32 ID.');
  }

  const storeData: NodeStoreData = storePath
    ? loadOrCreateStore(storePath)
    : { identitySecretHex: hex.encode(crypto.getRandomValues(new Uint8Array(32))), swaps: [] };

  const rpc = new PubkySwapRpcClient({
    providerUri,
    network,
    identitySecret: hex.decode(storeData.identitySecretHex),
  });

  let chain: EsploraChain | undefined;
  let lnd: LndRestWallet | undefined;
  if (mode === 'wallet') {
    chain = createEsploraChain(backupChainUrl ? [chainUrl, backupChainUrl] : [chainUrl], network);
    await chain.verifyNetwork();
    lnd = new LndRestWallet({ url: lndUrl, macaroonHex, network });
    await lnd.connect();
  }

  let offer: SwapOffer | undefined;
  const cachedQuotes = new Map<string, NegotiatedQuote>();
  const policy = policyForNetwork(network);

  async function refreshOffer() {
    offer = await rpc.fetchOffer();
    notify();
  }

  await refreshOffer().catch(() => {
    // Allow startup even if provider is temporarily unreachable; user can reconnect.
  });

  function toView(r: VaultSwapRecord): Swap {
    return {
      id: r.id,
      quoteId: r.quoteId,
      direction: r.direction,
      amountSat: r.amountSat,
      onchainAmountSat: r.onchainAmountSat,
      invoiceSat: r.invoiceSat,
      feeSat: r.feeSat,
      serviceFeeSat: r.serviceFeeSat,
      onchainFeeSat: r.onchainFeeSat,
      confirmations: r.confirmations,
      timeoutBlocks: r.timeoutBlocks,
      createdAt: r.createdAt,
      state: r.state,
      expiresAt: r.expiresAt,
      refundHeight: r.refundHeight,
      txid: r.claimTxid ?? r.refundTxid ?? r.fundingTxid,
      action: r.state === 'CREATED' ? 'confirm' : undefined,
      paykitProof: r.paykitProof,
      payeePubky: r.payeePubky,
    };
  }

  function save() {
    if (storePath) writeStore(storePath, storeData);
    notify();
  }

  async function quote(direction: Direction, amountSat: number): Promise<Quote> {
      const currentOffer = offer ?? (await rpc.fetchOffer());
      offer = currentOffer;
      const minSat = effectiveMinAmountSat(currentOffer);
      const maxSat = currentOffer.max_amount_sat;
      if (!currentOffer.directions.includes(direction)) {
        return {
          quoteId: '',
          offerId: currentOffer.offer_id,
          direction,
          amountSat,
          onchainAmountSat: amountSat,
          invoiceSat: amountSat,
          feeSat: 0,
          serviceFeeSat: 0,
          onchainFeeSat: 0,
          confirmations: effectiveConfirmations(policy, currentOffer.required_confirmations),
          timeoutBlocks: currentOffer.htlc_timeout_blocks,
          validUntilUnix: currentOffer.valid_until_unix,
          minSat,
          maxSat,
          allowed: false,
          reason: 'Provider does not offer this swap direction.',
        };
      }
      if (amountSat < minSat || amountSat > maxSat) {
        return {
          quoteId: '',
          offerId: currentOffer.offer_id,
          direction,
          amountSat,
          onchainAmountSat: amountSat,
          invoiceSat: amountSat,
          feeSat: 0,
          serviceFeeSat: 0,
          onchainFeeSat: 0,
          confirmations: effectiveConfirmations(policy, currentOffer.required_confirmations),
          timeoutBlocks: currentOffer.htlc_timeout_blocks,
          validUntilUnix: currentOffer.valid_until_unix,
          minSat,
          maxSat,
          allowed: false,
          reason:
            'Enter between ' + minSat.toLocaleString('en-US') + ' and ' + maxSat.toLocaleString('en-US') + ' sats.',
        };
      }
      const negotiated = await rpc.requestQuote({ direction, amountSat, offer: currentOffer, negotiation });
      validateQuote(negotiated.quote, { direction, amount_sat: amountSat }, Math.floor(Date.now() / 1000), policy);
      cachedQuotes.set(negotiated.quote.quote_id, negotiated);
      const q = negotiated.quote;
      return {
        quoteId: q.quote_id,
        offerId: q.offer_id,
        direction: q.direction,
        amountSat: q.amount_sat,
        onchainAmountSat: direction === 'submarine' ? q.total_sat : q.amount_sat,
        invoiceSat: direction === 'reverse' ? q.total_sat : q.amount_sat,
        feeSat: q.fee_sat,
        serviceFeeSat: q.service_fee_sat ?? q.fee_sat,
        onchainFeeSat: q.onchain_fee_sat ?? 0,
        confirmations: effectiveConfirmations(policy, q.required_confirmations),
        timeoutBlocks: q.htlc_timeout_blocks,
        fundWithinSecs: q.fund_within_secs,
        validUntilUnix: q.valid_until_unix,
        minSat,
        maxSat,
        allowed: true,
        paykitSigned: negotiated.mode !== 'native',
        termsHash: negotiated.v1?.termsHashHex ?? negotiated.legacy?.signed.terms_hash,
      };
  }

  return {
    snapshot() {
      return {
        connection: {
          mode,
          network,
          node: mode === 'wallet' ? 'lnd' : 'standalone',
          provider: rpc.provider.pubky,
          providerUri,
          connected: rpc.isConnected() || Boolean(offer),
          transport: rpc.provider.relayUrl ? 'Iroh (custom relay)' : 'Iroh',
          negotiation,
          clientPubky: rpc.clientPubky,
          features: offer?.features ?? [],
        },
        swaps: storeData.swaps.map(toView),
      };
    },
    quote,
    async prepare(direction: Direction, amountSat: number, maxFeeSat: number): Promise<Swap> {
      if (mode !== 'wallet' || !lnd || !chain) {
        throw new PublicError('Start in --wallet mode to create swaps.');
      }
      const q = await quote(direction, amountSat);
      if (!q.allowed || q.feeSat > maxFeeSat) throw new PublicError('Quote fee exceeded limit.');
      const negotiated = cachedQuotes.get(q.quoteId);
      if (!negotiated) throw new PublicError('Quote expired. Request a new quote.');

      const branch = generateBranchKeypair();
      const destAddress = await lnd.newAddress();
      let paymentHashBytes: Uint8Array;
      let preimageHex: string | undefined;
      let invoiceStr = '';

      if (direction === 'reverse') {
        const gen = generatePreimage();
        paymentHashBytes = gen.paymentHash;
        preimageHex = hex.encode(gen.preimage);
      } else {
        const inv = await lnd.createInvoice(amountSat, 'pubky-swap-web submarine', 3600);
        invoiceStr = inv.bolt11;
        paymentHashBytes = hex.decode(inv.paymentHashHex);
      }

      const tip = await chain.currentHeight();
      const committed = await rpc.commitSwap(negotiated, {
        script_type: 'p2wsh',
        quote_id: q.quoteId,
        client_pkarr: rpc.clientPubky,
        direction,
        payment_hash_hex: hex.encode(paymentHashBytes),
        client_claim_pubkey_hex: direction === 'reverse' ? hex.encode(branch.publicKey) : null,
        client_refund_pubkey_hex: direction === 'submarine' ? hex.encode(branch.publicKey) : null,
        invoice: direction === 'submarine' ? invoiceStr : null,
      });

      validateAccept(committed.accept, negotiated.quote, tip, policy);
      const verified = verifyP2wshContract(committed.accept, direction, paymentHashBytes, branch.publicKey, network);
      if (direction === 'reverse') {
        if (!committed.accept.invoice) throw new PublicError('Provider did not return a hold invoice.');
        const decoded = decodeBolt11(committed.accept.invoice);
        if (decoded.paymentHashHex !== hex.encode(paymentHashBytes)) {
          throw new PublicError('Provider hold invoice payment hash does not match ours.');
        }
        if (decoded.amountMsat !== BigInt(q.invoiceSat) * 1000n) {
          throw new PublicError('Provider hold invoice amount does not match the quote.');
        }
        invoiceStr = committed.accept.invoice;
      }

      const record: VaultSwapRecord = {
        id: committed.accept.swap_id,
        quoteId: q.quoteId,
        providerPubky: rpc.provider.pubky,
        network,
        direction,
        createdAt: Date.now(),
        state: 'CREATED',
        amountSat: q.amountSat,
        onchainAmountSat: q.onchainAmountSat,
        invoiceSat: q.invoiceSat,
        feeSat: q.feeSat,
        serviceFeeSat: q.serviceFeeSat,
        onchainFeeSat: q.onchainFeeSat,
        confirmations: q.confirmations,
        timeoutBlocks: q.timeoutBlocks,
        refundHeight: committed.accept.timeout_block_height,
        expiresAt: q.validUntilUnix * 1000,
        paymentHashHex: hex.encode(paymentHashBytes),
        preimageHex,
        branchSecretHex: hex.encode(branch.secretKey),
        branchPubkeyHex: hex.encode(branch.publicKey),
        providerPubkeyHex: committed.accept.provider_pubkey_hex,
        htlcScriptHex: hex.encode(verified.redeemScript),
        htlcAddress: verified.address,
        destinationAddress: destAddress,
        invoice: invoiceStr,
        paykitProof: committed.proof,
      };
      storeData.swaps.unshift(record);
      save();
      return toView(record);
    },
    async confirm(id: string): Promise<void> {
      if (mode !== 'wallet' || !lnd || !chain) throw new PublicError('Wallet mode required.');
      const record = storeData.swaps.find(s => s.id === id);
      if (!record || record.state !== 'CREATED') {
        throw new PublicError('This swap is no longer awaiting approval.', 409);
      }
      if (record.direction === 'submarine') {
        record.state = 'FUNDING';
        save();
        const txid = await lnd.sendCoins(record.htlcAddress, record.onchainAmountSat);
        record.fundingTxid = txid;
        record.state = 'FUNDED';
        save();
      } else {
        record.state = 'PAYING';
        save();
        // Start paying the hold invoice asynchronously while watching for the provider's HTLC lockup.
        const paymentPromise = lnd.payInvoice(record.invoice, Math.max(100, Math.floor(record.invoiceSat * 0.01)));
        const redeemScript = hex.decode(record.htlcScriptHex);
        const spk = addressToScriptPubKey(record.htlcAddress, network);
        const destSpk = addressToScriptPubKey(record.destinationAddress, network);
        void (async () => {
          try {
            for (let attempt = 0; attempt < 120; attempt++) {
              const outputs = await chain!.findOutputs(spk);
              const hit = outputs.find(o => o.value >= record.onchainAmountSat);
              if (hit) {
                record.fundingTxid = hit.txid;
                record.fundingVout = hit.vout;
                record.fundingValueSat = hit.value;
                record.fundingHeight = hit.blockHeight;
                record.state = 'FUNDED';
                save();
                const tip = await chain!.currentHeight();
                const depth = hit.blockHeight ? tip - hit.blockHeight + 1 : 0;
                if (depth >= record.confirmations && record.preimageHex) {
                  const rate = (await chain!.estimateFeeRateSatPerVb(2)) ?? 2;
                  const feeSat = spendVsize(redeemScript, destSpk, true) * rate;
                  const claim = buildSignedHtlcSpend({
                    fundingTxidHex: hit.txid,
                    fundingVout: hit.vout,
                    fundingValueSat: hit.value,
                    redeemScript,
                    destScriptPubKey: destSpk,
                    feeSat,
                    signingSecretKey: hex.decode(record.branchSecretHex),
                    spendPath: { kind: 'claim', preimage: hex.decode(record.preimageHex) },
                  });
                  const txid = await chain!.broadcast(claim.rawHex);
                  record.claimTxid = txid;
                  record.claimFeeSat = feeSat;
                  record.state = 'CLAIM_BROADCAST';
                  save();
                  break;
                }
              }
              await new Promise(r => setTimeout(r, 10_000));
            }
            await paymentPromise;
            record.state = 'CLAIMED';
            save();
          } catch (err) {
            record.lastError = err instanceof Error ? err.message : 'Swap monitoring error';
            save();
          }
        })();
      }
    },
    async reconnect() {
      await refreshOffer();
    },
    async close() {
      chain?.close();
      lnd?.close();
      await rpc.close();
    },
  };
}
