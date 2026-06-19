# ZERO Smoketest Harness (Phase 41)

Automated Chrome-extension smoketest harness covering 5 DEX surfaces × 4 user flows. Replaces the manual "Shadow Mode Smoke Test" item in `the project conventions`'s Pre-Release Verification per Phase 41 decision **D-02**.

All assertions use a three-signal pass/fail model (per **D-10**): console log markers + DOM presence/content + screenshot diff. The harness drives a real Chrome browser via direct Playwright (not MCP for assertions — see `41-RESEARCH.md` for the evaluation matrix that led to this hybrid choice).

Use bracketed log prefix `[smoketest]` consistently. No emojis.

---

## Section 1 — What this is

- **Scope:** 5 DEX surfaces (axiom, padre, photon, trojan, gmgn) × 4 flows (boot+HUD, Shadow Mode trade detection, Trust Score lookup, Paywall + License + Paper trade) = **20 cases**.
- **Driver:** Direct Playwright `launchPersistentContext({ args: ['--load-extension=...'] })`. Chrome MV3 extension loaded unpacked from repo root. Profile persisted in `tests/smoketests/.profile/`.
- **Three signals** required for PASS, asserted independently per case:
  1. Console log markers (`[ZERØ Bridge]`, `[ShadowIngestion] BUY recorded:`, etc.) via `page.on('console')`.
  2. DOM presence + content checks (`[data-testid="pnl-hud"]`, per-mint marker filtering, FieldStatus-aware DEV tab labels).
  3. Screenshot diff via `pixelmatch` against `fixtures/baselines/${platform}-${flow}.png` at 0.05 threshold.
- **Local dev only.** No CI yet. No hosted runner. Headed by default; `--headless` available for unattended runs.
- **Real on-chain micro-trades** (0.001 SOL) via a dedicated test wallet — same protocol as the manual smoke test it replaces.

---

## Section 2 — One-time setup

1. **Install deps:**
   ```bash
   npm install
   npx playwright install chromium
   ```
2. **Configure fixtures:** copy `.env.smoketest.example` to `.env.smoketest` (gitignored) and populate:
   - `TEST_WALLET_SEED` — 12/24-word Solana seed for a **dedicated** test wallet. Fund with ≥0.05 SOL on mainnet.
   - `TEST_WHOP_LICENSE_KEY` — dedicated Whop Elite license assigned to a test account.
   - `TEST_TOKEN_MINT_A` — a mint tradable on all 5 DEXes (BONK is the default).
   - `TEST_TOKEN_MINT_B` — a different mint, also broadly tradable (JUP default).
3. **Pre-unlock Phantom in the test profile** (one-time):
   - Run `npm run smoketest -- --filter=axiom:boot` once. Chrome opens with the extension loaded.
   - Install Phantom from the Chrome Web Store inside the spawned Chrome.
   - Import the `TEST_WALLET_SEED` into Phantom.
   - Unlock Phantom and connect once to `axiom.trade`.
   - Close Chrome. The unlocked state persists in `tests/smoketests/.profile/`.
4. **Pre-connect Privy on Padre** (one-time, Padre uses an embedded Privy iframe wallet — see `the project conventions` "Embedded Wallet Providers"):
   - Run `npm run smoketest -- --filter=padre:boot` once.
   - In the spawned Chrome, complete Privy onboarding on `trade.padre.gg` with the same test wallet.
   - Close Chrome.
5. **Wave 0 wallet-provider spike** for unknown platforms — Photon, Trojan, GMGN currently have `walletProvider: 'unknown'` in `harness/platforms.mjs`. Resolve before running trade flows on those surfaces:
   ```bash
   node tests/smoketests/harness/wave0-spike.mjs photon
   node tests/smoketests/harness/wave0-spike.mjs trojan
   node tests/smoketests/harness/wave0-spike.mjs gmgn
   ```
   Update `harness/platforms.mjs` walletProvider and buy/sell button selectors based on the spike output.

---

## Section 3 — Running

| Command | Behavior |
|---|---|
| `npm run smoketest` | Full sweep, headed, all 5 platforms × 4 flows |
| `npm run smoketest:headless` | Same as above, headless mode (`--headless` flag) |
| `npm run smoketest -- --filter=axiom:boot` | One specific case |
| `npm run smoketest -- --filter=*:shadow` | One flow across all platforms (5 cases) |
| `npm run smoketest -- --filter=padre:*` | One platform across all flows (4 cases) |
| `npm run smoketest -- --filter=axiom:*,padre:*` | Comma-separated multi-filter (Axiom + Padre only) |
| `npm run smoketest:update-baselines` | Regenerate baseline PNGs (see Section 5) |

**Filter syntax:** `<platform>:<flow>`, where either side may be `*`. Multiple filters may be passed as comma-separated lists or as repeated `--filter=` flags; results are unioned.

**Environment variables** (mirror CLI flags):
- `ZERO_SMOKETEST_HEADLESS=1` — equivalent to `--headless`
- `ZERO_SMOKETEST_FILTER=axiom:boot,padre:shadow` — equivalent to `--filter=...`
- `ZERO_SMOKETEST_TRADE_MODE=manual` — for flow 02 (Shadow trade), fall back to a developer-prompted manual trade trigger when the DOM-driven trade-trigger selectors fail. Useful while Wave 0 spike is still resolving button selectors for photon/trojan/gmgn.

**Flow tag aliases** (file → filter tag):
- `01-boot-hud.mjs` → `boot`
- `02-shadow-trade.mjs` → `shadow`
- `03-trust-score.mjs` → `trust`
- `04-paywall-paper-trade.mjs` → `paywall`
- `05-tier-derivation.mjs` → `tier`
- `06-install-events.mjs` → `install`

> **`06-install-events` (install-event regression guard).** Launches a genuinely
> fresh install (clean temp profile), opens the welcome page, and asserts the
> four install funnel-entry events (`extension_installed`, `user_created`,
> `welcome_viewed`, `session_started`) all emit with a non-null unified-`inst_`
> distinct_id + `$lib` stamp **and** reach the `/analytics/ingest` transport.
> Hermetic: the worker host is fully stubbed, so it neither pollutes PostHog nor
> consumes the live `AUTOTRIAL_WELCOME` promo. Platform-agnostic — runs once on
> axiom; included automatically in the `--filter=axiom:*` pre-release sweep.
> **Headed only** (MV3 service workers do not register headless; the flow skips
> with a clear reason under `--headless`). Guards the 2026-06-16 "zero install
> events" false-alarm class: proves the pipeline delivers so a real future
> regression (welcome-bootstrap throw, null distinct_id, broken flush) can't
> ship silently.

---

## Section 4 — Three D-10 signals

Each flow asserts three independent signals, **all required** for PASS:

1. **Console log markers** — captured via `page.on('console')` (subscription, not polled). Canonical markers are exported from `harness/platforms.mjs` `LOG_MARKERS` (e.g. `BRIDGE_LOADED = '[ZERØ Bridge]'`, `SHADOW_BUY = '[ShadowIngestion] BUY recorded:'`).
2. **DOM presence + content** — `[data-testid="pnl-hud"]` with `#zero-pnl-hud` fallback, per-mint `[data-mint=...]` filters on chart markers, FieldStatus-aware DEV tab labels (Mint Auth / Freeze Auth must read "Revoked" or "Active").
3. **Screenshot diff** — `pixelmatch` threshold 0.05 against `fixtures/baselines/${platform}-${flow}.png`. Diff images written to `tests/smoketests/.runs/<ts>/<platform>-<flow>.diff.png` on failure.

Each flow also performs a **negative assertion** against the canonical silent-failure marker for its surface (`logs.assertNotSeen(NEGATIVE_MARKERS.SWAP_SKIP_TXID)` after boot, `[NarrativeTrust] Fetch failed:` after Trust Score lookup, etc.) per `the project conventions`'s "Bridge Detection Silent Failures" rule.

---

## Section 5 — Baseline update procedure (CRITICAL)

After ANY intentional UI change, screenshot diffs will fail. To regenerate baselines:

1. Run the smoketest and confirm the diff failures. Diff PNGs land in `tests/smoketests/.runs/<ts>/<platform>-<flow>.diff.png`.
2. **Visually review every diff PNG** to confirm the change is intentional. Do NOT auto-approve baselines you have not eyeballed.
3. Re-run with `--update-baselines` (filtered to the affected scope to avoid touching baselines unrelated to your change):
   ```bash
   npm run smoketest:update-baselines -- --filter=padre:shadow
   ```
   New baseline PNGs are written to `tests/smoketests/fixtures/baselines/`.
4. Inspect the new baseline visually one more time before committing.
5. Commit:
   ```bash
   git add tests/smoketests/fixtures/baselines/*.png
   git commit -m "test(smoketests): refresh baselines after <change>"
   ```
6. Re-run without `--update-baselines` to confirm the fresh baselines pass:
   ```bash
   npm run smoketest -- --filter=padre:shadow
   ```
   Must exit 0.

**Baseline PNG sanity check:** each baseline should be 50KB–500KB. Multi-megabyte PNGs indicate a viewport mis-configuration in the flow — investigate before committing.

---

## Section 6 — How to add a new platform

1. Add a `manifest.json` `content_scripts` entry for the new DEX (this is the existing extension work — covered by your platform plan, not the smoketest harness).
2. Add a `PLATFORMS` entry in `harness/platforms.mjs`: `url`, `hostMatches`, `contentBundle`, `bridgeBundle`, `walletProvider` (start with `'unknown'`), `tokenPagePattern`, `buyButtonSelectors`, `sellButtonSelectors`.
3. Add the platform key to `PLATFORM_KEYS`.
4. Run the Wave 0 wallet-provider spike to resolve unknowns:
   ```bash
   node tests/smoketests/harness/wave0-spike.mjs <newkey>
   ```
   Update `walletProvider`, `buyButtonSelectors`, `sellButtonSelectors` based on the output.
5. Seed initial baselines for all 4 flows:
   ```bash
   npm run smoketest:update-baselines -- --filter=<newkey>:*
   ```
6. Visually review the 4 new baseline PNGs and commit.
7. Run without `--update-baselines` to confirm: `npm run smoketest -- --filter=<newkey>:*`. Must exit 0.

---

## Section 7 — Troubleshooting

| Symptom | Likely cause / fix |
|---|---|
| `[smoketest] no flows matched` | The `--filter` expression didn't match any discovered flow. Check spelling against the flow-tag aliases in Section 3. |
| `missing required fixture` | `.env.smoketest` is missing a required key. Compare against `.env.smoketest.example`. |
| Test hangs at "click confirm" | Phantom popup automation issue — Phantom probably isn't pre-unlocked in the test profile. Re-run Section 2 step 3. |
| Privy iframe not found on Padre | Verify Padre's iframe URL pattern still contains `privy`; update `harness/wallet.mjs` Privy selector if Privy migrated. Pre-connect Privy per Section 2 step 4. |
| Service worker not found | MV3 service worker has been evicted. Workaround: trigger a page action (e.g. open extension popup) that wakes the SW before the assertion runs. |
| Console marker `[ShadowIngestion] BUY recorded:` timed out | Either a real Shadow Mode regression OR RPC polling lag. Check the captured console log for actual marker variants. Reproduce manually in the same Chrome profile to disambiguate. |
| Screenshot diff flake | First, check the diff PNG — is the change real or noise? For animation-induced flake, bump the per-flow threshold (not globally) or inject CSS to disable animations. Do NOT raise the global threshold. |
| `walletProvider: 'unknown'` blocking trade flow | Run Wave 0 spike (Section 2 step 5) and populate `harness/platforms.mjs` for that platform. |
| Filter `*:shadow` runs Photon/Trojan/GMGN and they fail | Expected during pre-Wave-0 — those platforms SKIP-state if `buyButtonSelectors` is `null`. If they hard-fail instead of SKIP, the flow's SKIP branch needs reinforcement (Plan 04 follow-up). |

---

## Section 8 — What's NOT covered (deferred per CONTEXT.md)

- **BullX, Birdeye, DexScreener** — 3 of 8 platforms not in Phase 41 scope.
- **GitHub Actions CI integration** — Phase 41 is local-dev only.
- **Hosted runner** (Browserbase / Anchorbrowser) — vendor cost + Chrome-extension loading + Solana wallet integration unknowns.
- **Sustained visual-regression baseline curation discipline** — initial baselines are in scope; the operational discipline of maintaining them is a separate concern.

---

## File layout

```
tests/smoketests/
├── README.md                          ← this file
├── runner.mjs                         ← CLI entry, flow discovery, filter logic
├── playwright.config.mjs              ← shared Playwright config
├── .env.smoketest.example             ← copy to .env.smoketest, populate fixtures
├── harness/
│   ├── index.mjs                      ← public exports for flow modules
│   ├── browser.mjs                    ← launchExtensionContext()
│   ├── log-capture.mjs                ← attachLogCapture() — waitFor, assertNotSeen
│   ├── dom-assert.mjs                 ← selector chains, FieldStatus checks
│   ├── screenshot-diff.mjs            ← diffScreenshot() via pixelmatch
│   ├── env.mjs                        ← .env.smoketest loader
│   ├── wallet.mjs                     ← Phantom + Privy connect helpers
│   ├── license.mjs                    ← Whop Elite activation helpers
│   ├── platforms.mjs                  ← PLATFORMS table, LOG_MARKERS, PLATFORM_KEYS
│   └── wave0-spike.mjs                ← per-platform wallet-provider probe
├── flows/
│   ├── 01-boot-hud.mjs                ← boot + HUD render (tag: boot)
│   ├── 02-shadow-trade.mjs            ← Shadow Mode trade detection (tag: shadow)
│   ├── 03-trust-score.mjs             ← Trust Score + DEV tab (tag: trust)
│   └── 04-paywall-paper-trade.mjs     ← Paywall + License + Paper trade (tag: paywall)
└── fixtures/
    └── baselines/                     ← committed PNGs; one per <platform>-<flow>
        └── .gitkeep                   ← placeholder until first baseline run
```
