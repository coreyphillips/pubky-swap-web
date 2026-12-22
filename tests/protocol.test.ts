import assert from 'node:assert/strict';
import test from 'node:test';
import { ed25519 } from '@noble/curves/ed25519';
import { hex } from '@scure/base';
import {
  buildHtlcScript,
  buildSignedHtlcSpend,
  decodeBolt11,
  generateBranchKeypair,
  generatePreimage,
  htlcP2wshAddress,
  p2wshScriptPubKey,
  addressToScriptPubKey,
  scriptPubKeyToAddress,
  spendVsize,
  verifyP2wshContract,
} from '../protocol/htlc.js';
import { jcs } from '../protocol/jcs.js';
import {
  calculateOfferFee,
  effectiveMinAmountSat,
  policyForNetwork,
  validateAccept,
  validateQuote,
  type SwapAccept,
  type WireQuote,
} from '../protocol/messages.js';
import {
  V1_ATOMICITY,
  SWAP_PROFILE,
  V1_VERSION,
  buildSigningKeyDelegation,
  buildV1Terms,
  deriveGenerationKeys,
  invoiceBlobHash,
  legacyCommitHash,
  legacyContractHash,
  legacyTermsHash,
  openInvoiceBlob,
  sealInvoiceBlob,
  v1CommitHash,
  v1ContractHash,
  v1SignHash,
  v1TermsHash,
  verifyAndOpenV1Contract,
  verifyCapabilityDescriptor,
  verifySigningKeyDelegation,
  verifyV1Quote,
  type SwapCapabilityDescriptor,
  type V1CommitMessage,
  type V1ContractMessage,
  type V1QuoteMessage,
  type V1RfqMessage,
} from '../protocol/paykit.js';
import { EncryptedVault } from '../protocol/vault.js';
import { DEFAULT_MAINNET_PROVIDER } from '../shared.js';
import { scripthashHex } from '../protocol/esplora.js';
import { closeAdvice, swapSteps } from '../web/progress.js';
import type { ExternalSwap } from '../web/external.js';
import { defaultConfig } from '../web/providers.js';
import {
  endpointIdToPubky,
  isBareZ32,
  normalizePubky,
  parseProviderAddress,
  pubkyToEndpointId,
  z32Decode,
  z32Encode,
} from '../protocol/z32.js';

test('Esplora scripthashHex uses forward (unreversed) SHA-256 of scriptPubKey', () => {
  const spk = addressToScriptPubKey('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', 'mainnet');
  // SHA-256(0014751e76e8199196d454941c45d1b3a323f1433bd6) unreversed for Esplora /scripthash/
  assert.equal(
    scripthashHex(spk),
    '8838f796bf4970b148779c05b74b8c49515b322d04035f7faa5d9b2375df2396'
  );
});

test('default mainnet provider is a valid bare z32 Pubky ID', () => {
  assert.equal(DEFAULT_MAINNET_PROVIDER, 'q9x5sfjbpajdebk45b9jashgb86iem7rnwpmu16px3ens63xzwro');
  assert.equal(isBareZ32(DEFAULT_MAINNET_PROVIDER), true);
  assert.equal(defaultConfig.network, 'mainnet');
  assert.equal(defaultConfig.provider, DEFAULT_MAINNET_PROVIDER);
  assert.equal(defaultConfig.reverseConfirmations, 1);
  const parsed = parseProviderAddress(DEFAULT_MAINNET_PROVIDER);
  assert.equal(parsed.pubky, DEFAULT_MAINNET_PROVIDER);
  assert.equal(parsed.endpointIdHex.length, 64);
});

function uuidOf(byte: number): string {
  const h = byte.toString(16).padStart(2, '0');
  const full = h.repeat(16);
  return `${full.slice(0, 8)}-${full.slice(8, 12)}-${full.slice(12, 16)}-${full.slice(16, 20)}-${full.slice(20)}`;
}

test('z32 roundtrip matches pkarr golden vector for secret [7; 32]', () => {
  const secret = new Uint8Array(32).fill(7);
  const pubkey = ed25519.getPublicKey(secret);
  assert.equal(hex.encode(pubkey), 'ea4a6c63e29c520abef5507b132ec5f9954776aebebe7b92421eea691446d22c');

  const pubky = z32Encode(pubkey);
  assert.equal(pubky, '7jfgaa9nutjyixzikb7tgmsf9gkwq7iqz498zr1nd5ig1fng4esy');
  assert.equal(isBareZ32(pubky), true);
  assert.deepEqual(z32Decode(pubky), pubkey);
  assert.equal(normalizePubky('pubky://' + pubky), pubky);
  assert.equal(normalizePubky('pk:' + pubky), pubky);
  assert.equal(normalizePubky('pubky' + pubky), pubky);
  assert.equal(pubkyToEndpointId(pubky), hex.encode(pubkey));
  assert.equal(endpointIdToPubky(hex.encode(pubkey)), pubky);

  const parsed = parseProviderAddress(pubky + '@https://use1-1.relay.n0.iroh.link/');
  assert.equal(parsed.pubky, pubky);
  assert.equal(parsed.endpointIdHex, hex.encode(pubkey));
  assert.equal(parsed.relayUrl, 'https://use1-1.relay.n0.iroh.link/');
});

test('paykit-identity KDF v1 and Capabilities §5 signing-key delegation match golden vector byte for byte', () => {
  const secret = new Uint8Array(32).fill(7);
  const keys = deriveGenerationKeys(secret, 1);
  assert.equal(keys.ownerPubky, '7jfgaa9nutjyixzikb7tgmsf9gkwq7iqz498zr1nd5ig1fng4esy');
  assert.equal(keys.capSigningPublicKeyB64, '7TrkHFnQPW67doNM4TipjT9CmZygnHHbriRjgBb4Ry8');

  const delegation = buildSigningKeyDelegation(secret, 1);
  const golden =
    '{"key_generation":1,"kind":"paykit-cap.signing_key",' +
    '"owner":"7jfgaa9nutjyixzikb7tgmsf9gkwq7iqz498zr1nd5ig1fng4esy",' +
    '"sig":"Sj9Xps4rjkmNrqYv4EU8OuD7gyN4LGNb1SyAbjv0p9PEEg7HekF6unysSnkPRXDn_k9XOBHmll3-Xdo2xkrtAQ",' +
    '"signing_key":"7TrkHFnQPW67doNM4TipjT9CmZygnHHbriRjgBb4Ry8","version":1}';
  assert.equal(jcs(delegation), golden);

  const verified = verifySigningKeyDelegation(delegation, keys.ownerPubky, 1, keys.routingPublicKey);
  assert.deepEqual(verified.signingKey, keys.capSigningPublicKey);

  // Reject wrong generation or padded signature
  assert.throws(() => verifySigningKeyDelegation(delegation, keys.ownerPubky, 2, keys.routingPublicKey));
  assert.throws(() =>
    verifySigningKeyDelegation({ ...delegation, sig: delegation.sig + '==' }, keys.ownerPubky, 1, keys.routingPublicKey)
  );
});

test('paykit-cap Capabilities §13.1 v1 hashes, signatures and sealed invoice blob match golden vectors', () => {
  const providerSecret = new Uint8Array(32).fill(7);
  const providerPub = ed25519.getPublicKey(providerSecret);
  const ownerSecret = new Uint8Array(32).fill(5);
  const ownerPub = ed25519.getPublicKey(ownerSecret);

  const OWNER = 'y'.repeat(52);
  const PROVIDER = 'b'.repeat(52);

  const rfq: V1RfqMessage = {
    kind: 'paykit-cap.rfq',
    version: V1_VERSION,
    app_id: 'bitkit',
    profile: SWAP_PROFILE,
    flow_id: uuidOf(4),
    key_generation: 1,
    event_id: uuidOf(5),
    body: {
      offer_id: uuidOf(1),
      dir: 'reverse',
      from: 'btc-lightning-bolt11',
      to: 'btc-bitcoin-p2tr',
      amount_sat: '250000',
    },
    atomicity_min: V1_ATOMICITY,
    respond_by: 1_792_482_660,
    valid_until: 1_792_483_200,
  };

  const quoteUnsigned: Omit<V1QuoteMessage, 'sig'> = {
    kind: 'paykit-cap.quote',
    version: V1_VERSION,
    app_id: 'pubky-swap',
    profile: SWAP_PROFILE,
    flow_id: uuidOf(4),
    key_generation: 2,
    event_id: uuidOf(6),
    rfq_event_id: uuidOf(5),
    body: {
      quote_id: uuidOf(2),
      offer_id: uuidOf(1),
      dir: 'reverse',
      amount_sat: '250000',
      service_fee_sat: '725',
      onchain_fee_sat: '310',
      total_sat: '251035',
      htlc_timeout_blocks: 144,
      required_confirmations: 2,
      fund_within_secs: 300,
      lock_profiles: ['taproot_boltz'],
    },
    atomicity: V1_ATOMICITY,
    valid_until: 1_792_482_960,
  };

  const terms = buildV1Terms(OWNER, rfq, PROVIDER, { ...quoteUnsigned, sig: '' });
  const tHash = v1TermsHash(terms);
  assert.equal(hex.encode(tHash), '4c32d3578f045773722fed947b2eb96a24f8fc121849ef7f0693360296a3d09a');

  const quoteSig = v1SignHash(providerSecret, tHash);
  assert.equal(quoteSig, '88lM3ZBiyGdRaTgJJRc7Acl3-95rJRewG6VxBbvwsyDmEo71emSJ4FWh5XssLGLI6Y_K6yYu448hIRwh1eyHBg');

  const quote: V1QuoteMessage = { ...quoteUnsigned, sig: quoteSig };
  const verifiedQuote = verifyV1Quote(OWNER, PROVIDER, rfq, quote, [providerPub]);
  assert.equal(verifiedQuote.termsHashHex, '4c32d3578f045773722fed947b2eb96a24f8fc121849ef7f0693360296a3d09a');
  assert.equal(verifiedQuote.native.fee_sat, 1035);

  const commitBody = {
    lock_profile: 'taproot_boltz' as const,
    payment_hash: '11'.repeat(32),
    claim_pubkey: '02' + '22'.repeat(32),
    owner_ref: 'bitkit-swap-v4:' + 'A'.repeat(43),
  };
  const cHash = v1CommitHash(hex.encode(tHash), commitBody);
  assert.equal(hex.encode(cHash), '15d9bbd6897899436832098511a005b09416382fb0f738243f50f2811d0b3ed8');

  const commitSig = v1SignHash(ownerSecret, cHash);
  assert.equal(commitSig, '6ytH3iV_uRDey-a6GQlFnK8knILJxljX6Jc8Y0gjQP74VEGG9p6-SyrWN8IqHMdFSGyhsoR3LgMbGTMTmim2Dw');
  assert.equal(ed25519.verify(Buffer.from(commitSig, 'base64url'), cHash, ownerPub), true);

  const blob = sealInvoiceBlob(new Uint8Array(32).fill(9), 'lnbc1hold');
  assert.equal(openInvoiceBlob(blob, invoiceBlobHash(blob)), 'lnbc1hold');

  const contractBody = {
    swap_id: uuidOf(3),
    lock_profile: 'taproot_boltz' as const,
    onchain_amount_sat: '250000',
    timeout_block_height: 800_144,
    provider_pubkey: '03' + '33'.repeat(32),
    invoice_blob: invoiceBlobHash(blob),
  };
  const ctHash = v1ContractHash(hex.encode(cHash), contractBody);
  assert.equal(hex.encode(ctHash), '69bd1e0b884e7b899dcf545d7ddb03a3b4493111ba30a4e474a2a55c27719b0a');

  const commitMsg: V1CommitMessage = {
    kind: 'paykit-cap.commit',
    version: V1_VERSION,
    app_id: 'bitkit',
    profile: SWAP_PROFILE,
    flow_id: uuidOf(4),
    key_generation: 1,
    event_id: uuidOf(7),
    quote_event_id: uuidOf(6),
    terms_hash: hex.encode(tHash),
    body: commitBody,
    quote: { terms, sig: quoteSig },
    sig: commitSig,
  };
  const contractMsg: V1ContractMessage = {
    kind: 'paykit-cap.contract',
    version: V1_VERSION,
    app_id: 'pubky-swap',
    profile: SWAP_PROFILE,
    flow_id: uuidOf(4),
    key_generation: 2,
    event_id: uuidOf(8),
    commit_event_id: uuidOf(7),
    commit_hash: hex.encode(cHash),
    body: contractBody,
    sig: v1SignHash(providerSecret, ctHash),
    invoice_blob: blob,
    lock: { htlc_address: 'bc1pexample', htlc_script_hex: '' },
  };
  const opened = verifyAndOpenV1Contract(commitMsg, terms, contractMsg, [providerPub]);
  assert.equal(opened.accept.invoice, 'lnbc1hold');
  assert.equal(opened.accept.swap_id, uuidOf(3));
});

test('legacy paykit-cap hash chain and invoice blob sealing work end-to-end', () => {
  const quote: WireQuote = {
    quote_id: uuidOf(2),
    offer_id: uuidOf(1),
    direction: 'reverse',
    amount_sat: 50_000,
    fee_sat: 900,
    service_fee_sat: 600,
    onchain_fee_sat: 300,
    fee_rate_sat_vb: 2,
    total_sat: 50_900,
    htlc_timeout_blocks: 144,
    required_confirmations: 2,
    valid_until_unix: 1_792_482_960,
    fund_within_secs: 300,
    protocol_version: 1,
  };
  const tHash = legacyTermsHash(
    { owner: 'y'.repeat(52), provider: 'b'.repeat(52) },
    { offer_id: uuidOf(1), direction: 'reverse', amount_sat: 50_000 },
    quote
  );
  assert.equal(tHash.length, 32);
  const cHash = legacyCommitHash(hex.encode(tHash), {
    script_type: 'p2wsh',
    quote_id: uuidOf(2),
    direction: 'reverse',
    payment_hash_hex: '11'.repeat(32),
    client_claim_pubkey_hex: '02' + '22'.repeat(32),
  });
  assert.equal(cHash.length, 32);
  const ctHash = legacyContractHash(hex.encode(cHash), {
    accept: {
      script_type: 'p2wsh',
      quote_id: uuidOf(2),
      swap_id: uuidOf(3),
      direction: 'reverse',
      htlc_script_hex: '00',
      htlc_address: 'bc1qexample',
      onchain_amount_sat: 50_000,
      timeout_block_height: 800_144,
      provider_pubkey_hex: '03' + '33'.repeat(32),
      invoice: null,
    },
  });
  assert.equal(ctHash.length, 32);
});

test('P2WSH HTLC script, verification, and BIP143 claim/refund signing', () => {
  const { preimage, paymentHash } = generatePreimage();
  const client = generateBranchKeypair();
  const provider = generateBranchKeypair();
  const timeout = 800_144;

  const redeemScript = buildHtlcScript(paymentHash, client.publicKey, provider.publicKey, timeout);
  // Check opcodes: OP_IF (0x63), OP_SHA256 (0xa8), OP_CLTV (0xb1), OP_ENDIF (0x68)
  assert.equal(redeemScript[0], 0x63);
  assert.equal(redeemScript[1], 0xa8);
  assert.equal(redeemScript[redeemScript.length - 1], 0x68);
  assert.ok(redeemScript.includes(0xb1));

  const addr = htlcP2wshAddress(redeemScript, 'regtest');
  assert.ok(addr.startsWith('bcrt1q'));
  const spk = p2wshScriptPubKey(redeemScript);
  assert.equal(scriptPubKeyToAddress(spk, 'regtest'), addr);
  assert.deepEqual(addressToScriptPubKey(addr, 'regtest'), spk);

  const accept: SwapAccept = {
    script_type: 'p2wsh',
    quote_id: uuidOf(2),
    swap_id: uuidOf(3),
    direction: 'reverse',
    htlc_script_hex: hex.encode(redeemScript),
    htlc_address: addr,
    onchain_amount_sat: 100_000,
    timeout_block_height: timeout,
    provider_pubkey_hex: hex.encode(provider.publicKey),
    invoice: null,
  };
  const verified = verifyP2wshContract(accept, 'reverse', paymentHash, client.publicKey, 'regtest');
  assert.equal(verified.address, addr);

  // Tampered address must fail verification
  assert.throws(() =>
    verifyP2wshContract({ ...accept, htlc_address: 'bcrt1qwrong' }, 'reverse', paymentHash, client.publicKey, 'regtest')
  );

  // Build signed claim & refund transactions
  const destKey = generateBranchKeypair();
  const destAddr = htlcP2wshAddress(destKey.publicKey, 'regtest');
  const destSpk = addressToScriptPubKey(destAddr, 'regtest');
  const vsize = spendVsize(redeemScript, destSpk, true);
  assert.ok(vsize > 120 && vsize < 260);

  const claimTx = buildSignedHtlcSpend({
    fundingTxidHex: 'aa'.repeat(32),
    fundingVout: 0,
    fundingValueSat: 100_000,
    redeemScript,
    destScriptPubKey: destSpk,
    feeSat: vsize * 2,
    signingSecretKey: client.secretKey,
    spendPath: { kind: 'claim', preimage },
  });
  assert.equal(claimTx.txidHex.length, 64);
  assert.equal(claimTx.outputSat, 100_000 - vsize * 2);
  assert.ok(claimTx.rawHex.includes(hex.encode(preimage)));

  const refundTx = buildSignedHtlcSpend({
    fundingTxidHex: 'bb'.repeat(32),
    fundingVout: 1,
    fundingValueSat: 100_000,
    redeemScript,
    destScriptPubKey: destSpk,
    feeSat: 400,
    signingSecretKey: provider.secretKey,
    spendPath: { kind: 'refund', timeoutHeight: timeout },
  });
  assert.equal(refundTx.txidHex.length, 64);
  assert.equal(refundTx.outputSat, 99_600);
});

test('quote and accept validation enforce fee bounds, expiry, and timelocks', () => {
  const policy = policyForNetwork('mainnet');
  const now = 1_800_000_000;
  const quote: WireQuote = {
    quote_id: uuidOf(2),
    offer_id: uuidOf(1),
    direction: 'reverse',
    amount_sat: 100_000,
    fee_sat: 1_000,
    service_fee_sat: 700,
    onchain_fee_sat: 300,
    total_sat: 101_000,
    htlc_timeout_blocks: 144,
    required_confirmations: 2,
    valid_until_unix: now + 300,
    fund_within_secs: 300,
    protocol_version: 1,
  };
  validateQuote(quote, { direction: 'reverse', amount_sat: 100_000 }, now, policy);

  // Fee above 5% rejected
  assert.throws(() =>
    validateQuote({ ...quote, fee_sat: 6_000, service_fee_sat: 5_700, total_sat: 106_000 }, { direction: 'reverse', amount_sat: 100_000 }, now, policy)
  );
  // Zero confirmations rejected
  assert.throws(() =>
    validateQuote({ ...quote, required_confirmations: 0 }, { direction: 'reverse', amount_sat: 100_000 }, now, policy)
  );

  // Offer fee math
  const fee = calculateOfferFee(250_000, 500, 2000, 300);
  assert.equal(fee.serviceFeeSat, 1000);
  assert.equal(fee.totalFeeSat, 1300);
  assert.equal(effectiveMinAmountSat({ min_amount_sat: 1000, onchain_fee_sat: 300 }), 3000);

  // Accept validation
  validateAccept(
    {
      quote_id: quote.quote_id,
      swap_id: uuidOf(3),
      direction: 'reverse',
      onchain_amount_sat: 100_000,
      timeout_block_height: 800_144,
      provider_pubkey_hex: '02' + '11'.repeat(32),
    },
    quote,
    800_000,
    policy
  );
});

test('BOLT 11 decoder rejects malformed invoices', () => {
  assert.throws(() => decodeBolt11('not-an-invoice'));
  assert.throws(() => decodeBolt11('lnbc1invalid'));
});

test('Capability descriptor verification checks signature strictly', () => {
  const secret = new Uint8Array(32).fill(7);
  const keys = deriveGenerationKeys(secret, 1);
  const unsigned: Omit<SwapCapabilityDescriptor, 'sig'> = {
    version: 1,
    kind: 'paykit-cap.descriptor',
    owner: keys.ownerPubky,
    app_id: 'pubky-swap',
    key_generation: 1,
    seq: 1_793_000_000,
    created_at: 1_793_000_000,
    valid_until: 1_793_000_300,
    profiles: [],
    contact: { rfq: ['iroh:pubky-swap/direct/1'], intro: [{ type: 'iroh', alpn: 'pubky-swap/direct/1' }] },
  };
  const input = new TextEncoder().encode('paykit-cap/descriptor/v1\0' + jcs(unsigned));
  const sig = Buffer.from(ed25519.sign(input, keys.capSigningSecret)).toString('base64url');
  const signed: SwapCapabilityDescriptor = { ...unsigned, sig };
  assert.equal(verifyCapabilityDescriptor(signed, keys.capSigningPublicKey), true);
  assert.equal(verifyCapabilityDescriptor(signed, ed25519.getPublicKey(secret)), false);
});

test('EncryptedVault encrypts, persists, restores, and rejects wrong passphrases', async () => {
  const map = new Map<string, string>();
  const memoryStorage = {
    get length() { return map.size; },
    clear() { map.clear(); },
    key(i: number) { return [...map.keys()][i] ?? null; },
    getItem(k: string) { return map.get(k) ?? null; },
    setItem(k: string, v: string) { map.set(k, v); },
    removeItem(k: string) { map.delete(k); },
  } as Storage;

  const provider = z32Encode(ed25519.getPublicKey(new Uint8Array(32).fill(7)));
  const vault = await EncryptedVault.create(
    { network: 'signet', provider, passphrase: 'correct-horse-battery-staple' },
    memoryStorage
  );
  const pubky = vault.identityPubky();
  assert.equal(isBareZ32(pubky), true);

  const backup = vault.exportBackup();
  vault.close();

  assert.equal(EncryptedVault.hasSaved('signet', provider, memoryStorage), true);
  await assert.rejects(() =>
    EncryptedVault.open({ network: 'signet', provider, passphrase: 'wrong-passphrase-value' }, memoryStorage)
  );

  const reopened = await EncryptedVault.open(
    { network: 'signet', provider, passphrase: 'correct-horse-battery-staple' },
    memoryStorage
  );
  assert.equal(reopened.identityPubky(), pubky);
  reopened.close();

  map.clear();
  const restored = await EncryptedVault.restore(
    { network: 'signet', provider, passphrase: 'correct-horse-battery-staple', backup },
    memoryStorage
  );
  assert.equal(restored.identityPubky(), pubky);
  restored.close();
});

test('swapSteps and closeAdvice reflect reverse and submarine milestones cleanly', () => {
  const baseReverse: ExternalSwap = {
    id: uuidOf(10),
    quoteId: uuidOf(11),
    direction: 'reverse',
    state: 'PAYING',
    amountSat: 50_000,
    invoiceSat: 52_495,
    onchainAmountSat: 50_000,
    feeSat: 2_495,
    serviceFeeSat: 1_100,
    onchainFeeSat: 1_395,
    confirmations: 1,
    timeoutBlocks: 144,
    createdAt: 1_800_000_000_000,
    expiresAt: 1_800_000_300_000,
    address: 'bc1qexample',
    htlcAddress: 'bc1qhtlc',
    paymentHash: '11'.repeat(32),
    refundHeight: 981_350,
    funded: false,
    paymentSent: false,
    previouslyFunded: false,
    canRefund: false,
    deadline: false,
    providerRefunded: false,
    syncIssue: false,
    paykitProof: {
      wire: 'paykit-cap-core',
      termsHash: 'aa'.repeat(32),
      commitHash: 'bb'.repeat(32),
      contractHash: 'cc'.repeat(32),
      signerKey: 'dd'.repeat(32),
      quoteSig: 'sig1',
      contractSig: 'sig3',
      keyGeneration: 1,
      verified: true,
    },
  };

  // Awaiting payment
  const awaiting = swapSteps(baseReverse, undefined);
  assert.equal(awaiting.length, 4);
  assert.equal(awaiting[0].label, 'Paykit contract verified');
  assert.equal(awaiting[0].state, 'done');
  assert.equal(awaiting[1].state, 'active');
  assert.equal(awaiting[2].state, 'pending');
  assert.equal(awaiting[3].state, 'pending');
  assert.equal(closeAdvice(baseReverse, false).safe, false);

  // Claim broadcast in mempool: safe to close tab if no other open swap
  const claimBroadcast: ExternalSwap = {
    ...baseReverse,
    state: 'CLAIM_BROADCAST',
    paymentSent: true,
    funded: true,
    fundingTxid: 'aa'.repeat(32),
    claimTxid: 'bb'.repeat(32),
    claimFeeSat: 139,
  };
  const broadcastSteps = swapSteps(claimBroadcast, 1);
  assert.equal(broadcastSteps[2].state, 'done');
  assert.equal(broadcastSteps[3].state, 'active');
  assert.equal(closeAdvice(claimBroadcast, false).safe, true);
  assert.equal(closeAdvice(claimBroadcast, true).safe, false);

  // Claimed complete
  const claimed: ExternalSwap = { ...claimBroadcast, state: 'CLAIMED', claimHeight: 981_217 };
  const claimedSteps = swapSteps(claimed, 2);
  assert.deepEqual(
    claimedSteps.map(s => s.state),
    ['done', 'done', 'done', 'done']
  );
  assert.equal(closeAdvice(claimed, false).safe, true);

  // Submarine settled
  const subSettled: ExternalSwap = {
    ...baseReverse,
    direction: 'submarine',
    state: 'SETTLED',
    paymentSent: true,
    funded: true,
    confirmations: 3,
    paykitProof: undefined,
  };
  const subSteps = swapSteps(subSettled, 3);
  assert.equal(subSteps[0].label, 'HTLC contract verified');
  assert.deepEqual(
    subSteps.map(s => s.state),
    ['done', 'done', 'done', 'done']
  );
});
