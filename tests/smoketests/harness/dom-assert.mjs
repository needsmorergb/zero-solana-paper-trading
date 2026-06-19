// Phase 41 smoketest harness — DOM assertion helpers.
// Notes:
//  - matchSnackbar applies the pattern WITHOUT ^ / $ anchors per the project conventions
//    "Snackbar Regex Anchors" — platforms prepend wrappers that break anchors.
//  - expectMintFiltered enforces the project conventions "Chart Markers Per-Token": when
//    viewing token X, no [data-mint="Y"] elements should be present.
//  - readChromeStorage uses the background service worker via CDP Runtime.evaluate.

/**
 * Wait for a selector to be visible on the page.
 * @param {import('playwright').Page} page
 * @param {string} selector
 * @param {number} timeoutMs
 */
export async function expectVisible(page, selector, timeoutMs = 5000) {
    const locator = page.locator(selector).first();
    await locator.waitFor({ state: 'visible', timeout: timeoutMs });
    return locator;
}

/**
 * Assert that no DOM elements carry data-mint for a mint the user is NOT
 * currently viewing. Used to catch cross-token marker leakage.
 * @param {import('playwright').Page} page
 * @param {string} mintToCheck   mint whose elements should NOT be present
 * @param {string} mintExpected  mint the user IS currently viewing (logged for context)
 */
export async function expectMintFiltered(page, mintToCheck, mintExpected) {
    const count = await page.locator(`[data-mint="${mintToCheck}"]`).count();
    if (count > 0) {
        throw new Error(
            `[smoketest:dom] expected zero elements for mint ${mintToCheck} ` +
            `while viewing ${mintExpected}, found ${count} (cross-token leakage)`,
        );
    }
}

/**
 * Match snackbar/UI text against a pattern, stripping any leading ^ / trailing $
 * anchors before matching. Returns the RegExpMatchArray or null.
 * @param {string} text
 * @param {RegExp|string} pattern
 */
export function matchSnackbar(text, pattern) {
    let source;
    let flags;
    if (pattern instanceof RegExp) {
        source = pattern.source;
        flags = pattern.flags;
    } else {
        source = String(pattern);
        flags = '';
    }
    let stripped = source;
    if (stripped.startsWith('^')) {
        console.warn('[smoketest:dom] matchSnackbar: stripping leading ^ anchor');
        stripped = stripped.slice(1);
    }
    if (stripped.endsWith('$') && !stripped.endsWith('\\$')) {
        console.warn('[smoketest:dom] matchSnackbar: stripping trailing $ anchor');
        stripped = stripped.slice(0, -1);
    }
    const re = new RegExp(stripped, flags);
    return String(text).match(re);
}

/**
 * Read a chrome.storage.local key via the background service worker.
 * @param {import('playwright').BrowserContext} context
 * @param {string} key
 */
export async function readChromeStorage(context, key) {
    const sw = context.serviceWorkers().find((w) => w.url().includes('background.js'));
    if (!sw) {
        throw new Error('[smoketest:dom] background service worker not found');
    }
    const value = await sw.evaluate(async (storageKey) => {
        return await new Promise((resolve) => {
            // eslint-disable-next-line no-undef
            chrome.storage.local.get([storageKey], (out) => resolve(out[storageKey]));
        });
    }, key);
    return value;
}
