const test = require('node:test');
const assert = require('node:assert/strict');
const { requiresConfirmation } = require('../renderer/paste-policy');

test('allows ordinary terminal typing and single-line paste', () => {
  assert.equal(requiresConfirmation('ls -la'), false);
  assert.equal(requiresConfirmation('echo hello\r'), false);
});

test('flags multiline and destructive terminal paste', () => {
  assert.equal(requiresConfirmation('echo one\necho two\n'), true);
  assert.equal(requiresConfirmation('sudo rm -rf /tmp/example'), true);
  assert.equal(requiresConfirmation('dd if=/dev/zero of=/dev/disk9'), true);
  assert.equal(requiresConfirmation(':(){ :|:& };:'), true);
});
