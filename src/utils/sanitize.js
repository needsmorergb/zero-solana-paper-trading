/**
 * HTML Sanitization Utilities
 * Prevents XSS by escaping dangerous characters before inserting into DOM
 */

/**
 * Escapes HTML special characters to prevent XSS
 * @param {string} unsafe - Potentially unsafe string
 * @returns {string} Escaped string safe for use in HTML context
 */
export function escapeHtml(unsafe) {
  if (typeof unsafe !== 'string') {
    return String(unsafe || '');
  }
  return unsafe
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

/**
 * Safely renders HTML template with escaped variables
 * @param {string} template - Template string with ${variable} placeholders
 * @param {Object} data - Data object with values to interpolate
 * @returns {string} HTML with all variables escaped
 */
export function safeHtml(template, data = {}) {
  return template.replace(/\$\{(\w+)\}/g, (_, key) => {
    return escapeHtml(data[key] || '');
  });
}

/**
 * Safely sets innerHTML by escaping all data values
 * @param {HTMLElement} element - Target DOM element
 * @param {string} template - Template string with ${variable} placeholders
 * @param {Object} data - Data object with values to interpolate
 */
export function setSafeHtml(element, template, data = {}) {
  element.innerHTML = safeHtml(template, data);
}

/**
 * Safely sets text content (always safe, no escaping needed)
 * @param {HTMLElement} element - Target DOM element
 * @param {string} text - Text content
 */
export function setSafeText(element, text) {
  element.textContent = String(text || '');
}
