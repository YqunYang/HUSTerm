const test = require('node:test');
const assert = require('node:assert/strict');
const { stripAnsi, limitOutput, safeOutputFilename, createPrintHtml } = require('../electron/terminal-output');

test('strips terminal color and normalizes newlines', () => {
  assert.equal(stripAnsi('\u001b[31mfailed\u001b[0m\r\nok\r'), 'failed\nok\n');
  assert.equal(stripAnsi('\u001b]8;;https://example.com\u0007link\u001b]8;;\u0007'), 'link');
  assert.equal(stripAnsi('p\bprintf\u0007'), 'printf');
});

test('limits output by UTF-8 bytes without a broken leading character', () => {
  assert.equal(limitOutput('a你b', 4), '你b');
  assert.equal(limitOutput('😀a', 4), 'a');
});

test('creates filesystem-safe output names', () => {
  assert.equal(safeOutputFilename('../prod:ssh?'), 'prod-ssh-.txt');
});

test('escapes terminal output before printing', () => {
  const html = createPrintHtml('A&B', '<script>alert(1)</script>');
  assert.match(html, /A&amp;B/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script>/);
});
