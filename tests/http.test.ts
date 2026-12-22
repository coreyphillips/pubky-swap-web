import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { actions } from '../server/actions.js';
import { createDemo } from '../server/demo.js';
import { startHttp } from '../server/http.js';

function makeWebFixture(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pubky-swap-web-test-'));
  writeFileSync(join(dir, 'index.html'), '<!doctype html><html><body>ok</body></html>');
  return dir;
}

test('demo engine quotes, prepares with real Paykit proof, and completes reverse swap', async () => {
  let updates = 0;
  const engine = createDemo(() => { updates++; }, 20);
  try {
    const q = await engine.quote('reverse', 100_000);
    assert.equal(q.allowed, true);
    assert.equal(q.paykitSigned, true);
    assert.equal(q.invoiceSat, q.amountSat + q.feeSat);

    const swap = await engine.prepare('reverse', 100_000, q.feeSat);
    assert.equal(swap.state, 'CREATED');
    assert.equal(swap.action, 'confirm');
    assert.ok(swap.paykitProof);
    assert.equal(swap.paykitProof.wire, 'paykit-cap-core');
    assert.equal(swap.paykitProof.verified, true);
    assert.equal(swap.paykitProof.termsHash.length, 64);
    assert.equal(swap.paykitProof.commitHash.length, 64);
    assert.equal(swap.paykitProof.contractHash.length, 64);

    await engine.confirm(swap.id);
    await new Promise(r => setTimeout(r, 120));
    const final = engine.snapshot().swaps.find(s => s.id === swap.id);
    assert.equal(final?.state, 'CLAIMED');
    assert.ok(final?.txid);
    assert.ok(updates >= 3);
  } finally {
    await engine.close();
  }
});

test('HTTP server serves assets with strict CSP and validates actions', async () => {
  const webRoot = makeWebFixture();
  const engine = createDemo(() => {}, 50);
  const http = await startHttp({
    mode: 'demo',
    port: 0,
    docker: false,
    webRoot,
    snapshot: () => engine.snapshot(),
    action: actions(engine),
  });
  try {
    const home = await fetch(http.url);
    assert.equal(home.status, 200);
    assert.ok(home.headers.get('content-security-policy')?.includes("default-src 'none'"));
    assert.equal(home.headers.get('x-frame-options'), 'DENY');

    const base = new URL(http.url).origin;
    const stateRes = await fetch(base + '/api/state');
    assert.equal(stateRes.status, 200);
    const state = (await stateRes.json()) as { connection: { mode: string } };
    assert.equal(state.connection.mode, 'demo');

    const quoteRes = await fetch(base + '/api/quote', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({ direction: 'submarine', amountSat: 50_000 }),
    });
    assert.equal(quoteRes.status, 200);
    const quote = (await quoteRes.json()) as { allowed: boolean; onchainAmountSat: number };
    assert.equal(quote.allowed, true);
    assert.ok(quote.onchainAmountSat > 50_000);

    // Reject cross-origin POST
    const badOrigin = await fetch(base + '/api/quote', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ direction: 'reverse', amountSat: 50_000 }),
    });
    assert.equal(badOrigin.status, 403);
  } finally {
    await http.close();
    await engine.close();
    rmSync(webRoot, { recursive: true, force: true });
  }
});

test('wallet mode enforces single-use token exchange and HttpOnly session cookie', async () => {
  const webRoot = makeWebFixture();
  const engine = createDemo(() => {}, 50);
  const http = await startHttp({
    mode: 'wallet',
    port: 0,
    docker: false,
    webRoot,
    snapshot: () => engine.snapshot(),
    action: actions(engine),
  });
  try {
    const parsed = new URL(http.url);
    const base = parsed.origin;
    const token = parsed.hash.slice('#token='.length);
    assert.ok(token.length >= 43);

    // Unauthenticated API request must fail with 401
    const unauth = await fetch(base + '/api/state');
    assert.equal(unauth.status, 401);

    // Exchange token for session cookie
    const login = await fetch(base + '/api/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({ token }),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie')?.split(';')[0] ?? '';
    assert.ok(cookie.startsWith('pubkyswap_'));

    // Reusing token fails
    const replay = await fetch(base + '/api/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({ token }),
    });
    assert.equal(replay.status, 401);

    // Cookie authorizes API state read
    const authed = await fetch(base + '/api/state', { headers: { Cookie: cookie } });
    assert.equal(authed.status, 200);
  } finally {
    await http.close();
    await engine.close();
    rmSync(webRoot, { recursive: true, force: true });
  }
});
