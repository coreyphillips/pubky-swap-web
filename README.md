<p align="center">
  <img src="web/public/icon.svg" width="56" height="56" alt="Pubky Swap Web logo" />
</p>

<h1 align="center">Pubky Swap Web</h1>

<p align="center">
  Swap Bitcoin between Lightning and on-chain with <a href="https://github.com/coreyphillips/pubky-swap">Pubky Swap</a> and <a href="https://github.com/pubky/paykit-rs">Paykit</a>.<br />
  Runs directly in your browser over Iroh WebAssembly with no wallet connection required, or self-hosted with Node.js and LND.
</p>

<p align="center">
  <a href="https://coreyphillips.github.io/pubky-swap-web/"><strong>Open Pubky Swap Web</strong></a>
  &middot;
  <a href="https://coreyphillips.github.io/pubky-swap-web/pubky-swap-web.zip">Download Standalone Build</a>
  &middot;
  <a href="#run-with-nodejs">Self-Host with Node.js</a>
  &middot;
  <a href="#docker">Docker</a>
</p>

> [!WARNING]
> **Not audited. Do not risk funds you cannot afford to lose.** Start on **signet**, **testnet**, or **regtest**, or try the built-in **Offline Demo** first.

## Overview

Pubky Swap Web connects directly to decentralized [Pubky Swap](https://github.com/coreyphillips/pubky-swap) providers over Iroh (`pubky-swap/direct/1`) via WebAssembly with no central swap server, API keys, or proxy required. Use the **Theme** picker in the header to switch between **Light**, **Dark**, and **System** themes.

| Deployment | Quotes & Swaps | Paykit Integration | Recovery |
| --- | --- | --- | --- |
| [GitHub Pages](https://coreyphillips.github.io/pubky-swap-web/) | Live over Iroh + Offline Demo | Paykit Capabilities `swap/1` signed quotes/contracts + Paykit Pubky destination resolution + Explorer | Passphrase-encrypted browser vault & `.vault` backups |
| [Standalone HTML build](https://coreyphillips.github.io/pubky-swap-web/pubky-swap-web.zip) | Single self-contained HTML file | Full Paykit Capabilities & Explorer | Serve on `127.0.0.1` or HTTPS for persistent vault |
| [Node.js](#run-with-nodejs) or [Docker](#docker) | Live quotes or automated LND swaps | Full Paykit Capabilities & Explorer | Persistent local JSON store + single-use sign-in link |

## Paykit Integration

Pubky Swap Web integrates Paykit across three layers:

1. **Paykit Capabilities `swap/1` Signed Swap Wire (`paykit-cap-core` / §13.1 & `paykit-cap`)**:
   - In `auto` negotiation mode (default), Pubky Swap Web inspects the provider's live `SwapOffer` and automatically upgrades to the signed Capabilities §13.1 wire (`paykit-cap-core`) whenever the provider advertises `paykit-cap-v1`.
   - Every quote and contract is cryptographically verified over RFC 8785 canonical JSON (`terms_hash`, `commit_hash`, `contract_hash`), checked with Ed25519 signatures, and reverse hold invoices are decrypted from the provider's ChaCha20-Poly1305 sealed `invoice_blob`.
   - Every completed or in-flight swap keeps its signed Paykit proof bundle in the encrypted vault and lets you export it as JSON.
2. **Pay-to-Pubky Destination Resolution (Paykit v0.2 & v0)**:
   - On reverse swaps (Lightning to on-chain), paste either a Bitcoin address (`bc1q...`, `bc1p...`) or a Paykit identity (`pubky://<z32>` or bare 52-char z32).
   - Pubky Swap Web resolves the payee's public Payment Endpoints from their Pubky Homeserver (`/pub/pubky-dispatch/v1/identity.json` and app records `protocols.paykit.public_endpoints`, with `/pub/paykit/v0/` fallback).
3. **Paykit Explorer & Local KDF v1 Identity**:
   - Inspect any Pubky identity for public Payment Endpoints and signed `swap/1` Capability Descriptors (`/pub/paykit/ext/capabilities/v1/apps/pubky-swap.json` + signing-key delegation verification) before opening an Iroh connection.
   - View your browser vault's deterministic Pubky ID and Paykit KDF v1 Generation 1 routing and capability signing public keys.

## How Browser Swaps Work

1. **Default provider (or choose your own in Advanced)**: The browser app defaults to **Mainnet** with the public Pubky Swap provider `q9x5sfjbpajdebk45b9jashgb86iem7rnwpmu16px3ens63xzwro` (`mempool.space` Esplora with `blockstream.info` failover). Open **Advanced** at any time to switch networks, enter a different provider's 52-char z32 Pubky ID (or `z32@https://relay` for a custom Iroh relay), save providers, and click **Test connection** to inspect its live offer, limits, fees, and `paykit-cap-v1` support. You can also click **Try offline demo** to practice with simulated swaps and real Paykit signed proofs.
2. **Review swap**:
   - **Reverse (Lightning to on-chain)**: Enter the on-chain amount and a native SegWit/Taproot receive address (or a Paykit `pubky://` ID). Pubky Swap Web negotiates a live quote, verifies all fee and timelock bounds, creates the P2WSH HTLC contract, independently verifies the script and hold invoice hash/amount, and automatically broadcasts your claim transaction once the provider's HTLC reaches 1 confirmation by default (configurable in **Advanced**).
   - **Submarine (on-chain to Lightning)**: Paste a fresh fixed-amount BOLT 11 invoice and a refund address. After verifying the HTLC contract, send the exact deposit amount in one output. Once confirmed, the provider pays your invoice; if unpaid past the timeout height, you can broadcast a refund from Swap Details.
3. **Recovery vault & backups**: Your Pubky identity, preimages, HTLC branch keys, and signed Paykit proofs are encrypted in browser storage with PBKDF2-SHA256 (600,000 iterations) + AES-256-GCM. Always download a fresh `.vault` backup before paying and keep your passphrase separately.

> [!IMPORTANT]
> **Keep the browser tab open and unlocked until the swap finishes.** A closed tab cannot broadcast an automatic reverse claim. Reopen the same origin and unlock recovery to resume watching Esplora (`mempool.space` with automatic `blockstream.info` failover).

## Standalone Browser Build

Download `pubky-swap-web.zip` from GitHub Pages or build locally:

```sh
npm ci
npm run build:browser
```

Serve `dist/browser` on loopback so browser storage is consistent across reloads:

```sh
python3 -m http.server 4174 --bind 127.0.0.1 --directory dist/browser
```

Open `http://127.0.0.1:4174/`.

## Run with Node.js

Requires Node.js 22.23.4+ or 24.22.1+.

```sh
git clone https://github.com/coreyphillips/pubky-swap-web.git
cd pubky-swap-web
npm ci
npm start
```

Open `http://127.0.0.1:3132`.

| Mode | Command | Capabilities |
| --- | --- | --- |
| Demo | `npm start` | Offline simulated reverse and submarine swaps with real Paykit signed proofs |
| Quotes | `npm start -- --quotes` | Request live quotes from the default mainnet provider (or override with `PUBKY_SWAP_NETWORK` and `PUBKY_SWAP_PROVIDER`) |
| Wallet | `PUBKY_SWAP_CONFIG=./wallet.toml npm start -- --wallet` | Automated swaps with LND REST, Esplora, and single-use login link auth |

Copy [`config.example.toml`](config.example.toml) outside the checkout for wallet mode. Mainnet wallet mode additionally requires `PUBKY_SWAP_ALLOW_MAINNET=1`.

## Docker

```sh
docker build -t pubky-swap-web:local .
docker run --rm -p 127.0.0.1:3132:3132 pubky-swap-web:local
```

## Development

```sh
npm run check
npm test
npm run build
npm run build:pages
npm run build:browser
node --test tests/static.mjs
```

The test suite verifies `z32` encoding, `paykit-identity` KDF v1 and Capabilities §5 signing-key delegation, Capabilities §13.1 `v1` hash chains and Ed25519 signatures, ChaCha20-Poly1305 sealed invoice blobs, P2WSH HTLC construction and BIP143 signing, encrypted vault roundtrips, HTTP server security headers and single-use token auth, and static bundle integrity.

## License

MIT
