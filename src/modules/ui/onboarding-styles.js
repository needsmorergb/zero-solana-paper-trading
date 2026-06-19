/**
 * Onboarding Styles - CSS for the dual-path onboarding system.
 *
 * Typography matches extension style:
 * - Colors: #0d1117 (bg), #161b22 (card), #14b8a6 (accent), #8b5cf6 (elite)
 * - Text: #f8fafc (primary), #94a3b8 (secondary), #64748b (muted)
 * - Font: Inter, 12px body, 10px labels (uppercase)
 */

export const ONBOARDING_CSS = `
/* ===== Entry Screen ===== */
.onboarding-overlay {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  background: rgba(0, 0, 0, 0.85);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 2147483647;
  pointer-events: auto;
  animation: onboardingFadeIn 0.3s ease-out;
}

.onboarding-overlay * {
  font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
  box-sizing: border-box;
}

.onboarding-entry {
  display: flex;
  flex-direction: column;
  align-items: center;
  max-width: 420px;
  padding: 32px;
  background: linear-gradient(145deg, #0d1117, #161b22);
  border: 1px solid rgba(20, 184, 166, 0.2);
  border-radius: 16px;
  text-align: center;
  animation: onboardingSlideUp 0.4s ease-out;
}

.onboarding-entry .professor-image {
  width: 100px;
  height: 100px;
  border-radius: 50%;
  object-fit: cover;
  border: 3px solid #14b8a6;
  box-shadow: 0 0 24px rgba(20, 184, 166, 0.25);
  margin-bottom: 16px;
}

.onboarding-title {
  font-size: 22px;
  font-weight: 700;
  color: #f8fafc;
  margin: 0 0 8px 0;
  letter-spacing: -0.3px;
}

.onboarding-desc {
  font-size: 13px;
  color: #94a3b8;
  line-height: 1.5;
  margin: 0 0 24px 0;
}

.onboarding-paths {
  display: flex;
  flex-direction: column;
  gap: 10px;
  width: 100%;
}

.path-btn {
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 14px 18px;
  background: rgba(20, 184, 166, 0.06);
  border: 1px solid rgba(20, 184, 166, 0.15);
  border-radius: 12px;
  cursor: pointer;
  transition: all 0.2s ease;
  color: #f8fafc;
}

.path-btn:hover {
  background: rgba(20, 184, 166, 0.12);
  border-color: rgba(20, 184, 166, 0.35);
  transform: translateY(-1px);
}

.path-btn.path-new:hover {
  border-color: #14b8a6;
}

.path-btn.path-experienced:hover {
  background: rgba(139, 92, 246, 0.12);
  border-color: #8b5cf6;
}

.path-btn.path-skip {
  background: transparent;
  border-color: transparent;
  color: #64748b;
  font-size: 12px;
  padding: 8px;
}

.path-btn.path-skip:hover {
  color: #94a3b8;
  background: rgba(100, 116, 139, 0.08);
}

.path-icon {
  font-size: 20px;
  margin-bottom: 4px;
}

.path-label {
  font-size: 14px;
  font-weight: 600;
  margin-bottom: 2px;
}

.path-desc {
  font-size: 11px;
  color: #64748b;
}

/* ===== Spotlight Overlay ===== */
.onboarding-spotlight-overlay {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 2147483647;
  pointer-events: none;
}

.spotlight-backdrop {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  background: rgba(0, 0, 0, 0.7);
  pointer-events: none;
}

.spotlight-cutout {
  position: fixed;
  border-radius: 10px;
  box-shadow:
    0 0 0 9999px rgba(0, 0, 0, 0.7),
    0 0 16px rgba(20, 184, 166, 0.4);
  border: 2px solid #14b8a6;
  pointer-events: none;
  animation: spotlightPulse 2s ease-in-out infinite;
}

.spotlight-tooltip {
  position: fixed;
  width: 380px;
  background: linear-gradient(145deg, #161b22, #0d1117);
  border: 1px solid rgba(20, 184, 166, 0.25);
  border-radius: 14px;
  padding: 18px;
  pointer-events: auto;
  animation: tooltipSlideIn 0.3s ease-out;
  box-shadow: 0 8px 32px rgba(0, 0, 0, 0.5);
}

.spotlight-tooltip * {
  font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
  box-sizing: border-box;
}

.tooltip-header {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-bottom: 14px;
}

.tooltip-professor {
  width: 44px;
  height: 44px;
  border-radius: 50%;
  object-fit: cover;
  border: 2px solid #14b8a6;
  flex-shrink: 0;
}

.tooltip-header-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.tooltip-title {
  font-size: 14px;
  font-weight: 700;
  color: #f8fafc;
}

.tooltip-step {
  font-size: 10px;
  color: #64748b;
  text-transform: uppercase;
  letter-spacing: 0.5px;
}

.tooltip-message {
  font-size: 12px;
  color: #94a3b8;
  line-height: 1.6;
  margin: 0 0 16px 0;
}

.tooltip-actions {
  display: flex;
  gap: 8px;
  justify-content: flex-end;
}

.tooltip-btn {
  padding: 9px 18px;
  border-radius: 8px;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  transition: all 0.2s;
  border: none;
}

.tooltip-btn.primary {
  background: linear-gradient(135deg, #14b8a6, #0d9488);
  color: white;
}

.tooltip-btn.primary:hover {
  transform: translateY(-1px);
  box-shadow: 0 4px 12px rgba(20, 184, 166, 0.3);
}

.tooltip-btn.secondary {
  background: rgba(100, 116, 139, 0.15);
  color: #94a3b8;
}

.tooltip-btn.secondary:hover {
  background: rgba(100, 116, 139, 0.25);
}

/* ===== Elite Preview ===== */
.onboarding-elite-preview {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  background: rgba(0, 0, 0, 0.85);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 2147483647;
  pointer-events: auto;
}

.onboarding-elite-preview * {
  font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
  box-sizing: border-box;
}

.elite-preview-container {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 20px;
}

.elite-mock-panel {
  display: flex;
  gap: 20px;
  padding: 20px 28px;
  background: linear-gradient(145deg, #161b22, #0d1117);
  border: 1px solid rgba(139, 92, 246, 0.25);
  border-radius: 14px;
  position: relative;
}

.elite-mock-panel.blurred {
  filter: blur(4px);
}

.mock-stat {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
}

.mock-label {
  font-size: 10px;
  color: #64748b;
  text-transform: uppercase;
  letter-spacing: 0.5px;
}

.mock-value {
  font-size: 20px;
  font-weight: 700;
  color: #f8fafc;
}

.mock-value.profit {
  color: #22c55e;
}

.elite-lock-badge {
  position: absolute;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  background: linear-gradient(135deg, #8b5cf6, #6366f1);
  padding: 6px 14px;
  border-radius: 99px;
  font-size: 11px;
  font-weight: 700;
  color: white;
  filter: none !important;
  letter-spacing: 0.5px;
}

.elite-tooltip {
  width: 380px;
  background: linear-gradient(145deg, #161b22, #0d1117);
  border: 1px solid rgba(139, 92, 246, 0.25);
  border-radius: 14px;
  padding: 20px;
  box-shadow: 0 8px 32px rgba(0, 0, 0, 0.5);
}

.elite-tooltip .tooltip-professor {
  border-color: #8b5cf6;
}

.elite-tooltip .tooltip-btn.primary {
  background: linear-gradient(135deg, #8b5cf6, #6366f1);
}

.elite-tooltip .tooltip-btn.primary:hover {
  box-shadow: 0 4px 12px rgba(139, 92, 246, 0.3);
}

/* ===== Modal ===== */
.onboarding-modal-overlay {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  background: rgba(0, 0, 0, 0.85);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 2147483647;
  pointer-events: auto;
}

.onboarding-modal-overlay * {
  font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
  box-sizing: border-box;
}

.onboarding-modal {
  display: flex;
  flex-direction: column;
  align-items: center;
  max-width: 400px;
  padding: 32px;
  background: linear-gradient(145deg, #0d1117, #161b22);
  border: 1px solid rgba(20, 184, 166, 0.2);
  border-radius: 16px;
  text-align: center;
  animation: onboardingSlideUp 0.4s ease-out;
}

.onboarding-modal.elite-cta-modal {
  border-color: rgba(139, 92, 246, 0.25);
}

.onboarding-modal.info-modal {
  max-width: 420px;
}

.modal-professor {
  width: 80px;
  height: 80px;
  border-radius: 50%;
  object-fit: cover;
  border: 3px solid #14b8a6;
  margin-bottom: 16px;
}

.elite-cta-modal .modal-professor {
  border-color: #8b5cf6;
}

.modal-title {
  font-size: 20px;
  font-weight: 700;
  color: #f8fafc;
  margin: 0 0 10px 0;
}

.modal-message {
  font-size: 12px;
  color: #94a3b8;
  line-height: 1.6;
  margin: 0 0 20px 0;
  text-align: left;
}

.info-modal .modal-message {
  text-align: left;
}

.modal-step {
  font-size: 10px;
  color: #64748b;
  text-transform: uppercase;
  letter-spacing: 0.5px;
  margin-top: 16px;
}

.modal-actions {
  display: flex;
  gap: 10px;
}

.modal-btn {
  padding: 10px 20px;
  border-radius: 10px;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  transition: all 0.2s;
  border: none;
}

.modal-btn.primary {
  background: linear-gradient(135deg, #14b8a6, #0d9488);
  color: white;
}

.elite-cta-modal .modal-btn.primary {
  background: linear-gradient(135deg, #8b5cf6, #6366f1);
}

.modal-btn.primary:hover {
  transform: translateY(-1px);
  box-shadow: 0 4px 16px rgba(20, 184, 166, 0.3);
}

.elite-cta-modal .modal-btn.primary:hover {
  box-shadow: 0 4px 16px rgba(139, 92, 246, 0.3);
}

.modal-btn.secondary {
  background: rgba(100, 116, 139, 0.15);
  color: #94a3b8;
}

.modal-btn.secondary:hover {
  background: rgba(100, 116, 139, 0.25);
}

/* ===== Input Modal ===== */
.onboarding-modal.input-modal {
  max-width: 380px;
}

.onboarding-input-wrapper {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 16px 0 8px 0;
  background: rgba(20, 184, 166, 0.08);
  border: 1px solid rgba(20, 184, 166, 0.25);
  border-radius: 10px;
  padding: 4px 14px;
}

.onboarding-input {
  flex: 1;
  background: transparent;
  border: none;
  outline: none;
  font-size: 20px;
  font-weight: 600;
  color: #f8fafc;
  padding: 10px 0;
  font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
  text-align: center;
  width: 100%;
  -moz-appearance: textfield;
}

.onboarding-input::-webkit-outer-spin-button,
.onboarding-input::-webkit-inner-spin-button {
  -webkit-appearance: none;
  margin: 0;
}

.onboarding-input::placeholder {
  color: #64748b;
}

.onboarding-input.error {
  color: #ef4444;
}

.onboarding-input-wrapper:has(.onboarding-input.error) {
  border-color: #ef4444;
  background: rgba(239, 68, 68, 0.08);
}

.onboarding-input-label {
  font-size: 14px;
  font-weight: 600;
  color: #14b8a6;
  flex-shrink: 0;
}

.onboarding-input-hint {
  font-size: 11px;
  color: #64748b;
  margin-bottom: 16px;
}

.onboarding-input-error {
  font-size: 11px;
  color: #ef4444;
  margin-bottom: 16px;
}

/* ===== Wait Step (Non-Blocking) ===== */
.onboarding-wait-overlay {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 2147483646;
  pointer-events: none;
  background: rgba(0, 0, 0, 0.4);
}

.onboarding-wait-overlay * {
  font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
  box-sizing: border-box;
}

.onboarding-wait-tooltip {
  position: fixed;
  bottom: 100px;
  left: 50%;
  transform: translateX(-50%);
  width: 380px;
  background: linear-gradient(145deg, #161b22, #0d1117);
  border: 1px solid rgba(20, 184, 166, 0.25);
  border-radius: 14px;
  padding: 18px;
  pointer-events: auto;
  animation: tooltipSlideIn 0.3s ease-out;
  box-shadow: 0 8px 32px rgba(0, 0, 0, 0.5);
}

.wait-indicator {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 16px;
  background: rgba(20, 184, 166, 0.08);
  border-radius: 8px;
  margin-bottom: 14px;
}

.wait-dot {
  width: 10px;
  height: 10px;
  background: #14b8a6;
  border-radius: 50%;
  animation: waitPulse 1.5s ease-in-out infinite;
}

.wait-text {
  font-size: 12px;
  color: #94a3b8;
  font-weight: 500;
}

.tooltip-btn.skip {
  background: transparent;
  color: #64748b;
  font-size: 11px;
  padding: 6px 12px;
}

.tooltip-btn.skip:hover {
  color: #94a3b8;
  background: rgba(100, 116, 139, 0.1);
}

@keyframes waitPulse {
  0%, 100% {
    opacity: 1;
    transform: scale(1);
  }
  50% {
    opacity: 0.5;
    transform: scale(1.2);
  }
}

/* ===== Completion Toast ===== */
.onboarding-toast {
  position: fixed;
  bottom: 24px;
  left: 50%;
  transform: translateX(-50%);
  background: linear-gradient(135deg, #14b8a6, #0d9488);
  padding: 12px 24px;
  border-radius: 10px;
  z-index: 2147483647;
  pointer-events: auto;
  animation: toastSlideUp 0.4s ease-out;
  box-shadow: 0 6px 24px rgba(20, 184, 166, 0.35);
}

.onboarding-toast.fade-out {
  animation: toastFadeOut 0.3s ease-out forwards;
}

.toast-message {
  font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
  font-size: 13px;
  font-weight: 600;
  color: white;
}

/* ===== Highlight Active ===== */
.highlight-active {
  position: relative;
  z-index: 2147483646 !important;
  box-shadow: 0 0 0 3px #14b8a6, 0 0 16px rgba(20, 184, 166, 0.4) !important;
  border-radius: 8px;
}

/* ===== Animations ===== */
@keyframes onboardingFadeIn {
  from { opacity: 0; }
  to { opacity: 1; }
}

@keyframes onboardingSlideUp {
  from {
    opacity: 0;
    transform: translateY(20px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

@keyframes tooltipSlideIn {
  from {
    opacity: 0;
    transform: translateY(8px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

@keyframes spotlightPulse {
  0%, 100% {
    box-shadow:
      0 0 0 9999px rgba(0, 0, 0, 0.7),
      0 0 16px rgba(20, 184, 166, 0.4);
  }
  50% {
    box-shadow:
      0 0 0 9999px rgba(0, 0, 0, 0.7),
      0 0 28px rgba(20, 184, 166, 0.6);
  }
}

@keyframes toastSlideUp {
  from {
    opacity: 0;
    transform: translateX(-50%) translateY(16px);
  }
  to {
    opacity: 1;
    transform: translateX(-50%) translateY(0);
  }
}

@keyframes toastFadeOut {
  from { opacity: 1; }
  to { opacity: 0; }
}

/* ===== Floating Tutorial Panel ===== */
.tutorial-panel {
  position: fixed;
  width: 560px;
  max-width: calc(100vw - 48px);
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  background: rgba(22, 27, 34, 0.92);
  border: 1px solid rgba(20, 184, 166, 0.2);
  border-radius: 18px;
  box-shadow: 0 8px 32px rgba(0, 0, 0, 0.4);
  z-index: 2147483643;
  pointer-events: auto;
  animation: panelSlideIn 0.3s ease-out;
  overflow: hidden;
}

.tutorial-panel * {
  font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
  box-sizing: border-box;
}

.tutorial-panel.dragging {
  opacity: 0.9;
  cursor: grabbing;
}

.panel-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 10px 14px;
  background: rgba(20, 184, 166, 0.06);
  border-bottom: 1px solid rgba(20, 184, 166, 0.1);
  cursor: grab;
}

.panel-drag-handle {
  display: flex;
  align-items: center;
  gap: 4px;
}

.drag-dots {
  display: flex;
  gap: 3px;
}

.drag-dots::before,
.drag-dots::after {
  content: '';
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.drag-dots::before {
  width: 4px;
  height: 4px;
  background: #64748b;
  border-radius: 50%;
  box-shadow: 0 7px 0 #64748b, 0 14px 0 #64748b;
}

.drag-dots::after {
  width: 4px;
  height: 4px;
  background: #64748b;
  border-radius: 50%;
  box-shadow: 0 7px 0 #64748b, 0 14px 0 #64748b;
  margin-left: 7px;
}

.panel-controls {
  display: flex;
  gap: 6px;
}

.panel-control {
  width: 28px;
  height: 28px;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(100, 116, 139, 0.15);
  border: none;
  border-radius: 6px;
  color: #94a3b8;
  cursor: pointer;
  transition: all 0.2s ease;
  font-size: 14px;
}

.panel-control:hover {
  background: rgba(100, 116, 139, 0.25);
  color: #f8fafc;
}

.panel-control.close:hover {
  background: rgba(239, 68, 68, 0.2);
  color: #ef4444;
}

.panel-content {
  display: flex;
  gap: 18px;
  padding: 22px;
}

.panel-professor {
  flex-shrink: 0;
}

.panel-professor .professor-img {
  width: 72px;
  height: 72px;
  border-radius: 50%;
  object-fit: cover;
  border: 2px solid #14b8a6;
  box-shadow: 0 0 16px rgba(20, 184, 166, 0.25);
}

.panel-text {
  flex: 1;
  min-width: 0;
}

.panel-step-label {
  font-size: 10px;
  color: #64748b;
  text-transform: uppercase;
  letter-spacing: 0.5px;
  margin-bottom: 4px;
}

.panel-title {
  font-size: 18px;
  font-weight: 700;
  color: #f8fafc;
  margin: 0 0 12px 0;
}

.panel-body {
  font-size: 14px;
  color: #94a3b8;
  line-height: 1.6;
  margin: 0 0 14px 0;
}

.panel-objective {
  font-size: 12px;
  color: #14b8a6;
  padding: 8px 12px;
  background: rgba(20, 184, 166, 0.08);
  border-radius: 8px;
  border-left: 3px solid #14b8a6;
}

.objective-label {
  font-weight: 600;
  margin-right: 6px;
}

.panel-footer {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 12px 18px;
  border-top: 1px solid rgba(100, 116, 139, 0.1);
}

.panel-progress {
  display: flex;
  gap: 6px;
}

.progress-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: rgba(100, 116, 139, 0.3);
  transition: all 0.2s ease;
}

.progress-dot.active {
  background: #14b8a6;
  box-shadow: 0 0 8px rgba(20, 184, 166, 0.5);
}

.progress-dot.completed {
  background: rgba(20, 184, 166, 0.4);
}

.panel-actions {
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap;
}

.panel-cta,
.panel-nav {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}

.panel-btn {
  padding: 9px 18px;
  border-radius: 8px;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  transition: all 0.2s ease;
  border: none;
}

.panel-btn.primary {
  background: linear-gradient(135deg, #14b8a6, #0d9488);
  color: white;
}

.panel-btn.primary:hover {
  transform: translateY(-1px);
  box-shadow: 0 4px 12px rgba(20, 184, 166, 0.3);
}

.panel-btn.secondary {
  background: rgba(100, 116, 139, 0.15);
  color: #94a3b8;
}

.panel-btn.secondary:hover {
  background: rgba(100, 116, 139, 0.25);
}

.panel-btn.skip {
  background: transparent;
  color: #64748b;
  font-size: 11px;
  padding: 6px 12px;
}

.panel-btn.skip:hover {
  color: #94a3b8;
}

.panel-wait-indicator {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 14px;
  background: rgba(20, 184, 166, 0.08);
  border-radius: 8px;
}

/* Collapsed Panel State */
.panel-collapsed {
  position: relative;
  width: 56px;
  height: 56px;
  cursor: pointer;
  transition: transform 0.2s ease;
}

.panel-collapsed:hover {
  transform: scale(1.05);
}

.collapsed-professor {
  width: 56px;
  height: 56px;
  border-radius: 50%;
  object-fit: cover;
  border: 2px solid #14b8a6;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.3);
}

.collapsed-badge {
  position: absolute;
  top: -4px;
  right: -4px;
  width: 20px;
  height: 20px;
  background: #14b8a6;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 12px;
  font-weight: 700;
  color: white;
}

/* Dismiss Dialog */
.tutorial-dismiss-dialog {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  background: rgba(0, 0, 0, 0.7);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 2147483647;
  animation: onboardingFadeIn 0.2s ease-out;
}

.dismiss-dialog-content {
  background: linear-gradient(145deg, #161b22, #0d1117);
  border: 1px solid rgba(239, 68, 68, 0.2);
  border-radius: 14px;
  padding: 24px;
  max-width: 340px;
  text-align: center;
}

.dismiss-title {
  font-size: 18px;
  font-weight: 700;
  color: #f8fafc;
  margin: 0 0 8px 0;
}

.dismiss-message {
  font-size: 13px;
  color: #94a3b8;
  margin: 0 0 20px 0;
}

.dismiss-actions {
  display: flex;
  gap: 10px;
  justify-content: center;
}

.dismiss-btn {
  padding: 10px 18px;
  border-radius: 8px;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  border: none;
  transition: all 0.2s ease;
}

.dismiss-btn.primary {
  background: rgba(239, 68, 68, 0.15);
  color: #ef4444;
}

.dismiss-btn.primary:hover {
  background: rgba(239, 68, 68, 0.25);
}

.dismiss-btn.secondary {
  background: linear-gradient(135deg, #14b8a6, #0d9488);
  color: white;
}

.dismiss-btn.secondary:hover {
  box-shadow: 0 4px 12px rgba(20, 184, 166, 0.3);
}

@keyframes panelSlideIn {
  from {
    opacity: 0;
    transform: translateY(12px) scale(0.98);
  }
  to {
    opacity: 1;
    transform: translateY(0) scale(1);
  }
}

/* ===== Non-Blocking Spotlight ===== */
.spotlight-glow {
  position: fixed;
  pointer-events: none;
  border: 2px solid #14b8a6;
  border-radius: 12px;
  box-shadow:
    0 0 0 4px rgba(20, 184, 166, 0.15),
    0 0 20px rgba(20, 184, 166, 0.3);
  animation: spotlightBreath 2.5s ease-in-out infinite;
  z-index: 2147483642;
}

.spotlight-glow.spotlight-elite {
  border-color: #8b5cf6;
  box-shadow:
    0 0 0 4px rgba(139, 92, 246, 0.15),
    0 0 20px rgba(139, 92, 246, 0.3);
}

.spotlight-ring {
  position: absolute;
  top: -6px;
  left: -6px;
  right: -6px;
  bottom: -6px;
  border: 1px solid rgba(20, 184, 166, 0.3);
  border-radius: 16px;
}

.spotlight-pulse {
  position: absolute;
  top: -10px;
  left: -10px;
  right: -10px;
  bottom: -10px;
  border-radius: 18px;
  animation: spotlightPulseOuter 2s ease-in-out infinite;
}

@keyframes spotlightBreath {
  0%, 100% {
    box-shadow:
      0 0 0 4px rgba(20, 184, 166, 0.15),
      0 0 20px rgba(20, 184, 166, 0.3);
  }
  50% {
    box-shadow:
      0 0 0 6px rgba(20, 184, 166, 0.25),
      0 0 30px rgba(20, 184, 166, 0.4);
  }
}

@keyframes spotlightPulseOuter {
  0%, 100% {
    opacity: 0;
    transform: scale(0.95);
  }
  50% {
    opacity: 0.3;
    transform: scale(1.05);
  }
}

/* ===== Elite Preview Window ===== */
.elite-preview-window {
  position: fixed;
  right: 0;
  top: 80px;
  width: 360px;
  max-height: calc(100vh - 160px);
  background: rgba(22, 27, 34, 0.95);
  backdrop-filter: blur(16px);
  -webkit-backdrop-filter: blur(16px);
  border-left: 1px solid rgba(139, 92, 246, 0.25);
  border-radius: 18px 0 0 18px;
  box-shadow: -8px 0 32px rgba(0, 0, 0, 0.4);
  z-index: 2147483644;
  animation: slideInRight 0.3s ease-out;
  overflow-y: auto;
}

.elite-preview-window * {
  font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
  box-sizing: border-box;
}

.elite-preview-window.hiding {
  animation: slideOutRight 0.3s ease-in forwards;
}

.preview-window-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 14px 18px;
  border-bottom: 1px solid rgba(139, 92, 246, 0.15);
}

.preview-badge {
  display: flex;
  align-items: center;
  gap: 6px;
  background: linear-gradient(135deg, #8b5cf6, #6366f1);
  padding: 5px 12px;
  border-radius: 99px;
  font-size: 10px;
  font-weight: 700;
  color: white;
  letter-spacing: 0.5px;
}

.preview-close {
  width: 28px;
  height: 28px;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(100, 116, 139, 0.15);
  border: none;
  border-radius: 6px;
  color: #94a3b8;
  cursor: pointer;
  transition: all 0.2s ease;
  font-size: 14px;
}

.preview-close:hover {
  background: rgba(100, 116, 139, 0.25);
  color: #f8fafc;
}

.preview-window-content {
  padding: 20px 18px;
}

.preview-title {
  font-size: 18px;
  font-weight: 700;
  color: #f8fafc;
  margin: 0 0 10px 0;
}

.preview-description {
  font-size: 13px;
  color: #94a3b8;
  line-height: 1.55;
  margin: 0 0 20px 0;
}

.preview-mock-panel {
  position: relative;
  background: rgba(139, 92, 246, 0.06);
  border: 1px solid rgba(139, 92, 246, 0.2);
  border-radius: 12px;
  padding: 16px;
  overflow: hidden;
}

.preview-stats-grid {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 12px;
}

.preview-stat-card {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  padding: 12px 8px;
  background: rgba(139, 92, 246, 0.08);
  border-radius: 8px;
}

.stat-label {
  font-size: 10px;
  color: #64748b;
  text-transform: uppercase;
  letter-spacing: 0.5px;
}

.stat-value {
  font-size: 18px;
  font-weight: 700;
  color: #f8fafc;
}

.preview-blur-overlay {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  backdrop-filter: blur(4px);
  -webkit-backdrop-filter: blur(4px);
  background: rgba(22, 27, 34, 0.3);
  display: flex;
  align-items: center;
  justify-content: center;
}

.preview-window-footer {
  padding: 14px 18px;
  border-top: 1px solid rgba(139, 92, 246, 0.15);
}

.preview-nav {
  display: flex;
  gap: 10px;
  justify-content: flex-end;
}

.preview-btn {
  padding: 10px 18px;
  border-radius: 8px;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  border: none;
  transition: all 0.2s ease;
}

.preview-btn.primary {
  background: linear-gradient(135deg, #8b5cf6, #6366f1);
  color: white;
}

.preview-btn.primary:hover {
  transform: translateY(-1px);
  box-shadow: 0 4px 12px rgba(139, 92, 246, 0.3);
}

.preview-btn.secondary {
  background: rgba(100, 116, 139, 0.15);
  color: #94a3b8;
}

.preview-btn.secondary:hover {
  background: rgba(100, 116, 139, 0.25);
}

@keyframes slideInRight {
  from {
    transform: translateX(100%);
    opacity: 0;
  }
  to {
    transform: translateX(0);
    opacity: 1;
  }
}

@keyframes slideOutRight {
  from {
    transform: translateX(0);
    opacity: 1;
  }
  to {
    transform: translateX(100%);
    opacity: 0;
  }
}

/* ===== Professor Posture Animations ===== */
.posture-neutral,
.posture-instruct {
  animation: professorBreath 6s ease-in-out infinite;
}

.posture-thinking {
  animation: professorBreath 6s ease-in-out infinite, professorTilt 10s ease-in-out infinite;
}

.posture-encourage {
  animation: professorBreath 5s ease-in-out infinite;
  filter: drop-shadow(0 0 8px rgba(20, 184, 166, 0.4));
}

.posture-warn {
  animation: professorShake 0.3s ease-in-out;
  filter: drop-shadow(0 0 8px rgba(239, 68, 68, 0.4));
}

.posture-elite {
  animation: professorBreath 6s ease-in-out infinite;
  filter: drop-shadow(0 0 12px rgba(139, 92, 246, 0.5));
  border-color: #8b5cf6;
}

@keyframes professorBreath {
  0%, 100% { transform: scale(1); }
  50% { transform: scale(1.02); }
}

@keyframes professorTilt {
  0%, 100% { transform: rotate(0deg) scale(1); }
  25% { transform: rotate(2deg) scale(1.01); }
  75% { transform: rotate(-2deg) scale(1.01); }
}

@keyframes professorShake {
  0%, 100% { transform: translateX(0); }
  25% { transform: translateX(-4px); }
  75% { transform: translateX(4px); }
}

/* ===== Reduced Motion ===== */
@media (prefers-reduced-motion: reduce) {
  .tutorial-panel,
  .spotlight-glow,
  .elite-preview-window,
  .posture-neutral,
  .posture-instruct,
  .posture-thinking,
  .posture-encourage,
  .posture-warn,
  .posture-elite {
    animation: none;
    transition: opacity 0.2s ease-out;
  }

  .spotlight-pulse {
    display: none;
  }
}

/* ===== Phase 36 ENTRY-08: 'What is this?' Expandable Card ===== */
/* Native <details>/<summary> disclosure — see onboarding-view.renderExpandable. */
/* Rendered between panel-body and panel-objective in tutorial-panel.js. */
.onboarding-expandable {
  margin-top: 12px;
  border: 1px solid rgba(255, 255, 255, 0.1);
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.04);
  padding: 0;
}
.onboarding-expandable > summary.onboarding-expandable-title {
  padding: 10px 14px;
  cursor: pointer;
  font-size: 13px;
  color: rgba(255, 255, 255, 0.7);
  list-style: none;
  user-select: none;
}
.onboarding-expandable > summary.onboarding-expandable-title::-webkit-details-marker {
  display: none;
}
.onboarding-expandable > summary.onboarding-expandable-title::before {
  content: "▸ ";
  display: inline-block;
  transition: transform 0.15s;
}
.onboarding-expandable[open] > summary.onboarding-expandable-title::before {
  transform: rotate(90deg);
}
.onboarding-expandable-content {
  padding: 0 14px 12px;
  border-top: 1px solid rgba(255, 255, 255, 0.06);
}
.onboarding-expandable-section {
  margin: 8px 0;
}
.onboarding-expandable-section > summary {
  cursor: pointer;
  font-weight: 500;
  font-size: 13px;
  padding: 6px 0;
  color: rgba(255, 255, 255, 0.85);
  list-style: none;
}
.onboarding-expandable-section > summary::-webkit-details-marker {
  display: none;
}
.onboarding-expandable-section > summary::before {
  content: "› ";
  display: inline-block;
  transition: transform 0.15s;
  color: rgba(255, 255, 255, 0.5);
}
.onboarding-expandable-section[open] > summary::before {
  transform: rotate(90deg);
}
.onboarding-expandable-body {
  padding: 4px 0 8px 12px;
  font-size: 12px;
  color: rgba(255, 255, 255, 0.7);
  line-height: 1.5;
}

/* ===== Exit-confirmation dialog (tutorial-panel.showConfirm) ===== */
/* The X (data-act="dismiss") opens this confirm dialog. It is a SIBLING of
   .tutorial-panel inside the overlay container, which is pointer-events:none.
   pointer-events is inherited, so without an explicit pointer-events:auto its
   Stay/Exit buttons are dead — and it previously had no CSS at all, so clicking
   X appeared to "do nothing" and the panel never closed. */
.tutorial-dialog-overlay {
  position: fixed;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.6);
  z-index: 2147483647;
  pointer-events: auto;
  animation: onboardingFadeIn 0.2s ease-out;
}
.tutorial-dialog-overlay * {
  font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
  box-sizing: border-box;
}
.tutorial-dialog {
  width: 360px;
  max-width: calc(100vw - 48px);
  background: rgba(22, 27, 34, 0.98);
  border: 1px solid rgba(20, 184, 166, 0.25);
  border-radius: 14px;
  box-shadow: 0 12px 40px rgba(0, 0, 0, 0.5);
  padding: 22px;
}
.tutorial-dialog .dialog-title {
  margin: 0 0 8px;
  font-size: 16px;
  font-weight: 600;
  color: #f8fafc;
}
.tutorial-dialog .dialog-body {
  margin: 0 0 18px;
  font-size: 13px;
  line-height: 1.5;
  color: #94a3b8;
}
.tutorial-dialog .dialog-actions {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
}
.tutorial-dialog .dialog-btn {
  padding: 8px 16px;
  border: none;
  border-radius: 8px;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  transition: all 0.2s ease;
}
.tutorial-dialog .dialog-btn.secondary {
  background: rgba(100, 116, 139, 0.18);
  color: #cbd5e1;
}
.tutorial-dialog .dialog-btn.secondary:hover {
  background: rgba(100, 116, 139, 0.3);
  color: #f8fafc;
}
.tutorial-dialog .dialog-btn.primary {
  background: #14b8a6;
  color: #06251f;
}
.tutorial-dialog .dialog-btn.primary:hover {
  background: #0f9488;
}
`;
