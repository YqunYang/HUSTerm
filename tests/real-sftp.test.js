const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { ProcessManager } = require('../electron/process-manager');

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(error => error ? reject(error) : resolve(port));
    });
  });
}

async function waitForListener(port, child, getLog) {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`Test sshd exited early: ${getLog()}`);
    const open = await new Promise(resolve => {
      const socket = net.createConnection({ host: '127.0.0.1', port });
      socket.once('connect', () => { socket.destroy(); resolve(true); });
      socket.once('error', () => resolve(false));
    });
    if (open) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`Test sshd did not listen: ${getLog()}`);
}

test('uses a real macOS OpenSSH SFTP server for host-key and file workflows', { skip: !fs.existsSync('/usr/sbin/sshd') }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'husterm-real-sftp-'));
  fs.chmodSync(directory, 0o700);
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const hostKey = path.join(directory, 'ssh_host_ed25519_key');
  const userKey = path.join(directory, 'user_ed25519_key');
  for (const keyPath of [hostKey, userKey]) {
    const generated = spawnSync('/usr/bin/ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', keyPath], { encoding: 'utf8' });
    assert.equal(generated.status, 0, generated.stderr);
  }
  const authorizedKeys = path.join(directory, 'authorized_keys');
  fs.copyFileSync(`${userKey}.pub`, authorizedKeys);
  fs.chmodSync(authorizedKeys, 0o600);
  const port = await freePort();
  const config = path.join(directory, 'sshd_config');
  const pidFile = path.join(directory, 'sshd.pid');
  fs.writeFileSync(config, [
    `Port ${port}`,
    'ListenAddress 127.0.0.1',
    `HostKey ${hostKey}`,
    `PidFile ${pidFile}`,
    `AuthorizedKeysFile ${authorizedKeys}`,
    `AllowUsers ${os.userInfo().username}`,
    'PubkeyAuthentication yes',
    'PasswordAuthentication no',
    'KbdInteractiveAuthentication no',
    'ChallengeResponseAuthentication no',
    'UsePAM no',
    'StrictModes no',
    'PermitRootLogin no',
    'Subsystem sftp internal-sftp',
    'LogLevel ERROR'
  ].join('\n'), { mode: 0o600 });

  const sshd = spawn('/usr/sbin/sshd', ['-D', '-e', '-f', config], { stdio: ['ignore', 'ignore', 'pipe'] });
  let sshdLog = '';
  sshd.stderr.on('data', chunk => { sshdLog = (sshdLog + chunk).slice(-8192); });
  t.after(async () => {
    if (sshd.exitCode === null) sshd.kill('SIGTERM');
    if (sshd.exitCode === null) await Promise.race([once(sshd, 'exit'), new Promise(resolve => setTimeout(resolve, 2000))]);
  });
  await waitForListener(port, sshd, () => sshdLog);

  let knownFingerprint = '';
  const manager = new ProcessManager(() => {}, () => '', () => knownFingerprint);
  t.after(() => manager.destroy());
  const session = { id: 'real-sftp-session', type: 'sftp', host: '127.0.0.1', port, username: os.userInfo().username, identityFile: userKey, keepAlive: 1 };
  await assert.rejects(manager.sftpConnect({ id: 'real-sftp', session }), /host key confirmation required/i);
  const pending = manager.getPendingHostKey('real-sftp');
  assert.equal(pending.authority, `127.0.0.1:${port}`);
  assert.equal(typeof pending.fingerprint, 'string');
  knownFingerprint = pending.fingerprint;
  manager.clearPendingHostKey('real-sftp');
  const connected = await manager.sftpConnect({ id: 'real-sftp', session });
  assert.equal(connected.connected, true);

  const remoteRoot = path.join(directory, 'remote');
  fs.mkdirSync(remoteRoot);
  await manager.sftpWrite('real-sftp', path.join(remoteRoot, 'edit.txt'), 'real-sftp-content', connected.epoch);
  assert.equal(await manager.sftpRead('real-sftp', path.join(remoteRoot, 'edit.txt'), connected.epoch), 'real-sftp-content');
  const list = await manager.sftpList('real-sftp', remoteRoot, connected.epoch);
  assert.equal(list.some(item => item.name === 'edit.txt'), true);
  await manager.sftpRename('real-sftp', path.join(remoteRoot, 'edit.txt'), path.join(remoteRoot, 'renamed.txt'), connected.epoch);
  await manager.sftpChmod('real-sftp', path.join(remoteRoot, 'renamed.txt'), '0640', connected.epoch);
  assert.equal(fs.statSync(path.join(remoteRoot, 'renamed.txt')).mode & 0o777, 0o640);

  const upload = path.join(directory, 'upload.txt');
  fs.writeFileSync(upload, 'real-upload');
  await manager.sftpUpload('real-sftp', upload, path.join(remoteRoot, 'uploaded.txt'), connected.epoch);
  const download = path.join(directory, 'download.txt');
  await manager.sftpDownload('real-sftp', path.join(remoteRoot, 'uploaded.txt'), download, connected.epoch);
  assert.equal(fs.readFileSync(download, 'utf8'), 'real-upload');
  assert.equal(fs.statSync(download).mode & 0o777, 0o600);

  const nested = path.join(remoteRoot, 'nested');
  await manager.sftpMkdir('real-sftp', nested, false, connected.epoch);
  await manager.sftpWrite('real-sftp', path.join(nested, 'child.txt'), 'child', connected.epoch);
  await manager.sftpDelete('real-sftp', nested, true, connected.epoch);
  assert.equal(fs.existsSync(nested), false);
  await manager.sftpDisconnect('real-sftp');
});
