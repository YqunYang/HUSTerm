const test = require('node:test');
const assert = require('node:assert/strict');
const { validatePortRange, parseMacAddress, createMagicPacket } = require('../electron/network-utils');

test('validates bounded TCP port ranges', () => {
  assert.deepEqual(validatePortRange(20, 443), { start: 20, end: 443 });
  assert.throws(() => validatePortRange(0, 22), /Invalid/);
  assert.throws(() => validatePortRange(1, 5000), /4096/);
});

test('parses common MAC address formats', () => {
  assert.equal(parseMacAddress('00:11:22:aa:BB:ff').toString('hex'), '001122aabbff');
  assert.equal(parseMacAddress('00-11-22-AA-BB-FF').toString('hex'), '001122aabbff');
  assert.throws(() => parseMacAddress('not-a-mac'), /Invalid/);
});

test('creates a valid Wake-on-LAN magic packet', () => {
  const packet = createMagicPacket('00:11:22:33:44:55');
  assert.equal(packet.length, 102);
  assert.equal(packet.subarray(0, 6).toString('hex'), 'ffffffffffff');
  assert.equal(packet.subarray(6, 12).toString('hex'), '001122334455');
  assert.equal(packet.subarray(-6).toString('hex'), '001122334455');
});
