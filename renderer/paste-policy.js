(function exposePastePolicy(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.HUSTermPaste = api;
})(typeof globalThis === 'object' ? globalThis : this, () => {
  const DANGEROUS_COMMAND = /(?:^|[;&|]\s*)(?:sudo\s+)?(?:rm\s+-[^\n]*r[^\n]*f|mkfs\b|dd\s+if=|shutdown\b|reboot\b|halt\b|chmod\s+-R\s+777\b|chown\s+-R\b)|:\(\)\s*\{\s*:\|:&\s*\};:/im;

  function requiresConfirmation(value) {
    const text = String(value ?? '');
    if (!text) return false;
    const lineBreaks = (text.match(/[\r\n]/g) || []).length;
    return lineBreaks > 1 || DANGEROUS_COMMAND.test(text);
  }

  return { requiresConfirmation };
});
