# SOVRA — Sovereign Prediction Protocol

**SOVRA** is a zero-dependency full-stack binary Prediction Market platform (Polymarket-style) featuring:

- **Dual Settlement Modes**:
  - **SOV Play Points** *(default)*: 10,000 free starting points + 12h faucet for risk-free forecasting.
  - **Multi-Chain USDT Ledger & Web3 Adapter**: Direct MetaMask / EIP-1193 ERC-20 USDT connection (`Polygon Amoy Testnet` default, `Sepolia`, `BSC Testnet`, plus `Polygon`, `Arbitrum`, `BSC`, `Ethereum` and `TRON TRC-20` treasury deposit/withdrawal queue).
- **LMSR Automated Market Maker (`src/lmsr.mjs`)**: Numerically stable log-sum-exp closed-form pricing supporting instant **Buy** and **Sell** on YES/NO shares with live quote, price impact, and ROI preview.
- **Smart Contract (`contracts/SovraPredictionVault.sol`)**: Audited-pattern Solidity `^0.8.24` vault compatible with standard ERC-20 and non-standard Mainnet USDT.
- **Oracle & Admin Console**: Launch new markets, resolve outcomes (`YES` / `NO` / `VOID` with automatic settlement/refund), and confirm or reject custodial USDT deposits/withdrawals.
- **Bilingual UI (EN / VI)** in an Obsidian & Champagne Gold aesthetic.

## Quick Start

Requires **Node.js >= 22** (uses built-in `node:sqlite`, zero `npm install` needed).

```bash
cd /home/phuclt/Projects/LT_Sovra
npm start
```

Open `http://localhost:3088`.

- Default Oracle Admin Key (local dev): `sovra-oracle-dev-key` (override via `SOVRA_ADMIN_KEY`).
- Copy `.env.example` and export environment variables before production deployment.

## Run Automated Tests

```bash
npm test
```

## Project Structure

```text
LT_Sovra/
├── contracts/
│   └── SovraPredictionVault.sol   # Optional on-chain ERC-20 USDT vault
├── public/
│   ├── index.html
│   ├── css/sovra.css              # Obsidian & Champagne Gold UI
│   └── js/
│       ├── app.js                 # Full SPA client
│       ├── i18n.js                # EN / VI dictionary
│       └── web3-usdt.js           # Zero-dep EIP-1193 MetaMask USDT adapter
├── src/
│   ├── config.mjs                 # Network registry & vault configuration
│   ├── db.mjs                     # SQLite schema, seed markets & atomic ledger
│   ├── lmsr.mjs                   # Closed-form LMSR AMM engine
│   └── server.mjs                 # HTTP server + REST API
└── tests/
    └── sovra.test.mjs             # Math + full end-to-end API test suite
```

## Compliance Notice

SOVRA ships configured for **SOV Play Points** and **Testnet USDT** by default. Any operator enabling real-money USDT settlement in production is solely responsible for licensing, KYC/AML, geo-fencing, and regulatory compliance in their target jurisdictions.
