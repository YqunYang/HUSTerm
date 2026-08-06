const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { validateSessionSchema, sanitizeImportedSession, sanitizeImportedFolder, sanitizeImportedTunnel, sanitizeImportedMacro, deduplicateImportedSessions, parseCsvSessions, parseOpenSshConfig, parsePuttyRegistry, parseMobaXtermSessions, parseSessionFile, resolveImportedIdentityFile, repairImportedIdentityPaths } = require('../electron/session-importers');
const { migrateData } = require('../electron/store');

test('imports quoted CSV session fields', () => {
  const sessions = parseCsvSessions('Name,Protocol,Host,Port,User,Folder\n"Prod, API",ssh,api.example.com,2222,deploy,Production\n');
  assert.deepEqual(sessions[0], { name: 'Prod, API', type: 'ssh', host: 'api.example.com', port: 2222, username: 'deploy', identityFile: '', jumpHost: '', folderName: 'Production' });
});

test('imports concrete OpenSSH host blocks and skips wildcard-only blocks', () => {
  const sessions = parseOpenSshConfig(`
Host *
  ServerAliveInterval 30
Host bastion
  HostName jump.example.com
  User ops
Host production
  HostName 10.0.0.12
  User deploy
  Port 2202
  IdentityFile ~/.ssh/prod
  ProxyJump bastion
  ForwardAgent yes
`);
  assert.equal(sessions.length, 2);
  assert.deepEqual(sessions[1], { name: 'production', type: 'ssh', host: '10.0.0.12', username: 'deploy', port: 2202, identityFile: `${process.env.HOME}/.ssh/prod`, jumpHost: 'bastion', agentForwarding: true });
});

test('imports PuTTY registry exports', () => {
  const sessions = parsePuttyRegistry(`Windows Registry Editor Version 5.00

[HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\Prod%20SSH]
"HostName"="prod.example.com"
"UserName"="alice"
"PortNumber"=dword:000008ae
"Protocol"="ssh"
"Compression"=dword:00000001
`);
  assert.deepEqual(sessions[0], { name: 'Prod SSH', type: 'ssh', host: 'prod.example.com', username: 'alice', port: 2222, compression: true });
});

test('imports MobaXterm SSH bookmarks, nested folders, and identity paths', () => {
  const fields = ['#109#0', 'prod.example.com', '2222', 'alice', '', '-1', '-1', '', '', '', '', '0', '0', '0', 'D:\\keys\\prod.pem'];
  fields[8] = 'gateway.example.com';
  fields[9] = '10022';
  fields[10] = 'jumpuser';
  fields[15] = 'D:\\keys\\prod.pem';
  const parsed = parseMobaXtermSessions(`[Bookmarks]\r\nSubRep=Production\\Linux\r\nImgNum=41\r\nProd SSH=${fields.join('%')}\r\n`);
  assert.deepEqual(parsed.folders, [
    { id: 'mxt-folder-1', name: 'Production' },
    { id: 'mxt-folder-2', name: 'Linux', parentId: 'mxt-folder-1' }
  ]);
  assert.deepEqual(parsed.sessions, [{
    name: 'Prod SSH', type: 'ssh', host: 'prod.example.com', port: 2222, username: 'alice',
    identityFile: 'D:\\keys\\prod.pem', jumpHost: 'jumpuser@gateway.example.com:10022', folderId: 'mxt-folder-2'
  }]);
  assert.throws(() => parseMobaXtermSessions('[Bookmarks]\r\nRDP=#91#4%host%3389%user\r\n'), /unsupported session type/);
  assert.throws(() => parseMobaXtermSessions('[Bookmarks]\r\nGood=#109#0%good%22%u\r\nBad=#109#x%lost%22%u\r\n'), /malformed bookmark entry/);
  const sectionBounded = parseMobaXtermSessions('[Bookmarks]\r\nGood=#109#0%good%22%ops\r\n[Other]\r\nInjected=#109#0%wrong%22%root\r\nVersion=1\r\n');
  assert.deepEqual(sectionBounded.sessions.map(session => session.name), ['Good']);
  assert.throws(() => parseMobaXtermSessions('[Bookmarks]\r\nBad port=#109#0%host%abc%ops\r\n'), /SSH port/);
  assert.throws(() => parseMobaXtermSessions('[Bookmarks]\r\nBad user=#109#0%host%22%invalid user\r\n'), /SSH username/);
  const differentGatewayKey = [...fields];
  differentGatewayKey[15] = 'D:\\keys\\gateway.pem';
  assert.throws(() => parseMobaXtermSessions(`[Bookmarks]\r\nDifferent keys=${differentGatewayKey.join('%')}\r\n`), /different destination and gateway identity/);
});

test('decodes GB18030 MobaXterm files from a buffer', () => {
  const encodedFolder = Buffer.from([0xc9, 0xcc, 0xc2, 0xe5]);
  const input = Buffer.concat([
    Buffer.from('[Bookmarks]\r\nSubRep='), encodedFolder,
    Buffer.from('\r\nImgNum=41\r\nImported=#109#0%host.example.com%22%root%%%%%%%%%%%\r\n')
  ]);
  const parsed = parseSessionFile('sessions.mxtsessions', input);
  assert.equal(parsed.folders[0].name, '\u5546\u6d1b');
  assert.equal(parsed.sessions[0].host, 'host.example.com');
  assert.throws(() => parseSessionFile('bad.mxtsessions', Buffer.from([0xef, 0xbb, 0xbf, 0x5b, 0xff, 0x5d])), /encoded data/i);
});

test('maps a Windows identity path only to a private regular key in common macOS locations', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'husterm-key-map-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, 'Documents'));
  const key = path.join(home, 'Documents', 'id.pem');
  fs.writeFileSync(key, 'private key', { mode: 0o600 });
  assert.equal(resolveImportedIdentityFile('D:\\keys\\id.pem', home), fs.realpathSync(key));
  fs.chmodSync(key, 0o644);
  assert.equal(resolveImportedIdentityFile('D:\\keys\\id.pem', home), 'D:\\keys\\id.pem');
  fs.chmodSync(key, 0o700);
  assert.equal(resolveImportedIdentityFile('D:\\keys\\id.pem', home), 'D:\\keys\\id.pem');
  fs.chmodSync(key, 0o600);
  const outside = path.join(home, 'outside.pem');
  fs.writeFileSync(outside, 'outside', { mode: 0o600 });
  fs.unlinkSync(key);
  fs.symlinkSync(outside, key);
  assert.equal(resolveImportedIdentityFile('D:\\keys\\id.pem', home), 'D:\\keys\\id.pem');
  assert.equal(resolveImportedIdentityFile('/already/mac/id.pem', home), '/already/mac/id.pem');
});

test('finds imported keys in nested Desktop folders', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'husterm-nested-key-map-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const directory = path.join(home, 'Desktop', 'Work', 'keys');
  fs.mkdirSync(directory, { recursive: true });
  const key = path.join(directory, 'migration-key.pem');
  fs.writeFileSync(key, 'private key', { mode: 0o600 });
  assert.equal(resolveImportedIdentityFile('D:\\Work\\keys\\migration-key.pem', home), fs.realpathSync(key));
});

test('repairs only unreviewed imported identity paths and re-gates inferred legacy imports', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'husterm-key-repair-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, 'Documents'));
  const key = path.join(home, 'Documents', 'id.pem');
  fs.writeFileSync(key, 'private key', { mode: 0o600 });
  const result = repairImportedIdentityPaths({
    folders: [{ id: 'imported-folder', name: 'Imported', importedAt: 123 }],
    sessions: [
      { id: 'legacy', folderId: 'imported-folder', type: 'ssh', identityFile: 'D:\\keys\\id.pem', requiresReview: false },
      { id: 'pending', importedAt: 456, type: 'ssh', identityFile: 'D:\\keys\\id.pem', requiresReview: true },
      { id: 'approved', importedAt: 456, type: 'ssh', identityFile: 'D:\\keys\\id.pem', requiresReview: false },
      { id: 'manual', type: 'ssh', identityFile: 'D:\\keys\\id.pem', requiresReview: false }
    ]
  }, home);
  assert.equal(result.changed, true);
  assert.deepEqual(result.sessions.map(session => ({ id: session.id, key: session.identityFile, review: session.requiresReview, importedAt: session.importedAt })), [
    { id: 'legacy', key: fs.realpathSync(key), review: true, importedAt: 123 },
    { id: 'pending', key: fs.realpathSync(key), review: true, importedAt: 456 },
    { id: 'approved', key: 'D:\\keys\\id.pem', review: false, importedAt: 456 },
    { id: 'manual', key: 'D:\\keys\\id.pem', review: false, importedAt: undefined }
  ]);
});

test('rejects imported option injection and unknown executable session types', () => {
  assert.throws(() => sanitizeImportedSession({ type: 'ssh', host: '-oProxyCommand=/usr/bin/false' }), /Invalid/);
  assert.throws(() => sanitizeImportedSession({ type: 'unknown', host: 'localhost', command: '/bin/sh' }), /Unsupported/);
});

test('strips imported local execution fields and gates action sessions for review', () => {
  const ssh = sanitizeImportedSession({ type: 'ssh', host: 'example.com', pkcs11Provider: '/tmp/evil.dylib', extraArgs: '-vv' });
  assert.equal(ssh.pkcs11Provider, undefined);
  assert.equal(ssh.extraArgs, undefined);
  assert.equal(ssh.requiresReview, undefined);
  const local = sanitizeImportedSession({ type: 'local', name: 'Imported', command: '/bin/zsh' });
  assert.equal(local.requiresReview, true);
  const credentialFiles = sanitizeImportedSession({ type: 'sftp', host: 'example.com', identityFile: '/dev/zero', certificateFile: '/tmp/user-cert.pub' });
  assert.equal(credentialFiles.identityFile, '/dev/zero');
  assert.equal(credentialFiles.certificateFile, '/tmp/user-cert.pub');
  assert.equal(credentialFiles.requiresReview, true);
});

test('validates local action session boundaries', () => {
  assert.throws(() => validateSessionSchema({ type: 'serial', serialPath: '-x' }), /\/dev/);
  assert.throws(() => validateSessionSchema({ type: 'file', localPath: '../secret' }), /absolute/);
  assert.throws(() => validateSessionSchema({ type: 'browser', url: 'file:///etc/passwd' }), /HTTP/);
  assert.throws(() => validateSessionSchema({ type: 'wsl', distribution: '--privileged' }), /container/);
  assert.equal(validateSessionSchema({ type: 'browser', url: 'https://example.com' }).url, 'https://example.com');
});

test('sanitizes imported folders, tunnels, and macros as review-gated data', () => {
  assert.deepEqual(sanitizeImportedFolder({ id: 'folder-1', name: 'Production', color: '#112233' }), { id: 'folder-1', name: 'Production', color: '#112233' });
  assert.deepEqual(sanitizeImportedTunnel({ id: 'tunnel-1', name: 'Web', type: 'local', sessionId: 'session-1', bindAddress: '127.0.0.1', localPort: 18080, remoteHost: 'db.example.com', remotePort: 5432, extraArgs: '-oProxyCommand=bad' }), { id: 'tunnel-1', name: 'Web', type: 'local', sessionId: 'session-1', bindAddress: '127.0.0.1', localPort: 18080, remoteHost: 'db.example.com', remotePort: 5432, requiresReview: true });
  assert.deepEqual(sanitizeImportedMacro({ id: 'macro-1', name: 'Deploy', content: '@send ZWNobyBoaQ==' }), { id: 'macro-1', name: 'Deploy', content: '@send ZWNobyBoaQ==', requiresReview: true });
  assert.throws(() => sanitizeImportedTunnel({ id: 'tunnel-1', name: 'Bad', type: 'local', sessionId: 'session-1', bindAddress: '127.0.0.1', localPort: 1, remoteHost: '-oProxyCommand=bad', remotePort: 22 }), /Invalid SSH host/);
  assert.throws(() => sanitizeImportedMacro({ id: 'macro-1', name: 'Bad\0Name', content: '' }), /Invalid imported macro name/);
});

test('migrates legacy persisted executable entries into review-gated records', () => {
  const migrated = migrateData({
    version: 1,
    sessions: [{ id: 's', type: 'local', command: '/bin/sh', importedAt: 1 }],
    folders: [{ id: 'f', name: 'Legacy' }],
    tunnels: [{ id: 't', name: 'Legacy tunnel', type: 'local', sessionId: 's', bindAddress: '127.0.0.1', localPort: 18080, remoteHost: '127.0.0.1', remotePort: 22 }],
    macros: [{ id: 'm', name: 'Legacy macro', content: '@send QQ==' }]
  });
  assert.equal(migrated.version, 2);
  assert.equal(migrated.sessions[0].requiresReview, true);
  assert.equal(migrated.tunnels[0].requiresReview, true);
  assert.equal(migrated.macros[0].requiresReview, true);
});

test('keeps an explicitly reviewed imported session approved after reload migration', () => {
  const migrated = migrateData({
    version: 2,
    sessions: [{ id: 'approved', type: 'sftp', host: 'example.com', identityFile: '/tmp/user-key', importedAt: 123, requiresReview: false }]
  });
  assert.equal(migrated.sessions[0].requiresReview, false);
});

test('maps duplicate imported session ids to the existing session for tunnel references', () => {
  const existing = [{ id: 'existing-ssh', type: 'ssh', name: 'Production', host: 'prod.example.com', username: 'ops', port: 22 }];
  const imported = [
    { sourceId: 'source-duplicate', session: { id: 'discarded-id', type: 'ssh', name: 'Production', host: 'prod.example.com', username: 'ops', port: 22 } },
    { sourceId: 'source-new', session: { id: 'new-id', type: 'ssh', name: 'Staging', host: 'stage.example.com', username: 'ops', port: 22 } }
  ];
  const result = deduplicateImportedSessions(existing, imported);
  assert.deepEqual(result.newSessions.map(session => session.id), ['new-id']);
  assert.equal(result.sourceIdMap.get('source-duplicate'), 'existing-ssh');
  assert.equal(result.sourceIdMap.get('source-new'), 'new-id');
});
