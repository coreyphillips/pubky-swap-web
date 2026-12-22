import { useEffect, useRef, useState } from 'react';
import {
  ArrowRightLeft,
  Check,
  Clipboard,
  Copy,
  Download,
  Globe2,
  LoaderCircle,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import type { PaykitProof } from '../shared.js';
import { Coin } from './Swap.js';

export function NetworkBadge({ network }: { network: string }) {
  return (
    <span className="pill network-badge">
      <Globe2 size={14} aria-hidden="true" />
      {network}
    </span>
  );
}

export function DirectionPicker({ reverse, toggle }: { reverse: boolean; toggle: () => void }) {
  function side(send: boolean) {
    const lightning = send === reverse;
    return (
      <div className={'route-side ' + (lightning ? 'route-bolt' : 'route-btc')}>
        <Coin lightning={lightning} />
        <span>
          <small>{send ? 'You send' : 'You receive'}</small>
          <strong>{lightning ? 'Lightning' : 'On-chain'}</strong>
        </span>
      </div>
    );
  }
  return (
    <div className="route" role="group" aria-label="Swap direction">
      {side(true)}
      <button
        type="button"
        className="switch"
        aria-label="Reverse swap direction"
        title="Reverse swap direction"
        onClick={toggle}
      >
        <ArrowRightLeft size={19} aria-hidden="true" />
      </button>
      {side(false)}
    </div>
  );
}

type DestinationProps = {
  id: string;
  label: string;
  value: string;
  placeholder: string;
  onChange: (value: string) => void;
  hint?: string;
  error?: string;
  multiline?: boolean;
  onResolvePaykit?: () => void;
  resolvingPaykit?: boolean;
  showPaykitAction?: boolean;
};

export function Destination({
  id,
  label,
  value,
  placeholder,
  onChange,
  hint,
  error,
  multiline,
  onResolvePaykit,
  resolvingPaykit,
  showPaykitAction,
}: DestinationProps) {
  const [blocked, setBlocked] = useState(false);
  const [reading, setReading] = useState(false);
  const revision = useRef(0);
  useEffect(() => () => { revision.current++; }, []);

  function change(text: string) {
    revision.current++;
    setBlocked(false);
    onChange(text);
  }

  async function paste() {
    const version = revision.current;
    setReading(true);
    try {
      const text = (await navigator.clipboard.readText()).trim();
      if (!text) throw new Error();
      if (version === revision.current) change(text);
    } catch {
      if (version === revision.current) {
        setBlocked(true);
        document.getElementById(id)?.focus();
      }
    } finally {
      setReading(false);
    }
  }

  const common = {
    id,
    value,
    placeholder,
    spellCheck: false,
    autoComplete: 'off',
    autoCapitalize: 'none',
    'aria-invalid': !!error,
    'aria-describedby': error || blocked || hint ? id + '-hint' : undefined,
  };

  return (
    <div className="swap-field">
      <label htmlFor={id}>{label}</label>
      <div className="paste-field">
        {multiline ? (
          <textarea {...common} rows={2} onChange={e => change(e.target.value)} />
        ) : (
          <input {...common} onChange={e => change(e.target.value)} />
        )}
        {showPaykitAction && onResolvePaykit && (
          <button
            type="button"
            className="paykit-resolve-btn"
            onClick={onResolvePaykit}
            disabled={resolvingPaykit}
            title="Resolve Paykit public payment endpoints for this Pubky ID"
          >
            {resolvingPaykit ? <LoaderCircle size={15} className="spin" /> : <Sparkles size={15} />} Paykit
          </button>
        )}
        <button type="button" onClick={paste} disabled={reading} aria-label={'Paste ' + label}>
          {reading ? <LoaderCircle size={15} className="spin" /> : <Clipboard size={15} />} Paste
        </button>
      </div>
      {(error || blocked || hint) && (
        <p id={id + '-hint'} className={error || blocked ? 'error' : 'muted note'} role={error || blocked ? 'alert' : undefined}>
          {error || (blocked ? 'Clipboard unavailable. Paste directly into the field.' : hint)}
        </p>
      )}
    </div>
  );
}

export function CopyValue({
  label,
  value,
  compactInvoice,
}: {
  label: string;
  value: string;
  compactInvoice?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const [expanded, setExpanded] = useState(!compactInvoice);
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setExpanded(true);
    }
  }
  return (
    <div className="copy">
      <div className="row">
        <span>{label}</span>
        <div className="copy-actions">
          {compactInvoice && (
            <button type="button" className="copy-action" onClick={() => setExpanded(!expanded)}>
              {expanded ? 'Hide' : 'Show'}
            </button>
          )}
          <button type="button" className="copy-action" onClick={copy}>
            {copied ? <Check size={14} /> : <Copy size={14} />}
            {copied ? 'Copied' : 'Copy'}
          </button>
        </div>
      </div>
      {expanded && <code>{value}</code>}
    </div>
  );
}

export function PaykitProofCard({ proof }: { proof: PaykitProof }) {
  function downloadProof() {
    const json = JSON.stringify(proof, null, 2);
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
    link.download = 'paykit-swap-proof-' + proof.contractHash.slice(0, 12) + '.json';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }
  return (
    <details className="review-summary paykit-proof">
      <summary>
        <span className="verified">
          <ShieldCheck size={16} /> Paykit signed contract ({proof.wire})
        </span>
      </summary>
      <div className="proof-body">
        <p className="muted note">
          Cryptographically verified Ed25519 hash chain over RFC 8785 canonical swap terms, commit, and contract.
        </p>
        <CopyValue label="terms_hash" value={proof.termsHash} />
        <CopyValue label="commit_hash" value={proof.commitHash} />
        <CopyValue label="contract_hash" value={proof.contractHash} />
        <CopyValue label="Provider signing key" value={proof.signerKey} />
        <button type="button" className="secondary" onClick={downloadProof}>
          <Download size={15} /> Export signed Paykit proof JSON
        </button>
      </div>
    </details>
  );
}
