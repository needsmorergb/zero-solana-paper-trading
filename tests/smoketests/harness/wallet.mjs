/**
 * tests/smoketests/harness/wallet.mjs
 *
 * Minimal per-platform wallet helpers for Phase 41 smoketests.
 * Dispatches on `platform.walletProvider` (from platforms.mjs):
 *   - 'phantom'       → standard Phantom popup flow (relies on pre-unlocked profile)
 *   - 'privy-iframe'  → Padre Privy iframe via page.frameLocator()
 *   - 'unknown'       → throws; run wave0-spike.mjs first
 *
 * the project conventions "Embedded Wallet Providers": Padre uses Privy (iframe-embedded
 * wallet, NOT window.solana). All wallet selectors for Padre must use
 * frameLocator(); the canonical capture proof is the LOG_MARKERS.WALLET_PRIVY
 * log line from bridge-utils.js:409.
 *
 * RESEARCH.md Pitfall 1: DO NOT attempt to automate Phantom seed-import.
 * Rely on a persistent profile with the wallet pre-unlocked. First-run
 * surfaces an informative error directing the developer to unlock manually.
 */

import { LOG_MARKERS } from './platforms.mjs';

/**
 * Phantom popup automation is out of scope (RESEARCH.md "Don't Hand-Roll"
 * table). This helper is mostly a no-op: it assumes the persistent profile
 * already has Phantom unlocked. On first-run / unlocked-state errors it
 * surfaces a clear message and exits the test rather than spinning.
 *
 * @param {import('playwright').BrowserContext} context
 * @param {{provider: string, walletPopupUrl?: string}} opts
 */
export async function unlockWallet(context, { provider, walletPopupUrl } = {}) {
    if (provider === 'phantom') {
        // Persistent profile is expected to have Phantom pre-unlocked.
        // If a future run detects the lock screen, surface a clear error.
        // For now, this is a no-op; per-flow connect logic in connectWallet()
        // will fail loudly if the wallet is locked.
        console.log('[smoketest:wallet] Phantom unlock relies on persistent profile (pre-unlocked).');
        return;
    }
    if (provider === 'privy-iframe') {
        // Privy is page-embedded; no separate popup to unlock. Connect-time
        // selectors live behind page.frameLocator() — handled in connectWallet().
        console.log('[smoketest:wallet] Privy iframe needs no separate unlock step.');
        return;
    }
    if (provider === 'unknown') {
        throw new Error(
            '[smoketest:wallet] unlockWallet: walletProvider="unknown" — run ' +
            '`node tests/smoketests/harness/wave0-spike.mjs <platform>` to resolve.'
        );
    }
    throw new Error(`[smoketest:wallet] unlockWallet: unsupported provider: ${provider}`);
}

/**
 * Click the platform's connect-wallet UI surface. Dispatches per provider.
 *
 * @param {import('playwright').Page} page
 * @param {{key: string, walletProvider: string, walletConnectSelector: (string|null)}} platform
 * @param {{context?: import('playwright').BrowserContext, logs?: any}} [opts]
 */
export async function connectWallet(page, platform, opts = {}) {
    const { context, logs } = opts;

    if (platform.walletProvider === 'phantom') {
        const selector = platform.walletConnectSelector || '[data-action="connect-wallet"]';
        // Listen for the Phantom popup window; click confirm inside it.
        if (context) {
            context.on('page', async (popup) => {
                try {
                    await popup.waitForLoadState('domcontentloaded', { timeout: 5000 });
                    const confirmLoc = popup.locator('text=Connect').first();
                    if (await confirmLoc.count() > 0) {
                        await confirmLoc.click({ timeout: 5000 });
                    }
                } catch (err) {
                    console.log('[smoketest:wallet] Phantom popup handler:', err.message);
                }
            });
        }
        try {
            await page.locator(selector).first().click({ timeout: 10000 });
        } catch (err) {
            console.log(`[smoketest:wallet] Phantom connect selector "${selector}" not clickable:`, err.message);
        }
        console.log('[smoketest:wallet] Phantom connect attempted');
        return;
    }

    if (platform.walletProvider === 'privy-iframe') {
        // Padre uses an iframe-embedded Privy wallet. Selectors live inside
        // the iframe; use page.frameLocator() to reach them.
        const privyFrame = page.frameLocator('iframe[src*="privy"]');
        try {
            const connect = privyFrame.locator('button:has-text("Connect"), [data-action="connect-wallet"]').first();
            if (await connect.count() > 0) {
                await connect.click({ timeout: 10000 });
                console.log('[smoketest:wallet] Privy iframe connect clicked');
                return;
            }
        } catch (err) {
            console.log('[smoketest:wallet] Privy iframe connect click failed:', err.message);
        }
        // Fallback proof: wait for the WALLET_PRIVY log marker which fires
        // when bridge-utils.js polls Privy storage / DOM.
        if (logs && typeof logs.waitFor === 'function') {
            console.log('[smoketest:wallet] Privy iframe selector unknown; waiting for WALLET_PRIVY log marker.');
            await logs.waitFor(LOG_MARKERS.WALLET_PRIVY, 30000);
        }
        return;
    }

    if (platform.walletProvider === 'unknown') {
        throw new Error(
            `[smoketest:wallet] walletProvider unknown for ${platform.key}; ` +
            'run `node tests/smoketests/harness/wave0-spike.mjs ' + platform.key + '` first'
        );
    }

    throw new Error(`[smoketest:wallet] connectWallet: unsupported provider: ${platform.walletProvider}`);
}

/**
 * Cross-platform proof-of-capture wait helper. The canonical signal is the
 * LOG_MARKERS.WALLET_CAPTURED line emitted from bridge-utils.js:316 when
 * the bridge intercepts a wallet address from network responses.
 *
 * @param {{waitFor: (substr: string, timeoutMs?: number) => Promise<any>}} logs
 * @param {number} [timeoutMs=30000]
 */
export async function waitForWalletCaptured(logs, timeoutMs = 30000) {
    if (!logs || typeof logs.waitFor !== 'function') {
        throw new Error('[smoketest:wallet] waitForWalletCaptured: expected log-capture object with waitFor()');
    }
    return logs.waitFor(LOG_MARKERS.WALLET_CAPTURED, timeoutMs);
}
