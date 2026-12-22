import { useState, type FormEvent } from 'react';
import {
  ArrowRight,
  KeyRound,
  LoaderCircle,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import { DEFAULT_PAYKIT_GATEWAY, fromWireNetwork, PublicError, type Connection } from '../shared.js';
import {
  resolvePaykitProfile,
  selectOnchainEndpoint,
  type ResolvedPaykitProfile,
} from '../protocol/paykit.js';
import { browser, post } from './api.js';
import type { ExternalEngine } from './external.js';
import { changeSession } from './local.js';
import { preferredConfig, rememberConfig } from './providers.js';
import { createExternalEngine } from './external.js';
import { CopyValue, NetworkBadge } from './SwapFields.js';

export function PaykitView({
  connection,
  externalEngine,
}: {
  connection: Connection;
  externalEngine?: ExternalEngine;
}) {
  const [query, setQuery] = useState(connection.provider || '');
  const [gateway, setGateway] = useState(
    externalEngine?.paykitGateway || preferredConfig().paykitGateway || DEFAULT_PAYKIT_GATEWAY
  );
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState('');
  const [profile, setProfile] = useState<ResolvedPaykitProfile>();

  const identityKeys = externalEngine?.paykitIdentity();

  async function resolvePubky(target: string) {
    if (busy || !target.trim()) return;
    setBusy(true);
    fail('');
    setProfile(undefined);
    try {
      const result = browser
        ? await resolvePaykitProfile(target.trim(), gateway.trim() || DEFAULT_PAYKIT_GATEWAY)
        : await post<ResolvedPaykitProfile>('paykit-resolve', {
            pubky: target.trim(),
            gateway: gateway.trim() || DEFAULT_PAYKIT_GATEWAY,
          });
      setProfile(result);
    } catch (err) {
      fail(err instanceof PublicError || err instanceof Error ? err.message : 'Unable to resolve Paykit identity.');
    } finally {
      setBusy(false);
    }
  }

  async function lookup(e: FormEvent) {
    e.preventDefault();
    await resolvePubky(query);
  }

  async function useAsProvider(pubky: string, wireNet?: string) {
    if (!browser) return;
    const current = preferredConfig();
    const nextNet = wireNet ? fromWireNetwork(wireNet) : current.network;
    const updated = rememberConfig({
      ...current,
      network: nextNet,
      provider: pubky,
      negotiation: 'auto',
    });
    await changeSession(createExternalEngine(updated), 'swap');
  }

  function swapToEndpoint(address: string, pubky: string) {
    try {
      sessionStorage.setItem('pubky-swap-web:prefill-address', JSON.stringify({ address, pubky }));
    } catch {
      /* ignore */
    }
    location.hash = 'swap';
  }

  const swapProfile = profile?.swapDescriptor?.descriptor.profiles.find(p => p.profile === 'swap/1');
  const recommendedOnchain = profile ? selectOnchainEndpoint(profile, connection.network) : undefined;

  return (
    <div className="paykit-stack">
      <section className="card detail">
        <div className="row">
          <h1>
            <Sparkles size={22} className="inline-icon" /> Paykit Explorer
          </h1>
          <NetworkBadge network={connection.network} />
        </div>
        <p className="muted note">
          Inspect any Pubky identity for Paykit v0.2 public Payment Endpoints or a signed Paykit Capabilities
          <code> swap/1 </code>
          swap provider descriptor before connecting over Iroh.
        </p>

        <form className="setup" onSubmit={lookup} autoComplete="off">
          <label>
            Pubky ID or Paykit URI
            <input
              type="text"
              required
              value={query}
              placeholder="pubky://... or 52-char z32 Pubky ID"
              spellCheck={false}
              onChange={e => {
                fail('');
                setQuery(e.target.value);
              }}
            />
          </label>
          {connection.provider && (
            <div className="quick-fill">
              <button
                type="button"
                className="preset-chip"
                disabled={busy}
                onClick={() => {
                  setQuery(connection.provider);
                  void resolvePubky(connection.provider);
                }}
              >
                Inspect active provider ({connection.provider.slice(0, 8)}...{connection.provider.slice(-4)})
              </button>
            </div>
          )}
          <label>
            Pubky Homeserver gateway
            <input
              type="url"
              value={gateway}
              placeholder={DEFAULT_PAYKIT_GATEWAY}
              onChange={e => setGateway(e.target.value)}
            />
          </label>
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
          <button type="submit" className="primary" disabled={busy || !query.trim()}>
            {busy ? <LoaderCircle size={17} className="spin" /> : <Search size={17} />}
            {busy ? 'Resolving Paykit records...' : 'Resolve Paykit identity'}
          </button>
        </form>

        {profile && (
          <div className="paykit-result">
            <h2>Resolved Identity</h2>
            <CopyValue label="Pubky ID (bare z32)" value={profile.pubky} />
            <CopyValue label="Iroh Endpoint ID (hex)" value={profile.endpointIdHex} />

            {profile.swapDescriptor && (
              <div className="descriptor-box">
                <div className="row">
                  <h3>Paykit swap/1 Provider Descriptor</h3>
                  <span className={profile.swapDescriptor.signatureVerified ? 'verified' : 'error'}>
                    {profile.swapDescriptor.signatureVerified ? (
                      <>
                        <ShieldCheck size={15} /> Verified ({profile.swapDescriptor.signerSource})
                      </>
                    ) : (
                      <>
                        <ShieldAlert size={15} /> Unverified signature
                      </>
                    )}
                  </span>
                </div>
                {profile.swapDescriptor.expired && (
                  <p className="error">This descriptor has expired. Refresh or check the provider live over Iroh.</p>
                )}
                {swapProfile && (
                  <dl className="facts">
                    <dt>Network</dt>
                    <dd>{swapProfile.terms.network}</dd>
                    <dt>Required confirmations</dt>
                    <dd>{swapProfile.terms.required_confirmations}</dd>
                    <dt>HTLC timeout</dt>
                    <dd>{swapProfile.terms.htlc_timeout_blocks} blocks</dd>
                    <dt>Advertised edges</dt>
                    <dd>{swapProfile.edges.length}</dd>
                  </dl>
                )}
                {browser && (
                  <button
                    type="button"
                    className="primary"
                    onClick={() => void useAsProvider(profile.pubky, swapProfile?.terms.network)}
                  >
                    Use as swap provider <ArrowRight size={16} />
                  </button>
                )}
              </div>
            )}

            {profile.endpoints.length > 0 && (
              <div className="endpoints-box">
                <h3>Public Payment Endpoints ({profile.endpoints.length})</h3>
                {profile.endpoints.map(ep => (
                  <div key={ep.endpointId + ep.payload} className="endpoint-row">
                    <div className="row">
                      <strong>{ep.endpointId}</strong>
                      <span className="pill">{ep.source}</span>
                    </div>
                    <code>{ep.payload}</code>
                  </div>
                ))}
                {recommendedOnchain && browser && (
                  <button
                    type="button"
                    className="secondary"
                    onClick={() => swapToEndpoint(recommendedOnchain.payload, profile.pubky)}
                  >
                    Swap Lightning to {recommendedOnchain.endpointId} <ArrowRight size={15} />
                  </button>
                )}
              </div>
            )}

            {profile.warnings.map((w, i) => (
              <p key={i} className="muted note">
                {w}
              </p>
            ))}
          </div>
        )}
      </section>

      <section className="card detail">
        <div className="row">
          <h2>
            <KeyRound size={19} className="inline-icon" /> Your Local Pubky & Paykit Identity
          </h2>
          <span className="pill">KDF v1</span>
        </div>
        {identityKeys ? (
          <>
            <p className="muted note">
              Derived deterministically from your unlocked encrypted browser vault. Your Pubky ID authenticates Iroh
              connections and signed Paykit Capabilities swap commits.
            </p>
            <CopyValue label="Your Pubky ID (bare z32)" value={identityKeys.ownerPubky} />
            <CopyValue label="Paykit Gen 1 Routing Key (z32)" value={identityKeys.routingPubky} />
            <CopyValue label="Paykit Gen 1 Capability Signing Key (base64url)" value={identityKeys.capSigningPublicKeyB64} />
          </>
        ) : connection.clientPubky ? (
          <>
            <p className="muted note">
              Active session Pubky identity used to authenticate with swap providers.
            </p>
            <CopyValue label="Session Pubky ID (bare z32)" value={connection.clientPubky} />
          </>
        ) : (
          <p className="muted note">
            Unlock or create an encrypted recovery vault on the Swap or History tab to view your persistent Pubky and
            Paykit KDF v1 keys.
          </p>
        )}
      </section>
    </div>
  );
}
