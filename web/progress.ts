import type { SwapNetwork } from '../shared.js';
import { finished, type ExternalSwap } from './external.js';

export function transactionUrl(network: SwapNetwork, txid: string): string | undefined {
  if (network === 'mainnet') return 'https://mempool.space/tx/' + txid;
  if (network === 'testnet') return 'https://mempool.space/testnet/tx/' + txid;
  if (network === 'signet') return 'https://mempool.space/signet/tx/' + txid;
  return undefined;
}

export function fundingDepth(swap: ExternalSwap, tip: number): number | undefined {
  if (!swap.funded) return undefined;
  if (!swap.fundingHeight) return 0;
  return Math.max(0, tip - swap.fundingHeight + 1);
}

export function closeAdvice(swap: ExternalSwap, otherOpen: boolean): { safe: boolean; title: string; text: string } {
  if (finished(swap)) {
    return {
      safe: !otherOpen,
      title: otherOpen ? 'Another swap is still open' : 'Safe to close this tab',
      text: otherOpen
        ? ' This swap is finished, but keep the tab open until other active swaps finish.'
        : ' Keep your encrypted backup and signed Paykit proof if you want a record.',
    };
  }
  if (swap.state === 'CLAIM_BROADCAST' || swap.state === 'REFUND_BROADCAST') {
    return {
      safe: false,
      title: 'Waiting for Bitcoin confirmation',
      text: ' Your transaction has been broadcast. Keep this tab open until it confirms so you can verify settlement.',
    };
  }
  return {
    safe: false,
    title: 'Keep this tab open and unlocked',
    text:
      swap.direction === 'reverse'
        ? ' Pubky Swap Web needs to stay open to claim the Bitcoin HTLC once funding reaches required confirmations.'
        : ' The provider pays your invoice after funding confirmations. Return here if you ever need to refund after timeout.',
  };
}

export function reason(swap: ExternalSwap): string | undefined {
  if (swap.providerRefunded) return 'The provider refunded the on-chain HTLC after timeout. Check your Lightning wallet.';
  if (swap.deadline) return 'The safe claim window has closed. Do not send a new payment.';
  if (swap.syncIssue) return 'Waiting for a fresh Bitcoin chain check via Esplora.';
  if (swap.state === 'CLAIMED') return 'Your on-chain claim transaction confirmed.';
  if (swap.state === 'SETTLED') return 'The provider claimed the HTLC with your invoice preimage. Check your Lightning wallet.';
  if (swap.state === 'REFUNDED') return 'Your refund transaction confirmed on-chain.';
  if (swap.state === 'CLAIM_BROADCAST') return 'Claim broadcast on-chain. The preimage is now public so Lightning can settle.';
  if (swap.state === 'REFUND_BROADCAST') return 'Refund transaction broadcast. Waiting for confirmation.';
  if (swap.funded) {
    return swap.direction === 'reverse'
      ? 'Provider funded the HTLC. Waiting for confirmations before automatically broadcasting your claim.'
      : 'Deposit detected. Waiting for confirmations so the provider can pay your Lightning invoice.';
  }
  if (swap.paymentSent) return 'Watching Esplora for the on-chain HTLC transaction.';
  return undefined;
}

export function resumeRoute(swaps: Array<{ id: string; state: string }>): string {
  const open = swaps.filter(s => !finished(s));
  return open.length === 1 ? 'swap/' + open[0].id : 'history';
}
