const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveSessionForExecution, resolveTunnelForExecution, resolveTunnelExecution, deriveDesktopSessionForExecution } = require('../electron/execution-policy');

const data = {
  sessions: [
    { id: 'approved', type: 'ssh', name: 'Approved', host: 'approved.example.com', port: 2201, username: 'ops', jumpHost: 'jump@example.com:10072', identityFile: '/tmp/key.pem', requiresReview: false },
    { id: 'review', type: 'ssh', name: 'Review', host: 'review.example.com', username: 'ops', requiresReview: true },
    { id: 'sftp', type: 'sftp', name: 'SFTP', host: 'sftp.example.com', username: 'ops', requiresReview: false },
    { id: 'ftp', type: 'ftp', name: 'FTP', host: 'ftp.example.com', username: 'ops', requiresReview: false }
  ],
  tunnels: [
    { id: 'approved-tunnel', name: 'Approved tunnel', type: 'dynamic', sessionId: 'approved', bindAddress: '127.0.0.1', localPort: 1080, requiresReview: false },
    { id: 'review-tunnel', name: 'Review tunnel', type: 'dynamic', sessionId: 'approved', bindAddress: '127.0.0.1', localPort: 1081, requiresReview: true },
    { id: 'blocked-session-tunnel', name: 'Blocked session', type: 'dynamic', sessionId: 'review', bindAddress: '127.0.0.1', localPort: 1082, requiresReview: false }
  ]
};

test('uses the stored session as execution authority instead of renderer fields', () => {
  const resolved = resolveSessionForExecution(data, { id: 'approved', host: 'forged.example.com', requiresReview: false, identityFile: '/dev/zero' });
  assert.equal(resolved.host, 'approved.example.com');
  assert.equal(resolved.identityFile, '/tmp/key.pem');
  assert.throws(() => resolveSessionForExecution(data, { id: 'review', requiresReview: false }), /requires review/);
  assert.throws(() => resolveSessionForExecution(data, { id: 'missing' }), /does not exist/);
  assert.throws(() => resolveSessionForExecution(data, { id: 'ftp' }, ['ssh']), /type is not allowed/);
  assert.equal(resolveSessionForExecution(data, { id: 'sftp' }, ['ssh', 'sftp']).type, 'sftp');
});

test('allows only basic unsaved SSH and SFTP quick connections', () => {
  assert.equal(resolveSessionForExecution(data, { type: 'ssh', name: 'Quick', host: 'quick.example.com', port: 22, username: 'ops' }).host, 'quick.example.com');
  assert.throws(() => resolveSessionForExecution(data, { type: 'ssh', host: 'quick.example.com', identityFile: '/tmp/key' }), /advanced execution/);
  assert.throws(() => resolveSessionForExecution(data, { type: 'local', name: 'Shell' }), /quick connection type/);
});

test('uses a stored tunnel and its own authoritative linked session', () => {
  const tunnel = resolveTunnelForExecution(data, { id: 'approved-tunnel', sessionId: 'review', requiresReview: false });
  assert.equal(tunnel.sessionId, 'approved');
  const resolved = resolveTunnelExecution(data, { id: 'approved-tunnel', sessionId: 'review' });
  assert.equal(resolved.session.id, 'approved');
  assert.throws(() => resolveTunnelExecution(data, { id: 'review-tunnel', requiresReview: false }), /Tunnel requires review/);
  assert.throws(() => resolveTunnelExecution(data, { id: 'blocked-session-tunnel', sessionId: 'approved' }), /Session requires review/);
});

test('derives RDP and VNC settings only from an approved stored SSH session', () => {
  const rdp = deriveDesktopSessionForExecution(data, { sessionId: 'approved', type: 'rdp', host: 'forged.example.com' });
  assert.equal(rdp.host, 'approved.example.com');
  assert.equal(rdp.port, 3389);
  assert.equal(rdp.jumpHost, 'jump@example.com:10072');
  assert.equal(rdp.identityFile, '/tmp/key.pem');
  assert.equal(rdp.id, 'approved');
  assert.equal(rdp.sshPort, 2201);
  assert.equal(rdp.desktopViaSshSession, true);
  assert.equal(deriveDesktopSessionForExecution(data, { sessionId: 'sftp', type: 'vnc' }).port, 5900);
  assert.throws(() => deriveDesktopSessionForExecution(data, { sessionId: 'review', type: 'rdp' }), /requires review/);
  assert.throws(() => deriveDesktopSessionForExecution(data, { sessionId: 'ftp', type: 'vnc' }), /type is not allowed/);
  assert.throws(() => deriveDesktopSessionForExecution(data, { sessionId: 'approved', type: 'ssh' }), /Unsupported remote desktop type/);
});
