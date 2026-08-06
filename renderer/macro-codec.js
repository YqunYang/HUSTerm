(function exposeMacroCodec(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.HUSTermMacro = api;
})(typeof globalThis === 'object' ? globalThis : this, () => {
  function bytesToBase64(value) {
    const bytes = new TextEncoder().encode(String(value));
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
  }

  function base64ToBytes(value) {
    const binary = atob(String(value));
    const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  }

  function recordingToMacro(events) {
    const lines = [];
    for (const event of events) {
      const delay = Math.round(Number(event.delay) || 0);
      if (delay >= 100) lines.push(`@sleep ${Math.min(delay, 300000)}`);
      lines.push(`@send ${bytesToBase64(event.data)}`);
    }
    return lines.join('\n');
  }

  return { bytesToBase64, base64ToBytes, recordingToMacro };
});
