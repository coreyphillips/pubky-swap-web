import { PublicError, type Direction, type SwapNetwork, type WireNetwork } from '../shared.js';

export const PROTOCOL_VERSION = 1;
export const SWAP_LIST_FEATURE = 'swap-list-v1';
export const PAYKIT_CAP_FEATURE = 'paykit-cap-v1';
export const BOLTZ_TAPROOT_FEATURE = 'boltz-taproot-v1';
export const DIRECT_RPC_FEATURE = 'direct-rpc-v1';
export const CLAIMABLE_HINT_FEATURE = 'claimable-hint-v1';

export const MIN_AMOUNT_FEE_MULTIPLE = 10;
export const MAX_QUOTE_VALIDITY_SECS = 3_600;
export const MAX_FUND_WITHIN_SECS = 3_600;
export const ACCEPT_TIMEOUT_SLACK_BLOCKS = 6;
export const MIN_MAINNET_CONFIRMATIONS = 2;
export const MAX_REQUIRED_CONFIRMATIONS = 12;
export const DEFAULT_MAX_SWAP_FEE_BPS = 500;
export const CLAIM_SAFETY_BLOCKS = 12;

export type SwapScript = 'p2wsh' | 'taproot_boltz';

export interface BoltzTapLeaf {
  version: number;
  output: string;
}

export interface BoltzSwapTree {
  claimLeaf: BoltzTapLeaf;
  refundLeaf: BoltzTapLeaf;
}

export interface SwapOffer {
  request_id?: string;
  offer_id: string;
  provider_pkarr: string;
  network: WireNetwork;
  directions: Direction[];
  min_amount_sat: number;
  max_amount_sat: number;
  base_fee_sat: number;
  fee_ppm: number;
  required_confirmations: number;
  htlc_timeout_blocks: number;
  lightning_node_id?: string | null;
  valid_until_unix: number;
  fund_within_secs?: number;
  onchain_fee_sat?: number;
  fee_rate_sat_vb?: number;
  protocol_version?: number;
  features?: string[];
}

export interface QuoteRequest {
  request_id?: string;
  offer_id: string;
  client_pkarr: string;
  direction: Direction;
  amount_sat: number;
  protocol_version?: number;
  features?: string[];
}

export interface WireQuote {
  request_id?: string;
  quote_id: string;
  offer_id: string;
  direction: Direction;
  amount_sat: number;
  fee_sat: number;
  service_fee_sat?: number;
  onchain_fee_sat?: number;
  fee_rate_sat_vb?: number;
  total_sat: number;
  htlc_timeout_blocks: number;
  required_confirmations: number;
  valid_until_unix: number;
  fund_within_secs?: number;
  protocol_version?: number;
}

export interface SwapRequest {
  script_type?: SwapScript;
  quote_id: string;
  client_pkarr: string;
  direction: Direction;
  payment_hash_hex: string;
  client_claim_pubkey_hex?: string | null;
  client_refund_pubkey_hex?: string | null;
  invoice?: string | null;
  owner_ref?: string | null;
}

export interface SwapAccept {
  script_type?: SwapScript;
  swap_tree?: BoltzSwapTree | null;
  quote_id: string;
  swap_id: string;
  direction: Direction;
  htlc_script_hex?: string;
  htlc_address?: string;
  onchain_amount_sat: number;
  timeout_block_height: number;
  provider_pubkey_hex: string;
  invoice?: string | null;
}

export interface SwapStatusRequest {
  request_id?: string;
  swap_id?: string | null;
  quote_id?: string | null;
}

export interface SwapStatusSnapshot {
  request_id?: string;
  accept: SwapAccept;
  network: WireNetwork;
  state: string;
  funding_txid_hex?: string | null;
  funding_vout?: number | null;
  spend_txid_hex?: string | null;
  claim_observed_txid_hex?: string | null;
  required_confirmations: number;
  updated_at_unix: number;
  observed_at_unix: number;
  created_at_unix?: number;
  payment_hash_hex?: string;
  owner_ref?: string | null;
  claimable?: boolean;
}

export interface SwapListRequest {
  request_id?: string;
  cursor?: string | null;
  limit?: number | null;
  active_only?: boolean;
}

export interface SwapList {
  request_id?: string;
  snapshots: SwapStatusSnapshot[];
  next_cursor?: string | null;
}

export interface Reject {
  code?: string;
  request_id?: string;
  swap_id?: string | null;
  quote_id?: string | null;
  reason: string;
}

export type SwapMessage =
  | ({ type: 'Offer' } & SwapOffer)
  | { type: 'OfferRequest'; request_id?: string }
  | ({ type: 'QuoteRequest' } & QuoteRequest)
  | ({ type: 'Quote' } & WireQuote)
  | ({ type: 'SwapRequest' } & SwapRequest)
  | ({ type: 'SwapAccept' } & SwapAccept)
  | ({ type: 'SwapStatusRequest' } & SwapStatusRequest)
  | ({ type: 'SwapStatusSnapshot' } & SwapStatusSnapshot)
  | ({ type: 'SwapListRequest' } & SwapListRequest)
  | ({ type: 'SwapList' } & SwapList)
  | ({ type: 'Reject' } & Reject);

export interface ClientPolicy {
  minRequiredConfirmations: number;
  maxRequiredConfirmations: number;
  maxFeeBps: number;
  maxTotalSat: number;
}

export function policyForNetwork(network: SwapNetwork): ClientPolicy {
  return {
    minRequiredConfirmations: network === 'mainnet' ? MIN_MAINNET_CONFIRMATIONS : 1,
    maxRequiredConfirmations: MAX_REQUIRED_CONFIRMATIONS,
    maxFeeBps: DEFAULT_MAX_SWAP_FEE_BPS,
    maxTotalSat: Number.MAX_SAFE_INTEGER,
  };
}

export function effectiveConfirmations(policy: ClientPolicy, quoted: number): number {
  return Math.max(quoted, policy.minRequiredConfirmations);
}

/** Exact integer fee calculation matching `SwapOffer::quote_fee`. */
export function calculateOfferFee(
  amountSat: number,
  baseFeeSat: number,
  feePpm: number,
  onchainFeeSat: number
): { serviceFeeSat: number; onchainFeeSat: number; totalFeeSat: number } {
  const proportional = Number((BigInt(amountSat) * BigInt(feePpm)) / 1_000_000n);
  const serviceFeeSat = baseFeeSat + proportional;
  return {
    serviceFeeSat,
    onchainFeeSat,
    totalFeeSat: serviceFeeSat + onchainFeeSat,
  };
}

export function effectiveMinAmountSat(offer: Pick<SwapOffer, 'min_amount_sat' | 'onchain_fee_sat'>): number {
  return Math.max(offer.min_amount_sat, (offer.onchain_fee_sat ?? 0) * MIN_AMOUNT_FEE_MULTIPLE);
}

/** Validate a provider quote against our request and client safety policy. */
export function validateQuote(
  quote: WireQuote,
  request: { direction: Direction; amount_sat: number; offer_id?: string },
  nowUnix: number,
  policy: ClientPolicy
): void {
  if (!quote.quote_id) throw new PublicError('Provider returned a quote without a quote ID.');
  if ((quote.protocol_version ?? 0) > PROTOCOL_VERSION) {
    throw new PublicError('Provider speaks a newer protocol version than this client supports.');
  }
  if (quote.direction !== request.direction) {
    throw new PublicError('Provider returned a quote for the wrong swap direction.');
  }
  if (quote.amount_sat !== request.amount_sat) {
    throw new PublicError('Provider returned a quote for a different amount.');
  }
  if (!quote.valid_until_unix) {
    throw new PublicError('Provider quote has no expiry.');
  }
  if (nowUnix >= quote.valid_until_unix) {
    throw new PublicError('Provider quote has already expired.');
  }
  if (quote.valid_until_unix - nowUnix > MAX_QUOTE_VALIDITY_SECS) {
    throw new PublicError('Provider quote validity window is too long.');
  }
  if ((quote.fund_within_secs ?? 0) > MAX_FUND_WITHIN_SECS) {
    throw new PublicError('Provider funding deadline exceeds policy limit.');
  }
  if (quote.total_sat !== quote.amount_sat + quote.fee_sat) {
    throw new PublicError('Provider quote total does not match amount plus fee.');
  }
  const service = quote.service_fee_sat ?? 0;
  const onchain = quote.onchain_fee_sat ?? 0;
  if ((service > 0 || onchain > 0) && service + onchain !== quote.fee_sat) {
    throw new PublicError('Provider fee breakdown does not sum to total fee.');
  }
  const maxFee = Math.floor((quote.amount_sat * policy.maxFeeBps) / 10_000);
  if (quote.fee_sat > maxFee) {
    throw new PublicError(
      'Provider fee (' + quote.fee_sat.toLocaleString('en-US') + ' sats) exceeds the ' +
      (policy.maxFeeBps / 100).toFixed(1) + '% safety limit.'
    );
  }
  if (quote.total_sat > policy.maxTotalSat) {
    throw new PublicError('Quote total exceeds configured maximum.');
  }
  if (quote.required_confirmations < 1) {
    throw new PublicError('Provider requested fewer than 1 confirmation.');
  }
  if (quote.required_confirmations > policy.maxRequiredConfirmations) {
    throw new PublicError('Provider requested too many confirmations.');
  }
}

/** Validate a provider swap acceptance against our agreed quote and current block height. */
export function validateAccept(
  accept: SwapAccept,
  quote: WireQuote,
  tipHeight: number | undefined,
  policy: ClientPolicy
): void {
  if (!accept.swap_id) throw new PublicError('Provider acceptance is missing a swap ID.');
  if (accept.quote_id !== quote.quote_id) {
    throw new PublicError('Provider acceptance references a different quote.');
  }
  if (accept.direction !== quote.direction) {
    throw new PublicError('Provider acceptance has the wrong swap direction.');
  }
  const expectedOnchain = quote.direction === 'submarine' ? quote.total_sat : quote.amount_sat;
  if (accept.onchain_amount_sat !== expectedOnchain) {
    throw new PublicError('Provider on-chain lockup amount does not match the quote.');
  }
  if (tipHeight !== undefined) {
    const expectedTimeout = tipHeight + quote.htlc_timeout_blocks;
    if (Math.abs(accept.timeout_block_height - expectedTimeout) > ACCEPT_TIMEOUT_SLACK_BLOCKS) {
      throw new PublicError('Provider HTLC timeout height diverges from the quoted window.');
    }
    const minConfirmations = effectiveConfirmations(policy, quote.required_confirmations);
    if (accept.direction === 'reverse' && accept.timeout_block_height <= tipHeight + minConfirmations + CLAIM_SAFETY_BLOCKS) {
      throw new PublicError('Provider HTLC timeout does not leave enough blocks to safely claim.');
    }
  }
}

export function formatRejectMessage(reject: { code?: string; reason?: string }): string {
  switch (reject.code) {
    case 'amount_below_minimum':
      return reject.reason || 'Amount is below the provider minimum.';
    case 'amount_above_maximum':
      return reject.reason || 'Amount is above the provider maximum.';
    case 'unsupported_route':
      return 'This provider does not offer that swap direction.';
    case 'liquidity_unavailable':
      return 'Provider liquidity is temporarily unavailable for this amount.';
    case 'rate_limited':
      return 'Rate limit reached with this provider. Try again shortly.';
    case 'quote_expired':
      return 'The quote expired. Request a fresh quote.';
    case 'access_denied':
      return 'Provider access policy denied this Pubky identity.';
    case 'invalid_destination':
      return reject.reason || 'The Lightning invoice was rejected by the provider.';
    case 'offer_stale':
      return 'The provider updated its rates. Request a fresh quote.';
    default:
      return reject.reason || 'Provider declined the request.';
  }
}
