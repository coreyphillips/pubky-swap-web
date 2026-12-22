import { ed25519 } from '@noble/curves/ed25519';
import { hex } from '@scure/base';
import {
  PublicError,
  type Direction,
  type NegotiationMode,
  type PaykitProof,
  type SwapNetwork,
} from '../shared.js';
import {
  formatRejectMessage,
  PAYKIT_CAP_FEATURE,
  PROTOCOL_VERSION,
  type SwapAccept,
  type SwapList,
  type SwapMessage,
  type SwapOffer,
  type SwapRequest,
  type SwapStatusSnapshot,
  type WireQuote,
} from './messages.js';
import {
  LIGHTNING_ENDPOINT_ID,
  SWAP_PROFILE,
  V1_ATOMICITY,
  V1_VERSION,
  legacyCommitHash,
  legacyTermsHash,
  onchainEndpointId,
  v1CommitHash,
  v1SignHash,
  verifyAndOpenLegacyContract,
  verifyAndOpenV1Contract,
  verifyLegacyQuote,
  verifyV1Quote,
  type LegacyCommitBody,
  type LegacyContractReply,
  type LegacyRfq,
  type LegacySignedQuote,
  type V1CommitMessage,
  type V1ContractMessage,
  type V1QuoteMessage,
  type V1RfqMessage,
  type V1Terms,
} from './paykit.js';
import { parseProviderAddress, z32Decode, z32Encode, type ParsedProvider } from './z32.js';

export const DIRECT_ALPN = 'pubky-swap/direct/1';
const MAX_RPC_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 25_000;

import type { Connection as IrohConnection, Endpoint as IrohEndpoint } from '@daviroo/iroh-web';

type IrohModule = typeof import('@daviroo/iroh-web');

export interface NegotiatedQuote {
  quote: WireQuote;
  mode: Exclude<NegotiationMode, 'auto'>;
  ownerPubky: string;
  v1?: { rfq: V1RfqMessage; quote: V1QuoteMessage; terms: V1Terms; termsHashHex: string; signerHex: string };
  legacy?: { rfq: LegacyRfq; signed: LegacySignedQuote };
}

export interface NegotiatedAccept {
  accept: SwapAccept;
  proof?: PaykitProof;
}

class OfferStaleError extends Error {}

function randomUuid(): string {
  return crypto.randomUUID();
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new PublicError(message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Direct RPC client speaking `pubky-swap/direct/1` over Iroh WebAssembly (`@daviroo/iroh-web`).
 * Authenticates the client's Pubky identity through the Iroh QUIC handshake using the client's
 * 32-byte Ed25519 secret key, and supports Paykit Capabilities §13.1 (`paykit-cap-core`),
 * legacy `paykit-cap`, and native `SwapMessage` wires.
 */
export class PubkySwapRpcClient {
  readonly provider: ParsedProvider;
  readonly clientPubky: string;
  private readonly identitySecret: Uint8Array;
  private readonly network: SwapNetwork;
  private readonly extraAllowedProviderKeys: Uint8Array[] = [];
  private endpoint?: IrohEndpoint;
  private conn?: IrohConnection;
  private iroh?: IrohModule;
  private closed = false;

  constructor(params: {
    providerUri: string;
    network: SwapNetwork;
    identitySecret?: Uint8Array;
    delegatedProviderSigningKey?: Uint8Array;
  }) {
    this.provider = parseProviderAddress(params.providerUri);
    this.network = params.network;
    if (params.identitySecret) {
      if (params.identitySecret.length !== 32) throw new PublicError('Identity secret must be 32 bytes.');
      this.identitySecret = new Uint8Array(params.identitySecret);
    } else {
      const ephemeral = new Uint8Array(32);
      crypto.getRandomValues(ephemeral);
      this.identitySecret = ephemeral;
    }
    this.clientPubky = z32Encode(ed25519.getPublicKey(this.identitySecret));
    if (params.delegatedProviderSigningKey) {
      this.extraAllowedProviderKeys.push(params.delegatedProviderSigningKey);
    }
  }

  private allowedProviderKeys(): Uint8Array[] {
    return [z32Decode(this.provider.pubky), ...this.extraAllowedProviderKeys];
  }

  isConnected(): boolean {
    return !this.closed && Boolean(this.conn);
  }

  async connect(timeoutMs = DEFAULT_TIMEOUT_MS): Promise<void> {
    if (this.closed) throw new PublicError('Swap RPC client is closed.');
    if (this.conn) return;
    this.iroh ??= await import('@daviroo/iroh-web');
    const { Endpoint, EndpointAddr, SecretKey } = this.iroh;
    if (!this.endpoint) {
      const secretKey = SecretKey.fromBytes(this.identitySecret);
      this.endpoint = this.provider.relayUrl
        ? await withTimeout(
            Endpoint.bind({ secretKey, relayUrls: [this.provider.relayUrl] }),
            timeoutMs,
            'Timed out binding Iroh relay endpoint.'
          )
        : await withTimeout(
            Endpoint.bindLookupOnly({ secretKey }),
            timeoutMs,
            'Timed out connecting to Iroh discovery relay.'
          );
    }
    const target = this.provider.relayUrl
      ? new EndpointAddr(this.provider.endpointIdHex, [this.provider.relayUrl])
      : this.provider.endpointIdHex;
    const conn = await withTimeout(
      this.endpoint.connect(target, DIRECT_ALPN),
      timeoutMs,
      'Timed out connecting to Pubky Swap provider over Iroh.'
    );
    this.conn = conn;
    void conn.closed.then(() => {
      if (this.conn === conn) this.conn = undefined;
    });
  }

  /** Send one JSON message inside a `DirectRequest { message }` envelope on a fresh bidi stream. */
  async exchangeRaw(message: unknown, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<Record<string, unknown>> {
    await this.connect(timeoutMs);
    if (!this.conn || !this.iroh) throw new PublicError('Not connected to provider.');
    const { readAll, writeAll } = this.iroh;
    const payload = JSON.stringify({ message });
    const bytes = new TextEncoder().encode(payload);
    if (bytes.length > MAX_RPC_BYTES) throw new PublicError('Request exceeds 64 KiB limit.');

    const exchange = async () => {
      const bi = await this.conn!.openBi();
      await writeAll(bi.writable, bytes, { close: true });
      const replyBytes = await readAll(bi.readable);
      if (replyBytes.length === 0) throw new PublicError('Provider closed stream without replying.');
      if (replyBytes.length > MAX_RPC_BYTES) throw new PublicError('Provider reply exceeds 64 KiB limit.');
      return JSON.parse(new TextDecoder().decode(replyBytes)) as Record<string, unknown>;
    };

    try {
      return await withTimeout(exchange(), timeoutMs, 'Provider did not answer before timeout.');
    } catch (err) {
      // Drop stale connection so the next call dials cleanly.
      try { this.conn?.close(0, 'reset'); } catch { /* ignore */ }
      this.conn = undefined;
      if (err instanceof PublicError) throw err;
      throw new PublicError('Provider connection error: ' + (err instanceof Error ? err.message : 'unknown'));
    }
  }

  /** Fetch the provider's current executable SwapOffer. */
  async fetchOffer(): Promise<SwapOffer> {
    const reply = await this.exchangeRaw({ type: 'OfferRequest', request_id: randomUuid() });
    if (reply.type === 'Reject') throw new PublicError(formatRejectMessage(reply as { code?: string; reason?: string }));
    if (reply.type !== 'Offer') throw new PublicError('Unexpected response while fetching provider offer.');
    return reply as unknown as SwapOffer;
  }

  /** Request a live quote using the requested negotiation protocol (with auto Paykit upgrade and offer_stale retry). */
  async requestQuote(params: {
    direction: Direction;
    amountSat: number;
    offer?: SwapOffer;
    negotiation: NegotiationMode;
  }): Promise<NegotiatedQuote> {
    const attempt = async (currentOffer: SwapOffer): Promise<NegotiatedQuote> => {
      const hasPaykitCap = (currentOffer.features ?? []).includes(PAYKIT_CAP_FEATURE);
      let mode: Exclude<NegotiationMode, 'auto'>;
      if (params.negotiation === 'auto') {
        mode = hasPaykitCap ? 'paykit-cap-core' : 'native';
      } else {
        mode = params.negotiation;
      }
      if ((mode === 'paykit-cap-core' || mode === 'paykit-cap') && !hasPaykitCap) {
        throw new PublicError('Provider does not advertise paykit-cap-v1. Switch negotiation to auto or native.');
      }

      if (mode === 'paykit-cap-core') {
        const now = Math.floor(Date.now() / 1000);
        const onchainId = onchainEndpointId(this.network, 'p2wpkh');
        const rfq: V1RfqMessage = {
          kind: 'paykit-cap.rfq',
          version: V1_VERSION,
          app_id: 'pubky-swap-web',
          profile: SWAP_PROFILE,
          flow_id: randomUuid(),
          key_generation: 0,
          event_id: randomUuid(),
          body: {
            offer_id: currentOffer.offer_id,
            dir: params.direction,
            from: params.direction === 'reverse' ? LIGHTNING_ENDPOINT_ID : onchainId,
            to: params.direction === 'reverse' ? onchainId : LIGHTNING_ENDPOINT_ID,
            amount_sat: String(params.amountSat),
          },
          atomicity_min: V1_ATOMICITY,
          respond_by: now + 60,
          valid_until: now + 300,
        };
        const reply = await this.exchangeRaw(rfq);
        if (reply.kind === 'paykit-cap.refusal') {
          const body = reply.body as { code?: string; reason?: string };
          if (body.code === 'offer_stale') throw new OfferStaleError();
          throw new PublicError(formatRejectMessage(body));
        }
        if (reply.kind !== 'paykit-cap.quote') {
          throw new PublicError('Unexpected reply to Paykit RFQ.');
        }
        const quoteMsg = reply as unknown as V1QuoteMessage;
        const verified = verifyV1Quote(
          this.clientPubky,
          this.provider.pubky,
          rfq,
          quoteMsg,
          this.allowedProviderKeys()
        );
        verified.native.fee_rate_sat_vb = currentOffer.fee_rate_sat_vb ?? 0;
        return {
          quote: verified.native,
          mode: 'paykit-cap-core',
          ownerPubky: this.clientPubky,
          v1: {
            rfq,
            quote: quoteMsg,
            terms: verified.terms,
            termsHashHex: verified.termsHashHex,
            signerHex: verified.signerHex,
          },
        };
      }

      if (mode === 'paykit-cap') {
        const rfq: LegacyRfq = {
          request_id: randomUuid(),
          offer_id: currentOffer.offer_id,
          direction: params.direction,
          amount_sat: params.amountSat,
          protocol_version: PROTOCOL_VERSION,
        };
        const reply = await this.exchangeRaw({ kind: 'paykit-cap.rfq', body: rfq });
        if (reply.kind === 'paykit-cap.refusal') {
          const body = reply.body as { code?: string; reason?: string };
          if (body.code === 'offer_stale') throw new OfferStaleError();
          throw new PublicError(formatRejectMessage(body));
        }
        if (reply.kind !== 'paykit-cap.quote') {
          throw new PublicError('Unexpected reply to paykit-cap RFQ.');
        }
        const signed = reply.body as LegacySignedQuote;
        verifyLegacyQuote(
          signed,
          { owner: this.clientPubky, provider: this.provider.pubky },
          { offer_id: rfq.offer_id, direction: rfq.direction, amount_sat: rfq.amount_sat },
          this.allowedProviderKeys().map(k => hex.encode(k))
        );
        return {
          quote: signed.quote,
          mode: 'paykit-cap',
          ownerPubky: this.clientPubky,
          legacy: { rfq, signed },
        };
      }

      // Native SwapMessage wire
      const qreq: SwapMessage = {
        type: 'QuoteRequest',
        request_id: randomUuid(),
        offer_id: currentOffer.offer_id,
        client_pkarr: this.clientPubky,
        direction: params.direction,
        amount_sat: params.amountSat,
        protocol_version: PROTOCOL_VERSION,
        features: [],
      };
      const reply = await this.exchangeRaw(qreq);
      if (reply.type === 'Reject') {
        const rej = reply as { code?: string; reason?: string };
        if (rej.code === 'offer_stale') throw new OfferStaleError();
        throw new PublicError(formatRejectMessage(rej));
      }
      if (reply.type !== 'Quote') throw new PublicError('Unexpected reply to quote request.');
      return { quote: reply as unknown as WireQuote, mode: 'native', ownerPubky: this.clientPubky };
    };

    const initialOffer = params.offer ?? (await this.fetchOffer());
    try {
      return await attempt(initialOffer);
    } catch (err) {
      if (err instanceof OfferStaleError) {
        const refreshed = await this.fetchOffer();
        return await attempt(refreshed);
      }
      throw err;
    }
  }

  /** Commit to a quoted swap and verify any signed Paykit contract returned by the provider. */
  async commitSwap(quoted: NegotiatedQuote, req: SwapRequest): Promise<NegotiatedAccept> {
    if (quoted.mode === 'paykit-cap-core' && quoted.v1) {
      const body = {
        lock_profile: req.script_type ?? ('p2wsh' as const),
        payment_hash: req.payment_hash_hex,
        ...(req.client_claim_pubkey_hex ? { claim_pubkey: req.client_claim_pubkey_hex } : {}),
        ...(req.client_refund_pubkey_hex ? { refund_pubkey: req.client_refund_pubkey_hex } : {}),
        ...(req.invoice ? { invoice: req.invoice } : {}),
        ...(req.owner_ref ? { owner_ref: req.owner_ref } : {}),
      };
      const commitHash = v1CommitHash(quoted.v1.termsHashHex, body);
      const commitMsg: V1CommitMessage = {
        kind: 'paykit-cap.commit',
        version: V1_VERSION,
        app_id: 'pubky-swap-web',
        profile: SWAP_PROFILE,
        flow_id: quoted.v1.rfq.flow_id,
        key_generation: 0,
        event_id: randomUuid(),
        quote_event_id: quoted.v1.quote.event_id,
        terms_hash: quoted.v1.termsHashHex,
        body,
        quote: { terms: quoted.v1.terms, sig: quoted.v1.quote.sig },
        sig: v1SignHash(this.identitySecret, commitHash),
      };
      const reply = await this.exchangeRaw(commitMsg);
      if (reply.kind === 'paykit-cap.refusal') {
        throw new PublicError(formatRejectMessage(reply.body as { code?: string; reason?: string }));
      }
      if (reply.kind !== 'paykit-cap.contract') {
        throw new PublicError('Unexpected reply to Paykit swap commit.');
      }
      const contractMsg = reply as unknown as V1ContractMessage;
      const opened = verifyAndOpenV1Contract(
        commitMsg,
        quoted.v1.terms,
        contractMsg,
        this.allowedProviderKeys()
      );
      return {
        accept: opened.accept,
        proof: {
          wire: 'paykit-cap-core',
          termsHash: quoted.v1.termsHashHex,
          commitHash: opened.commitHashHex,
          contractHash: opened.contractHashHex,
          signerKey: opened.signerHex,
          quoteSig: quoted.v1.quote.sig,
          contractSig: contractMsg.sig,
          keyGeneration: contractMsg.key_generation,
          verified: true,
          rawTerms: quoted.v1.terms,
          rawContract: contractMsg,
        },
      };
    }

    if (quoted.mode === 'paykit-cap' && quoted.legacy) {
      const commitBody: LegacyCommitBody = {
        script_type: req.script_type ?? 'p2wsh',
        quote_id: req.quote_id,
        direction: req.direction,
        payment_hash_hex: req.payment_hash_hex,
        ...(req.client_claim_pubkey_hex ? { client_claim_pubkey_hex: req.client_claim_pubkey_hex } : {}),
        ...(req.client_refund_pubkey_hex ? { client_refund_pubkey_hex: req.client_refund_pubkey_hex } : {}),
        ...(req.invoice ? { invoice: req.invoice } : {}),
        ...(req.owner_ref ? { owner_ref: req.owner_ref } : {}),
      };
      const termsHashHex = hex.encode(
        legacyTermsHash(
          { owner: this.clientPubky, provider: this.provider.pubky },
          {
            offer_id: quoted.legacy.rfq.offer_id,
            direction: quoted.legacy.rfq.direction,
            amount_sat: quoted.legacy.rfq.amount_sat,
          },
          quoted.legacy.signed.quote
        )
      );
      const commitHashHex = hex.encode(legacyCommitHash(termsHashHex, commitBody));
      const reply = await this.exchangeRaw({
        kind: 'paykit-cap.commit',
        body: {
          terms_hash: termsHashHex,
          commit: commitBody,
          quote: { rfq: quoted.legacy.rfq, signed: quoted.legacy.signed },
        },
      });
      if (reply.kind === 'paykit-cap.refusal') {
        throw new PublicError(formatRejectMessage(reply.body as { code?: string; reason?: string }));
      }
      if (reply.kind !== 'paykit-cap.contract') {
        throw new PublicError('Unexpected reply to paykit-cap commit.');
      }
      const contractReply = reply.body as LegacyContractReply;
      const accept = verifyAndOpenLegacyContract(
        contractReply,
        commitHashHex,
        this.allowedProviderKeys().map(k => hex.encode(k))
      );
      return {
        accept,
        proof: {
          wire: 'paykit-cap',
          termsHash: termsHashHex,
          commitHash: commitHashHex,
          contractHash: contractReply.signed.contract_hash,
          signerKey: contractReply.signed.signer,
          quoteSig: quoted.legacy.signed.signature,
          contractSig: contractReply.signed.signature,
          verified: true,
          rawContract: contractReply.signed,
        },
      };
    }

    // Native SwapRequest
    const reply = await this.exchangeRaw({
      type: 'SwapRequest',
      ...req,
      client_pkarr: this.clientPubky,
    });
    if (reply.type === 'Reject') throw new PublicError(formatRejectMessage(reply as { code?: string; reason?: string }));
    if (reply.type !== 'SwapAccept') throw new PublicError('Unexpected reply to swap creation.');
    return { accept: reply as unknown as SwapAccept };
  }

  /** Query the provider's status snapshot for a swap by swap_id or quote_id. */
  async queryStatus(ids: { swapId?: string; quoteId?: string }): Promise<SwapStatusSnapshot> {
    const reply = await this.exchangeRaw({
      type: 'SwapStatusRequest',
      request_id: randomUuid(),
      swap_id: ids.swapId ?? null,
      quote_id: ids.quoteId ?? null,
    });
    if (reply.type === 'Reject') throw new PublicError(formatRejectMessage(reply as { code?: string; reason?: string }));
    if (reply.type !== 'SwapStatusSnapshot') throw new PublicError('Unexpected reply to status query.');
    return reply as unknown as SwapStatusSnapshot;
  }

  /** List swaps owned by this client Pubky at a `swap-list-v1` provider. */
  async listSwaps(options: { cursor?: string; limit?: number; activeOnly?: boolean } = {}): Promise<SwapList> {
    const reply = await this.exchangeRaw({
      type: 'SwapListRequest',
      request_id: randomUuid(),
      cursor: options.cursor ?? null,
      limit: options.limit ?? 10,
      active_only: Boolean(options.activeOnly),
    });
    if (reply.type === 'Reject') throw new PublicError(formatRejectMessage(reply as { code?: string; reason?: string }));
    if (reply.type !== 'SwapList') throw new PublicError('Unexpected reply to swap listing.');
    return reply as unknown as SwapList;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try { this.conn?.close(0, 'bye'); } catch { /* ignore */ }
    this.conn = undefined;
    try { await this.endpoint?.close(); } catch { /* ignore */ }
    this.endpoint = undefined;
    this.identitySecret.fill(0);
  }
}
