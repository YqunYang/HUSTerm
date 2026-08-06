const test = require('node:test');
const assert = require('node:assert/strict');
const {
  getRuntimeExecutables,
  getHomebrewExecutable,
  getXQuartzAppPath,
  getX11Display,
  InstallAuthorizationGate
} = require('../electron/runtime-dependencies');

test('detects XQuartz and Homebrew only from fixed trusted locations', () => {
  const existing = new Set([
    '/usr/bin/ssh',
    '/opt/homebrew/bin/brew',
    '/Applications/Utilities/XQuartz.app/Contents/MacOS/X11.bin'
  ]);
  const existsSync = candidate => existing.has(candidate);
  const executables = getRuntimeExecutables(existsSync);
  assert.equal(executables.ssh, '/usr/bin/ssh');
  assert.equal(executables.xquartz, '/Applications/Utilities/XQuartz.app/Contents/MacOS/X11.bin');
  assert.equal(executables.mosh, '');
  assert.equal(getHomebrewExecutable(existsSync), '/opt/homebrew/bin/brew');
});

test('derives the containing XQuartz app without accepting unrelated paths', () => {
  assert.equal(
    getXQuartzAppPath('/Applications/Utilities/XQuartz.app/Contents/MacOS/X11.bin'),
    '/Applications/Utilities/XQuartz.app'
  );
  assert.equal(getXQuartzAppPath('/opt/X11/bin/Xquartz'), '');
});

test('uses a real inherited DISPLAY and otherwise refreshes it from launchctl', () => {
  let calls = 0;
  const launchctl = (command, args, options) => {
    calls += 1;
    assert.equal(command, '/bin/launchctl');
    assert.deepEqual(args, ['getenv', 'DISPLAY']);
    assert.equal(options.encoding, 'utf8');
    return { status: 0, stdout: '/private/tmp/com.apple.launchd.test/org.xquartz:0\n' };
  };
  assert.equal(getX11Display({ DISPLAY: ':5' }, launchctl), ':5');
  assert.equal(calls, 0);
  assert.equal(getX11Display({ DISPLAY: 'husterm-askpass' }, launchctl), '/private/tmp/com.apple.launchd.test/org.xquartz:0');
  assert.equal(calls, 1);
  assert.equal(getX11Display({}, () => ({ status: 1, stdout: '' })), '');
});

test('requires a fresh one-time approval and serializes XQuartz installs', () => {
  let now = 1000;
  let tokenIndex = 0;
  const gate = new InstallAuthorizationGate({
    now: () => now,
    ttlMs: 100,
    randomBytes: () => Buffer.from(String(++tokenIndex).padStart(24, '0'))
  });
  assert.throws(() => gate.acquire('not-approved', 'terminal-a'), /approval is missing/);
  const first = gate.issue();
  gate.acquire(first, 'terminal-a');
  assert.equal(gate.busy, true);
  assert.throws(() => gate.acquire(first, 'terminal-b'), /already running/);
  gate.release('wrong-owner');
  assert.equal(gate.busy, true);
  gate.release('terminal-a');
  assert.equal(gate.busy, false);
  assert.throws(() => gate.acquire(first, 'terminal-b'), /approval is missing/);
  const expired = gate.issue();
  now += 101;
  assert.throws(() => gate.acquire(expired, 'terminal-c'), /approval is missing or expired/);
});
