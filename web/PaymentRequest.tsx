import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ArrowRight, Clock3, LoaderCircle } from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { PublicError } from '../shared.js';
import type { ExternalEngine, ExternalSwap, PaymentInstructions } from './external.js';
import { CopyValue } from './SwapFields.js';

type Props = {
  engine: ExternalEngine;
  swap: ExternalSwap;
  backup: (saved: () => void) => ReactNode;
};
type Step = 'prepare' | 'checking' | 'returned' | 'confirm' | PaymentInstructions;

const message = (error: unknown) =>
  error instanceof PublicError
    ? error.message
    : 'Could not verify the payment window. Check your wallet before trying again.';

export function PaymentRequest({ engine, swap, backup }: Props) {
  const { id, paymentSent, expiresAt } = swap;
  const reverse = swap.direction === 'reverse';
  const [saved, setSaved] = useState(false);
  const [step, setStep] = useState<Step>('prepare');
  const [error, fail] = useState('');
  const [now, setTime] = useState(Date.now);
  const revision = useRef(0);
  const remaining = Math.max(0, Math.floor((expiresAt - now) / 1000));
  const expired = !remaining;
  const pay = typeof step === 'object' ? step : undefined;

  useEffect(() => {
    if (paymentSent || expired) return;
    const tick = () => setTime(Date.now());
    const hide = () => {
      revision.current++;
      setStep(prev => (prev === 'checking' || typeof prev === 'object' ? 'returned' : prev));
    };
    const visibility = () => (document.hidden ? hide() : tick());
    const timer = setInterval(tick, 1000);
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('pagehide', hide);
    window.addEventListener('pageshow', tick);
    return () => {
      revision.current++;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('pagehide', hide);
      window.removeEventListener('pageshow', tick);
    };
  }, [engine, id, paymentSent, expired]);

  async function show(e: FormEvent) {
    e.preventDefault();
    if (!saved || step !== 'prepare' || document.hidden || Date.now() >= expiresAt) return;
    const version = ++revision.current;
    setStep('checking');
    fail('');
    try {
      const req = await engine.payment(id);
      if (version !== revision.current) return;
      setTime(Date.now());
      setStep(document.hidden || Date.now() >= expiresAt ? 'returned' : req);
    } catch (err) {
      if (version !== revision.current) return;
      setStep('prepare');
      fail(message(err));
    }
  }

  async function monitor() {
    try {
      await engine.markPaymentSent(id);
    } catch (err) {
      fail(message(err));
    }
    void engine.refresh().catch(() => {});
  }

  if (paymentSent) return error ? <p className="error" role="alert">{error}</p> : null;

  const headingText =
    step === 'confirm'
      ? 'Start monitoring?'
      : expired
        ? 'Payment window closed'
        : step === 'returned'
          ? 'Did you send the payment?'
          : pay
            ? reverse
              ? 'Pay with Lightning'
              : 'Send Bitcoin to HTLC'
            : saved
              ? 'Before you pay'
              : 'Save your recovery backup';

  return (
    <section className="payment-request" aria-label="Payment instructions">
      <div className="row payment-heading">
        <h2 aria-live="polite">{headingText}</h2>
        {!expired && step !== 'confirm' && (
          <span className="payment-time" role="timer">
            <Clock3 size={15} /> {Math.floor(remaining / 60)}m {String(remaining % 60).padStart(2, '0')}s left
          </span>
        )}
      </div>
      {step === 'confirm' ? (
        <>
          <p className="note">
            Only continue if your wallet shows a sent or pending payment. This hides payment instructions for this swap while Pubky Swap Web watches Esplora for funding.
          </p>
          <button type="button" className="primary" onClick={() => void monitor()}>
            Start monitoring
          </button>
          <button type="button" className="secondary" onClick={() => setStep('prepare')}>
            Go back
          </button>
        </>
      ) : expired ? (
        <>
          <p role="status" className="mainnet-warning note">
            Do not send any new funds. Keep this tab open if you already sent a payment.
          </p>
          <button type="button" className="secondary" onClick={() => setStep('confirm')}>
            Monitor a payment already sent
          </button>
        </>
      ) : step === 'returned' ? (
        <>
          <p role="status" className="note">
            Payment details were hidden while you switched tabs. Check your wallet first so you never pay twice.
          </p>
          <button type="button" className="primary" onClick={() => setStep('confirm')}>
            I sent the payment
          </button>
          <button type="button" className="secondary" onClick={() => setStep('prepare')}>
            I have not paid yet
          </button>
        </>
      ) : pay ? (
        <>
          <div className="payment-box">
            <strong>{(reverse ? swap.invoiceSat : swap.onchainAmountSat).toLocaleString('en-US')} sats</strong>
            {pay.uri.length <= 2000 && (
              <QRCodeSVG
                className="payment-qr"
                title={reverse ? 'Lightning hold invoice QR code' : 'Bitcoin HTLC deposit QR code'}
                size={240}
                marginSize={4}
                value={reverse ? pay.uri.toUpperCase() : pay.uri}
              />
            )}
            <p className="note">
              {reverse
                ? 'Scan or copy the hold invoice and pay once. Lightning stays pending until the on-chain HTLC confirms and Pubky Swap Web claims it.'
                : 'Send the exact amount in one output, once. Add your wallet miner fee separately.'}
            </p>
          </div>
          <CopyValue compactInvoice={reverse} label={reverse ? 'Lightning hold invoice' : 'HTLC deposit address'} value={pay.value} />
          {!reverse && <CopyValue label="Bitcoin payment URI" value={pay.uri} />}
          <button type="button" className="primary" onClick={() => setStep('confirm')}>
            I sent the payment
          </button>
        </>
      ) : step === 'checking' ? (
        <p className="payment-check" role="status">
          <LoaderCircle size={18} className="spin" /> Checking payment window...
        </p>
      ) : (
        <>
          {!saved && (
            <p className="muted note">
              Save the encrypted recovery file before paying. It protects your preimage, claim/refund branch key, Pubky identity, and signed Paykit contract.
            </p>
          )}
          <div className={saved ? '' : 'first-backup'}>{backup(() => setSaved(true))}</div>
          {saved && (
            <form className="setup" onSubmit={show}>
              <label className="browser-consent">
                <input type="checkbox" required />I saved my encrypted backup and have not sent this payment.
              </label>
              <button className="primary">
                {reverse ? 'Show Lightning invoice' : 'Show HTLC deposit address'} <ArrowRight size={16} />
              </button>
            </form>
          )}
          <button type="button" className="text-link" onClick={() => setStep('confirm')}>
            Monitor a payment already sent
          </button>
        </>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
