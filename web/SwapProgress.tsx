import { AlertCircle, Check, Clock3, ExternalLink, LoaderCircle, RefreshCw, ShieldCheck } from 'lucide-react';
import { finished, type ExternalEngine, type ExternalSwap } from './external.js';
import { closeAdvice, fundingDepth, reason, swapSteps, transactionUrl } from './progress.js';

type Props = { engine: ExternalEngine; swap: ExternalSwap };
const num = (value: number) => value.toLocaleString('en-US');

export function transactions(swap: ExternalSwap) {
  const rows: Array<[string, string | undefined]> = [
    ['Funding', swap.fundingTxid],
    ['Claim', swap.claimTxid],
    [swap.providerRefunded ? 'Provider refund' : 'Refund', swap.refundTxid],
  ];
  return rows.filter((row): row is [string, string] => Boolean(row[1]));
}

export function SwapProgress({ engine, swap }: Props) {
  const done = finished(swap);
  const otherOpen = engine.snapshot().swaps.some(s => s.id !== swap.id && !finished(s));
  const advice = closeAdvice(swap, otherOpen);
  const tip = engine.currentHeight;
  const checked = engine.heightUpdatedAt;
  const stale = !tip || !checked || Date.now() - checked > 120_000 || swap.syncIssue;
  const depth = stale ? undefined : fundingDepth(swap, tip);
  const detail = reason(swap);
  const payoutBlock = swap.claimHeight ?? swap.refundConfirmationHeight;
  const network = engine.config.network;
  const links = transactions(swap).filter(([, txid]) => transactionUrl(network, txid));
  const caution = swap.action === 'attention' || swap.deadline;
  const steps = swapSteps(swap, depth);

  const reverseNetPayout =
    swap.direction === 'reverse' &&
    swap.claimTxid &&
    swap.claimFeeSat !== undefined &&
    !swap.providerRefunded &&
    (swap.state === 'CLAIM_BROADCAST' || swap.state === 'CLAIMED')
      ? swap.onchainAmountSat - swap.claimFeeSat
      : undefined;

  return (
    <>
      {reverseNetPayout !== undefined && (
        <div className={'payout-card' + (swap.state === 'CLAIMED' ? ' confirmed' : '')}>
          <div className="row">
            <span className="payout-label">
              {swap.state === 'CLAIMED' ? 'Confirmed Bitcoin payout' : 'Pending Bitcoin payout'}
            </span>
            <span className="pill">{swap.state === 'CLAIMED' ? 'Confirmed' : 'In mempool'}</span>
          </div>
          <strong className="payout-value">{num(reverseNetPayout)} sats</strong>
          <small className="muted">
            {num(swap.onchainAmountSat)} sats HTLC minus {num(swap.claimFeeSat!)} sats claim miner fee
          </small>
        </div>
      )}

      {detail && (
        <p className={caution ? 'error' : 'note status-lead'} role={caution ? 'alert' : 'status'}>
          {detail}
        </p>
      )}

      <ol className="timeline" aria-label="Swap milestones">
        {steps.map(step => (
          <li key={step.label} className={'timeline-step ' + step.state}>
            <span className="timeline-dot" aria-hidden="true">
              {step.state === 'done' ? (
                <Check size={13} strokeWidth={2.8} />
              ) : step.state === 'active' ? (
                <LoaderCircle size={13} className="spin" />
              ) : step.state === 'error' ? (
                <AlertCircle size={13} />
              ) : null}
            </span>
            <div className="timeline-copy">
              <strong>{step.label}</strong>
              {step.detail && <small>{step.detail}</small>}
            </div>
          </li>
        ))}
      </ol>

      <section className="chain-status" aria-label="Chain details">
        {swap.direction === 'reverse' && (swap.state === 'CLAIM_BROADCAST' || swap.state === 'CLAIMED') && (
          <div className="row depth">
            <span>Lightning leg</span>
            <strong className="reached">Preimage revealed (settles via provider)</strong>
          </div>
        )}
        {swap.funded && (
          <div className="row depth">
            <span>Funding confirmations</span>
            {depth !== undefined ? (
              <strong aria-live="polite" className={depth >= swap.confirmations ? 'reached' : ''}>
                {depth >= swap.confirmations && <Check size={15} />}{' '}
                {depth > swap.confirmations ? num(depth) + ' confirmed' : num(depth) + ' / ' + swap.confirmations}
              </strong>
            ) : (
              <strong>{stale || done ? 'Unavailable' : 'Checking'}</strong>
            )}
          </div>
        )}
        {payoutBlock && (
          <div className="row note">
            <span>{swap.claimHeight ? 'Claim' : 'Refund'} confirmed</span>
            <b>Block {num(payoutBlock)}</b>
          </div>
        )}
        {links.length > 0 && (
          <div className="chain-links">
            {links.map(([label, txid]) => (
              <a
                key={label}
                className="tx-pill"
                target="_blank"
                rel="noopener noreferrer"
                href={transactionUrl(network, txid)}
                title={label + ' transaction on mempool.space'}
              >
                {label} tx <ExternalLink size={13} />
              </a>
            ))}
          </div>
        )}
        <div className="row chain-check">
          <span className="muted">
            {stale ? 'Chain status unavailable' : 'Block ' + num(tip)}
            {checked && (
              <time dateTime={new Date(checked).toISOString()}>
                Last checked {new Date(checked).toLocaleTimeString()}
              </time>
            )}
          </span>
          {!done && (
            <button
              type="button"
              onClick={() => void engine.refresh().catch(() => {})}
              disabled={engine.refreshing || engine.working}
            >
              <RefreshCw size={14} className={engine.refreshing ? 'spin' : ''} />
              {engine.refreshing ? 'Checking' : 'Check now'}
            </button>
          )}
        </div>
      </section>

      <div className={'close-advice note' + (advice.safe ? ' safe' : '')}>
        {advice.safe ? <ShieldCheck size={18} /> : <Clock3 size={17} />}
        <div>
          <strong>{advice.title}</strong>
          {advice.text}
        </div>
      </div>
    </>
  );
}
