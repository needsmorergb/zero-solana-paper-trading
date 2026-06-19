/**
 * ZERØ Welcome Launcher — DEX picker hero.
 *
 * Reframe (2026-05-03): the welcome page's job is "ZERØ is on; pick where
 * you trade." The launcher is the dominant surface.
 *
 * Final lineup (2026-05-03): 5 DEXs total. Trojan + Padre are primary
 * tiles (highest conversion, both ref-attributed). Axiom + Photon + GMGN
 * are secondary. Birdeye, DexScreener, BullX removed — out of scope per
 * operator direction.
 *
 * Referral URLs (verified by operator 2026-05-03):
 *   - Trojan: @takeprofit
 *   - Padre:  rk/take
 *   - Axiom:  @takep
 *   - Photon: no ref (bare host)
 *   - GMGN:   no ref (bare host)
 */

import { analytics } from '../modules/analytics.js';
import { EVENTS } from '../modules/analytics-events.js';

const PRIMARY = [
    { id: 'trojan', label: 'Trojan', url: 'https://trojan.com/@takeprofit' },
    { id: 'padre',  label: 'Padre',  url: 'https://trade.padre.gg/rk/take' },
];

const SECONDARY = [
    { id: 'axiom',  label: 'Axiom',  url: 'https://axiom.trade/@takep' },
    { id: 'photon', label: 'Photon', url: 'https://photon-sol.tinyastro.io' },
    { id: 'gmgn',   label: 'GMGN',   url: 'https://gmgn.ai' },
];

export function renderLauncher() {
    const root = document.getElementById('launcher-root');
    if (!root) return;
    root.innerHTML = `
        <h1 class="launcher-title">ZERØ is on. Pick where you trade.</h1>
        <p class="launcher-sub">Paper trades + trust scores live on every Solana DEX you already use. Open one — ZERØ's already there.</p>
        <div class="launcher-primary" data-testid="welcome-launcher-primary">
            ${PRIMARY.map(d => `
                <a class="launcher-tile primary" href="${d.url}" target="_blank" rel="noopener noreferrer"
                   data-dex="${d.id}" data-testid="welcome-launcher-tile-${d.id}">
                    <div class="tile-label">Open ${d.label}</div>
                    <div class="tile-arrow">&rarr;</div>
                </a>
            `).join('')}
        </div>
        <div class="launcher-secondary-label">Also live on</div>
        <div class="launcher-secondary" data-testid="welcome-launcher-secondary">
            ${SECONDARY.map(d => `
                <a class="launcher-tile secondary" href="${d.url}" target="_blank" rel="noopener noreferrer"
                   data-dex="${d.id}" data-testid="welcome-launcher-tile-${d.id}">
                    ${d.label}
                </a>
            `).join('')}
        </div>
    `;
    // Phase 40 D-12: SCANNER_TO_DEX_HANDOFF — emit on every launcher tile click.
    root.querySelectorAll('.launcher-tile[data-dex]').forEach((tile) => {
        tile.addEventListener('click', () => {
            const dex = tile.getAttribute('data-dex');
            if (!dex) return;
            try {
                analytics.track(EVENTS.SCANNER_TO_DEX_HANDOFF, { dex_platform: dex });
            } catch (_) { /* non-critical */ }
        });
    });
}
