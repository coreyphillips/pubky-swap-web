import { useEffect, useState, type ReactNode } from 'react';
import {
  ArrowDownUp,
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  ChevronRight,
  Clock3,
  History,
  PencilLine,
  RotateCcw,
  ShieldCheck,
} from 'lucide-react';
import type { Connection, Direction, Quote, Swap, Terms } from '../shared.js';
import { browser, post } from './api.js';
import { changeSession } from './local.js';
import { transactionUrl } from './progress.js';
import { CopyValue, PaykitProofCard } from './SwapFields.js';

const format = (n: number) => n.toLocaleString('en-US');
const sats = (n: number) => format(n) + ' sats';
const date = (ms: number) => new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const terminal = ['CLAIMED', 'SETTLED', 'EXPIRED', 'CANCELLED', 'PAYMENT_FAILED', 'REFUNDED'];

const statuses: Record<string, string> = {
  CREATED: 'Awaiting approval',
  PAYING: 'Lightning payment in progress',
  FUNDING: 'Confirming funding',
  FUNDED: 'HTLC funded',
  CLAIM_BROADCAST: 'Confirming claim',
  CLAIMED: 'Swap complete',
  SETTLED: 'Swap complete',
  EXPIRED: 'Expired',
  CANCELLED: 'Cancelled',
  PAYMENT_FAILED: 'Payment failed',
  REFUND_BROADCAST: 'Confirming refund',
  REFUNDED: 'Refund confirmed',
};

const rail = (lightning: boolean) => (lightning ? 'Lightning' : 'On-chain');

export const title = (swap: Swap) =>
  'providerRefunded' in swap && swap.providerRefunded
    ? 'Provider refunded'
    : 'deadline' in swap && swap.deadline
      ? 'Claim window closed'
      : 'paymentSent' in swap && swap.paymentSent && !swap.action && 'funded' in swap && !swap.funded && ['PAYING', 'CREATED'].includes(swap.state)
        ? 'Watching for funding'
        : 'funded' in swap && swap.funded && !swap.action && swap.state === 'PAYING'
          ? 'Confirming funding'
          : 'funded' in swap && !swap.funded && !swap.action && ['PAYING', 'CREATED'].includes(swap.state)
            ? swap.expiresAt <= Date.now()
              ? 'Offer expired'
              : 'Awaiting payment'
            : swap.action === 'confirm'
              ? 'Awaiting approval'
              : swap.action
                ? 'Needs attention'
                : statuses[swap.state] ?? swap.state;

export function Coin({ lightning }: { lightning: boolean }) {
  return (
    <span className={'coin ' + (lightning ? 'bolt' : 'bitcoin')}>
      {lightning ? (
        <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M13.6 2.3 5.3 13.1c-.35.46-.02 1.15.56 1.15h4.95l-1.15 7.2c-.1.64.72 1.02 1.12.5l8.3-10.8c.35-.46.02-1.15-.56-1.15h-4.95l1.15-7.2c.1-.64-.72-1.02-1.12-.5Z" />
        </svg>
      ) : (
        <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <g transform="rotate(14 12 12)">
            <path
              fillRule="evenodd"
              d="M8.9 2.3h1.95v2.75h1.55V2.3h1.95v2.82c2.45.22 4.1 1.32 4.1 3.43 0 1.38-.75 2.36-2.05 2.84 1.85.42 2.9 1.58 2.9 3.36 0 2.6-2.05 3.85-4.95 4.08v2.87h-1.95v-2.8h-1.55v2.8H8.9v-2.8H5.65v-2.1h1.55V7.15H5.65v-2.1H8.9ZM10.1 7.25v3.35h2.45c1.7 0 2.65-.52 2.65-1.68s-.95-1.67-2.65-1.67Zm0 5.4v3.85h2.85c1.95 0 3.05-.6 3.05-1.93s-1.1-1.92-3.05-1.92Z"
            />
          </g>
        </svg>
      )}
    </span>
  );
}

function TermsList({ terms }: { terms: Terms }) {
  return (
    <dl className="facts">
      <dt>Service fee</dt>
      <dd>{sats(terms.serviceFeeSat)}</dd>
      <dt>Provider on-chain fee</dt>
      <dd>{sats(terms.onchainFeeSat)}</dd>
      <dt>Total provider fee</dt>
      <dd>{sats(terms.feeSat)}</dd>
      <dt>Funding confirmations</dt>
      <dd>{terms.confirmations}</dd>
      <dt>HTLC timeout</dt>
      <dd>{terms.timeoutBlocks} blocks</dd>
    </dl>
  );
}

export function Composer({
  connection,
  swaps,
  refresh,
}: {
  connection: Connection;
  swaps: Swap[];
  refresh: () => void;
}) {
  const [direction, change] = useState<Direction>('reverse');
  const [input, setInput] = useState('100,000');
  const [quote, setQuote] = useState<Quote>();
  const [error, fail] = useState('');
  const [expanded, expand] = useState(false);
  const [revision, retry] = useState(0);
  const [busy, setBusy] = useState(false);

  const reverse = direction === 'reverse';
  const amountSat = Number(input.replaceAll(',', ''));
  const valid = Number.isSafeInteger(amountSat) && amountSat > 0 && amountSat <= 2_100_000_000_000_000;
  const quotesOnly = connection.mode === 'quotes';
  const current = quote?.direction === direction && quote.amountSat === amountSat ? quote : undefined;
  const waiting = swaps.filter(s => !terminal.includes(s.state));

  useEffect(() => {
    let active = true;
    fail('');
    setQuote(undefined);
    if (!valid) return;
    const timer = setTimeout(
      async () => {
        try {
          const result = await post<Quote>('quote', { direction, amountSat });
          if (active) setQuote(result);
        } catch (err) {
          if (active) fail((err as Error).message);
        }
      },
      connection.mode === 'demo' ? 0 : 450
    );
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [direction, amountSat, valid, revision, connection.mode, connection.connected]);

  async function prepare() {
    if (!current?.allowed || busy || quotesOnly) return;
    setBusy(true);
    fail('');
    try {
      const swap = await post<Swap>('prepare', { direction, amountSat, maxFeeSat: current.feeSat });
      refresh();
      location.hash = 'swap/' + swap.id;
    } catch (err) {
      fail((err as Error).message + ' Check history before creating another swap.');
      refresh();
    } finally {
      setBusy(false);
    }
  }

  function panel(send: boolean) {
    const lightning = send === reverse;
    const editable = (reverse && !send) || (!reverse && !send);
    const label = send
      ? 'You send'
      : reverse
        ? 'Receive on-chain (before claim fee)'
        : 'Receive over Lightning';
    const computedValue = send
      ? reverse
        ? current?.invoiceSat
        : current?.onchainAmountSat
      : current?.amountSat;

    return (
      <div className={'swap-panel' + (editable ? ' editable' : '')}>
        <div className="row">
          <span className="caption">
            {label}
            {editable && <PencilLine size={14} />}
          </span>
          <span className="rail">
            <Coin lightning={lightning} />
            {rail(lightning)}
          </span>
        </div>
        <div className="row volume">
          {!editable ? (
            <output aria-live="polite" className="amount">
              {current?.allowed ? format(computedValue ?? 0) : valid && !error && !current ? '...' : '-'}
            </output>
          ) : (
            <input
              aria-label={label + ' in sats'}
              className="amount"
              type="text"
              inputMode="numeric"
              disabled={busy}
              autoComplete="off"
              value={input}
              placeholder="0"
              onFocus={e => {
                setInput(input.replaceAll(',', ''));
                e.target.select();
              }}
              onChange={e => {
                const raw = e.target.value;
                if (/^(?:[0-9]{0,16}|[0-9]{1,3}(?:,[0-9]{3})+)$/.test(raw)) setInput(raw.replaceAll(',', ''));
              }}
              onBlur={() => {
                if (valid) setInput(format(amountSat));
              }}
            />
          )}
          <span className="unit">sats</span>
        </div>
      </div>
    );
  }

  return (
    <>
      <section className="card composer">
        <div className="row heading">
          <h1>Swap Bitcoin</h1>
          <span className="pill">{connection.mode === 'demo' ? 'Demo' : quotesOnly ? 'Quotes only' : connection.network}</span>
        </div>
        {panel(true)}
        <div className="switch-row">
          <button
            type="button"
            className="switch"
            disabled={busy}
            aria-label="Reverse swap direction"
            onClick={() => change(reverse ? 'submarine' : 'reverse')}
          >
            <ArrowDownUp size={21} />
          </button>
        </div>
        {panel(false)}
        <button className="fee-button row" aria-expanded={expanded} onClick={() => expand(!expanded)}>
          <span>
            Provider fee <ChevronDown size={16} />
          </span>
          <strong>{current?.allowed ? sats(current.feeSat) : '-'}</strong>
        </button>
        {expanded && current && (
          <dl className="facts more">
            <dt>Service fee</dt>
            <dd>{sats(current.serviceFeeSat)}</dd>
            <dt>Provider on-chain fee</dt>
            <dd>{sats(current.onchainFeeSat)}</dd>
            <dt>Minimum</dt>
            <dd>{sats(current.minSat)}</dd>
            <dt>Maximum</dt>
            <dd>{sats(current.maxSat)}</dd>
            <dt>Funding confirmations</dt>
            <dd>{current.confirmations}</dd>
            <dt>HTLC timeout</dt>
            <dd>{current.timeoutBlocks} blocks</dd>
          </dl>
        )}
        {current?.paykitSigned && (
          <p className="verified note">
            <ShieldCheck size={15} /> Paykit signed quote ({connection.negotiation})
          </p>
        )}
        <p className="muted note">
          {reverse
            ? 'Routing fees are extra. The on-chain claim transaction deducts its miner fee from the HTLC output.'
            : 'Your wallet pays the funding miner fee on top of the exact HTLC lockup amount.'}
        </p>
        {!valid && (
          <p className="error" role="alert">
            Enter a positive amount in whole sats.
          </p>
        )}
        {current && !current.allowed && (
          <p className="error" role="alert">
            {current.reason}
          </p>
        )}
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        {error || quotesOnly ? (
          <button type="button" className="secondary" onClick={() => retry(r => r + 1)}>
            <RotateCcw size={16} /> Refresh quote
          </button>
        ) : (
          <button type="button" className="primary" disabled={!current?.allowed || busy} onClick={prepare}>
            {busy ? 'Creating swap...' : 'Review swap'} <ArrowRight size={18} />
          </button>
        )}
        {browser && connection.mode === 'demo' && (
          <button type="button" className="text-link" onClick={() => void changeSession(null)}>
            Exit offline demo and use live providers
          </button>
        )}
      </section>
      {waiting.length > 0 && (
        <a className="pending" href="#history">
          <Clock3 size={17} /> {waiting.length} open {waiting.length === 1 ? 'swap' : 'swaps'}
        </a>
      )}
    </>
  );
}

export function Detail({
  swap,
  connection,
  refresh,
}: {
  swap?: Swap;
  connection: Connection;
  refresh: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState('');
  if (!swap) {
    return (
      <section className="card empty">
        <History size={28} />
        <h1>Swap not found</h1>
        <p className="muted">Check history for active or completed swaps.</p>
        <a className="secondary" href="#history">
          Open history
        </a>
      </section>
    );
  }

  async function approve() {
    if (busy) return;
    setBusy(true);
    fail('');
    try {
      await post('confirm', { id: swap!.id });
      refresh();
    } catch (err) {
      fail((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const reverse = swap.direction === 'reverse';
  const txLink = swap.txid ? transactionUrl(connection.network, swap.txid) : undefined;

  return (
    <section className="card detail">
      <div className="row">
        <a href="#history" className="back">
          <ArrowLeft size={16} /> History
        </a>
        <span className="pill">{connection.mode === 'demo' ? 'Demo' : connection.network}</span>
      </div>
      <h1>{title(swap)}</h1>
      <div className="pair">
        <div className="row">
          <span>
            <Coin lightning={reverse} /> You send
          </span>
          <b>{sats(reverse ? swap.invoiceSat : swap.onchainAmountSat)}</b>
        </div>
        <div className="row">
          <span>
            <Coin lightning={!reverse} /> You receive
          </span>
          <b>{sats(swap.amountSat)}</b>
        </div>
      </div>
      <TermsList terms={swap} />
      {swap.paykitProof && <PaykitProofCard proof={swap.paykitProof} />}
      {swap.txid && (
        <CopyValue label="Transaction ID" value={swap.txid} />
      )}
      {txLink && (
        <a className="secondary" href={txLink} target="_blank" rel="noopener noreferrer">
          View on mempool.space
        </a>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {swap.action === 'confirm' && (
        <button type="button" className="primary" disabled={busy} onClick={approve}>
          {busy ? 'Starting swap...' : reverse ? 'Pay Lightning hold invoice' : 'Fund on-chain HTLC'}{' '}
          <ArrowRight size={17} />
        </button>
      )}
      {terminal.includes(swap.state) && (
        <a href="#swap" className="primary">
          New swap <ArrowRight size={17} />
        </a>
      )}
    </section>
  );
}

function statusTone(swap: Swap): 'done' | 'attention' | 'active' {
  if ('providerRefunded' in swap && swap.providerRefunded) return 'attention';
  if ('deadline' in swap && swap.deadline) return 'attention';
  if (swap.action && swap.action !== 'confirm') return 'attention';
  if (['EXPIRED', 'CANCELLED', 'PAYMENT_FAILED'].includes(swap.state)) return 'attention';
  if (['CLAIMED', 'SETTLED', 'REFUNDED'].includes(swap.state)) return 'done';
  return 'active';
}

export function Activity({ swaps, badge }: { swaps: Swap[]; badge?: ReactNode }) {
  return (
    <section className="card activity">
      <div className="row heading">
        <h1>Swap history</h1>
        {badge}
      </div>
      {swaps.length === 0 ? (
        <div className="empty">
          <History size={28} />
          <h2>No swaps yet</h2>
          <p className="muted">Swaps you create in this session appear here.</p>
          <a className="primary" href="#swap">
            New swap <ArrowRight size={17} />
          </a>
        </div>
      ) : (
        swaps.map(swap => (
          <a key={swap.id} href={'#swap/' + swap.id} className="history-row">
            <Coin lightning={swap.direction === 'reverse'} />
            <span className="history-meta">
              <span className="history-headline">
                <b>{sats(swap.amountSat)}</b>
                {swap.paykitProof && (
                  <span className="paykit-mini-badge">
                    <ShieldCheck size={12} /> Paykit
                  </span>
                )}
              </span>
              <small>
                {swap.direction === 'reverse' ? 'Lightning to on-chain' : 'On-chain to Lightning'} · {date(swap.createdAt)}
              </small>
            </span>
            <span className={'history-status ' + statusTone(swap)}>{title(swap)}</span>
            <ChevronRight size={16} />
          </a>
        ))
      )}
    </section>
  );
}
