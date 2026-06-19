# ZERØ — Zero-Risk Paper Trading for Solana

A Chrome (Manifest V3) extension that overlays **zero-risk paper trading**, **real-trade
observation**, and **market-context / trust scoring** directly onto Solana trading
front-ends (Axiom, Padre/Terminal, Photon, Trojan, GMGN, BullX, Birdeye, DexScreener).

> **Portfolio / showcase repository.** This is a sanitized public mirror of a
> production Chrome extension and its Cloudflare Worker backend, published to
> demonstrate the engineering. Infrastructure IDs and secrets have been removed;
> it is intended to be read, not deployed as-is.

---

## What it does

- **Paper Trading Overlay** — simulate buys/sells with full WAC (weighted-average-cost)
  PnL accounting, entirely client-side. Your real wallet is never touched.
- **Shadow Mode** — passively detects *real* on-chain trades by intercepting the host
  platform's network traffic, then mirrors them into an independent PnL ledger with
  behavioral coaching — no extra signing, no custody.
- **Market Context & Trust Scoring** — per-token trust score built from weighted signals:
  X/Twitter account enrichment, on-chain mint/freeze/metadata authorities, deployer
  history, and liquidity-lock status.
- **Behavioral Analytics** — tilt / FOMO / revenge-trading detection with real-time alerts.
- **Multi-platform** — one shared core with per-platform adapters for DOM and network
  interception.

## Architecture

```
┌──────────────────────────────────────────────────────────────┐
│ Chrome Extension (MV3)                                         │
│                                                                │
│  Content script (isolated)      Bridge script (page context)   │
│  ┌────────────────────┐         ┌───────────────────────────┐ │
│  │ HUD / overlays      │◀──msg──│ fetch/XHR/WebSocket hooks  │ │
│  │ paper + shadow PnL  │ window │ → detects real swaps       │ │
│  │ trust-score panel   │ post   │ (cannot touch chrome.* API)│ │
│  └─────────┬──────────┘         └───────────────────────────┘ │
│            │ chrome.runtime                                     │
│  ┌─────────▼──────────┐                                        │
│  │ Background SW      │  price fetching, caching, API proxy    │
│  └─────────┬──────────┘                                        │
└────────────┼──────────────────────────────────────────────────┘
             │ HTTPS
  ┌──────────▼───────────┐     Helius / Shyft (RPC, DAS)
  │ Context API          │────▶ Twitter enrichment
  │ (Cloudflare Worker)  │────▶ Birdeye / DexScreener (market data)
  │ trust scoring, KV/D1 │
  └──────────────────────┘
```

Key design decisions:

- **Bridge / content split** — bridge scripts run in *page context* to hook
  `fetch`/`XHR`/`WebSocket` (where the host app's trade data lives) but have no access
  to `chrome.*`; they relay to the content script via `window.postMessage`.
- **Mode-aware state** — paper and shadow trading keep fully parallel state
  (`session` / `shadowSession`, etc.), accessed through mode-aware accessors so the
  same UI and analytics drive both without divergence.
- **Tier derived from facts** — entitlement (free / trial / elite) is *computed* from
  license validity, trial window, and preview budget rather than cached, eliminating a
  whole class of stale-state bugs.
- **Server-authoritative trust scoring** — all third-party API calls are proxied and
  cached by the Worker so credentials never reach the client and upstream cost is bounded.

## Repository layout

| Path | Description |
|------|-------------|
| `src/` | Extension source (vanilla JS, esbuild IIFE bundles) |
| `src/platforms/` | Per-platform DOM + network adapters |
| `src/modules/core/` | Trading logic, PnL, ingestion |
| `src/modules/ui/` | HUD rendering |
| `src/services/` | Context API client, trust scoring, RugCheck, social enrichment |
| `api/` | Cloudflare Worker backend (context API + trust scoring) — see `api/README.md` |
| `tests/`, `test/` | Playwright smoketest harness + unit tests |

## Build

```bash
npm install
npm run build      # bundles all platform content/bridge scripts via esbuild
```

Load unpacked: open `chrome://extensions`, enable Developer Mode, and
"Load unpacked" pointing at the repo root.

## Tech

Vanilla JavaScript · Chrome Extension MV3 · esbuild · Cloudflare Workers (KV + D1) ·
Playwright · Solana (Helius / Shyft DAS+RPC)

## License

[MIT](LICENSE)
