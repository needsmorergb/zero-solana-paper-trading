# Phase 37 — Shadow / Conversion Manual Capture Playbook

**Plan:** 37-12 Day-14 ship-gate checkpoint
**Audience:** Operator (Claude cannot drive a real browser; you run these and fill in results)
**Run before:** Filling in `internal planning notes`
**Run after:** `node test/phase37-day14-checkpoint.smoke.js` exits 0

---

## Sprint 1 minimum bar (must PASS to grant GREEN)

The following three flows MUST pass on the **current build** before the
ship-gate verdict can be GREEN and the paid-spend cap is raised:

- [ ] **A. Padre BUY** — `[ShadowIngestion] BUY recorded:` appears in console
- [ ] **B. Axiom BUY** — `[ShadowIngestion] BUY recorded:` appears in console
- [ ] **C. Flagged-loss recap trigger** — RecapModal opens with cohort=`flagged-loss` after a losing sell on a low-trust token

Trial-exhaustion (D) and in-modal checkout end-to-end (E) are **deferred to
Day 7+ of Sprint 1** — D blocks GREEN once 37-04 ships; E only blocks GREEN
**after** 37-04 (in-modal Helio + Whop checkout) is shipped to production.

Before then, mark D as "deferred" and E as "deferred — 37-04 not shipped" in
the checkpoint document.

---

## Pre-flight

1. Pull the latest commit on `main` of ZERO_BETA. Note the short hash:
   ```
   git rev-parse --short HEAD
   ```
   Record: `__________`
2. `npm run build` — must exit 0 with both `content.bundle.padre.js` and
   `content.bundle.axiom.js` updated.
3. Load unpacked extension in `chrome://extensions/`. Confirm version in
   popup matches `manifest.json`.
4. Open Padre and Axiom each in their own tabs; open DevTools Console on
   each.
5. Activate Shadow mode in the extension.
6. Use a real wallet (Phantom for Axiom, Privy embedded for Padre) with at
   least 0.05 SOL.

---

## A. Padre BUY (REQUIRED)

**Goal:** Confirm Shadow Mode captures a real BUY on Padre and records the
position with `trustScoreAtBuy` snapshotted.

**Steps:**
1. On Padre, pick any token you're willing to spend ~0.001 SOL on.
2. Submit a BUY of ~0.001 SOL.
3. Observe the DevTools Console.

**Acceptance:**
- [ ] Console shows `[ShadowIngestion] BUY recorded: <symbol> +<qty> tokens, <sol> SOL`
- [ ] Position appears in Shadow positions panel with the correct symbol
- [ ] If the token has a Trust Score, `pos.trustScoreAtBuy` is a number
      (inspect `Store.state.shadowPositions` in console)

**Capture:**
- Timestamp (UTC): `__________`
- Tx signature: `__________`
- Console log line (paste): `__________`
- Screenshot path: `__________`
- Verdict: **PASS / FAIL**

**Deviation rule:** If FAIL on Padre — block release, escalate immediately.
This is the #1 Elite feature per the project conventions.

---

## B. Axiom BUY (REQUIRED)

**Goal:** Same as A but on Axiom.

**Steps:**
1. On Axiom, pick any token. Submit a BUY of ~0.001 SOL.
2. Observe Console.

**Acceptance:**
- [ ] Console shows `[ShadowIngestion] BUY recorded: <symbol>` ...
- [ ] Position appears in Shadow positions panel.

**Capture:**
- Timestamp (UTC): `__________`
- Tx signature: `__________`
- Console log line: `__________`
- Screenshot path: `__________`
- Verdict: **PASS / FAIL**

---

## C. Flagged-loss recap trigger (REQUIRED)

**Goal:** Confirm `evaluateFlaggedLossTrigger` fires and the RecapModal
opens with cohort=`flagged-loss` when a free-tier user closes a losing
position on a token whose Trust Score at buy was below 40.

**Pre-conditions:**
- Free tier (no active Elite license, no active trial, OR temporarily flip
  in DevTools `Store.state.tier = 'free'` for the test).
- `Store.state.settings.firstSwapOfferShownAt` should be unset/null
  (otherwise the idempotency gate prevents the modal). Clear it via:
  ```js
  delete Store.state.settings.firstSwapOfferShownAt; Store.save();
  ```

**Steps:**
1. Buy a token whose Trust Score is < 40 at the moment of buy.
   - Inspect Trust Score in the buy HUD; pick a low-scored degen token.
2. Wait for / induce a price drop (or buy a token already plummeting).
3. Sell at a loss.

**Acceptance:**
- [ ] Console shows `[ShadowIngestion] SELL recorded:` for the loss
- [ ] RecapModal opens with `flagged-loss` cohort copy (mentions the
      Trust Score / flag pattern)
- [ ] `Store.state.settings.firstSwapOfferShownAt` is now a timestamp
- [ ] Repeating the same flow does NOT re-open the modal (idempotent)

**Capture:**
- Timestamp: `__________`
- Buy tx sig: `__________`
- Sell tx sig: `__________`
- Trust Score at buy: `__________`
- Modal screenshot: `__________`
- Verdict: **PASS / FAIL**

---

## D. Trial-exhaustion recap trigger (DEFERRED to Day 7+)

**Goal:** Confirm RecapModal opens with cohort=`trial-exhausted` when a
trial user finishes their 5th trial session.

**Status:** Deferred to Day 7+ of Sprint 1. Run when both 37-01 trial loop
and the 5th-session trial-end hook are observable in the build under test.

**Steps (when ready):**
1. Activate a fresh trial (`/promo/redeem` with a 5-session code, or use a
   test instance).
2. Run 5 paper trading sessions to exhaustion.

**Acceptance:**
- [ ] After 5th session ends, RecapModal opens with `trial-exhausted` copy.
- [ ] Trial state in `Store.state.settings.trial` shows `expired: true`.

**Capture:**
- Timestamp: `__________`
- Sessions run: `__________`
- Modal screenshot: `__________`
- Verdict: **PASS / FAIL / DEFERRED**

---

## E. Checkout end-to-end (DEFERRED — gated on 37-04 ship)

**Goal:** Confirm in-modal Helio (SOL) + Whop (Card) + Promo flows close a
sale and unlock Elite.

**Status:** **DO NOT RUN until 37-04 ships.** `src/modules/ui/checkout-modal.js`
is currently a stub. Running this flow before 37-04 lands will always FAIL
and is not a release blocker.

**Steps (after 37-04 ships):**
1. Open the RecapModal via flow C.
2. Click "Upgrade to Elite" → CheckoutModal opens.
3. Test each tab: SOL (Helio iframe), Card (Whop iframe), Promo code.
4. For SOL/Card: complete a sandbox or real purchase. For Promo: enter a
   valid code.
5. Confirm `License.revalidate()` runs on success postMessage.

**Acceptance:**
- [ ] CheckoutModal opens with three tabs (SOL / Card / Promo)
- [ ] Helio iframe loads on SOL tab
- [ ] Whop iframe loads on Card tab
- [ ] Promo code redemption succeeds
- [ ] After success, License.revalidate runs and tier flips to `elite`
- [ ] `chrome.tabs.create` fallback works if iframe blocked (CSP test)

**Capture:**
- Verdict: **PASS / FAIL / DEFERRED — 37-04 not shipped**

---

## Final summary

After running A, B, C (and D / E if applicable), copy results into
`internal planning notes` and grant
the verdict.
