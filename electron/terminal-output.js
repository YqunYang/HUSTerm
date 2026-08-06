const path = require('node:path');
const { stripVTControlCharacters } = require('node:util');

const MAX_OUTPUT_BYTES = 20 * 1024 * 1024;
function stripAnsi(value) {
  const normalized = stripVTControlCharacters(String(value ?? '')).replace(/\r\n?/g, '\n');
  const output = [];
  for (const char of normalized) {
    if (char === '\b') {
      if (output.length && output.at(-1) !== '\n') output.pop();
    } else if (char === '\n' || char === '\t' || char >= ' ') {
      if (char !== '\u007f') output.push(char);
    }
  }
  return output.join('');
}

function limitOutput(value, maxBytes = MAX_OUTPUT_BYTES) {
  const buffer = Buffer.from(String(value ?? ''), 'utf8');
  if (buffer.length <= maxBytes) return buffer.toString('utf8');
  let start = buffer.length - maxBytes;
  while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) start += 1;
  return buffer.subarray(start).toString('utf8');
}

function safeOutputFilename(title, extension = 'txt') {
  const base = String(title || 'terminal-output')
    .normalize('NFKC')
    .replace(/[\x00-\x1f<>:"/\\|?*]+/g, '-')
    .replace(/^[.-]+|[. ]+$/g, '')
    .slice(0, 80) || 'terminal-output';
  return `${base}.${String(extension).replace(/[^a-zA-Z0-9]/g, '') || 'txt'}`;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}

function createPrintHtml(title, output) {
  const plain = stripAnsi(limitOutput(output));
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title><style>@page{margin:14mm}body{font:10pt/1.45 ui-monospace,SFMono-Regular,Menlo,monospace;color:#111}h1{font:600 14pt -apple-system,BlinkMacSystemFont,sans-serif;margin:0 0 10mm}pre{white-space:pre-wrap;overflow-wrap:anywhere}</style></head><body><h1>${escapeHtml(title)}</h1><pre>${escapeHtml(plain)}</pre></body></html>`;
}

function resolveOutputPath(directory, title, extension) {
  return path.join(directory, safeOutputFilename(title, extension));
}

module.exports = { MAX_OUTPUT_BYTES, stripAnsi, limitOutput, safeOutputFilename, createPrintHtml, resolveOutputPath };
