/**
 * Professor Modal Styles
 * Consistent styling for all Professor intro modals (First Run, Mode Intros, Replay Intro)
 */

export const PROFESSOR_MODAL_CSS = `
/* ====== Professor Modal Overlay ====== */
.professor-modal-overlay {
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
  font-family: 'Inter', -apple-system, BlinkMacSystemFont, sans-serif;
  animation: professorModalFadeIn 0.25s ease-out;
}

/* ====== Professor Modal Container ====== */
.professor-modal {
  background: linear-gradient(145deg, #0d1117, #161b22);
  border: 1px solid rgba(20, 184, 166, 0.25);
  border-radius: 16px;
  padding: 32px 40px;
  max-width: 480px;
  width: 90vw;
  box-shadow:
    0 25px 60px rgba(0, 0, 0, 0.6),
    0 0 0 1px rgba(20, 184, 166, 0.1) inset;
  text-align: center;
  animation: professorModalSlideIn 0.3s cubic-bezier(0.16, 1, 0.3, 1);
}

/* ====== Modal Title ====== */
.professor-modal-title {
  font-size: 20px;
  font-weight: 800;
  color: #14b8a6;
  margin: 0 0 20px 0;
  text-transform: uppercase;
  letter-spacing: 1px;
  line-height: 1.3;
}

/* ====== Modal Body ====== */
.professor-modal-body {
  font-size: 14px;
  color: #e2e8f0;
  line-height: 1.7;
  margin: 0 0 20px 0;
  white-space: pre-line;
}

/* ====== Modal Footer ====== */
.professor-modal-footer {
  font-size: 11px;
  color: #64748b;
  margin: 0 0 24px 0;
  font-style: italic;
  letter-spacing: 0.3px;
}

/* ====== Primary Button ====== */
.professor-modal-btn {
  background: linear-gradient(135deg, #14b8a6, #0d9488);
  border: none;
  color: white;
  padding: 14px 36px;
  border-radius: 10px;
  font-weight: 700;
  font-size: 14px;
  cursor: pointer;
  transition: all 0.2s ease;
  outline: none;
  text-transform: uppercase;
  letter-spacing: 0.5px;
}

.professor-modal-btn:hover {
  transform: translateY(-2px);
  box-shadow: 0 8px 24px rgba(20, 184, 166, 0.35);
  background: linear-gradient(135deg, #2dd4bf, #14b8a6);
}

.professor-modal-btn:focus {
  box-shadow: 0 0 0 3px rgba(20, 184, 166, 0.5);
}

.professor-modal-btn:active {
  transform: translateY(0);
}

/* ====== Animations ====== */
@keyframes professorModalFadeIn {
  from {
    opacity: 0;
  }
  to {
    opacity: 1;
  }
}

@keyframes professorModalSlideIn {
  from {
    opacity: 0;
    transform: translateY(20px) scale(0.95);
  }
  to {
    opacity: 1;
    transform: translateY(0) scale(1);
  }
}

@keyframes professorModalFadeOut {
  from {
    opacity: 1;
  }
  to {
    opacity: 0;
  }
}

/* ====== Locked State Variant ====== */
.professor-modal-locked {
  border-color: rgba(139, 92, 246, 0.25);
  box-shadow:
    0 25px 60px rgba(0, 0, 0, 0.6),
    0 0 0 1px rgba(139, 92, 246, 0.1) inset;
}

.professor-modal-locked .professor-modal-title {
  color: #a78bfa;
}

.professor-modal-lock-icon {
  margin-bottom: 16px;
  color: #a78bfa;
  opacity: 0.8;
}

.professor-modal-lock-icon svg {
  display: inline-block;
}

/* ====== Action Buttons (Locked State) ====== */
.professor-modal-actions {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin-top: 8px;
}

.professor-modal-btn-primary {
  background: linear-gradient(135deg, #8b5cf6, #7c3aed);
  border: none;
  color: white;
  padding: 14px 36px;
  border-radius: 10px;
  font-weight: 700;
  font-size: 14px;
  cursor: pointer;
  transition: all 0.2s ease;
  outline: none;
  text-transform: uppercase;
  letter-spacing: 0.5px;
}

.professor-modal-btn-primary:hover {
  transform: translateY(-2px);
  box-shadow: 0 8px 24px rgba(139, 92, 246, 0.35);
  background: linear-gradient(135deg, #a78bfa, #8b5cf6);
}

.professor-modal-btn-primary:focus {
  box-shadow: 0 0 0 3px rgba(139, 92, 246, 0.5);
}

.professor-modal-btn-secondary {
  background: transparent;
  border: 1px solid rgba(255, 255, 255, 0.1);
  color: #64748b;
  padding: 12px 24px;
  border-radius: 8px;
  font-weight: 600;
  font-size: 13px;
  cursor: pointer;
  transition: all 0.15s ease;
  outline: none;
}

.professor-modal-btn-secondary:hover {
  background: rgba(255, 255, 255, 0.03);
  color: #94a3b8;
  border-color: rgba(255, 255, 255, 0.15);
}

.professor-modal-btn-secondary:focus {
  box-shadow: 0 0 0 2px rgba(255, 255, 255, 0.1);
}
`;
