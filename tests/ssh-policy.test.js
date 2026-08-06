const test = require('node:test');
const assert = require('node:assert/strict');
const { parseSafeExtraArgs, hostAuthority, validateSshHost, validateSshUsername, validateJumpHosts, parseJumpHosts, validateAlgorithmList, validateProxy } = require('../electron/ssh-policy');

test('accepts explicitly allowed OpenSSH arguments', () => {
  assert.deepEqual(
    parseSafeExtraArgs('-4 -vv -o ConnectTimeout=8 -o ServerAliveCountMax=3'),
    ['-4', '-vv', '-o', 'ConnectTimeout=8', '-o', 'ServerAliveCountMax=3']
  );
});

test('rejects command-executing OpenSSH options', () => {
  assert.throws(() => parseSafeExtraArgs('-o ProxyCommand=touch_/tmp/pwned'), /ProxyCommand/);
  assert.throws(() => parseSafeExtraArgs('-o LocalCommand=open_calc'), /LocalCommand/);
  assert.throws(() => parseSafeExtraArgs('-F /tmp/hostile-config'), /-F/);
});

test('normalizes and validates SSH authorities', () => {
  assert.equal(hostAuthority(' Example.COM ', 2222), 'example.com:2222');
  assert.equal(hostAuthority('host', ''), 'host:22');
  assert.throws(() => hostAuthority('', 22), /required/);
  assert.throws(() => hostAuthority('-oProxyCommand=/usr/bin/false', 22), /Invalid/);
  assert.throws(() => validateSshHost('host\nProxyCommand evil'), /Invalid/);
  assert.throws(() => validateSshUsername('-o'), /Invalid/);
  assert.equal(validateJumpHosts('ops@jump.example.com:2222,[2001:db8::1]:22'), 'ops@jump.example.com:2222,[2001:db8::1]:22');
  assert.deepEqual(parseJumpHosts('ops@jump.example.com:2222,[2001:db8::1]:22'), [
    { username: 'ops', host: 'jump.example.com', port: 2222 },
    { username: '', host: '2001:db8::1', port: 22 }
  ]);
  assert.deepEqual(parseJumpHosts(''), []);
  assert.throws(() => parseJumpHosts('one,,two'), /Invalid/);
  assert.throws(() => parseJumpHosts('one,two,three,four,five,six,seven,eight,nine'), /Too many/);
  assert.throws(() => validateJumpHosts('-oProxyCommand=evil'), /Invalid/);
  assert.throws(() => hostAuthority('host', 70000), /Invalid/);
});

test('validates SSH algorithms and structured proxies', () => {
  assert.equal(validateAlgorithmList('curve25519-sha256, sntrup761x25519-sha512@openssh.com'), 'curve25519-sha256,sntrup761x25519-sha512@openssh.com');
  assert.throws(() => validateAlgorithmList('good,$(touch /tmp/x)'), /Invalid/);
  assert.deepEqual(validateProxy({ proxyType: 'socks5', proxyHost: 'proxy.example.com', proxyPort: 1080 }), { host: 'proxy.example.com', port: 1080, netcatMode: '5' });
  assert.throws(() => validateProxy({ proxyType: 'http', proxyHost: 'host;open', proxyPort: 8080 }), /Invalid/);
});
