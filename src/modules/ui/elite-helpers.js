import { ICONS } from "./icons.js";

/**
 * Render a locked Elite feature card with consistent UI.
 * Used in Dashboard, Settings, and Insights panels.
 * Clicking opens the paywall upgrade modal.
 */
export function renderEliteLockedCard(title, desc) {
  return `
        <div class="elite-locked-card" data-act="elite-upgrade" style="cursor:pointer;" title="Click to learn about Elite">
            <div class="elite-locked-card-header">
                <div class="elite-locked-card-icon">${ICONS.LOCK}</div>
                <div class="elite-locked-card-title">${title}</div>
                <div class="elite-locked-card-badge">Elite</div>
            </div>
            <div class="elite-locked-card-desc">${desc}</div>
        </div>
    `;
}
