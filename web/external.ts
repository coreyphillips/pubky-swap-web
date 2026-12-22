import { hex } from '@scure/base';
import {
  PublicError,
  type Direction,
  type Engine,
  type PaykitProof,
  type Swap,
  type Terms,
} from '../shared.js';
import { createEsploraChain, type EsploraChain } from '../protocol/esplora.js';
import {
  DUST_THRESHOLD,
  addressToScriptPubKey,
  bitcoinUri,
  buildSignedHtlcSpend,
  decodeBolt11,
  generateBranchKeypair,
  generatePreimage,
  spendVsize,
  verifyP2wshContract,
} from '../protocol/htlc.js';
import { PubkySwapRpcClient, type NegotiatedQuote } from '../protocol/iroh.js';
import {
  CLAIM_SAFETY_BLOCKS,
  effectiveConfirmations,
  effectiveMinAmountSat,
  policyForNetwork,
  validateAccept,
  validateQuote,
  type SwapOffer,
} from '../protocol/messages.js';
import { deriveGenerationKeys, type PaykitGenerationKeys } from '../protocol/paykit.js';
import { EncryptedVault, type VaultSwapRecord } from '../protocol/vault.js';
import { parseProviderAddress } from '../protocol/z32.js';
import { openedAsFile, validateSwapConfig, type SwapConfig } from './browserSettings.js';

export type SwapInput = { address: string; payeePubky?: string } & (
  | { direction: 'reverse'; amountSat: number }
  | { direction: 'submarine'; invoice: string }
);

export type Review = Terms & {
  address: string;
  invoice?: string;
  payeePubky?: string;
  estimatedClaimSat?: number;
  claimCapSat?: number;
  paykitSigned: boolean;
  termsHash?: string;
  negotiated: NegotiatedQuote;
};

export type UnlockInput = {
  passphrase: string;
  vault: 'create' | 'open' | 'restore';
  backup?: string;
  acceptMainnet?: boolean;
};

export type ExternalSwap = Swap & {
  address: string;
  htlcAddress: string;
  funded: boolean;
  canRefund: boolean;
  claimFeeSat?: number;
  claimCapSat?: number;
  refundCapSat?: number;
  previouslyFunded: boolean;
  deadline?: boolean;
  claimCutoff?: number;
  paymentHash: string;
  fundingTxid?: string;
  fundingHeight?: number;
  claimTxid?: string;
  claimHeight?: number;
  refundTxid?: string;
  refundConfirmationHeight?: number;
  providerRefunded: boolean;
  syncIssue: boolean;
  paymentSent: boolean;
};

export type PaymentInstructions = { value: string; uri: string };
export type ExternalEngine = ReturnType<typeof createExternalEngine>;

export class SwapInputError extends PublicError {
  constructor(readonly field: 'invoice' | 'address' | 'amount' | 'provider', message: string) {
    super(message);
  }
}

export function parseAmount(value: string): number {
  const text = value.trim();
  if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(text)) return NaN;
  const amount = Number(text.replaceAll(',', ''));
  return Number.isSafeInteger(amount) && amount > 0 && amount <= 2_100_000_000_000_000 ? amount : NaN;
}

export function finished(s: { state: string }): boolean {
  return ['CLAIMED', 'SETTLED', 'CANCELLED', 'PAYMENT_FAILED', 'EXPIRED', 'REFUNDED'].includes(s.state);
}

function blocked(): Promise<never> {
  return Promise.reject(new PublicError('Use the browser swap form.'));
}

export function createExternalEngine(
  config: SwapConfig,
  notify: () => void = () => {
    if (typeof window !== 'undefined') window.dispatchEvent(new Event('pubky-swap-change'));
  }
) {
  const { network, provider, negotiation, chainUrl, backupChainUrl, paykitGateway } = config;
  const reverseClaimConfirmations = config.reverseConfirmations ?? 1;
  const parsedProvider = provider.trim() ? parseProviderAddress(provider) : undefined;
  const providerPubky = parsedProvider?.pubky ?? '';
  const policy = policyForNetwork(network);

  let rpc: PubkySwapRpcClient | undefined;
  let chain: EsploraChain | undefined;
  let vault: EncryptedVault | undefined;
  let offer: SwapOffer | undefined;
  let proposal: Review | undefined;
  let closing = false;
  let busy: Promise<unknown> | undefined;
  let polling: Promise<void> | undefined;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let tip: number | undefined;
  let heightUpdatedAt: number | undefined;
  let syncFailed = false;
  const backedUp = new Set<string>();

  async function checked<T>(job: () => Promise<T>, fallback: string): Promise<T> {
    if (closing || busy) throw new PublicError('Wait for the current operation to finish.');
    const pending = Promise.resolve().then(job);
    busy = pending;
    try {
      return await pending;
    } catch (e) {
      if (e instanceof PublicError) throw e;
      throw new PublicError(fallback);
    } finally {
      busy = undefined;
      if (!closing) notify();
    }
  }

  function ensureChain(): EsploraChain {
    validateSwapConfig(config);
    chain ??= createEsploraChain(backupChainUrl ? [chainUrl, backupChainUrl] : [chainUrl], network, {
      onHeight(h) {
        tip = h;
        heightUpdatedAt = Date.now();
      },
    });
    return chain;
  }

  function ensureRpc(): PubkySwapRpcClient {
    if (!provider.trim()) {
      throw new SwapInputError('provider', 'Configure a Pubky Swap provider in Advanced first, or try Offline Demo.');
    }
    rpc ??= new PubkySwapRpcClient({
      providerUri: provider,
      network,
      identitySecret: vault?.identitySecret(),
    });
    return rpc;
  }

  async function reconnect(): Promise<void> {
    if (closing) throw new PublicError('Session closed.');
    const client = ensureRpc();
    await client.connect();
    offer = await client.fetchOffer();
    notify();
  }

  async function sampleHeight(force = false): Promise<number> {
    const c = ensureChain();
    if (force) c.invalidateHeight();
    const h = await c.currentHeight();
    tip = h;
    heightUpdatedAt = Date.now();
    return h;
  }

  function view(r: VaultSwapRecord): ExternalSwap {
    const sub = r.direction === 'submarine';
    const done = finished(r);
    const funded = Boolean(r.fundingTxid);
    const claimCutoff = sub ? undefined : r.refundHeight - CLAIM_SAFETY_BLOCKS;
    const deadline = !done && !sub && tip !== undefined && claimCutoff !== undefined && tip >= claimCutoff;
    const syncIssue = !done && (syncFailed || tip === undefined || (r.fundingHeight ?? 0) > (tip ?? 0));
    const canRefund =
      sub &&
      !done &&
      !syncIssue &&
      funded &&
      tip !== undefined &&
      tip >= r.refundHeight &&
      ['FUNDING', 'FUNDED', 'CREATED'].includes(r.state);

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
      confirmations: sub ? r.confirmations : Math.min(r.confirmations, reverseClaimConfirmations),
      timeoutBlocks: r.timeoutBlocks,
      createdAt: r.createdAt,
      state: r.state,
      expiresAt: r.expiresAt,
      refundHeight: r.refundHeight,
      txid: r.claimTxid ?? r.refundTxid ?? r.fundingTxid,
      address: r.destinationAddress,
      htlcAddress: r.htlcAddress,
      funded,
      canRefund,
      claimFeeSat: r.claimFeeSat,
      claimCapSat: sub ? undefined : 15_000,
      refundCapSat: sub ? 15_000 : undefined,
      previouslyFunded: Boolean(r.previouslyFunded || funded),
      deadline,
      claimCutoff,
      paymentHash: r.paymentHashHex,
      fundingTxid: r.fundingTxid,
      fundingHeight: r.fundingHeight,
      claimTxid: r.claimTxid,
      claimHeight: r.claimHeight,
      refundTxid: r.refundTxid,
      refundConfirmationHeight: r.refundHeightConfirmed,
      providerRefunded: Boolean(r.providerRefunded),
      syncIssue,
      paymentSent: Boolean(r.paymentSent),
      paykitProof: r.paykitProof,
      payeePubky: r.payeePubky,
      action: !done && (syncIssue || deadline || Boolean(r.lastError)) ? 'attention' : undefined,
    };
  }

  function snapshot() {
    const records = vault ? vault.swaps() : [];
    return {
      connection: {
        mode: 'external' as const,
        network,
        node: 'standalone' as const,
        provider: providerPubky,
        providerUri: provider,
        connected: Boolean(rpc?.isConnected()),
        transport: parsedProvider?.relayUrl ? 'Iroh (custom relay)' : 'Iroh',
        negotiation,
        clientPubky: vault?.identityPubky() ?? rpc?.clientPubky,
        features: offer?.features ?? [],
      },
      swaps: records.map(view).sort((a, b) => b.createdAt - a.createdAt),
    };
  }

  /** Poll Esplora for all open swaps, advance states, and broadcast reverse claims automatically. */
  async function tickAll(): Promise<void> {
    if (closing || !vault) return;
    if (polling) return polling;
    polling = (async () => {
      try {
        const c = ensureChain();
        const height = await sampleHeight(true);
        syncFailed = false;
        const records = vault.swaps().filter(r => !finished(r));
        for (const rec of records) {
          await tickSwap(rec, c, height);
        }
      } catch {
        syncFailed = true;
      } finally {
        polling = undefined;
        if (!closing) notify();
      }
    })();
    notify();
    return polling;
  }

  async function tickSwap(rec: VaultSwapRecord, c: EsploraChain, height: number): Promise<void> {
    const htlcSpk = addressToScriptPubKey(rec.htlcAddress, network);
    let dirty = false;

    // 1) Look for HTLC funding output if not confirmed yet
    if (!rec.fundingTxid || !rec.fundingHeight) {
      const outputs = await c.findOutputs(htlcSpk);
      const hit = outputs.find(o => o.value >= rec.onchainAmountSat);
      if (hit) {
        if (rec.fundingTxid !== hit.txid || rec.fundingHeight !== hit.blockHeight) {
          rec.fundingTxid = hit.txid;
          rec.fundingVout = hit.vout;
          rec.fundingValueSat = hit.value;
          rec.fundingHeight = hit.blockHeight;
          rec.previouslyFunded = true;
          if (rec.state === 'PAYING' || rec.state === 'CREATED' || rec.state === 'FUNDING') {
            rec.state = hit.confirmed ? 'FUNDED' : 'FUNDING';
          }
          dirty = true;
        }
      }
    }

    // 2) Check existing claim/refund confirmation
    if (rec.claimTxid && rec.state === 'CLAIM_BROADCAST') {
      const status = await c.getTxStatus(rec.claimTxid);
      if (status.confirmed) {
        rec.claimHeight = status.blockHeight;
        rec.state = 'CLAIMED';
        dirty = true;
      }
    }
    if (rec.refundTxid && rec.state === 'REFUND_BROADCAST') {
      const status = await c.getTxStatus(rec.refundTxid);
      if (status.confirmed) {
        rec.refundHeightConfirmed = status.blockHeight;
        rec.state = 'REFUNDED';
        dirty = true;
      }
    }

    // 3) Check if HTLC output was already spent (provider claim on submarine, or provider refund on reverse)
    if (rec.fundingTxid !== undefined && rec.fundingVout !== undefined && !finished(rec)) {
      const spend = await c.findSpender(rec.fundingTxid, rec.fundingVout);
      if (spend.spent && spend.txid) {
        if (rec.direction === 'submarine' && spend.txid !== rec.refundTxid) {
          rec.claimTxid = spend.txid;
          rec.claimHeight = spend.blockHeight;
          rec.state = 'SETTLED';
          dirty = true;
        } else if (rec.direction === 'reverse' && spend.txid !== rec.claimTxid) {
          rec.refundTxid = spend.txid;
          rec.refundHeightConfirmed = spend.blockHeight;
          rec.providerRefunded = true;
          rec.state = 'REFUNDED';
          dirty = true;
        }
      }
    }

    // 4) Reverse swap: once funding reaches required_confirmations and we have preimage, broadcast claim!
    if (
      rec.direction === 'reverse' &&
      !rec.claimTxid &&
      !rec.providerRefunded &&
      rec.fundingTxid &&
      rec.fundingVout !== undefined &&
      rec.fundingValueSat &&
      rec.fundingHeight &&
      rec.preimageHex
    ) {
      const depth = height - rec.fundingHeight + 1;
      const cutoff = rec.refundHeight - CLAIM_SAFETY_BLOCKS;
      const requiredConfs = Math.min(rec.confirmations, reverseClaimConfirmations);
      if (depth >= requiredConfs && height < cutoff) {
        const redeemScript = hex.decode(rec.htlcScriptHex);
        const destSpk = addressToScriptPubKey(rec.destinationAddress, network);
        const rate = (await c.estimateFeeRateSatPerVb(2)) ?? 2;
        const vsize = spendVsize(redeemScript, destSpk, true);
        const feeSat = Math.min(15_000, vsize * rate);
        const claim = buildSignedHtlcSpend({
          fundingTxidHex: rec.fundingTxid,
          fundingVout: rec.fundingVout,
          fundingValueSat: rec.fundingValueSat,
          redeemScript,
          destScriptPubKey: destSpk,
          feeSat,
          signingSecretKey: hex.decode(rec.branchSecretHex),
          spendPath: { kind: 'claim', preimage: hex.decode(rec.preimageHex) },
        });
        const txid = await c.broadcast(claim.rawHex);
        rec.claimTxid = txid;
        rec.claimFeeSat = feeSat;
        rec.state = 'CLAIM_BROADCAST';
        rec.lastError = undefined;
        dirty = true;
      }
    }

    if (dirty && vault) {
      await vault.upsertSwap(rec);
    }
  }

  async function review(input: SwapInput): Promise<Review> {
    return checked(async () => {
      proposal = undefined;
      if (!provider.trim()) {
        throw new SwapInputError('provider', 'Set a Pubky Swap provider in Advanced first, or try Offline Demo.');
      }
      const address = input.address.trim();
      try {
        addressToScriptPubKey(address, network);
      } catch {
        throw new SwapInputError('address', 'Enter a native SegWit (bc1q/tb1q) or Taproot (bc1p/tb1p) address for ' + network + '.');
      }

      let amountSat: number;
      let invoice: string | undefined;
      if (input.direction === 'submarine') {
        invoice = input.invoice.trim().replace(/^lightning:/i, '');
        const decoded = decodeBolt11(invoice);
        if (decoded.network !== network) {
          throw new SwapInputError('invoice', 'This invoice is for ' + decoded.network + ', not ' + network + '.');
        }
        if (!decoded.amountMsat || decoded.amountMsat % 1000n !== 0n) {
          throw new SwapInputError('invoice', 'Use a fixed-amount BOLT 11 invoice in whole sats.');
        }
        if (decoded.expiresAtUnix * 1000 <= Date.now() + 600_000) {
          throw new SwapInputError('invoice', 'Use a fresh invoice with at least 10 minutes remaining.');
        }
        amountSat = Number(decoded.amountMsat / 1000n);
      } else {
        amountSat = input.amountSat;
        if (!Number.isSafeInteger(amountSat) || amountSat < 1) {
          throw new SwapInputError('amount', 'Enter a positive amount in whole sats.');
        }
      }

      const client = ensureRpc();
      const c = ensureChain();
      const currentOffer = await client.fetchOffer();
      offer = currentOffer;

      const minSat = effectiveMinAmountSat(currentOffer);
      if (amountSat < minSat || amountSat > currentOffer.max_amount_sat) {
        throw new PublicError(
          'Provider requires between ' +
            minSat.toLocaleString('en-US') +
            ' and ' +
            currentOffer.max_amount_sat.toLocaleString('en-US') +
            ' sats.'
        );
      }

      const negotiated = await client.requestQuote({
        direction: input.direction,
        amountSat,
        offer: currentOffer,
        negotiation,
      });
      validateQuote(negotiated.quote, { direction: input.direction, amount_sat: amountSat }, Math.floor(Date.now() / 1000), policy);
      const q = negotiated.quote;

      const terms: Review = {
        direction: input.direction,
        address,
        invoice,
        payeePubky: input.payeePubky,
        amountSat: q.amount_sat,
        onchainAmountSat: input.direction === 'submarine' ? q.total_sat : q.amount_sat,
        invoiceSat: input.direction === 'reverse' ? q.total_sat : q.amount_sat,
        feeSat: q.fee_sat,
        serviceFeeSat: q.service_fee_sat ?? q.fee_sat,
        onchainFeeSat: q.onchain_fee_sat ?? 0,
        confirmations:
          input.direction === 'reverse'
            ? reverseClaimConfirmations
            : effectiveConfirmations(policy, q.required_confirmations),
        timeoutBlocks: q.htlc_timeout_blocks,
        fundWithinSecs: q.fund_within_secs,
        paykitSigned: negotiated.mode !== 'native',
        termsHash: negotiated.v1?.termsHashHex ?? negotiated.legacy?.signed.terms_hash,
        negotiated,
      };

      if (input.direction === 'reverse') {
        const rate = (await c.estimateFeeRateSatPerVb(2)) ?? 2;
        terms.claimCapSat = 15_000;
        terms.estimatedClaimSat = Math.min(terms.claimCapSat, Math.ceil(rate * 155));
        if (terms.estimatedClaimSat + DUST_THRESHOLD >= amountSat) {
          throw new SwapInputError('amount', 'Amount is too small to cover the estimated claim fee.');
        }
      }

      proposal = terms;
      return terms;
    }, 'Unable to fetch a live quote from the provider. Check the provider Pubky ID and try again.');
  }

  function warnBeforeUnload(event: BeforeUnloadEvent) {
    if (!busy && !snapshot().swaps.some(s => !finished(s))) return;
    event.preventDefault();
    event.returnValue = true;
  }

  async function unlock(input: UnlockInput): Promise<void> {
    return checked(async () => {
      if (vault) throw new PublicError('Recovery is already unlocked.');
      if (!providerPubky) throw new PublicError('Configure a provider in Advanced first.');
      if (openedAsFile()) throw new PublicError('Open this app on localhost or HTTPS for recovery storage.');
      if (network === 'mainnet' && input.acceptMainnet !== true) {
        throw new PublicError('Confirm the mainnet warning first.');
      }
      const c = ensureChain();
      await c.verifyNetwork();

      const opened =
        input.vault === 'create'
          ? await EncryptedVault.create({ network, provider: providerPubky, passphrase: input.passphrase })
          : input.vault === 'restore'
            ? await EncryptedVault.restore({
                network,
                provider: providerPubky,
                passphrase: input.passphrase,
                backup: input.backup ?? '',
              })
            : await EncryptedVault.open({ network, provider: providerPubky, passphrase: input.passphrase });

      vault = opened;
      // Rebind RPC with the persistent vault Pubky identity secret
      await rpc?.close();
      rpc = new PubkySwapRpcClient({
        providerUri: provider,
        network,
        identitySecret: opened.identitySecret(),
      });

      if (typeof window !== 'undefined') {
        window.addEventListener('beforeunload', warnBeforeUnload);
      }
      pollTimer = setInterval(() => {
        if (!closing && snapshot().swaps.some(s => !finished(s))) {
          void tickAll();
        }
      }, network === 'regtest' ? 15_000 : 30_000);

      await tickAll();
    }, 'Unable to unlock recovery. Check your passphrase, network, and provider.');
  }

  async function create(reviewed: Review): Promise<string> {
    return checked(async () => {
      if (!vault || !proposal || proposal !== reviewed) {
        throw new PublicError('Unlock recovery and review a fresh quote first.');
      }
      const client = ensureRpc();
      const c = ensureChain();

      // Quotes requested before unlocking the recovery vault used an ephemeral Pubky identity.
      // Paykit signed quotes bind `terms.owner`, so re-quote under the unlocked vault identity
      // (verifying fees did not increase above what the user reviewed) before committing.
      let activeQuote = reviewed.negotiated;
      const nowUnix = Math.floor(Date.now() / 1000);
      if (activeQuote.ownerPubky !== client.clientPubky || activeQuote.quote.valid_until_unix <= nowUnix + 15) {
        const currentOffer = await client.fetchOffer();
        offer = currentOffer;
        const fresh = await client.requestQuote({
          direction: reviewed.direction,
          amountSat: reviewed.amountSat,
          offer: currentOffer,
          negotiation,
        });
        validateQuote(
          fresh.quote,
          { direction: reviewed.direction, amount_sat: reviewed.amountSat },
          Math.floor(Date.now() / 1000),
          policy
        );
        if (fresh.quote.fee_sat > reviewed.feeSat) {
          throw new PublicError('The provider fee increased while unlocking recovery. Select Edit swap to review a fresh quote.');
        }
        activeQuote = fresh;
      }

      const branch = generateBranchKeypair();
      let paymentHashBytes: Uint8Array;
      let preimageHex: string | undefined;
      let invoiceStr = reviewed.invoice ?? '';

      if (reviewed.direction === 'reverse') {
        const gen = generatePreimage();
        paymentHashBytes = gen.paymentHash;
        preimageHex = hex.encode(gen.preimage);
      } else {
        const decoded = decodeBolt11(invoiceStr);
        paymentHashBytes = hex.decode(decoded.paymentHashHex);
      }

      const tipHeight = await sampleHeight(true);
      const committed = await client.commitSwap(activeQuote, {
        script_type: 'p2wsh',
        quote_id: activeQuote.quote.quote_id,
        client_pkarr: client.clientPubky,
        direction: reviewed.direction,
        payment_hash_hex: hex.encode(paymentHashBytes),
        client_claim_pubkey_hex: reviewed.direction === 'reverse' ? hex.encode(branch.publicKey) : null,
        client_refund_pubkey_hex: reviewed.direction === 'submarine' ? hex.encode(branch.publicKey) : null,
        invoice: reviewed.direction === 'submarine' ? invoiceStr : null,
      });

      validateAccept(committed.accept, activeQuote.quote, tipHeight, policy);
      const verified = verifyP2wshContract(
        committed.accept,
        reviewed.direction,
        paymentHashBytes,
        branch.publicKey,
        network
      );

      const expectedInvoiceSat =
        reviewed.direction === 'reverse' ? activeQuote.quote.total_sat : activeQuote.quote.amount_sat;
      const expectedOnchainSat =
        reviewed.direction === 'submarine' ? activeQuote.quote.total_sat : activeQuote.quote.amount_sat;

      let invoiceExpiresAtMs = Date.now() + 3_600_000;
      if (reviewed.direction === 'reverse') {
        if (!committed.accept.invoice) throw new PublicError('Provider did not return a hold invoice.');
        const decoded = decodeBolt11(committed.accept.invoice);
        if (decoded.paymentHashHex !== hex.encode(paymentHashBytes)) {
          throw new PublicError('Provider hold invoice payment hash does not match ours.');
        }
        if (decoded.amountMsat !== BigInt(expectedInvoiceSat) * 1000n) {
          throw new PublicError('Provider hold invoice amount does not match the quote.');
        }
        invoiceStr = committed.accept.invoice;
        invoiceExpiresAtMs = Math.min(decoded.expiresAtUnix * 1000, Date.now() + 3_600_000);
      } else {
        const decoded = decodeBolt11(invoiceStr);
        invoiceExpiresAtMs = Math.min(decoded.expiresAtUnix * 1000 - 600_000, Date.now() + 3_600_000);
      }

      const record: VaultSwapRecord = {
        id: committed.accept.swap_id,
        quoteId: activeQuote.quote.quote_id,
        providerPubky,
        network,
        direction: reviewed.direction,
        createdAt: Date.now(),
        state: reviewed.direction === 'reverse' ? 'PAYING' : 'CREATED',
        amountSat: activeQuote.quote.amount_sat,
        onchainAmountSat: expectedOnchainSat,
        invoiceSat: expectedInvoiceSat,
        feeSat: activeQuote.quote.fee_sat,
        serviceFeeSat: activeQuote.quote.service_fee_sat ?? activeQuote.quote.fee_sat,
        onchainFeeSat: activeQuote.quote.onchain_fee_sat ?? 0,
        confirmations:
          reviewed.direction === 'reverse'
            ? reverseClaimConfirmations
            : effectiveConfirmations(policy, activeQuote.quote.required_confirmations),
        timeoutBlocks: activeQuote.quote.htlc_timeout_blocks,
        refundHeight: committed.accept.timeout_block_height,
        expiresAt: Math.max(activeQuote.quote.valid_until_unix * 1000, invoiceExpiresAtMs),
        paymentHashHex: hex.encode(paymentHashBytes),
        preimageHex,
        branchSecretHex: hex.encode(branch.secretKey),
        branchPubkeyHex: hex.encode(branch.publicKey),
        providerPubkeyHex: committed.accept.provider_pubkey_hex,
        htlcScriptHex: hex.encode(verified.redeemScript),
        htlcAddress: verified.address,
        destinationAddress: reviewed.address,
        invoice: invoiceStr,
        payeePubky: reviewed.payeePubky,
        paykitProof: committed.proof,
      };
      await vault.upsertSwap(record);
      proposal = undefined;
      return record.id;
    }, 'Could not create or verify the swap contract. Check history before retrying.');
  }

  function backup(): string {
    if (!vault || closing) throw new PublicError('Unlock recovery to export your backup.');
    for (const s of vault.swaps()) backedUp.add(s.id);
    return vault.exportBackup();
  }

  async function markPaymentSent(id: string): Promise<void> {
    if (!vault || closing) throw new PublicError('Unlock recovery first.');
    const rec = vault.getSwap(id);
    if (!rec) throw new PublicError('Swap not found.');
    rec.paymentSent = true;
    await vault.upsertSwap(rec);
    notify();
  }

  async function payment(id: string): Promise<PaymentInstructions> {
    return checked(async () => {
      if (!vault) throw new PublicError('Unlock recovery first.');
      const rec = vault.getSwap(id);
      if (!rec) throw new PublicError('Swap not found.');
      if (rec.paymentSent) throw new PublicError('You marked this payment as sent. Do not pay again.');
      if (!backedUp.has(id)) throw new PublicError('Save your encrypted recovery backup before paying.');
      if (Date.now() >= rec.expiresAt) throw new PublicError('The payment window has expired.');
      await tickAll();
      const fresh = vault.getSwap(id);
      if (!fresh || fresh.fundingTxid || fresh.previouslyFunded) {
        throw new PublicError('Funding has already been detected. Do not pay again.');
      }
      if (fresh.direction === 'reverse') {
        return { value: fresh.invoice, uri: 'lightning:' + fresh.invoice };
      }
      return { value: fresh.htlcAddress, uri: bitcoinUri(fresh.htlcAddress, fresh.onchainAmountSat) };
    }, 'Could not verify a safe payment window. Check your wallet before paying.');
  }

  async function refund(id: string, verifiedUnpaid: boolean): Promise<void> {
    return checked(async () => {
      if (!vault || !verifiedUnpaid) {
        throw new PublicError('Confirm the invoice is unpaid with no payment pending.');
      }
      const c = ensureChain();
      const height = await sampleHeight(true);
      const rec = vault.getSwap(id);
      if (!rec || rec.direction !== 'submarine' || !rec.fundingTxid || rec.fundingVout === undefined || !rec.fundingValueSat) {
        throw new PublicError('No funded submarine deposit found to refund.');
      }
      if (height < rec.refundHeight) {
        throw new PublicError('Refund timelock has not been reached yet (block ' + rec.refundHeight + ').');
      }
      const redeemScript = hex.decode(rec.htlcScriptHex);
      const destSpk = addressToScriptPubKey(rec.destinationAddress, network);
      const rate = (await c.estimateFeeRateSatPerVb(3)) ?? 2;
      const feeSat = Math.min(15_000, spendVsize(redeemScript, destSpk, false) * rate);
      const tx = buildSignedHtlcSpend({
        fundingTxidHex: rec.fundingTxid,
        fundingVout: rec.fundingVout,
        fundingValueSat: rec.fundingValueSat,
        redeemScript,
        destScriptPubKey: destSpk,
        feeSat,
        signingSecretKey: hex.decode(rec.branchSecretHex),
        spendPath: { kind: 'refund', timeoutHeight: rec.refundHeight },
      });
      const txid = await c.broadcast(tx.rawHex);
      rec.refundTxid = txid;
      rec.state = 'REFUND_BROADCAST';
      await vault.upsertSwap(rec);
    }, 'Unable to broadcast refund transaction. Check the Bitcoin network and try again.');
  }

  function paykitIdentity(): PaykitGenerationKeys | undefined {
    if (!vault) return undefined;
    return deriveGenerationKeys(vault.identitySecret(), 1);
  }

  async function close(): Promise<void> {
    if (closing) return;
    closing = true;
    clearInterval(pollTimer);
    if (typeof window !== 'undefined') {
      window.removeEventListener('beforeunload', warnBeforeUnload);
    }
    await Promise.allSettled([busy, polling]);
    await rpc?.close();
    chain?.close();
    vault?.close();
    vault = undefined;
    rpc = undefined;
    chain = undefined;
  }

  return {
    snapshot,
    close,
    reconnect,
    refresh: tickAll,
    quote: blocked,
    prepare: blocked,
    confirm: blocked,
    config: Object.freeze({ ...config }),
    review,
    unlock,
    create,
    backup,
    payment,
    markPaymentSent,
    refund,
    paykitIdentity,
    paykitGateway,
    get unlocked() {
      return Boolean(vault) && !closing;
    },
    get working() {
      return Boolean(busy);
    },
    get currentHeight() {
      return tip;
    },
    get heightUpdatedAt() {
      return heightUpdatedAt;
    },
    get refreshing() {
      return Boolean(polling);
    },
    get syncIssue() {
      return Boolean(vault) && (syncFailed || tip === undefined);
    },
    async hasVault() {
      return providerPubky ? EncryptedVault.hasSaved(network, providerPubky) : false;
    },
  } satisfies Engine & Record<string, unknown>;
}
