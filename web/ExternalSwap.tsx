import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronRight,
  Clock3,
  Download,
  FlaskConical,
  History,
  KeyRound,
  Lock,
  Radio,
  Server,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
} from 'lucide-react';
import {
  DEFAULT_MAINNET_PROVIDER,
  DEFAULT_PAYKIT_GATEWAY,
  PublicError,
  type NegotiationMode,
  type SwapNetwork,
} from '../shared.js';
import { esploraDefaults } from '../protocol/esplora.js';
import { resolvePaykitProfile, selectOnchainEndpoint } from '../protocol/paykit.js';
import { isBareZ32, normalizePubky } from '../protocol/z32.js';
import {
  hostedPages,
  negotiationModes,
  networks,
  openedAsFile,
  type SwapConfig,
} from './browserSettings.js';
import {
  SwapInputError,
  createExternalEngine,
  finished,
  parseAmount,
  type ExternalEngine,
  type ExternalSwap,
  type Review,
  type UnlockInput,
} from './external.js';
import { changeSession, startDemo } from './local.js';
import { PaymentRequest } from './PaymentRequest.js';
import { resumeRoute } from './progress.js';
import {
  defaultConfig,
  rememberConfig,
  removeProvider,
  saveProvider,
  savedProviders,
  sessionOnly,
  testProviderConnection,
  type ProviderTestResult,
} from './providers.js';
import { Activity, Coin, title } from './Swap.js';
import { CopyValue, Destination, DirectionPicker, NetworkBadge, PaykitProofCard } from './SwapFields.js';
import { SwapProgress, transactions } from './SwapProgress.js';

type Props = { engine: ExternalEngine };
const sats = (amount: number) => amount.toLocaleString('en-US') + ' sats';
const message = (e: unknown) =>
  e instanceof PublicError ? e.message : 'Unable to continue. Check your connection and browser storage.';

function providerLabel(config: SwapConfig) {
  if (!config.provider.trim()) return 'No provider configured (set in Advanced or try Demo)';
  const saved = savedProviders(config.network).find(item => item.provider === config.provider);
  const short = config.provider.slice(0, 10) + '...' + config.provider.slice(-6);
  const confs = config.reverseConfirmations ?? 1;
  const confLabel = confs + (confs === 1 ? ' conf' : ' confs');
  if (config.network === 'mainnet' && config.provider === DEFAULT_MAINNET_PROVIDER) {
    return (saved?.name ?? 'Default mainnet provider') + ' · ' + short + ' · ' + confLabel;
  }
  return (saved ? saved.name + ' · ' + short : short) + ' · ' + confLabel;
}

function FlowSteps({ current }: { current: 1 | 2 | 3 }) {
  const items: Array<[1 | 2 | 3, string]> = [
    [1, 'Setup'],
    [2, 'Review'],
    [3, 'Protect'],
  ];
  return (
    <ol className="flow-steps" aria-label="Swap creation steps">
      {items.map(([num, label]) => {
        const state = num < current ? 'done' : num === current ? 'active' : 'pending';
        return (
          <li key={num} className={'flow-step ' + state} aria-current={num === current ? 'step' : undefined}>
            <span className="flow-num" aria-hidden="true">
              {num < current ? <Check size={12} strokeWidth={2.8} /> : num}
            </span>
            <span>{label}</span>
          </li>
        );
      })}
    </ol>
  );
}

function Backup({ engine, saved }: Props & { saved?: () => void }) {
  const [failed, fail] = useState(false);
  function download() {
    try {
      const bytes = engine.backup();
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
      link.download = 'pubky-swap-' + engine.config.network + '-' + Date.now() + '.vault';
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
      fail(false);
      saved?.();
    } catch {
      fail(true);
    }
  }
  return (
    <>
      <button type="button" className="secondary" onClick={download}>
        <Download size={17} /> Save encrypted backup
      </button>
      {failed && (
        <p className="error" role="alert">
          Backup failed. Check site storage and download permissions before paying.
        </p>
      )}
    </>
  );
}

function Recovery({ engine, review, onBack }: Props & { review?: Review; onBack?: () => void }) {
  const [slot, setSlot] = useState<UnlockInput['vault']>();
  const [blocked, setBlocked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState('');
  const [passLen, setPassLen] = useState(0);
  const [confirmLen, setConfirmLen] = useState(0);
  const [passMatches, setPassMatches] = useState(false);
  const password = useRef<HTMLInputElement>(null);
  const repeat = useRef<HTMLInputElement>(null);
  const restore = slot === 'restore';
  const unlocked = engine.unlocked;
  const create = slot === 'create';

  function syncPassCheck() {
    const a = password.current?.value ?? '';
    const b = repeat.current?.value ?? '';
    setPassLen(a.length);
    setConfirmLen(b.length);
    setPassMatches(a.length > 0 && a === b);
    if (error) fail('');
  }

  useEffect(() => {
    if (unlocked) return;
    let active = true;
    engine
      .hasVault()
      .then(saved => {
        if (active) setSlot(saved ? 'open' : review ? 'create' : 'restore');
      })
      .catch(() => {
        if (active) {
          setBlocked(true);
          fail('Enable site storage and reload to save and recover swaps.');
        }
      });
    return () => {
      active = false;
    };
  }, [engine, unlocked, review]);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    fail('');
    const form = new FormData(e.currentTarget);
    try {
      if (!engine.unlocked) {
        const passphrase = password.current?.value ?? '';
        const repeated = repeat.current?.value;
        if (create && passphrase !== repeated) {
          fail('The passphrases do not match.');
          setBusy(false);
          repeat.current?.select();
          return;
        }
        if (password.current) password.current.value = '';
        if (repeat.current) repeat.current.value = '';
        setPassLen(0);
        setConfirmLen(0);
        setPassMatches(false);
        if (!slot) return;
        const file = form.get('backup');
        const backup = file instanceof File ? await file.text() : undefined;
        await engine.unlock({ vault: slot, passphrase, backup, acceptMainnet: form.has('accept') });
      }
      if (review && !restore) {
        const id = await engine.create(review);
        location.hash = 'swap/' + id;
      } else if (!location.hash.startsWith('#swap/')) {
        location.hash = location.hash === '#resume' || restore ? resumeRoute(engine.snapshot().swaps) : 'history';
      }
    } catch (err) {
      fail(message(err));
    } finally {
      setBusy(false);
    }
  }

  const createIncomplete = !unlocked && create && (passLen < 12 || !passMatches);
  const submitLabel = busy
    ? review && !restore
      ? 'Creating swap...'
      : 'Unlocking vault...'
    : !slot && !unlocked
      ? 'Checking saved swaps...'
      : restore
        ? 'Restore swaps'
        : review
          ? unlocked
            ? 'Create swap'
            : create
              ? 'Create vault & swap'
              : 'Unlock & create swap'
          : 'Unlock & resume swaps';

  return (
    <form onSubmit={submit} autoComplete="off" className="recovery-form">
      <fieldset disabled={busy} className="setup">
        {unlocked && review && (
          <p className="verified note">
            <ShieldCheck size={16} /> Recovery vault unlocked for this session
          </p>
        )}
        {!unlocked && slot && (
          <>
            <h2>{create ? 'Protect your swaps' : restore ? 'Restore from backup' : 'Unlock recovery'}</h2>
            <p className="muted note">
              {create
                ? 'Choose a passphrase for the encrypted vault holding your Pubky identity, preimages, and HTLC keys. Store it separately.'
                : 'Enter your passphrase for this network and provider to resume monitoring and claims.'}
            </p>
            {restore && (
              <label>
                Latest encrypted backup
                <input type="file" name="backup" required />
              </label>
            )}
            <label>
              Recovery passphrase
              <input
                type="password"
                required
                ref={password}
                minLength={12}
                autoComplete="off"
                placeholder="At least 12 characters"
                onInput={syncPassCheck}
              />
            </label>
            {create && (
              <>
                <label>
                  Confirm passphrase
                  <input
                    type="password"
                    required
                    ref={repeat}
                    minLength={12}
                    autoComplete="off"
                    placeholder="Re-enter your passphrase"
                    onInput={syncPassCheck}
                  />
                </label>
                {(passLen > 0 || confirmLen > 0) && (
                  <div className="passphrase-hints" aria-live="polite">
                    <span className={'passphrase-hint ' + (passLen >= 12 ? 'ok' : 'warn')}>
                      {passLen >= 12 ? <Check size={13} /> : null}
                      {passLen >= 12 ? 'At least 12 characters' : `${12 - passLen} more ${12 - passLen === 1 ? 'character' : 'characters'} needed`}
                    </span>
                    {confirmLen > 0 && (
                      <span className={'passphrase-hint ' + (passMatches ? 'ok' : 'warn')}>
                        {passMatches ? <Check size={13} /> : null}
                        {passMatches ? 'Passphrases match' : 'Passphrases do not match yet'}
                      </span>
                    )}
                  </div>
                )}
              </>
            )}
            {engine.config.network === 'mainnet' && (
              <>
                {hostedPages && (
                  <p className="mainnet-warning note">
                    GitHub Pages shares storage with other repositories on this origin. For mainnet isolation, use the standalone build on your own origin or Node.js.
                  </p>
                )}
                <label className="browser-consent">
                  <input type="checkbox" required name="accept" />I understand this mainnet swap uses real bitcoin and pubky-swap is unaudited.
                </label>
              </>
            )}
          </>
        )}
        {review?.invoice && !restore && (
          <label className="browser-consent">
            <input type="checkbox" required />
            This is a fresh, unpaid BOLT 11 invoice from my own wallet used only for this swap.
          </label>
        )}
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        {blocked ? null : (
          <button type="submit" className="primary" disabled={busy || (!unlocked && !slot) || createIncomplete}>
            {submitLabel} <ArrowRight size={18} />
          </button>
        )}
        {onBack && (
          <button type="button" className="secondary" onClick={onBack}>
            Edit swap
          </button>
        )}
        {!unlocked && create && (
          <a href="#restore" className="text-link">
            Restore an existing backup
          </a>
        )}
      </fieldset>
    </form>
  );
}

function Totals({ data }: { data: Review | ExternalSwap }) {
  const reverse = data.direction === 'reverse';
  const estimated = 'estimatedClaimSat' in data;
  const fee = estimated ? data.estimatedClaimSat : 'claimFeeSat' in data ? data.claimFeeSat : undefined;
  return (
    <>
      <div className="quote-receipt">
        <div className="row">
          <span>
            <Coin lightning={reverse} /> You send
          </span>
          <b>{sats(reverse ? data.invoiceSat : data.onchainAmountSat)}</b>
        </div>
        <div className="row">
          <span>
            <Coin lightning={!reverse} />{' '}
            {!reverse
              ? 'You receive'
              : fee === undefined
                ? 'Before miner fee'
                : estimated
                  ? 'Estimated payout'
                  : 'Claim output'}
          </span>
          <b>{sats(reverse ? data.amountSat - (fee ?? 0) : data.invoiceSat)}</b>
        </div>
      </div>
      <dl className="facts fee-summary">
        <dt>Service fee</dt>
        <dd>{sats(data.serviceFeeSat)}</dd>
        <dt>Provider on-chain fee</dt>
        <dd>{sats(data.onchainFeeSat)}</dd>
        <dt>Total provider fee</dt>
        <dd>{sats(data.feeSat)}</dd>
        {reverse && fee !== undefined && (
          <>
            <dt>{estimated ? 'Estimated claim fee' : 'Claim fee'}</dt>
            <dd>{sats(fee)}</dd>
          </>
        )}
        <dt>{reverse ? 'Claim after' : 'Funding confirmations'}</dt>
        <dd>{data.confirmations} {data.confirmations === 1 ? 'confirmation' : 'confirmations'}</dd>
        <dt>HTLC timeout</dt>
        <dd>{data.timeoutBlocks} blocks</dd>
      </dl>
      {data.payeePubky && <CopyValue label="Paykit payee identity" value={data.payeePubky} />}
      <CopyValue label={reverse ? 'Receive address' : 'Refund address'} value={data.address} />
    </>
  );
}

function looksLikePubky(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.startsWith('pubky://') || trimmed.startsWith('pk:')) return true;
  if (trimmed.length === 52 && isBareZ32(trimmed.toLowerCase())) return true;
  return false;
}

function Composer({ engine, saved }: Props & { saved: boolean | 'unavailable' | undefined }) {
  const [reverse, flip] = useState(true);
  const [amount, setAmount] = useState('');
  const [invoice, setInvoice] = useState('');
  const [destination, setDestination] = useState('');
  const [payeePubky, setPayeePubky] = useState<string>();
  const [resolvingPaykit, setResolvingPaykit] = useState(false);
  const [paykitNote, setPaykitNote] = useState('');
  const [refund, setRefund] = useState('');
  const [review, setReview] = useState<Review>();
  const [protect, setProtect] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState<{ field?: string; text: string }>();

  const address = reverse ? destination : refund;
  const network = engine.config.network;
  const pending = engine.snapshot().swaps.filter(s => !finished(s));
  const file = openedAsFile();

  // Check if user clicked "Swap to this Paykit identity" from the Paykit tab
  useEffect(() => {
    try {
      const raw = sessionStorage.getItem('pubky-swap-web:prefill-address');
      if (raw) {
        sessionStorage.removeItem('pubky-swap-web:prefill-address');
        const parsed = JSON.parse(raw) as { address?: string; pubky?: string };
        if (parsed.address) {
          flip(true);
          setDestination(parsed.address);
          setPayeePubky(parsed.pubky);
          setPaykitNote('Resolved on-chain address from Paykit identity ' + (parsed.pubky?.slice(0, 10) ?? '') + '...');
        }
      }
    } catch {
      /* ignore */
    }
  }, []);

  async function resolvePaykitDestination() {
    if (!looksLikePubky(destination) || resolvingPaykit) return;
    setResolvingPaykit(true);
    fail(undefined);
    setPaykitNote('');
    try {
      const pubky = normalizePubky(destination);
      const profile = await resolvePaykitProfile(pubky, engine.paykitGateway);
      const ep = selectOnchainEndpoint(profile, network);
      if (!ep) {
        throw new PublicError('No public Bitcoin address found for this Paykit identity on ' + network + '.');
      }
      setDestination(ep.payload);
      setPayeePubky(pubky);
      setPaykitNote('Resolved ' + ep.endpointId + ' via Paykit (' + ep.source + ').');
    } catch (err) {
      fail({ field: 'address', text: message(err) });
    } finally {
      setResolvingPaykit(false);
    }
  }

  async function requestQuote(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (reverse && !parseAmount(amount)) {
      fail({ field: 'amount', text: 'Enter a positive amount in whole sats.' });
      return;
    }
    setBusy(true);
    fail(undefined);
    try {
      let resolvedAddress = address.trim();
      let resolvedPayee = payeePubky;
      if (reverse && looksLikePubky(resolvedAddress)) {
        const pubky = normalizePubky(resolvedAddress);
        const profile = await resolvePaykitProfile(pubky, engine.paykitGateway);
        const ep = selectOnchainEndpoint(profile, network);
        if (!ep) throw new SwapInputError('address', 'No public Bitcoin address found for this Paykit identity on ' + network + '.');
        resolvedAddress = ep.payload;
        resolvedPayee = pubky;
        setDestination(resolvedAddress);
        setPayeePubky(pubky);
        setPaykitNote('Resolved ' + ep.endpointId + ' via Paykit.');
      }
      const result = await engine.review(
        reverse
          ? { direction: 'reverse', amountSat: parseAmount(amount), address: resolvedAddress, payeePubky: resolvedPayee }
          : { direction: 'submarine', invoice, address: resolvedAddress }
      );
      setReview(result);
    } catch (err) {
      fail({ text: message(err), field: err instanceof SwapInputError ? err.field : undefined });
    } finally {
      setBusy(false);
    }
  }

  function edit() {
    setProtect(false);
    setReview(undefined);
  }

  if (review) {
    return (
      <section className="card detail review">
        <div className="row">
          <h1>{protect ? 'Swap recovery' : 'Review swap'}</h1>
          <NetworkBadge network={network} />
        </div>
        <FlowSteps current={protect ? 3 : 2} />
        {review.paykitSigned && (
          <p className="verified note">
            <ShieldCheck size={16} /> Provider signed this quote with Paykit Capabilities ({review.negotiated.mode})
          </p>
        )}
        {protect ? (
          <details className="review-summary">
            <summary>
              <span>You send</span>
              <b>{sats(reverse ? review.invoiceSat : review.onchainAmountSat)}</b>
              <ChevronDown size={16} />
            </summary>
            <Totals data={review} />
          </details>
        ) : (
          <>
            <Totals data={review} />
            {review.invoice && <CopyValue label="Receiving invoice" value={review.invoice} />}
            <p className="notice note">
              <Clock3 size={17} />
              <span>
                <strong>Keep this tab open.</strong>{' '}
                {review.invoice
                  ? 'After you deposit on-chain, the provider pays your invoice once confirmed. Refund is available after the timelock.'
                  : 'Pubky Swap Web automatically broadcasts your claim once the HTLC reaches ' +
                    review.confirmations +
                    (review.confirmations === 1 ? ' confirmation.' : ' confirmations.')}
              </span>
            </p>
          </>
        )}
        {protect || engine.unlocked ? (
          <Recovery engine={engine} review={review} onBack={edit} />
        ) : (
          <div className="review-actions">
            <button className="primary" disabled={saved === undefined} onClick={() => setProtect(true)}>
              {saved === undefined
                ? 'Checking saved swaps...'
                : saved
                  ? 'Enter recovery passphrase'
                  : 'Set recovery passphrase'}{' '}
              <ArrowRight size={18} />
            </button>
            <button className="secondary" onClick={edit}>
              Edit swap
            </button>
          </div>
        )}
      </section>
    );
  }

  const addressHint =
    network === 'mainnet'
      ? 'bc1q..., bc1p..., or pubky://...'
      : network === 'regtest'
        ? 'bcrt1... or pubky://...'
        : 'tb1... or pubky://...';

  const quickPresets = [25_000, 50_000, 100_000, 250_000];

  return (
    <>
      {!engine.unlocked && saved === true && !file && (
        <a className="pending resume-link" href="#resume">
          <History size={17} /> Unlock and resume saved swaps <ArrowRight size={16} />
        </a>
      )}
      <section className="card external-form">
        <div className="row">
          <h1>Swap Bitcoin</h1>
          <NetworkBadge network={network} />
        </div>
        <FlowSteps current={1} />
        <p className="swap-intro" aria-live="polite">
          {reverse
            ? 'Pay a Lightning hold invoice to receive bitcoin on-chain (supports Paykit Pubky IDs).'
            : 'Lock bitcoin in a P2WSH HTLC to receive sats over Lightning.'}
        </p>

        {!engine.config.provider.trim() && (
          <div className="provider-banner">
            <p className="note">
              Enter a Pubky Swap provider in <a href="#connections">Advanced</a> or try the offline demo with simulated Paykit signed contracts.
            </p>
            <div className="row banner-actions">
              <a className="secondary" href="#connections">
                <SlidersHorizontal size={15} /> Set provider
              </a>
              <button type="button" className="primary" onClick={() => void startDemo()}>
                <FlaskConical size={15} /> Try offline demo
              </button>
            </div>
          </div>
        )}

        <form autoComplete="off" onSubmit={requestQuote} className="setup">
          <fieldset disabled={busy} className="setup">
            <DirectionPicker
              reverse={reverse}
              toggle={() => {
                flip(!reverse);
                fail(undefined);
              }}
            />
            {reverse ? (
              <div className="swap-field">
                <label htmlFor="amount">On-chain amount</label>
                <div className="amount-field">
                  <input
                    id="amount"
                    aria-label="On-chain amount in sats"
                    required
                    inputMode="numeric"
                    placeholder="50,000"
                    value={amount}
                    onChange={e => {
                      fail(undefined);
                      setAmount(e.target.value);
                    }}
                    onFocus={e => {
                      if (parseAmount(amount)) setAmount(amount.replaceAll(',', ''));
                      e.target.select();
                    }}
                    onBlur={() => {
                      const n = Number(amount);
                      if (/^\d+$/.test(amount) && Number.isSafeInteger(n)) setAmount(n.toLocaleString('en-US'));
                    }}
                  />
                  <span className="unit">sats</span>
                </div>
                <div className="preset-row" aria-label="Quick satoshi amounts">
                  {quickPresets.map(val => {
                    const active = parseAmount(amount) === val;
                    return (
                      <button
                        key={val}
                        type="button"
                        className={'preset-chip' + (active ? ' active' : '')}
                        onClick={() => {
                          fail(undefined);
                          setAmount(val.toLocaleString('en-US'));
                        }}
                      >
                        {val / 1000}k
                      </button>
                    );
                  })}
                </div>
                <p className={error?.field === 'amount' ? 'error' : 'muted note'}>
                  {error?.field === 'amount' ? error.text : 'The claim miner fee is deducted from this HTLC output.'}
                </p>
              </div>
            ) : (
              <Destination
                key="invoice"
                id="invoice"
                label="Lightning invoice"
                multiline
                value={invoice}
                placeholder="Fixed-amount BOLT 11 invoice"
                error={error?.field === 'invoice' ? error.text : undefined}
                onChange={value => {
                  fail(undefined);
                  setInvoice(value);
                }}
                hint="Use a fresh invoice with enough expiry for Bitcoin confirmations."
              />
            )}

            <Destination
              key={reverse ? 'receive' : 'refund'}
              id="address"
              label={reverse ? 'Bitcoin receive address or Paykit Pubky ID' : 'Bitcoin refund address'}
              placeholder={reverse ? addressHint : network === 'mainnet' ? 'bc1q... or bc1p...' : 'tb1... or bcrt1...'}
              value={address}
              error={error?.field === 'address' ? error.text : undefined}
              onChange={value => {
                fail(undefined);
                setPaykitNote('');
                if (reverse) {
                  setDestination(value);
                  setPayeePubky(undefined);
                } else {
                  setRefund(value);
                }
              }}
              showPaykitAction={reverse && looksLikePubky(destination)}
              resolvingPaykit={resolvingPaykit}
              onResolvePaykit={() => void resolvePaykitDestination()}
              hint={
                paykitNote ||
                (reverse
                  ? 'Paste a SegWit/Taproot address or a pubky:// ID to resolve via Paykit.'
                  : 'Used if you ever need to refund after timeout.')
              }
            />

            {error && !error.field && (
              <p role="alert" className="error">
                {error.text}
              </p>
            )}
            <button
              type="submit"
              className="primary"
              disabled={busy || !address.trim() || !(reverse ? amount.trim() : invoice.trim())}
            >
              {busy ? 'Negotiating quote over Iroh...' : 'Review swap'} <ArrowRight size={19} />
            </button>
          </fieldset>
        </form>

        <a className="provider-summary" href="#connections">
          <Server size={15} />
          {providerLabel(engine.config)}
          <ChevronRight size={15} />
        </a>
        {sessionOnly() && (
          <p className="error" role="alert">
            Browser storage is unavailable. Settings apply only to this tab.
          </p>
        )}
      </section>
      {pending.length > 0 ? (
        <a className="pending" href="#history">
          <Clock3 size={17} /> {pending.length} open {pending.length === 1 ? 'swap' : 'swaps'}
        </a>
      ) : (
        !engine.unlocked &&
        saved === false &&
        !file && (
          <a href="#restore" className="text-link restore-swap">
            <History size={16} /> Restore a swap from backup
          </a>
        )
      )}
    </>
  );
}

function Detail({ engine, swap }: Props & { swap: ExternalSwap }) {
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState('');
  const waiting = !swap.previouslyFunded && !swap.funded && ['PAYING', 'CREATED'].includes(swap.state);

  async function refund(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    fail('');
    try {
      await engine.refund(swap.id, new FormData(e.currentTarget).has('unpaid'));
    } catch (err) {
      fail(message(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card detail">
      <div className="row">
        <a href="#history" className="back">
          <ArrowLeft size={16} /> History
        </a>
        <NetworkBadge network={engine.config.network} />
      </div>
      {(!waiting || swap.paymentSent || swap.action || swap.deadline) && <h1 aria-live="polite">{title(swap)}</h1>}
      {waiting && !swap.action && !swap.deadline && (
        <PaymentRequest engine={engine} swap={swap} backup={saved => <Backup engine={engine} saved={saved} />} />
      )}
      <SwapProgress swap={swap} engine={engine} />
      {swap.paykitProof && <PaykitProofCard proof={swap.paykitProof} />}
      <details className="review-summary">
        <summary>
          <span>Amounts and fees</span>
          <b>{sats(swap.direction === 'reverse' ? swap.invoiceSat : swap.onchainAmountSat)}</b>
          <ChevronDown size={16} />
        </summary>
        <Totals data={swap} />
      </details>
      {swap.canRefund && (
        <form className="setup" onSubmit={refund}>
          <h2>Refund deposit</h2>
          <p className="note">
            Confirm in your Lightning wallet that the invoice is unpaid with no payment pending before broadcasting a refund.
          </p>
          <label className="browser-consent">
            <input name="unpaid" type="checkbox" required />I checked my wallet. The invoice is unpaid.
          </label>
          <button className="primary" disabled={busy}>
            {busy ? 'Broadcasting refund...' : 'Send refund to my address'}
          </button>
        </form>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <details className="review-summary">
        <summary>
          <span>Swap details</span>
          <ChevronDown size={16} />
        </summary>
        {transactions(swap).map(([label, txid]) => (
          <CopyValue key={label} label={label + ' transaction ID'} value={txid} />
        ))}
        <CopyValue label="HTLC contract address" value={swap.htlcAddress} />
        <CopyValue label="Provider Pubky ID" value={engine.config.provider} />
        <CopyValue label="Swap ID" value={swap.id} />
        <CopyValue label="Payment hash" value={swap.paymentHash} />
        <dl className="facts">
          <dt>Refund height</dt>
          <dd>{swap.refundHeight.toLocaleString('en-US')}</dd>
        </dl>
      </details>
      {(!waiting || swap.paymentSent || swap.action) && <Backup engine={engine} />}
      {finished(swap) && (
        <a href="#swap" className="primary">
          New swap <ArrowRight size={17} />
        </a>
      )}
    </section>
  );
}

export function Settings({ engine }: Props) {
  const [config, edit] = useState<SwapConfig>({ ...engine.config });
  const [providerName, setProviderName] = useState('');
  const [savedList, setSavedList] = useState(() => savedProviders(engine.config.network));
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ProviderTestResult>();
  const [error, fail] = useState('');
  const [busy, setBusy] = useState(false);
  const [warn, setWarn] = useState(false);
  const pending = engine.snapshot().swaps.some(s => !finished(s));

  useEffect(() => {
    setSavedList(savedProviders(config.network));
  }, [config.network]);

  async function apply(next: SwapConfig) {
    if (engine.working || pending || busy) return;
    setBusy(true);
    fail('');
    try {
      const selected = rememberConfig(next);
      await changeSession(createExternalEngine(selected), 'swap');
    } catch (err) {
      fail(message(err));
    } finally {
      setBusy(false);
    }
  }

  async function runTest() {
    if (!config.provider.trim() || testing) return;
    setTesting(true);
    setTestResult(undefined);
    fail('');
    try {
      const res = await testProviderConnection(config.network, config.provider);
      setTestResult(res);
    } catch (err) {
      fail(message(err));
    } finally {
      setTesting(false);
    }
  }

  function handleSaveProvider() {
    if (!config.provider.trim()) return;
    try {
      saveProvider({ name: providerName || 'Saved provider', provider: config.provider, network: config.network });
      setSavedList(savedProviders(config.network));
      setProviderName('');
      fail('');
    } catch (err) {
      fail(message(err));
    }
  }

  async function lock() {
    if (engine.working || busy) return;
    setBusy(true);
    fail('');
    try {
      await changeSession(createExternalEngine(engine.config), null);
    } catch (err) {
      fail(message(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card connections settings">
      <div className="row">
        <h1>Advanced settings</h1>
        <NetworkBadge network={config.network} />
      </div>

      {pending ? (
        <>
          <h2>Active swap recovery</h2>
          <p className="muted note">
            Active swaps are being monitored. Finish them or lock recovery before changing provider or network.
          </p>
          <CopyValue label="Provider" value={engine.config.provider} />
          <CopyValue label="Esplora API" value={engine.config.chainUrl} />
          <Backup engine={engine} />
          {warn && (
            <p className="mainnet-warning">
              Locking pauses claim monitoring. Unlock again promptly with the same network, provider, and passphrase.
            </p>
          )}
          <button
            type="button"
            className="secondary"
            disabled={engine.working || busy}
            onClick={() => (!warn ? setWarn(true) : void lock())}
          >
            <Lock size={17} /> {warn ? 'Lock and pause monitoring' : 'Lock recovery'}
          </button>
        </>
      ) : (
        <>
          <form
            className="setup"
            autoComplete="off"
            onSubmit={e => {
              e.preventDefault();
              void apply(config);
            }}
          >
            <label>
              Bitcoin network
              <select
                value={config.network}
                onChange={e => {
                  const network = e.target.value as SwapNetwork;
                  fail('');
                  setTestResult(undefined);
                  edit({
                    ...config,
                    network,
                    provider:
                      network === engine.config.network
                        ? engine.config.provider
                        : network === 'mainnet'
                          ? DEFAULT_MAINNET_PROVIDER
                          : '',
                    chainUrl: esploraDefaults[network].chainUrl,
                    backupChainUrl: esploraDefaults[network].backupChainUrl,
                  });
                }}
              >
                {networks.map(n => (
                  <option key={n}>{n}</option>
                ))}
              </select>
            </label>

            <label>
              Pubky Swap provider (z32 Pubky ID or z32@https://relay)
              <input
                type="text"
                value={config.provider}
                spellCheck={false}
                placeholder="pubky://... or 52-char z32 Pubky ID"
                onChange={e => {
                  fail('');
                  setTestResult(undefined);
                  edit({ ...config, provider: e.target.value });
                }}
              />
            </label>

            <div className="row inline-actions">
              <button
                type="button"
                className="secondary"
                disabled={testing || !config.provider.trim()}
                onClick={() => void runTest()}
              >
                <Radio size={15} /> {testing ? 'Testing Iroh connection...' : 'Test connection'}
              </button>
              <button
                type="button"
                className="secondary"
                disabled={!config.provider.trim()}
                onClick={handleSaveProvider}
              >
                Save provider
              </button>
            </div>

            {config.provider.trim() && (
              <label>
                Label for saved provider (optional)
                <input
                  type="text"
                  value={providerName}
                  placeholder="My Umbrel provider"
                  onChange={e => setProviderName(e.target.value)}
                />
              </label>
            )}

            {testResult && (
              <div className="test-result">
                <p className="verified">
                  <Check size={15} /> Connected over Iroh pubky-swap/direct/1
                </p>
                <dl className="facts">
                  <dt>Directions</dt>
                  <dd>{testResult.offer.directions.join(', ')}</dd>
                  <dt>Limits</dt>
                  <dd>
                    {sats(testResult.effectiveMinSat)} to {sats(testResult.offer.max_amount_sat)}
                  </dd>
                  <dt>Base / PPM fee</dt>
                  <dd>
                    {testResult.offer.base_fee_sat} sat + {testResult.offer.fee_ppm} ppm
                  </dd>
                  <dt>Paykit Capabilities</dt>
                  <dd>{testResult.supportsPaykitCap ? 'Supported (paykit-cap-v1)' : 'Native wire only'}</dd>
                  <dt>Swap listing</dt>
                  <dd>{testResult.supportsSwapList ? 'Supported (swap-list-v1)' : 'No'}</dd>
                </dl>
              </div>
            )}

            {savedList.length > 0 && (
              <div className="saved-providers">
                <h3>Saved providers ({config.network})</h3>
                {savedList.map(item => (
                  <div key={item.provider} className="row saved-row">
                    <button
                      type="button"
                      className="saved-pick"
                      onClick={() => edit({ ...config, provider: item.provider })}
                    >
                      <b>{item.name}</b>
                      <small>{item.provider.slice(0, 14)}...</small>
                    </button>
                    <button
                      type="button"
                      className="icon"
                      aria-label={'Remove ' + item.name}
                      onClick={() => {
                        removeProvider(item.network, item.provider);
                        setSavedList(savedProviders(config.network));
                      }}
                    >
                      <Trash2 size={15} />
                    </button>
                  </div>
                ))}
              </div>
            )}

            <label>
              Negotiation protocol
              <select
                value={config.negotiation}
                onChange={e => edit({ ...config, negotiation: e.target.value as NegotiationMode })}
              >
                {negotiationModes.map(m => (
                  <option key={m.value} value={m.value}>
                    {m.label}
                  </option>
                ))}
              </select>
            </label>

            <label>
              Reverse swap claim confirmations
              <select
                value={config.reverseConfirmations ?? 1}
                onChange={e => edit({ ...config, reverseConfirmations: Number(e.target.value) })}
              >
                <option value={1}>1 confirmation (fastest, default)</option>
                <option value={2}>2 confirmations</option>
                <option value={3}>3 confirmations</option>
                <option value={6}>6 confirmations</option>
              </select>
            </label>

            <label>
              Esplora API URL
              <input
                type="url"
                required
                value={config.chainUrl}
                placeholder={esploraDefaults[config.network].chainUrl || 'http://127.0.0.1:3002'}
                onChange={e => edit({ ...config, chainUrl: e.target.value })}
              />
            </label>

            <label>
              Backup Esplora API URL (optional)
              <input
                type="url"
                value={config.backupChainUrl ?? ''}
                placeholder={esploraDefaults[config.network].backupChainUrl || 'Optional failover Esplora URL'}
                onChange={e => edit({ ...config, backupChainUrl: e.target.value || undefined })}
              />
            </label>

            <label>
              Paykit Homeserver gateway
              <input
                type="url"
                value={config.paykitGateway}
                placeholder={DEFAULT_PAYKIT_GATEWAY}
                onChange={e => edit({ ...config, paykitGateway: e.target.value })}
              />
            </label>

            {error && (
              <p className="error" role="alert">
                {error}
              </p>
            )}
            <button type="submit" className="primary" disabled={busy}>
              {busy ? 'Applying...' : 'Use settings'}
            </button>
            <button
              type="button"
              className="secondary"
              disabled={busy}
              onClick={() => void apply({ ...defaultConfig })}
            >
              Restore defaults
            </button>
          </form>

          {engine.unlocked && (
            <>
              <h2>Recovery vault</h2>
              <Backup engine={engine} />
              <button type="button" className="secondary" onClick={() => void lock()}>
                <Lock size={16} /> Lock recovery
              </button>
            </>
          )}

          <h2>Other modes</h2>
          <div className="settings-list">
            <button type="button" className="setting-option" onClick={() => void startDemo()}>
              <FlaskConical size={20} />
              <span>
                <b>Try offline demo</b>
                <small>Simulate reverse and submarine swaps with Paykit signed proofs</small>
              </span>
              <ChevronRight size={17} />
            </button>
            <a href="#restore" className="setting-option">
              <KeyRound size={20} />
              <span>
                <b>Resume or restore swaps</b>
                <small>Unlock browser storage or import a .vault backup</small>
              </span>
              <ChevronRight size={17} />
            </a>
          </div>
        </>
      )}
    </section>
  );
}

export function External({ engine, screen, id }: Props & { screen: string; id?: string }) {
  const [vault, setVault] = useState<{ owner: ExternalEngine; saved: boolean | 'unavailable' }>();
  const saved = vault?.owner === engine ? vault.saved : undefined;

  useEffect(() => {
    let active = true;
    if (!openedAsFile()) {
      engine
        .hasVault()
        .then(value => {
          if (active) setVault({ owner: engine, saved: value });
        })
        .catch(() => {
          if (active) setVault({ owner: engine, saved: 'unavailable' });
        });
    }
    return () => {
      active = false;
    };
  }, [engine, engine.unlocked]);

  const { swaps } = engine.snapshot();
  if (screen === 'connections') return <Settings engine={engine} />;
  if (screen === 'history' || screen === 'resume' || screen === 'restore' || id) {
    if (!engine.unlocked) {
      const empty = screen === 'history' && !id && saved === false;
      return (
        <section className="card detail recovery-page">
          <div className="row">
            <h1>Swap history</h1>
            <NetworkBadge network={engine.config.network} />
          </div>
          {openedAsFile() ? (
            <p className="muted note">Serve this standalone file on http://127.0.0.1 or HTTPS to enable persistent encrypted recovery storage.</p>
          ) : saved === 'unavailable' ? (
            <p className="error" role="alert">
              Cannot access browser storage. Enable site storage and reload.
            </p>
          ) : saved === undefined ? (
            <p role="status">Checking saved swaps...</p>
          ) : empty ? (
            <div className="empty">
              <History size={30} />
              <h2>No saved swaps here</h2>
              <p className="muted">This browser has no swaps saved for the selected network and provider.</p>
              <a className="primary" href="#swap">
                New swap <ArrowRight size={17} />
              </a>
              <a className="secondary" href="#restore">
                <KeyRound size={17} /> Restore from backup
              </a>
            </div>
          ) : (
            <>
              <Recovery engine={engine} />
              <a className="back" href="#swap">
                <ArrowLeft size={15} /> Back to swaps
              </a>
            </>
          )}
        </section>
      );
    }
    const found = swaps.find(s => s.id === id);
    if (id && found) return <Detail key={id} engine={engine} swap={found} />;
    return <Activity swaps={swaps} badge={<NetworkBadge network={engine.config.network} />} />;
  }
  return <Composer engine={engine} saved={saved} />;
}
