import { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  ArrowDownUp,
  ChevronDown,
  History,
  Radio,
  RotateCcw,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Unplug,
} from 'lucide-react';
import type { Connection, Snapshot } from '../shared.js';
import { SignInRequired, browser, post, request } from './api.js';
import { External } from './ExternalSwap.js';
import type { ExternalEngine } from './external.js';
import { currentSession } from './local.js';
import { PaykitView } from './PaykitView.js';
import { Activity, Composer, Detail } from './Swap.js';
import { CopyValue } from './SwapFields.js';
import { ThemePicker } from './ThemePicker.js';
import './style.css';

const iconUrl = document.querySelector<HTMLLinkElement>('link[rel="icon"]')?.href;
const nav = [
  { hash: 'swap', label: 'Swap', Icon: ArrowDownUp },
  { hash: 'history', label: 'History', Icon: History },
  { hash: 'paykit', label: 'Paykit', Icon: Sparkles },
];

const modeLabels = { external: 'External wallet', demo: 'Demo', quotes: 'Quotes only', wallet: 'Wallet' };
const nodeLabels = { demo: 'Simulated node', standalone: 'Standalone', lnd: 'LND' };

function ServerConnections({ connection: c, refresh }: { connection: Connection; refresh: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState('');
  async function reconnect() {
    setBusy(true);
    fail('');
    try {
      await post('reconnect', {});
    } catch (err) {
      fail((err as Error).message);
    } finally {
      setBusy(false);
      refresh();
    }
  }
  return (
    <section className="card connections">
      <h1>Connections</h1>
      <dl className="facts">
        <dt>Mode</dt>
        <dd>{modeLabels[c.mode]}</dd>
        <dt>Network</dt>
        <dd>{c.network}</dd>
        <dt>Lightning node</dt>
        <dd>{nodeLabels[c.node]}</dd>
        <dt>Transport</dt>
        <dd>{c.transport}</dd>
        <dt>Negotiation</dt>
        <dd>{c.negotiation}</dd>
        <dt>Provider</dt>
        <dd>{c.mode === 'demo' ? 'Simulated' : c.connected ? 'Connected' : 'Disconnected'}</dd>
      </dl>
      {c.provider && <CopyValue label="Provider Pubky ID" value={c.provider} />}
      {c.clientPubky && <CopyValue label="Client Pubky ID" value={c.clientPubky} />}
      {!c.connected && (
        <button className="primary" onClick={reconnect} disabled={busy}>
          <RotateCcw size={17} /> {busy ? 'Connecting...' : 'Reconnect provider'}
        </button>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {c.mode === 'demo' && (
        <>
          <h2>Connect a live provider</h2>
          <p className="muted note">Start in quote mode or wallet mode with any Pubky Swap provider:</p>
          <pre>PUBKY_SWAP_NETWORK=signet PUBKY_SWAP_PROVIDER=&lt;provider-z32&gt; npm start -- --quotes</pre>
        </>
      )}
    </section>
  );
}

function App() {
  const [hash, route] = useState(location.hash);
  const [state, update] = useState<Snapshot>();
  const [error, fail] = useState('');
  const [offline, setOffline] = useState(false);
  const sequence = useRef(0);
  const [screen, id] = hash.slice(1).split('/');
  const current = screen || 'swap';
  const navPage = ['resume', 'restore'].includes(current) ? 'history' : current;

  const refresh = useCallback(async () => {
    const version = ++sequence.current;
    try {
      const snapshot = await request<Snapshot>('state');
      if (version !== sequence.current) return;
      update(snapshot);
      fail('');
      setOffline(false);
    } catch (e) {
      if (version !== sequence.current) return;
      if (e instanceof SignInRequired) {
        update(undefined);
        fail(e.message);
      } else {
        setOffline(true);
      }
    }
  }, []);

  useEffect(() => {
    let stream: EventSource | undefined;
    let interval: number | undefined;
    const navigate = () => {
      if (!browser && location.hash.startsWith('#token=')) {
        location.reload();
        return;
      }
      route(location.hash);
      window.scrollTo(0, 0);
    };
    window.addEventListener('hashchange', navigate);
    async function init() {
      if (!browser && location.hash.startsWith('#token=')) {
        const token = location.hash.slice(7);
        history.replaceState(null, '', '/');
        route('');
        try {
          await post('session', { token });
        } catch (e) {
          fail((e as Error).message);
          return;
        }
      }
      await refresh();
      if (browser) {
        window.addEventListener('pubky-swap-change', refresh);
      } else {
        stream = new EventSource('/api/events');
        stream.onmessage = refresh;
        stream.onerror = () => {
          void refresh();
        };
      }
      interval = window.setInterval(refresh, 15_000);
    }
    void init();
    return () => {
      stream?.close();
      window.removeEventListener('pubky-swap-change', refresh);
      window.clearInterval(interval);
      window.removeEventListener('hashchange', navigate);
    };
  }, [refresh]);

  const c = state?.connection;
  const external = browser && c?.mode === 'external';
  const demo = c?.mode === 'demo';
  const externalEngine = external ? (currentSession().engine as ExternalEngine) : undefined;

  return (
    <>
      <header className="shell">
        <div className="bar">
          <a href="#swap" className="brand">
            <img src={iconUrl} width="34" height="34" alt="" />
            Pubky Swap
          </a>
          <nav aria-label="Main">
            {nav.map(({ hash: target, label, Icon }) => (
              <a key={target} href={'#' + target} aria-current={navPage === target ? 'page' : undefined}>
                <Icon size={17} strokeWidth={2.1} />
                {label}
              </a>
            ))}
          </nav>
          <div className="toolbar">
            <ThemePicker />
            {c && (
              <a
                href="#connections"
                className="connection"
                aria-label={external ? 'Advanced settings' : 'Connections'}
                aria-current={current === 'connections' ? 'page' : undefined}
              >
                {external ? (
                  <>
                    <SlidersHorizontal size={16} /> Advanced
                  </>
                ) : (
                  <>
                    <span className={'led ' + (offline || !c.connected ? 'off' : demo ? 'simulated' : '')} />
                    <span>
                      <span className="node-status">
                        {demo ? 'Demo' : !c.connected ? 'Disconnected' : c.mode === 'wallet' ? nodeLabels[c.node] : 'Quotes'} ·{' '}
                      </span>
                      {c.network}
                    </span>
                    <ChevronDown size={15} />
                  </>
                )}
              </a>
            )}
          </div>
        </div>
      </header>
      <main className={current === 'swap' ? 'narrow' : ''}>
        {error || offline || !state || !c ? (
          <section className="card empty" role="status">
            <Unplug size={28} />
            <h1>{error ? 'Sign in' : offline ? 'Server unavailable' : 'Connecting...'}</h1>
            <p>{error || (offline ? 'Check that Pubky Swap Web is running before retrying.' : '')}</p>
            {offline && (
              <button className="secondary" onClick={refresh}>
                Try again
              </button>
            )}
          </section>
        ) : (
          <>
            {current === 'paykit' ? (
              <PaykitView connection={c} externalEngine={externalEngine} />
            ) : external && externalEngine ? (
              <External engine={externalEngine} screen={current} id={id} />
            ) : current === 'connections' ? (
              <ServerConnections connection={c} refresh={refresh} />
            ) : current === 'history' ? (
              <Activity swaps={state.swaps} />
            ) : id ? (
              <Detail key={id} swap={state.swaps.find(s => s.id === id)} connection={c} refresh={refresh} />
            ) : (
              <Composer key={c.mode + c.provider} connection={c} swaps={state.swaps} refresh={refresh} />
            )}
            <footer>
              {external ? <ShieldCheck size={16} /> : <Radio size={15} />}
              {external
                ? 'Direct Iroh P2P · Paykit Capabilities swap/1 · No central swap server'
                : demo
                  ? 'Offline demo · Real Paykit signed proofs · No real funds'
                  : c.mode === 'quotes'
                    ? 'Live quotes · No wallet connected'
                    : 'Wallet mode · ' + c.network}
            </footer>
          </>
        )}
      </main>
    </>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
