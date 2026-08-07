const test = require('node:test');
const assert = require('node:assert/strict');

const {
  normalizeHost,
  isLocalNetworkHost,
  jumpHosts,
  localNetworkTarget,
  isLocalNetworkAccessError,
  isSshConnectionAccessError,
  localNetworkGuidance,
  explainConnectionError
} = require('../renderer/local-network-policy');

test('recognizes private, overlay, link-local, and local DNS targets', () => {
  for (const host of [
    '10.0.0.8', '172.16.0.1', '172.31.255.254', '192.168.3.22', '169.254.1.2',
    '100.64.0.1', '100.127.255.254', 'base81', 'printer.local', 'nas.lan',
    'fd12:3456::8', 'fe80::1%en0', '[fe80::2]:22'
  ]) assert.equal(isLocalNetworkHost(host), true, host);
});

test('does not classify public or loopback targets as local network permission targets', () => {
  for (const host of [
    'localhost', '127.0.0.1', '::1', '8.8.8.8', '100.128.0.1', '172.32.0.1',
    '203.0.113.10', 'server.example.com', 'github.com', '2001:4860:4860::8888'
  ]) assert.equal(isLocalNetworkHost(host), false, host);
});

test('normalizes host authorities and identifies the first network hop', () => {
  assert.equal(normalizeHost('root@192.168.3.22:15556'), '192.168.3.22');
  assert.equal(normalizeHost('ops@[fd12:3456::8]:2200'), 'fd12:3456::8');
  assert.deepEqual(jumpHosts('jump@public.example.com:22,root@10.0.0.4:2200'), ['public.example.com', '10.0.0.4']);
  assert.equal(localNetworkTarget({ host: '10.0.0.4', jumpHost: 'jump@public.example.com:22' }), '');
  assert.equal(localNetworkTarget({ host: 'public.example.com', jumpHost: 'root@10.0.0.4:2200' }), '10.0.0.4');
  assert.equal(localNetworkTarget({ host: 'public.example.com', proxyType: 'socks5', proxyHost: '192.168.1.8' }), '192.168.1.8');
  assert.equal(localNetworkTarget({ host: '192.168.3.22', proxyType: 'http', proxyHost: 'proxy.example.com' }), '');
  assert.equal(localNetworkTarget({ host: '192.168.3.22' }), '192.168.3.22');
  assert.equal(localNetworkTarget({ host: 'public.example.com' }), '');
});

test('adds actionable macOS guidance only to local route or permission errors', () => {
  const session = { host: '192.168.3.22' };
  assert.equal(isLocalNetworkAccessError('ssh: connect to host 192.168.3.22 port 22: No route to host'), true);
  assert.equal(isLocalNetworkAccessError(new Error('connect ENETUNREACH 192.168.3.22:22')), true);
  assert.equal(isLocalNetworkAccessError('Permission denied (publickey)'), false);
  assert.equal(isSshConnectionAccessError('ssh: connect to host 192.168.3.22 port 22: No route to host\r\n'), true);
  assert.equal(isSshConnectionAccessError('remote command output: No route to host\r\n'), false);
  assert.equal(isSshConnectionAccessError('ssh: connect to host 192.168.3.22 port 22: Permission denied (publickey)\r\n'), false);
  assert.match(localNetworkGuidance(session), /隐私与安全性.*本地网络/);
  assert.match(localNetworkGuidance(session), /VPN\/Tailscale/);
  assert.match(explainConnectionError(new Error('No route to host'), session), /No route to host[\s\S]*允许 HUSTerm/);
  assert.equal(explainConnectionError(new Error('No route to host'), { host: 'public.example.com' }), 'No route to host');
  assert.equal(explainConnectionError(new Error('Permission denied (publickey)'), session), 'Permission denied (publickey)');
});
