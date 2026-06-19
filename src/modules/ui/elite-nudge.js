/**
 * Elite Nudge - One-time toast for users who skipped onboarding.
 *
 * Conditions:
 *   - User skipped onboarding
 *   - User has not seen Elite preview
 *   - User is not Elite
 *   - First trade closed
 *
 * Shows a toast with "Preview Elite" button that triggers the experienced path.
 */

import { Store } from "../store.js";
import { OverlayManager } from "./overlay.js";
import { OnboardingController, PATHS } from "../core/onboarding-controller.js";

const DISMISS_MS = 10000;

/**
 * Get professor image URL.
 */
const getProfessorImgUrl = () => {
    try {
        return typeof chrome !== 'undefined' && chrome.runtime?.getURL
            ? chrome.runtime.getURL('src/professor.png')
            : '';
    } catch {
        return '';
    }
};

export const EliteNudge = {
    _shown: false,
    _shownPostSession: false,
    _activeToast: null,

    /**
     * Check conditions and show Elite nudge if appropriate.
     * Call this after a trade is closed.
     */
    checkAndShow() {
        // Only show once per session
        if (this._shown) return;

        const onboarding = Store.state?.settings?.onboarding;
        const professor = Store.state?.settings?.professor;

        // Original path: first-time nudge for skipped onboarding
        // eslint-disable-next-line no-restricted-syntax -- preview-ok: skipped-onboarding nudge for users without Elite features (preview users already have them)
        if (onboarding?.skipped && !professor?.elitePreviewSeen && !Store.isElite()) {
            this._shown = true;
            this.show();
            return;
        }

        // Re-engagement: show at sessions 5, 10, 20 for free users
        // eslint-disable-next-line no-restricted-syntax -- preview-ok: re-engagement only for users without Elite features
        if (!Store.isElite()) {
            const settings = Store.state?.settings;
            if (!settings) return;

            const sessionCount = settings._nudgeAllSessionCount || 0;
            const reEngageSessions = [5, 10, 20];

            if (reEngageSessions.includes(sessionCount)) {
                const lastShownSession = settings._nudgeLastShownSession || 0;
                if (lastShownSession >= sessionCount) return;

                settings._nudgeLastShownSession = sessionCount;
                Store.save();
                this._shown = true;
                this.show();
            }
        }
    },

    incrementSessionCount() {
        const settings = Store.state?.settings;
        if (!settings) return;
        settings._nudgeAllSessionCount = (settings._nudgeAllSessionCount || 0) + 1;
        Store.save();
    },

    /**
     * Show the Elite nudge toast.
     */
    show() {
        const root = OverlayManager.getShadowRoot();
        if (!root) return;

        // Remove existing toast
        if (this._activeToast) {
            this._activeToast.remove();
            this._activeToast = null;
        }

        const professorImgUrl = getProfessorImgUrl();

        const toast = document.createElement('div');
        toast.className = 'elite-nudge-toast';
        toast.setAttribute('data-testid', 'elite-nudge-toast');
        toast.innerHTML = `
            ${professorImgUrl ? `<img class="nudge-professor posture-elite" src="${professorImgUrl}" alt="">` : ''}
            <div class="nudge-content">
                <span class="nudge-text">See what Elite traders unlock</span>
                <button class="nudge-btn" data-act="preview-elite">Preview Elite Features</button>
            </div>
            <button class="nudge-close">&times;</button>
        `;

        (root.getElementById("paper-shadow-container") || root).appendChild(toast);
        this._activeToast = toast;

        // Bind events
        toast.querySelector('.nudge-close')?.addEventListener('click', () => {
            this._dismiss(toast);
        });

        toast.querySelector('[data-act="preview-elite"]')?.addEventListener('click', async () => {
            this._dismiss(toast);

            // Reset onboarding state to start experienced path
            const onboarding = Store.state.settings.onboarding;
            onboarding.completed = false;
            onboarding.skipped = false;
            await Store.save();

            // Start experienced path
            await OnboardingController.selectPath(PATHS.EXPERIENCED);

            // Import and render onboarding view
            try {
                const { OnboardingView } = await import('./onboarding-view.js');
                OnboardingView.renderCurrentStep();
            } catch (e) {
                console.warn('[ZERO EliteNudge] Could not load onboarding view:', e);
            }
        });

        // Auto-dismiss after 10 seconds
        setTimeout(() => {
            this._dismiss(toast);
        }, DISMISS_MS);
    },

    /** @private Dismiss toast with animation */
    _dismiss(toast) {
        if (!toast || !toast.parentNode) return;

        toast.classList.add('fade-out');
        setTimeout(() => {
            toast.remove();
            if (this._activeToast === toast) {
                this._activeToast = null;
            }
        }, 300);
    },

    /**
     * Show post-session upgrade nudge for free users who haven't started a trial.
     * Called after session reset when user had ≥1 trade.
     */
    showPostSessionNudge() {
        if (this._shownPostSession) return;
        // eslint-disable-next-line no-restricted-syntax -- preview-ok: don't nudge users who already have Elite features
        if (Store.isElite()) return;
        this._shownPostSession = true;
        const ep = Store.state?.settings?.elitePreview;
        if (ep?.completedAt) {
            // Post-preview user: show upgrade modal instead of broken onboarding restart
            import('./elite-preview-end.js').then(m => m.ElitePreviewEnd.show()).catch(() => {});
        } else {
            this.show(); // Existing behavior for never-previewed users
        }
    },

    /**
     * Reset shown state (for testing or new session).
     */
    reset() {
        this._shown = false;
        this._shownPostSession = false;
    }
};

/**
 * CSS for Elite Nudge toast.
 */
export const ELITE_NUDGE_CSS = `
/* ===== Elite Nudge Toast ===== */
.elite-nudge-toast {
  position: fixed;
  bottom: 24px;
  left: 24px;
  display: flex;
  align-items: center;
  gap: 12px;
  max-width: 340px;
  background: linear-gradient(145deg, #1e1e2e, #0f172a);
  border: 1px solid rgba(139, 92, 246, 0.4);
  border-radius: 14px;
  padding: 14px 16px;
  pointer-events: auto;
  z-index: 2147483647;
  animation: eliteNudgeSlideIn 0.4s ease-out;
  box-shadow:
    0 8px 32px rgba(0, 0, 0, 0.5),
    0 0 20px rgba(139, 92, 246, 0.15);
  font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
}

.elite-nudge-toast * {
  box-sizing: border-box;
}

.elite-nudge-toast.fade-out {
  animation: eliteNudgeFadeOut 0.3s ease-out forwards;
}

/* Professor image */
.elite-nudge-toast .nudge-professor {
  width: 48px;
  height: 48px;
  border-radius: 50%;
  object-fit: cover;
  border: 2px solid #8b5cf6;
  flex-shrink: 0;
}

/* Content */
.elite-nudge-toast .nudge-content {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.elite-nudge-toast .nudge-text {
  font-size: 13px;
  color: #e2e8f0;
  line-height: 1.4;
}

.elite-nudge-toast .nudge-btn {
  align-self: flex-start;
  padding: 8px 16px;
  background: linear-gradient(135deg, #8b5cf6, #6366f1);
  border: none;
  border-radius: 8px;
  color: white;
  font-size: 12px;
  font-weight: 700;
  cursor: pointer;
  transition: all 0.2s;
}

.elite-nudge-toast .nudge-btn:hover {
  transform: translateY(-1px);
  box-shadow: 0 4px 12px rgba(139, 92, 246, 0.4);
}

/* Close button */
.elite-nudge-toast .nudge-close {
  background: none;
  border: none;
  color: #64748b;
  font-size: 18px;
  cursor: pointer;
  padding: 0 4px;
  line-height: 1;
  transition: color 0.2s;
  align-self: flex-start;
}

.elite-nudge-toast .nudge-close:hover {
  color: #94a3b8;
}

/* Animations */
@keyframes eliteNudgeSlideIn {
  from {
    opacity: 0;
    transform: translateX(-20px);
  }
  to {
    opacity: 1;
    transform: translateX(0);
  }
}

@keyframes eliteNudgeFadeOut {
  from {
    opacity: 1;
  }
  to {
    opacity: 0;
  }
}
`;
