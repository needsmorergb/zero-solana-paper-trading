// Phase 37-04: Route extension upgrade CTAs to the website's /pricing page.
//
// Per operator directive: the extension never opens Whop or Helio checkouts
// directly. The website at get-zero.xyz/pricing hosts the full checkout UI
// for Monthly ($14.99/mo), Annual ($119/yr), and Founders Pass ($349 lifetime).
// Buyers pick Card (Whop) or Crypto (Helio) on the website.
//
// The pre-build guard tools/check-upgrade-url.mjs blocks any source file from
// embedding whop.com or hel.io URLs directly. All upgrade flows go through
// buildExtensionUrl() which guarantees ?instance= for PostHog stitching.

import { buildExtensionUrl } from "../upgrade-url.js";

export const CheckoutModal = {
    /**
     * Open the website /pricing page in a new tab.
     *
     * @param {object} [opts]
     * @param {'monthly'|'annual'|'lifetime'} [opts.tier]   - preselect tier on the page
     * @param {string} [opts.cohort]                          - cohort attribution string
     * @param {string} [opts.defaultTab]                      - legacy compat (ignored — website handles tier selection)
     */
    open({ tier, cohort } = {}) {
        const baseUrl = buildExtensionUrl("/pricing");
        const extra = [];
        if (tier) extra.push(`tier=${encodeURIComponent(tier)}`);
        if (cohort) extra.push(`cohort=${encodeURIComponent(cohort)}`);
        const url = extra.length
            ? `${baseUrl}${baseUrl.includes("?") ? "&" : "?"}${extra.join("&")}`
            : baseUrl;

        if (typeof chrome !== "undefined" && chrome.tabs && chrome.tabs.create) {
            chrome.tabs.create({ url });
        } else if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.sendMessage) {
            chrome.runtime.sendMessage({ type: "OPEN_PRICING", url });
        }
    },
};
