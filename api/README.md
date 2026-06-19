# ZERO Context API (Cloudflare Worker)

The backend that powers ZERO's market context and trust scoring. A single
Cloudflare Worker (`src/index.js`) that enriches Solana tokens with on-chain
and social signals, proxies third-party APIs, caches aggressively in KV, and
backs the extension's growth/licensing endpoints.

## What it does

- **Trust scoring** — aggregates weighted signals (X/Twitter enrichment,
  on-chain authorities, deployer history, liquidity locks) into a single score.
- **DEV enrichment** — mint/freeze/metadata authority status, deployer holdings,
  wallet age, and recent-mint history via Helius DAS/RPC.
- **Price + market data** — SOL/USD and per-token price/market-cap with layered
  caching (hot KV cache → live provider → fallback).
- **Licensing & trials** — promo redemption, server-authoritative trial windows,
  and license verification.
- **Webhooks** — payment processor receivers that drive entitlement and the
  referral bounty ledger.

## Architecture notes

- All credentials are read from `env.*` bindings — **no secrets live in source.**
  Set them with `wrangler secret put <NAME>`.
- State is stored in Cloudflare KV namespaces and D1 databases. The IDs in
  `wrangler.toml` are placeholders (`<KV_NAMESPACE_ID>` / `<D1_DATABASE_ID>`) —
  create your own with `wrangler kv namespace create <BINDING>` and
  `wrangler d1 create <NAME>`, then paste the returned IDs in.

## Required secrets (`wrangler secret put`)

| Secret | Purpose |
|--------|---------|
| `HELIUS_API_KEY` | Solana DAS/RPC for on-chain enrichment |
| `SHYFT_API_KEY` | Fallback Solana RPC |
| `BIRDEYE_API_KEY` | Market data |
| `RESEND_API_KEY` | Transactional email |
| `POSTHOG_API_KEY` / `POSTHOG_PERSONAL_API_KEY` | Product analytics |
| `WHOP_API_KEY` / `WHOP_WEBHOOK_SECRET` | License/payment integration |
| `HELIO_API_KEY` / `HELIO_WEBHOOK_SECRET` | Crypto checkout integration |
| `ADMIN_TOKEN` | Gates operator-only endpoints |
| `ATTRIBUTION_SALT` | Hashing salt for anonymous attribution |

(See the `env.*` references in `src/index.js` for the full list.)

## Develop & deploy

```bash
npm install
npx wrangler dev      # local
npx wrangler deploy   # ship
```

> This directory is published as a portfolio/showcase. It is wired to
> infrastructure that no longer exists publicly; the code is provided to
> demonstrate the backend design, not as a turnkey deploy.
