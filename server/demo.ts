import { ed25519 } from '@noble/curves/ed25519';
import { hex } from '@scure/base';
import {
  PublicError,
  type Direction,
  type Engine,
  type PaykitProof,
  type Quote,
  type Swap,
} from '../shared.js';
import { calculateOfferFee } from '../protocol/messages.js';
import {
  SWAP_PROFILE,
  V1_ATOMICITY,
  V1_VERSION,
  buildV1Terms,
  v1CommitHash,
  v1ContractHash,
  v1SignHash,
  v1TermsHash,
  type V1QuoteMessage,
  type V1RfqMessage,
} from '../protocol/paykit.js';
import { z32Encode } from '../protocol/z32.js';

const DEMO_PROVIDER_SECRET = new Uint8Array(32).fill(7);
const DEMO_CLIENT_SECRET = new Uint8Array(32).fill(5);
const DEMO_PROVIDER_PUBKY = z32Encode(ed25519.getPublicKey(DEMO_PROVIDER_SECRET));
const DEMO_CLIENT_PUBKY = z32Encode(ed25519.getPublicKey(DEMO_CLIENT_SECRET));
const DEMO_OFFER_ID = '01010101-0101-0101-0101-010101010101';

function randomHex(length: number) {
  return Array.from(crypto.getRandomValues(new Uint8Array(length)), b => b.toString(16).padStart(2, '0')).join('');
}

function buildDemoPaykitProof(direction: Direction, amountSat: number, fee: { serviceFeeSat: number; onchainFeeSat: number; totalFeeSat: number }, quoteId: string, swapId: string): PaykitProof {
  const now = Math.floor(Date.now() / 1000);
  const flowId = crypto.randomUUID();
  const rfqEventId = crypto.randomUUID();
  const quoteEventId = crypto.randomUUID();
  const rfq: V1RfqMessage = {
    kind: 'paykit-cap.rfq',
    version: V1_VERSION,
    app_id: 'pubky-swap-web',
    profile: SWAP_PROFILE,
    flow_id: flowId,
    key_generation: 1,
    event_id: rfqEventId,
    body: {
      offer_id: DEMO_OFFER_ID,
      dir: direction,
      from: direction === 'reverse' ? 'btc-lightning-bolt11' : 'btc-regtest-p2wpkh',
      to: direction === 'reverse' ? 'btc-regtest-p2wpkh' : 'btc-lightning-bolt11',
      amount_sat: String(amountSat),
    },
    atomicity_min: V1_ATOMICITY,
    respond_by: now + 60,
    valid_until: now + 300,
  };
  const quoteUnsigned: Omit<V1QuoteMessage, 'sig'> = {
    kind: 'paykit-cap.quote',
    version: V1_VERSION,
    app_id: 'pubky-swap',
    profile: SWAP_PROFILE,
    flow_id: flowId,
    key_generation: 1,
    event_id: quoteEventId,
    rfq_event_id: rfqEventId,
    body: {
      quote_id: quoteId,
      offer_id: DEMO_OFFER_ID,
      dir: direction,
      amount_sat: String(amountSat),
      service_fee_sat: String(fee.serviceFeeSat),
      onchain_fee_sat: String(fee.onchainFeeSat),
      total_sat: String(amountSat + fee.totalFeeSat),
      htlc_timeout_blocks: 144,
      required_confirmations: 1,
      fund_within_secs: 300,
      lock_profiles: ['p2wsh', 'taproot_boltz'],
    },
    atomicity: V1_ATOMICITY,
    valid_until: now + 300,
  };
  const terms = buildV1Terms(DEMO_CLIENT_PUBKY, rfq, DEMO_PROVIDER_PUBKY, { ...quoteUnsigned, sig: '' });
  const termsHashBytes = v1TermsHash(terms);
  const termsHash = hex.encode(termsHashBytes);
  const quoteSig = v1SignHash(DEMO_PROVIDER_SECRET, termsHashBytes);
  const commitBody = {
    lock_profile: 'p2wsh' as const,
    payment_hash: randomHex(32),
    ...(direction === 'reverse'
      ? { claim_pubkey: '02' + randomHex(32) }
      : { refund_pubkey: '03' + randomHex(32) }),
  };
  const commitHashBytes = v1CommitHash(termsHash, commitBody);
  const commitHash = hex.encode(commitHashBytes);
  const contractBody = {
    swap_id: swapId,
    lock_profile: 'p2wsh' as const,
    onchain_amount_sat: String(direction === 'submarine' ? amountSat + fee.totalFeeSat : amountSat),
    timeout_block_height: 840_144,
    provider_pubkey: '03' + randomHex(32),
  };
  const contractHashBytes = v1ContractHash(commitHash, contractBody);
  const contractHash = hex.encode(contractHashBytes);
  const contractSig = v1SignHash(DEMO_PROVIDER_SECRET, contractHashBytes);
  return {
    wire: 'paykit-cap-core',
    termsHash,
    commitHash,
    contractHash,
    signerKey: hex.encode(ed25519.getPublicKey(DEMO_PROVIDER_SECRET)),
    quoteSig,
    contractSig,
    keyGeneration: 1,
    verified: true,
    rawTerms: terms,
    rawContract: contractBody,
  };
}

export function createDemo(notify: () => void, stepMs = 2200): Engine {
  const swaps: Swap[] = [];
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const minSat = 10_000;
  const maxSat = 5_000_000;
  const baseFeeSat = 500;
  const feePpm = 2_000;
  const onchainFeeSat = 300;

  async function quote(direction: Direction, amountSat: number): Promise<Quote> {
    const fee = calculateOfferFee(amountSat, baseFeeSat, feePpm, onchainFeeSat);
    const allowed = amountSat >= minSat && amountSat <= maxSat;
    const totalSat = amountSat + fee.totalFeeSat;
    return {
      quoteId: crypto.randomUUID(),
      offerId: DEMO_OFFER_ID,
      direction,
      amountSat,
      onchainAmountSat: direction === 'submarine' ? totalSat : amountSat,
      invoiceSat: direction === 'reverse' ? totalSat : amountSat,
      feeSat: fee.totalFeeSat,
      serviceFeeSat: fee.serviceFeeSat,
      onchainFeeSat: fee.onchainFeeSat,
      confirmations: 1,
      timeoutBlocks: 144,
      fundWithinSecs: 300,
      validUntilUnix: Math.floor(Date.now() / 1000) + 300,
      minSat,
      maxSat,
      allowed,
      paykitSigned: true,
      reason: allowed ? undefined : 'Amount is outside the demo range (10,000 to 5,000,000 sats).',
    };
  }

  function advance(swap: Swap, states: string[]) {
    const timer = setTimeout(() => {
      timers.delete(timer);
      swap.state = states.shift()!;
      if (swap.state === 'FUNDED') swap.txid = randomHex(32);
      if (swap.state === 'CLAIMED') swap.lightningSettlement = 'provider';
      if (states.length) advance(swap, states);
      notify();
    }, stepMs);
    timers.add(timer);
  }

  return {
    snapshot() {
      const now = Date.now();
      for (const swap of swaps) {
        if (swap.action === 'confirm' && swap.expiresAt <= now) {
          delete swap.action;
          swap.state = swap.direction === 'reverse' ? 'EXPIRED' : 'CANCELLED';
        }
      }
      return {
        connection: {
          mode: 'demo',
          network: 'regtest',
          node: 'demo',
          connected: true,
          provider: DEMO_PROVIDER_PUBKY,
          transport: 'Offline demo',
          negotiation: 'paykit-cap-core',
          clientPubky: DEMO_CLIENT_PUBKY,
          features: ['direct-rpc-v1', 'paykit-cap-v1', 'swap-list-v1', 'boltz-taproot-v1'],
        },
        swaps: structuredClone(swaps),
      };
    },
    quote,
    async prepare(direction, amountSat, maxFeeSat) {
      const q = await quote(direction, amountSat);
      if (!q.allowed || q.feeSat > maxFeeSat) {
        throw new PublicError('Check the amount and fee limit.');
      }
      const createdAt = Date.now();
      const id = crypto.randomUUID();
      const paykitProof = buildDemoPaykitProof(
        direction,
        amountSat,
        { serviceFeeSat: q.serviceFeeSat, onchainFeeSat: q.onchainFeeSat, totalFeeSat: q.feeSat },
        q.quoteId,
        id
      );
      const swap: Swap = {
        id,
        quoteId: q.quoteId,
        direction,
        amountSat,
        onchainAmountSat: q.onchainAmountSat,
        invoiceSat: q.invoiceSat,
        feeSat: q.feeSat,
        serviceFeeSat: q.serviceFeeSat,
        onchainFeeSat: q.onchainFeeSat,
        confirmations: q.confirmations,
        timeoutBlocks: q.timeoutBlocks,
        fundWithinSecs: q.fundWithinSecs,
        createdAt,
        expiresAt: createdAt + 600_000,
        state: 'CREATED',
        refundHeight: 840_144,
        action: 'confirm',
        paykitProof,
      };
      swaps.unshift(swap);
      notify();
      return structuredClone(swap);
    },
    async confirm(id) {
      const swap = swaps.find(s => s.id === id);
      if (swap?.action !== 'confirm' || swap.expiresAt <= Date.now()) {
        throw new PublicError('This swap is no longer awaiting confirmation.', 409);
      }
      delete swap.action;
      const reverse = swap.direction === 'reverse';
      swap.state = reverse ? 'PAYING' : 'FUNDING';
      advance(swap, reverse ? ['FUNDED', 'CLAIM_BROADCAST', 'CLAIMED'] : ['FUNDED', 'SETTLED']);
      notify();
    },
    async reconnect() {},
    async close() {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
    },
  };
}
