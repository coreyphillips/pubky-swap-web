import type { SwapNetwork } from '../shared.js';
import { finished, type ExternalSwap } from './external.js';

export type StepState = 'done' | 'active' | 'pending' | 'error';

export interface TimelineStep {
  label: string;
  detail?: string;
  state: StepState;
}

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

export function swapSteps(swap: ExternalSwap, depth: number | undefined): TimelineStep[] {
  const reverse = swap.direction === 'reverse';
  const signedLabel = swap.paykitProof ? 'Paykit contract verified' : 'HTLC contract verified';

  if (reverse) {
    const claimed = swap.state === 'CLAIMED';
    const broadcast = swap.state === 'CLAIM_BROADCAST' || claimed;
    const refunded = swap.providerRefunded || swap.state === 'REFUNDED';
    const fundedEnough =
      broadcast || (swap.funded && depth !== undefined && depth >= swap.confirmations);
    const paid = swap.paymentSent || swap.funded || broadcast;

    return [
      { label: signedLabel, state: 'done' },
      {
        label: paid ? 'Lightning payment sent' : 'Pay Lightning hold invoice',
        detail: !paid ? 'Save backup and pay once' : !swap.funded && !broadcast ? 'Waiting for provider HTLC' : undefined,
        state: swap.funded || broadcast ? 'done' : paid ? 'active' : 'active',
      },
      {
        label: 'Provider HTLC confirmed',
        detail:
          refunded
            ? 'Provider refunded after timeout'
            : fundedEnough
              ? (depth !== undefined ? depth + ' confs' : swap.confirmations + ' / ' + swap.confirmations)
              : swap.funded
                ? (depth ?? 0) + ' / ' + swap.confirmations + ' confirmations'
                : 'Needs ' + swap.confirmations + (swap.confirmations === 1 ? ' confirmation' : ' confirmations'),
        state: refunded ? 'error' : fundedEnough ? 'done' : swap.funded ? 'active' : 'pending',
      },
      {
        label: claimed ? 'Bitcoin payout confirmed' : broadcast ? 'Claim confirming on-chain' : 'Auto-claim to your address',
        detail: claimed
          ? 'Complete'
          : broadcast
            ? 'In mempool, waiting for next block'
            : refunded
              ? 'Closed'
              : 'Automatic at ' + swap.confirmations + ' conf',
        state: refunded ? 'error' : claimed ? 'done' : broadcast ? 'active' : 'pending',
      },
    ];
  }

  // Submarine swap (on-chain -> Lightning)
  const settled = swap.state === 'SETTLED';
  const refunded = swap.state === 'REFUNDED' || swap.state === 'REFUND_BROADCAST';
  const fundedEnough = settled || (swap.funded && depth !== undefined && depth >= swap.confirmations);
  const sent = swap.paymentSent || swap.funded || settled;

  return [
    { label: signedLabel, state: 'done' },
    {
      label: sent ? 'On-chain deposit sent' : 'Send Bitcoin to HTLC',
      detail: !sent ? 'Save backup and send exact amount' : !swap.funded && !settled ? 'Watching mempool' : undefined,
      state: swap.funded || settled ? 'done' : 'active',
    },
    {
      label: 'Deposit confirmed',
      detail: fundedEnough
        ? (depth !== undefined ? depth + ' confs' : swap.confirmations + ' / ' + swap.confirmations)
        : swap.funded
          ? (depth ?? 0) + ' / ' + swap.confirmations + ' confirmations'
          : 'Provider needs ' + swap.confirmations + ' confirmations',
      state: fundedEnough ? 'done' : swap.funded ? 'active' : 'pending',
    },
    {
      label: settled ? 'Lightning invoice paid' : refunded ? 'Refunded on-chain' : 'Provider pays Lightning invoice',
      detail: settled
        ? 'Complete'
        : swap.state === 'REFUND_BROADCAST'
          ? 'Refund confirming'
          : swap.canRefund
            ? 'Refund available below'
            : 'Automatic after confirmation',
      state: settled ? 'done' : refunded ? 'error' : fundedEnough ? 'active' : 'pending',
    },
  ];
}

export function closeAdvice(swap: ExternalSwap, otherOpen: boolean): { safe: boolean; title: string; text: string } {
  if (finished(swap)) {
    return {
      safe: !otherOpen,
      title: otherOpen ? 'Another swap is still open' : 'Safe to close this tab',
      text: otherOpen
        ? ' This swap is complete, but keep the tab open until other active swaps finish.'
        : ' Keep your encrypted backup and signed Paykit proof if you want a permanent record.',
    };
  }
  if (swap.state === 'CLAIM_BROADCAST') {
    return {
      safe: !otherOpen,
      title: 'Claim broadcast to Bitcoin mempool',
      text: ' Your payout transaction is already broadcast and will confirm in the next block even if you close this tab. Keep it open if you want to watch it confirm here.',
    };
  }
  if (swap.state === 'REFUND_BROADCAST') {
    return {
      safe: !otherOpen,
      title: 'Refund broadcast to Bitcoin mempool',
      text: ' Your refund transaction is in the mempool and will confirm on-chain even if you close this tab.',
    };
  }
  return {
    safe: false,
    title: 'Keep this tab open and unlocked',
    text:
      swap.direction === 'reverse'
        ? ' Pubky Swap Web watches Esplora and automatically broadcasts your claim as soon as the HTLC reaches ' +
          swap.confirmations +
          (swap.confirmations === 1 ? ' confirmation.' : ' confirmations.')
        : ' The provider pays your invoice automatically after confirmations. Return here if you ever need to broadcast a refund after timeout.',
  };
}

export function reason(swap: ExternalSwap): string | undefined {
  if (swap.providerRefunded) return 'The provider refunded the on-chain HTLC after timeout. Check your Lightning wallet.';
  if (swap.deadline) return 'The safe claim window has closed. Do not send a new payment.';
  if (swap.syncIssue) return 'Waiting for a fresh Bitcoin chain check via Esplora.';
  if (swap.state === 'CLAIMED') return 'Your on-chain claim transaction confirmed and your swap is complete.';
  if (swap.state === 'SETTLED') return 'The provider claimed the HTLC with your invoice preimage. Your Lightning payment is settled.';
  if (swap.state === 'REFUNDED') return 'Your on-chain refund transaction confirmed.';
  if (swap.state === 'CLAIM_BROADCAST') return 'Your claim transaction is in the Bitcoin mempool waiting for the next block. Your revealed preimage lets Lightning settle now.';
  if (swap.state === 'REFUND_BROADCAST') return 'Your refund transaction is in the Bitcoin mempool waiting for confirmation.';
  if (swap.funded) {
    return swap.direction === 'reverse'
      ? 'The provider funded the HTLC on-chain. Waiting for ' +
          swap.confirmations +
          (swap.confirmations === 1 ? ' confirmation' : ' confirmations') +
          ' before automatically claiming to your address.'
      : 'Your deposit is on-chain. Waiting for confirmations so the provider can pay your Lightning invoice.';
  }
  if (swap.paymentSent) {
    return swap.direction === 'reverse'
      ? 'Lightning stays pending while the provider broadcasts the on-chain HTLC. Watching Esplora for funding...'
      : 'Watching Esplora for your Bitcoin HTLC deposit...';
  }
  return undefined;
}

export function resumeRoute(swaps: Array<{ id: string; state: string }>): string {
  const open = swaps.filter(s => !finished(s));
  return open.length === 1 ? 'swap/' + open[0].id : 'history';
}
