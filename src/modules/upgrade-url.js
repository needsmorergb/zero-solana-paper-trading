// Canonical upgrade destination + URL builder for the entire extension.
// Always import from here — never hardcode get-zero.xyz URLs inline.
//
// The /pricing page exposes BOTH Whop (card) and crypto payment paths.
// All extension surfaces that link to get-zero.xyz/* MUST pass `instanceId`
// as ?instance= so the dashboard can identify the same person in PostHog
// (set distinct_id from the param) and propagate it into Whop/Helio
// checkout metadata for webhook stitching.
//
// A pre-build guard (tools/check-upgrade-url.mjs) fails the build if any
// other source file in src/ embeds whop.com/crowd-ctrl/zero-elite OR a raw
// https://get-zero.xyz literal that bypasses this builder.

import { Store } from "./store.js";

const DASHBOARD_ORIGIN = "https://get-zero.xyz";

/**
 * Build a get-zero.xyz URL with ?instance= attached for cross-surface PostHog stitching.
 *
 * @param {string} path - Path with leading slash (e.g. "/pricing", "/dashboard", "/referrals").
 * @returns {string} Full URL. Includes ?instance= when Store.state.settings.instanceId is
 *                   present; logs a console.warn and returns the URL without the param when
 *                   instanceId is missing (graceful degradation — never throws, never blocks
 *                   the user click).
 */
export function buildExtensionUrl(path) {
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  const base = `${DASHBOARD_ORIGIN}${normalizedPath}`;
  const instanceId = Store?.state?.settings?.instanceId;
  if (!instanceId) {
    console.warn("[upgrade-url] instanceId missing — opening URL without ?instance=", base);
    return base;
  }
  const sep = base.includes("?") ? "&" : "?";
  return `${base}${sep}instance=${encodeURIComponent(instanceId)}`;
}

// Back-compat: existing call sites import UPGRADE_URL as a constant. Keep it
// pointing at /pricing without the instance param. Call sites that want
// stitching MUST migrate to buildExtensionUrl('/pricing'). Tasks 02-08
// migrate every call site in the extension; this const remains as a fallback
// for any consumer we missed and to keep the pre-build guard's allowlist tight.
export const UPGRADE_URL = `${DASHBOARD_ORIGIN}/pricing`;
