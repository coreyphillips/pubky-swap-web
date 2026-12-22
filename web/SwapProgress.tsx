import { Check, Clock3, ExternalLink, RefreshCw, ShieldCheck } from 'lucide-react';
import { finished, type ExternalEngine, type ExternalSwap } from './external.js';
import { closeAdvice, fundingDepth, reason, transactionUrl } from './progress.js';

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
  const payout = swap.claimHeight ?? swap.refundConfirmationHeight;
  const network = engine.config.network;
  const links = transactions(swap).filter(([, txid]) => transactionUrl(network, txid));
  const caution = swap.action === 'attention' || swap.deadline;

  return (
    <>
      {detail && (
        <p className={caution ? 'error' : 'note'} role={caution ? 'alert' : 'status'}>
          {detail}
        </p>
      )}
      <section className="chain-status" aria-label="Swap progress">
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
        {payout && (
          <div className="row note">
            <span>{swap.claimHeight ? 'Claim' : 'Refund'} confirmed</span>
            <b>Block {num(payout)}</b>
          </div>
        )}
        {links.length > 0 && (
          <div className="chain-links">
            {links.map(([label, txid]) => (
              <a
                key={label}
                target="_blank"
                rel="noopener noreferrer"
                href={transactionUrl(network, txid)}
                title={label + ' transaction on mempool.space'}
              >
                {label} transaction <ExternalLink size={13} />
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
            <button type="button" onClick={() => void engine.refresh().catch(() => {})} disabled={engine.refreshing || engine.working}>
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
