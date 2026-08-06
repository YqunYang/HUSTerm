const test = require('node:test');
const assert = require('node:assert/strict');
const { bytesToBase64, base64ToBytes, recordingToMacro } = require('../renderer/macro-codec');

test('round-trips text, control keys, and Unicode macro input', () => {
  const input = 'echo 你好\r\u001b[A\u0003';
  assert.equal(base64ToBytes(bytesToBase64(input)), input);
});

test('serializes recorded input with bounded timing', () => {
  assert.equal(
    recordingToMacro([{ delay: 25, data: 'ls\r' }, { delay: 450, data: '\u001b[A' }]),
    `@send ${bytesToBase64('ls\r')}\n@sleep 450\n@send ${bytesToBase64('\u001b[A')}`
  );
});
