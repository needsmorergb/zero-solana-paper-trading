// Phase 41 smoketest harness — license reset/read via the background service worker.
// Uses Store.applyEntitlement() as the chokepoint (src/modules/store.js:527-572).
// MV3 service workers can be evicted when idle — we poll context.serviceWorkers()
// for up to 5s before throwing.

async function getBackgroundSW(context, timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const sw = context.serviceWorkers().find((w) => w.url().includes('background.js'));
        if (sw) return sw;
        await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error('[smoketest:license] background service worker not available after 5s');
}

/**
 * Read the current tier from Store.state.settings.tier via the background SW.
 * @param {import('playwright').BrowserContext} context
 */
export async function readTier(context) {
    const sw = await getBackgroundSW(context);
    const tier = await sw.evaluate(async () => {
        // eslint-disable-next-line no-undef
        const mod = self.Store || (globalThis.Store);
        if (mod && mod.state && mod.state.settings) return mod.state.settings.tier || null;
        return await new Promise((resolve) => {
            // eslint-disable-next-line no-undef
            chrome.storage.local.get(['zero_state'], (out) => {
                const state = out && out.zero_state;
                resolve(state && state.settings ? state.settings.tier || null : null);
            });
        });
    });
    return tier;
}

/**
 * Reset the license/entitlement back to the Free tier via Store.applyEntitlement.
 * Asserts tier === 'free' afterwards.
 * @param {import('playwright').BrowserContext} context
 */
export async function resetLicenseToFree(context) {
    const sw = await getBackgroundSW(context);
    await sw.evaluate(async () => {
        // eslint-disable-next-line no-undef
        const Store = self.Store || globalThis.Store;
        if (!Store || typeof Store.applyEntitlement !== 'function') {
            throw new Error('Store.applyEntitlement unavailable in background SW');
        }
        Store.applyEntitlement({
            tier: 'free',
            membership: { features: {}, featureOverrides: {}, remoteConfig: {} },
        });
    });
    const tier = await readTier(context);
    if (tier !== 'free') {
        throw new Error(`[smoketest:license] reset failed — tier=${tier} (expected 'free')`);
    }
    console.log('[smoketest:license] tier reset to free');
}
