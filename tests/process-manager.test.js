const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const dgram = require('node:dgram');
const { spawnSync } = require('node:child_process');
const { once, EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { ProcessManager } = require('../electron/process-manager');
const { TftpServer } = require('../electron/tftp-server');

class FakePty {
  constructor() {
    this.pid = 42;
    this.writes = [];
  }

  onData(callback) { this.dataCallback = callback; }
  onExit(callback) { this.exitCallback = callback; }
  write(data) { this.writes.push(data); }
  resize() {}
  kill() { this.exitCallback?.({ exitCode: 0, signal: 15 }); }
  emitData(data) { this.dataCallback(data); }
  emitExit(exitCode = 0) { this.exitCallback({ exitCode, signal: 0 }); }
}

class FakeSshClient extends EventEmitter {
  connect(config) {
    this.config = config;
    if (!config.hostVerifier('KNOWN_FINGERPRINT')) return queueMicrotask(() => this.emit('error', new Error('host key rejected')));
    queueMicrotask(() => this.emit('ready'));
  }
  sftp(callback) { callback(null, { readdir() {} }); }
  end() { this.ended = true; }
}

function createManager(events = []) {
  return new ProcessManager((channel, payload) => events.push({ channel, payload }), () => 'KEYCHAIN_SECRET', () => '');
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(error => error ? reject(error) : resolve(port));
    });
  });
}

function httpGet(url) {
  return new Promise((resolve, reject) => {
    http.get(url, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { body += chunk; });
      response.on('end', () => resolve({ statusCode: response.statusCode, body }));
    }).once('error', reject);
  });
}

function getFreeUdpPort() {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    socket.once('error', reject);
    socket.bind(0, '127.0.0.1', () => {
      const { port } = socket.address();
      socket.close(() => resolve(port));
    });
  });
}

function tftpRequest(opcode, filename) {
  const header = Buffer.alloc(2);
  header.writeUInt16BE(opcode, 0);
  return Buffer.concat([header, Buffer.from(filename), Buffer.from([0]), Buffer.from('octet'), Buffer.from([0])]);
}

function tftpRead(port, filename) {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    const chunks = [];
    let expected = 1;
    const timer = setTimeout(() => { socket.close(); reject(new Error('TFTP read timed out')); }, 3000);
    socket.on('message', (packet, peer) => {
      const opcode = packet.readUInt16BE(0);
      if (opcode === 5) { clearTimeout(timer); socket.close(); return reject(new Error(packet.subarray(4, -1).toString())); }
      if (opcode !== 3 || packet.readUInt16BE(2) !== expected) return;
      const chunk = packet.subarray(4);
      chunks.push(chunk);
      const ack = Buffer.alloc(4); ack.writeUInt16BE(4, 0); ack.writeUInt16BE(expected, 2);
      socket.send(ack, peer.port, peer.address);
      expected = (expected + 1) & 0xffff;
      if (chunk.length < 512) { clearTimeout(timer); socket.close(); resolve(Buffer.concat(chunks)); }
    });
    socket.send(tftpRequest(1, filename), port, '127.0.0.1');
  });
}

function tftpWrite(port, filename, content) {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    let transferPeer = null;
    let block = 0;
    let offset = 0;
    let lastLength = 512;
    const timer = setTimeout(() => { socket.close(); reject(new Error('TFTP write timed out')); }, 3000);
    const sendNext = () => {
      block = (block + 1) & 0xffff;
      const chunk = content.subarray(offset, offset + 512);
      lastLength = chunk.length;
      const packet = Buffer.alloc(4 + chunk.length);
      packet.writeUInt16BE(3, 0); packet.writeUInt16BE(block, 2); chunk.copy(packet, 4);
      socket.send(packet, transferPeer.port, transferPeer.address);
      offset += chunk.length;
    };
    socket.on('message', (packet, peer) => {
      const opcode = packet.readUInt16BE(0);
      if (opcode === 5) { clearTimeout(timer); socket.close(); return reject(new Error(packet.subarray(4, -1).toString())); }
      if (opcode !== 4) return;
      const acknowledged = packet.readUInt16BE(2);
      if (acknowledged === 0) { transferPeer = peer; sendNext(); return; }
      if (acknowledged !== block) return;
      if (lastLength < 512) { clearTimeout(timer); socket.close(); resolve(); }
      else sendNext();
    });
    socket.send(tftpRequest(2, filename), port, '127.0.0.1');
  });
}

function tftpBeginWrite(port, filename) {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    const timer = setTimeout(() => { socket.close(); reject(new Error('TFTP partial write timed out')); }, 3000);
    socket.on('message', (packet, peer) => {
      if (packet.readUInt16BE(0) !== 4 || packet.readUInt16BE(2) !== 0) return;
      clearTimeout(timer);
      resolve({ socket, peer });
    });
    socket.send(tftpRequest(2, filename), port, '127.0.0.1');
  });
}

test('never sends a stored secret in response to terminal output', () => {
  const manager = createManager();
  const terminal = new FakePty();
  manager.bindPty('terminal-1', terminal);
  terminal.emitData('Welcome to untrusted server\r\nPassword: ');
  assert.deepEqual(terminal.writes, []);
  manager.closeTerminal('terminal-1');
});

test('provides a saved SSH password only through a protected askpass file and removes it on exit', () => {
  const terminal = new FakePty();
  let spawnOptions;
  const manager = new ProcessManager(() => {}, () => 'KEYCHAIN_SECRET', () => '', {
    pty: { spawn: (_command, _args, options) => { spawnOptions = options; return terminal; } }
  });
  manager.openSsh({ id: 'terminal-askpass', session: { id: 'session-askpass', type: 'ssh', host: 'example.com' } });
  const secretPath = spawnOptions.env.HUSTERM_SSH_ASKPASS_FILE;
  assert.equal(spawnOptions.env.SSH_ASKPASS_REQUIRE, 'force');
  assert.equal(Object.values(spawnOptions.env).includes('KEYCHAIN_SECRET'), false);
  assert.equal(fs.readFileSync(secretPath, 'utf8'), 'KEYCHAIN_SECRET\n');
  assert.equal(fs.statSync(secretPath).mode & 0o777, 0o600);
  manager.closeTerminal('terminal-askpass');
  assert.equal(fs.existsSync(secretPath), false);
});

test('refreshes DISPLAY from launchd for each X11 SSH connection', () => {
  const terminal = new FakePty();
  let spawnOptions;
  let displayChecks = 0;
  const manager = new ProcessManager(() => {}, () => 'KEYCHAIN_SECRET', () => '', {
    pty: { spawn: (_command, _args, options) => { spawnOptions = options; return terminal; } },
    getX11Display: () => {
      displayChecks += 1;
      return '/private/tmp/com.apple.launchd.test/org.xquartz:0';
    }
  });
  manager.openSsh({ id: 'terminal-x11', session: { id: 'session-x11', type: 'ssh', host: 'example.com', x11: true } });
  assert.equal(displayChecks, 1);
  assert.equal(spawnOptions.env.DISPLAY, '/private/tmp/com.apple.launchd.test/org.xquartz:0');
  assert.equal(spawnOptions.env.SSH_ASKPASS_REQUIRE, 'force');
  manager.closeTerminal('terminal-x11');
});

test('shows a local-password notice and custom sudo prompt for installer commands', () => {
  const terminal = new FakePty();
  const events = [];
  let spawnOptions;
  const manager = new ProcessManager((channel, payload) => events.push({ channel, payload }), () => '', () => '', {
    pty: { spawn: (_command, _args, options) => { spawnOptions = options; return terminal; } }
  });
  manager.openCommand({
    id: 'terminal-installer',
    command: '/trusted/brew',
    args: ['install', '--cask', 'xquartz'],
    environment: { SUDO_PROMPT: '请输入本机 macOS 密码: ' },
    initialOutput: '请输入本机密码，不是服务器密码'
  });
  assert.equal(spawnOptions.env.SUDO_PROMPT, '请输入本机 macOS 密码: ');
  assert.deepEqual(events.find(event => event.channel === 'terminal:data'), {
    channel: 'terminal:data',
    payload: { id: 'terminal-installer', data: '请输入本机密码，不是服务器密码' }
  });
  manager.closeTerminal('terminal-installer');
});

test('validates and applies SFTP password, passphrase, keyboard, agent, and auth order', async () => {
  const manager = new ProcessManager(() => {}, () => 'KEYCHAIN_SECRET', () => 'KNOWN_FINGERPRINT', { SshClient: FakeSshClient });
  await manager.sftpConnect({
    id: 'sftp-1',
    session: { id: 'session-sftp', host: 'example.com', port: 2222, username: 'ops', keepAlive: 15, compression: true, preferredAuthentications: 'publickey,agent,keyboard-interactive,password' }
  });
  const client = manager.sshClients.get('sftp-1').client;
  assert.equal(client.config.host, 'example.com');
  assert.equal(client.config.port, 2222);
  assert.equal(client.config.password, 'KEYCHAIN_SECRET');
  assert.equal(client.config.passphrase, 'KEYCHAIN_SECRET');
  assert.equal(client.config.tryKeyboard, true);
  assert.equal(client.config.compress, true);
  assert.deepEqual(client.config.authHandler, ['publickey', 'agent', 'keyboard-interactive', 'password']);
  let keyboardAnswers;
  client.emit('keyboard-interactive', '', '', '', [{ prompt: 'Password: ', echo: false }], answers => { keyboardAnswers = answers; });
  assert.deepEqual(keyboardAnswers, ['KEYCHAIN_SECRET']);
  await manager.sftpDisconnect('sftp-1');
  assert.equal(client.ended, true);
  await assert.rejects(manager.sftpConnect({ id: 'sftp-2', session: { id: 'bad', host: 'example.com', username: '-bad' } }), /Invalid SSH username/);
  await assert.rejects(manager.sftpConnect({ id: 'sftp-3', session: { id: 'proxy', host: 'example.com', username: 'ops', proxyType: 'socks5', proxyHost: 'proxy.example.com', proxyPort: 1080 } }), /proxy is not supported/);
});

test('connects SFTP through a validated jump host using the selected identity', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'husterm-sftp-jump-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const identityFile = path.join(directory, 'id.pem');
  fs.writeFileSync(identityFile, 'test private key', { mode: 0o600 });
  const forwardedSocket = { destroy() {} };
  class JumpSshClient extends FakeSshClient {
    constructor() { super(); JumpSshClient.instances.push(this); }
    forwardOut(sourceHost, sourcePort, destinationHost, destinationPort, callback) {
      this.forward = { sourceHost, sourcePort, destinationHost, destinationPort };
      callback(null, forwardedSocket);
    }
  }
  JumpSshClient.instances = [];
  const manager = new ProcessManager(() => {}, () => '', () => 'KNOWN_FINGERPRINT', { SshClient: JumpSshClient });
  await manager.sftpConnect({
    id: 'jump-sftp',
    session: {
      id: 'jump-session', host: 'target.example.com', port: 2222, username: 'target-user',
      identityFile, jumpHost: 'jump-user@gateway.example.com:10022'
    }
  });
  const [targetClient, jumpClient] = JumpSshClient.instances;
  assert.equal(jumpClient.config.host, 'gateway.example.com');
  assert.equal(jumpClient.config.port, 10022);
  assert.equal(jumpClient.config.username, 'jump-user');
  assert.equal(jumpClient.config.privateKey.toString(), 'test private key');
  assert.deepEqual(jumpClient.forward, {
    sourceHost: '127.0.0.1', sourcePort: 0,
    destinationHost: 'target.example.com', destinationPort: 2222
  });
  assert.equal(targetClient.config.host, 'target.example.com');
  assert.equal(targetClient.config.sock, forwardedSocket);
  await manager.sftpDisconnect('jump-sftp');
  assert.equal(targetClient.ended, true);
  assert.equal(jumpClient.ended, true);
});

test('connects SFTP through two ordered jump hosts', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'husterm-sftp-multijump-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const identityFile = path.join(directory, 'id.pem');
  fs.writeFileSync(identityFile, 'test private key', { mode: 0o600 });
  class MultiJumpSshClient extends FakeSshClient {
    constructor() { super(); this.index = MultiJumpSshClient.instances.length; MultiJumpSshClient.instances.push(this); }
    forwardOut(sourceHost, sourcePort, destinationHost, destinationPort, callback) {
      this.forward = { sourceHost, sourcePort, destinationHost, destinationPort };
      this.forwardedSocket = { hop: this.index };
      callback(null, this.forwardedSocket);
    }
  }
  MultiJumpSshClient.instances = [];
  const manager = new ProcessManager(() => {}, () => '', () => 'KNOWN_FINGERPRINT', { SshClient: MultiJumpSshClient });
  await manager.sftpConnect({
    id: 'multi-jump-sftp',
    session: {
      id: 'multi-jump-session', host: 'target.example.com', port: 2222, username: 'target-user', identityFile,
      jumpHost: 'first@gateway-one.example.com:10022,second@gateway-two.example.com:22'
    }
  });
  const [targetClient, firstJump, secondJump] = MultiJumpSshClient.instances;
  assert.deepEqual(firstJump.forward, { sourceHost: '127.0.0.1', sourcePort: 0, destinationHost: 'gateway-two.example.com', destinationPort: 22 });
  assert.equal(secondJump.config.sock, firstJump.forwardedSocket);
  assert.deepEqual(secondJump.forward, { sourceHost: '127.0.0.1', sourcePort: 0, destinationHost: 'target.example.com', destinationPort: 2222 });
  assert.equal(targetClient.config.sock, secondJump.forwardedSocket);
  await manager.sftpDisconnect('multi-jump-sftp');
  assert.equal([targetClient, firstJump, secondJump].every(item => item.ended), true);
});

test('stops both SFTP clients when the jump host key requires confirmation', async () => {
  class UnknownJumpClient extends FakeSshClient {
    constructor() { super(); UnknownJumpClient.instances.push(this); }
    connect(config) {
      this.config = config;
      if (!config.hostVerifier('UNKNOWN_JUMP_FINGERPRINT')) queueMicrotask(() => this.emit('error', new Error('host key rejected')));
    }
  }
  UnknownJumpClient.instances = [];
  const manager = new ProcessManager(() => {}, () => '', () => '', { SshClient: UnknownJumpClient });
  await assert.rejects(manager.sftpConnect({
    id: 'unknown-jump',
    session: { id: 'jump-session', host: 'target.example.com', username: 'ops', jumpHost: 'jump@gateway.example.com:10022' }
  }), error => error.code === 'HOST_KEY_UNKNOWN');
  const [targetClient, jumpClient] = UnknownJumpClient.instances;
  assert.equal(manager.getPendingHostKey('unknown-jump').authority, 'gateway.example.com:10022');
  assert.equal(targetClient.ended, true);
  assert.equal(jumpClient.ended, true);
  assert.equal(manager.pendingSshClients.has('unknown-jump'), false);
  assert.equal(manager.sshClients.has('unknown-jump'), false);
  await manager.sftpDisconnect('unknown-jump');
  assert.equal(manager.getPendingHostKey('unknown-jump'), null);
});

test('askpass helper supports repeated prompts and leaves cleanup to the SSH process owner', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'husterm-askpass-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const secretPath = path.join(directory, 'secret');
  fs.writeFileSync(secretPath, 'one-time-secret\n', { mode: 0o600 });
  const options = {
    encoding: 'utf8',
    env: { ...process.env, HUSTERM_SSH_ASKPASS_FILE: secretPath }
  };
  const first = spawnSync(path.join(__dirname, '..', 'electron', 'askpass.sh'), [], options);
  const second = spawnSync(path.join(__dirname, '..', 'electron', 'askpass.sh'), [], options);
  assert.equal(first.status, 0);
  assert.equal(second.status, 0);
  assert.equal(first.stdout, 'one-time-secret\n');
  assert.equal(second.stdout, 'one-time-secret\n');
  assert.equal(fs.existsSync(secretPath), true);
});

test('removes an askpass secret when SSH spawning fails', () => {
  let secretPath;
  const manager = new ProcessManager(() => {}, () => 'KEYCHAIN_SECRET', () => '', {
    pty: { spawn: (_command, _args, options) => { secretPath = options.env.HUSTERM_SSH_ASKPASS_FILE; throw new Error('spawn failed'); } }
  });
  assert.throws(() => manager.openSsh({ id: 'terminal-spawn-fail', session: { id: 'session-spawn-fail', host: 'example.com' } }), /spawn failed/);
  assert.equal(fs.existsSync(secretPath), false);
});

test('a delayed exit from a replaced PTY cannot delete the new terminal', () => {
  class DelayedExitPty extends FakePty { kill() { this.killed = true; } }
  const terminals = [new DelayedExitPty(), new DelayedExitPty()];
  const secretPaths = [];
  const events = [];
  const manager = new ProcessManager((channel, payload) => events.push({ channel, payload }), () => 'KEYCHAIN_SECRET', () => '', {
    pty: { spawn: (_command, _args, options) => { secretPaths.push(options.env.HUSTERM_SSH_ASKPASS_FILE); return terminals.shift(); } }
  });
  const first = manager.openSsh({ id: 'same-terminal', session: { id: 'first-session', host: 'first.example.com' } });
  const oldChild = manager.terminals.get(first.id);
  manager.openSsh({ id: 'same-terminal', session: { id: 'second-session', host: 'second.example.com' } });
  const newChild = manager.terminals.get(first.id);
  oldChild.emitData('stale output');
  oldChild.emitExit(0);
  assert.equal(manager.terminals.get(first.id), newChild);
  assert.equal(events.some(event => event.channel === 'terminal:data' && event.payload.data === 'stale output'), false);
  newChild.emitData('current output');
  assert.equal(events.some(event => event.channel === 'terminal:data' && event.payload.data === 'current output'), true);
  assert.equal(fs.existsSync(secretPaths[0]), false);
  assert.equal(fs.existsSync(secretPaths[1]), true);
  manager.closeTerminal(first.id);
  assert.equal(fs.existsSync(secretPaths[1]), false);
});

test('removes askpass files left by dead HUSTerm processes', t => {
  const stalePath = path.join(os.tmpdir(), 'husterm-askpass-99999999-0123456789abcdef01234567');
  fs.writeFileSync(stalePath, 'stale\n', { mode: 0o600 });
  t.after(() => fs.rmSync(stalePath, { force: true }));
  createManager();
  assert.equal(fs.existsSync(stalePath), false);
});

test('ends the SSH client when SFTP setup fails before registration', async () => {
  class FailedSftpClient extends FakeSshClient {
    constructor() { super(); FailedSftpClient.instances.push(this); }
    sftp(callback) { callback(new Error('subsystem unavailable')); }
  }
  FailedSftpClient.instances = [];
  const manager = new ProcessManager(() => {}, () => '', () => 'KNOWN_FINGERPRINT', { SshClient: FailedSftpClient });
  await assert.rejects(manager.sftpConnect({ id: 'sftp-fail', session: { id: 'failed', host: 'example.com', username: 'ops' } }), /subsystem unavailable/);
  assert.equal(FailedSftpClient.instances[0].ended, true);
  assert.equal(manager.sshClients.has('sftp-fail'), false);
});

test('a newer concurrent SFTP connection owns the id and closes the older client', async () => {
  class DeferredSftpClient extends EventEmitter {
    constructor() { super(); DeferredSftpClient.instances.push(this); }
    connect(config) { this.config = config; }
    sftp(callback) { callback(null, { readdir() {} }); }
    end() { this.ended = true; queueMicrotask(() => this.emit('close')); }
  }
  DeferredSftpClient.instances = [];
  const manager = new ProcessManager(() => {}, () => '', () => 'KNOWN_FINGERPRINT', { SshClient: DeferredSftpClient });
  const firstPromise = manager.sftpConnect({ id: 'shared-sftp', session: { id: 'first', host: 'first.example.com', username: 'ops' } });
  const firstRejected = assert.rejects(firstPromise, /closed|superseded/);
  await new Promise(resolve => setImmediate(resolve));
  const secondPromise = manager.sftpConnect({ id: 'shared-sftp', session: { id: 'second', host: 'second.example.com', username: 'ops' } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(DeferredSftpClient.instances.length, 2);
  assert.equal(DeferredSftpClient.instances[1].config.hostVerifier('NEW_FINGERPRINT'), false);
  assert.equal(manager.getPendingHostKey('shared-sftp').fingerprint, 'NEW_FINGERPRINT');
  assert.equal(DeferredSftpClient.instances[0].config.hostVerifier('STALE_FINGERPRINT'), false);
  assert.equal(manager.getPendingHostKey('shared-sftp').fingerprint, 'NEW_FINGERPRINT');
  DeferredSftpClient.instances[1].emit('ready');
  await secondPromise;
  await firstRejected;
  assert.equal(DeferredSftpClient.instances[0].ended, true);
  assert.equal(manager.sshClients.get('shared-sftp').client, DeferredSftpClient.instances[1]);
  await manager.sftpDisconnect('shared-sftp');
});

test('does not register an SFTP client that closes at ready and removes active clients on close', async () => {
  class ClosingSftpClient extends EventEmitter {
    constructor() { super(); ClosingSftpClient.instances.push(this); }
    connect() {
      queueMicrotask(() => {
        this.emit('ready');
        if (ClosingSftpClient.closeAtReady) this.emit('close');
      });
    }
    sftp(callback) { callback(null, { readdir() {} }); }
    end() { this.ended = true; }
  }
  ClosingSftpClient.instances = [];
  ClosingSftpClient.closeAtReady = true;
  const events = [];
  const manager = new ProcessManager((channel, payload) => events.push({ channel, payload }), () => '', () => '', { SshClient: ClosingSftpClient });
  await assert.rejects(manager.sftpConnect({ id: 'close-at-ready', session: { id: 'first', host: 'example.com', username: 'ops' } }), /closed before ready/);
  assert.equal(manager.sshClients.has('close-at-ready'), false);

  ClosingSftpClient.closeAtReady = false;
  await manager.sftpConnect({ id: 'active-close', session: { id: 'second', host: 'example.com', username: 'ops' } });
  const active = ClosingSftpClient.instances[1];
  active.emit('close');
  assert.equal(manager.sshClients.has('active-close'), false);
  assert.equal(events.some(event => event.channel === 'sftp:state' && event.payload.connected === false), true);
});

test('removes an active SFTP entry when its subsystem closes', async () => {
  class SubsystemClient extends EventEmitter {
    constructor() { super(); this.subsystem = new EventEmitter(); }
    connect() { queueMicrotask(() => this.emit('ready')); }
    sftp(callback) { callback(null, this.subsystem); }
    end() { this.ended = true; }
  }
  const events = [];
  const manager = new ProcessManager((channel, payload) => events.push({ channel, payload }), () => '', () => '', { SshClient: SubsystemClient });
  await manager.sftpConnect({ id: 'subsystem-close', session: { id: 'subsystem', host: 'example.com', username: 'ops' } });
  const client = manager.sshClients.get('subsystem-close').client;
  client.subsystem.emit('close');
  assert.equal(manager.sshClients.has('subsystem-close'), false);
  assert.equal(client.ended, true);
  assert.equal(events.some(event => event.channel === 'sftp:state' && event.payload.id === 'subsystem-close' && event.payload.connected === false), true);
});

test('rejects non-regular and oversized SFTP identity files', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'husterm-key-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const oversized = path.join(directory, 'oversized.key');
  const fifo = path.join(directory, 'identity.fifo');
  fs.writeFileSync(oversized, Buffer.alloc(1024 * 1024 + 1));
  assert.equal(spawnSync('mkfifo', [fifo]).status, 0);
  const manager = createManager();
  assert.throws(() => manager.readPrivateKey(directory), /regular file/);
  assert.throws(() => manager.readPrivateKey(fifo), /regular file/);
  assert.throws(() => manager.readPrivateKey(oversized), /exceeds 1 MiB/);
});

test('blocks review-gated SSH sessions at every backend execution path', async () => {
  const manager = createManager();
  const session = { id: 'review-ssh', type: 'ssh', host: 'example.com', username: 'ops', requiresReview: true };
  assert.throws(() => manager.sshArgs(session), /requires review/);
  await assert.rejects(manager.sftpConnect({ id: 'review-sftp', session }), /requires review/);
  await assert.rejects(manager.startTunnel({ id: 'review-tunnel', type: 'dynamic', bindAddress: '127.0.0.1', localPort: 1080 }, session), /requires review/);
  await assert.rejects(manager.startTunnel({ id: 'review-tunnel', type: 'dynamic', bindAddress: '127.0.0.1', localPort: 1080, requiresReview: true }, { ...session, requiresReview: false }), /tunnel requires review/i);
  await assert.rejects(manager.executeSshBatch({ sessions: [session], command: 'uptime' }), /requires? review/i);
});

test('performs SFTP file, directory, transfer, permission, and editor operations', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'husterm-sftp-ops-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const events = [];
  const remoteFiles = new Map([
    ['/root/a.txt', Buffer.from('alpha')],
    ['/root/sub/b.txt', Buffer.from('bravo')],
    ['/edit.txt', Buffer.from('editable')]
  ]);
  const calls = [];
  const listing = {
    '/root': [
      { filename: '.', longname: 'drwxr-xr-x', attrs: { size: 0, mtime: 1, mode: 0o755 } },
      { filename: 'sub', longname: 'drwxr-xr-x', attrs: { size: 0, mtime: 2, mode: 0o755 } },
      { filename: 'a.txt', longname: '-rw-r--r--', attrs: { size: 5, mtime: 3, mode: 0o644 } }
    ],
    '/root/sub': [{ filename: 'b.txt', longname: '-rw-r--r--', attrs: { size: 5, mtime: 4, mode: 0o644 } }],
    '/delete': [
      { filename: 'child.txt', longname: '-rw-r--r--', attrs: { size: 1, mtime: 1, mode: 0o644 } },
      { filename: 'nested', longname: 'drwxr-xr-x', attrs: { size: 0, mtime: 1, mode: 0o755 } }
    ],
    '/delete/nested': [{ filename: 'deep.txt', longname: '-rw-r--r--', attrs: { size: 1, mtime: 1, mode: 0o644 } }]
  };
  const sftp = {
    readdir(remotePath, callback) { queueMicrotask(() => callback(null, listing[remotePath] || [])); },
    fastGet(remotePath, localPath, options, callback) {
      const content = remoteFiles.get(remotePath);
      if (!content) return queueMicrotask(() => callback(new Error('missing remote file')));
      fs.mkdirSync(path.dirname(localPath), { recursive: true });
      fs.writeFileSync(localPath, content);
      options.step(content.length, content.length, content.length);
      queueMicrotask(() => callback(null));
    },
    fastPut(localPath, remotePath, options, callback) {
      const content = fs.readFileSync(localPath);
      remoteFiles.set(remotePath, content);
      options.step(content.length, content.length, content.length);
      queueMicrotask(() => callback(null));
    },
    mkdir(remotePath, callback) { calls.push(['mkdir', remotePath]); queueMicrotask(() => callback(remotePath === '/exists' ? Object.assign(new Error('exists'), { code: 4 }) : null)); },
    rename(oldPath, newPath, callback) { calls.push(['rename', oldPath, newPath]); queueMicrotask(() => callback(null)); },
    chmod(remotePath, mode, callback) { calls.push(['chmod', remotePath, mode]); queueMicrotask(() => callback(null)); },
    unlink(remotePath, callback) { calls.push(['unlink', remotePath]); queueMicrotask(() => callback(null)); },
    rmdir(remotePath, callback) { calls.push(['rmdir', remotePath]); queueMicrotask(() => callback(null)); },
    createReadStream(remotePath) {
      const stream = new PassThrough();
      queueMicrotask(() => stream.end(remotePath === '/large.txt' ? Buffer.alloc(5 * 1024 * 1024 + 1, 0x61) : remoteFiles.get(remotePath)));
      return stream;
    },
    createWriteStream(remotePath) {
      const chunks = [];
      return new Writable({
        write(chunk, _encoding, callback) { chunks.push(Buffer.from(chunk)); callback(); },
        final(callback) { remoteFiles.set(remotePath, Buffer.concat(chunks)); callback(); }
      });
    }
  };
  const client = { end() { this.ended = true; } };
  const manager = new ProcessManager((channel, payload) => events.push({ channel, payload }), () => '', () => '');
  manager.sshClients.set('sftp-ops', { client, sftp });

  const listed = await manager.sftpList('sftp-ops', '/root');
  assert.equal(listed.find(item => item.name === 'sub').directory, true);
  assert.equal(listed.find(item => item.name === 'a.txt').permissions, '-rw-r--r--');

  const downloaded = path.join(directory, 'downloaded.txt');
  await manager.sftpDownload('sftp-ops', '/root/a.txt', downloaded);
  assert.equal(fs.readFileSync(downloaded, 'utf8'), 'alpha');
  const upload = path.join(directory, 'upload.txt');
  fs.writeFileSync(upload, 'uploaded');
  await manager.sftpUpload('sftp-ops', upload, '/uploaded.txt');
  assert.equal(remoteFiles.get('/uploaded.txt').toString(), 'uploaded');

  const treeTarget = path.join(directory, 'tree');
  await manager.sftpDownloadTree('sftp-ops', '/root', treeTarget);
  assert.equal(fs.readFileSync(path.join(treeTarget, 'sub', 'b.txt'), 'utf8'), 'bravo');
  const uploadTree = path.join(directory, 'upload-tree');
  fs.mkdirSync(path.join(uploadTree, 'nested'), { recursive: true });
  fs.writeFileSync(path.join(uploadTree, 'nested', 'leaf.txt'), 'leaf');
  await manager.sftpUploadTree('sftp-ops', uploadTree, '/new-tree');
  assert.equal(remoteFiles.get('/new-tree/nested/leaf.txt').toString(), 'leaf');

  await manager.sftpMkdir('sftp-ops', '/exists', true);
  await manager.sftpRename('sftp-ops', '/old', '/new');
  await manager.sftpChmod('sftp-ops', '/new', '0750');
  await assert.rejects(manager.sftpChmod('sftp-ops', '/new', 'invalid'), /Invalid permissions/);
  await manager.sftpDelete('sftp-ops', '/delete', true);
  assert.deepEqual(calls.filter(call => call[0] === 'unlink').map(call => call[1]), ['/delete/child.txt', '/delete/nested/deep.txt']);
  assert.deepEqual(calls.filter(call => call[0] === 'rmdir').map(call => call[1]), ['/delete/nested', '/delete']);

  assert.equal(await manager.sftpRead('sftp-ops', '/edit.txt'), 'editable');
  await assert.rejects(manager.sftpRead('sftp-ops', '/large.txt'), /exceeds 5 MB/);
  await manager.sftpWrite('sftp-ops', '/saved.txt', 'saved content');
  assert.equal(remoteFiles.get('/saved.txt').toString(), 'saved content');
  await assert.rejects(manager.sftpWrite('sftp-ops', '/too-large.txt', 'x'.repeat(5 * 1024 * 1024 + 1)), /exceeds 5 MB/);
  assert.equal(events.filter(event => event.channel === 'sftp:progress').length >= 4, true);
  await manager.sftpDisconnect('sftp-ops');
  assert.equal(client.ended, true);
  await assert.rejects(manager.sftpList('sftp-ops', '/'), /not connected/);
});

test('rejects unsafe SFTP names and symbolic links during recursive transfers', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'husterm-sftp-boundaries-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const manager = createManager();
  manager.sshClients.set('sftp-boundaries', { client: { end() {} }, sftp: {
    readdir(_remotePath, callback) { callback(null, [{ filename: '../escape', longname: '-rw-------', attrs: { size: 1, mtime: 1, mode: 0o600 } }]); }
  } });
  await assert.rejects(manager.sftpList('sftp-boundaries', '/root'), /invalid filename/);
  const target = path.join(directory, 'target.txt');
  fs.writeFileSync(target, 'target');
  const link = path.join(directory, 'link.txt');
  fs.symlinkSync(target, link);
  await assert.rejects(manager.sftpUploadTree('sftp-boundaries', link, '/link.txt'), /Symbolic links/);
});

test('aborts SFTP tree and editor operations when the connection epoch changes', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'husterm-sftp-epoch-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const manager = createManager();
  let bDownloads = 0;
  const entryB = { epoch: 'epoch-b', client: { end() {} }, sftp: {
    fastGet(_remote, _local, _options, callback) { bDownloads += 1; callback(null); },
    createWriteStream() { throw new Error('stale editor write reached connection B'); }
  } };
  let readStream;
  const entryA = { epoch: 'epoch-a', client: { end() {} }, sftp: {
    readdir(_remotePath, callback) {
      manager.sshClients.set('epoch-sftp', entryB);
      callback(null, [{ filename: 'file.txt', longname: '-rw-------', attrs: { size: 6, mtime: 1, mode: 0o600 } }]);
    },
    createReadStream() { readStream = new PassThrough(); return readStream; }
  } };
  manager.sshClients.set('epoch-sftp', entryA);
  await assert.rejects(manager.sftpDownloadTree('epoch-sftp', '/root', path.join(directory, 'tree'), 'epoch-a'), /connection changed/);
  assert.equal(bDownloads, 0);

  manager.sshClients.set('epoch-sftp', entryA);
  const reading = manager.sftpRead('epoch-sftp', '/edit.txt', 'epoch-a');
  readStream.write('FROM-A');
  manager.sshClients.set('epoch-sftp', entryB);
  readStream.end();
  await assert.rejects(reading, /connection changed/);
  await assert.rejects(manager.sftpWrite('epoch-sftp', '/edit.txt', 'new content', 'epoch-a'), /connection changed/);
});

test('keeps the original local file and removes partial data when SFTP download fails or reconnects', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'husterm-sftp-download-atomic-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const target = path.join(directory, 'target.txt');
  fs.writeFileSync(target, 'ORIGINAL');
  const events = [];
  const manager = new ProcessManager((channel, payload) => events.push({ channel, payload }), () => '', () => '');
  const entryB = { epoch: 'download-b', client: { end() {} }, sftp: {} };
  const entryA = { epoch: 'download-a', client: { end() {} }, sftp: {
    fastGet(_remotePath, temporary, options, callback) {
      fs.writeFileSync(temporary, 'PARTIAL-A', { mode: options.mode });
      assert.equal(fs.statSync(temporary).mode & 0o777, 0o600);
      manager.sshClients.set('download-sftp', entryB);
      options.step(9, 9, 100);
      callback(null);
    }
  } };
  manager.sshClients.set('download-sftp', entryA);
  await assert.rejects(manager.sftpDownload('download-sftp', '/remote.txt', target, 'download-a'), /connection changed/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'ORIGINAL');
  assert.equal(fs.readdirSync(directory).some(name => name.includes('.husterm-')), false);
  assert.equal(events.some(event => event.channel === 'sftp:progress'), false);
});

test('rejects SSH destination option injection before spawning', () => {
  const manager = createManager();
  assert.throws(() => manager.sshArgs({ host: '-oProxyCommand=/usr/bin/false', command: 'localhost' }), /Invalid SSH host/);
  assert.deepEqual(manager.sshArgs({ host: 'example.com', username: 'ops', port: 22 }), ['-tt', 'ops@example.com']);
  assert.deepEqual(manager.sshArgs({ host: 'example.com', x11: true, command: 'exec virt-manager --debug' }), ['-tt', '-Y', 'example.com', 'exec virt-manager --debug']);
  assert.deepEqual(manager.sshArgs({
    host: 'target.example.com', username: 'ops', port: 22,
    identityFile: "/Users/test/Key's/id.pem", jumpHost: 'jump@gateway.example.com:10022'
  }), [
    '-tt', '-i', "/Users/test/Key's/id.pem", '-o',
    "ProxyCommand=/usr/bin/ssh -i '/Users/test/Key'\\''s/id.pem' -W '%h:%p' -p 10022 'jump@gateway.example.com'",
    'ops@target.example.com'
  ]);
  const multiJumpArgs = manager.sshArgs({
    host: 'target.example.com', username: 'ops', identityFile: '/Users/test/id.pem',
    jumpHost: 'first@gateway-one.example.com:10022,second@gateway-two.example.com:22'
  });
  const multiJumpProxy = multiJumpArgs.find(value => value.startsWith('ProxyCommand='));
  assert.match(multiJumpProxy, /first@gateway-one\.example\.com/);
  assert.match(multiJumpProxy, /second@gateway-two\.example\.com/);
  assert.match(multiJumpProxy, /gateway-two\.example\.com:22/);
  assert.equal(multiJumpArgs.includes('-J'), false);
  const ipv6JumpProxy = manager.sshArgs({ host: 'target.example.com', username: 'ops', identityFile: '/Users/test/id.pem', jumpHost: 'ops@[::1]:2222' }).find(value => value.startsWith('ProxyCommand='));
  assert.match(ipv6JumpProxy, /'ops@::1'/);
  assert.doesNotMatch(ipv6JumpProxy, /'ops@\[::1\]'/);
  assert.equal(spawnSync('/usr/bin/ssh', ['-G', '-F', '/dev/null', 'ops@::1'], { stdio: 'ignore' }).status, 0);
  assert.throws(() => manager.sshArgs({
    host: 'target.example.com', jumpHost: 'jump@gateway.example.com:22',
    proxyType: 'socks5', proxyHost: 'proxy.example.com', proxyPort: 1080
  }), /cannot be combined/);
});

test('writes terminal logs and closes them when the terminal exits', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'husterm-log-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, 'session.log');
  const events = [];
  const manager = createManager(events);
  const terminal = new FakePty();
  manager.bindPty('terminal-2', terminal);
  manager.startTerminalLogging('terminal-2', filePath);
  const stream = manager.terminalLogs.get('terminal-2');
  const finished = once(stream, 'finish');
  terminal.emitData('first line\r\n');
  terminal.emitExit(0);
  await finished;
  assert.equal(fs.readFileSync(filePath, 'utf8'), 'first line\r\n');
  assert.equal(manager.terminalLogs.has('terminal-2'), false);
  assert.equal(events.some(event => event.channel === 'terminal:log-state' && event.payload.active === true), true);
  assert.equal(events.some(event => event.channel === 'terminal:log-state' && event.payload.active === false), true);
});

test('reports an SSH tunnel ready only after OpenSSH confirms the session', async () => {
  const events = [];
  const terminal = new FakePty();
  let controlSocketReady = false;
  const manager = new ProcessManager(
    (channel, payload) => events.push({ channel, payload }),
    () => 'KEYCHAIN_SECRET',
    () => '',
    { pty: { spawn: () => terminal }, checkTunnelReady: async () => controlSocketReady }
  );
  const result = await manager.startTunnel(
    { id: 'tunnel-1', type: 'local', bindAddress: '127.0.0.1', localPort: 18080, remoteHost: '127.0.0.1', remotePort: 80 },
    { id: 'session-1', type: 'ssh', host: 'example.com', username: 'ops' }
  );
  assert.deepEqual({ running: result.running, connecting: result.connecting }, { running: false, connecting: true });
  terminal.emitData('Password: ');
  assert.deepEqual(terminal.writes, []);
  assert.equal(events.some(event => event.channel === 'tunnel:state' && event.payload.running === true), false);
  terminal.emitData('debug1: Entering interactive session.\r\n');
  terminal.emitData('HUSTERM_LINUX_DESKTOP_READY:Ab12Cd34\r\n');
  const credentialLog = events.find(event => event.channel === 'tunnel:log' && event.payload.data.includes('HUSTERM_LINUX_DESKTOP_READY'));
  assert.match(credentialLog.payload.data, /\[REDACTED\]/);
  assert.equal(credentialLog.payload.data.includes('Ab12Cd34'), false);
  assert.match(manager.tunnels.get('tunnel-1').hustermLog, /Ab12Cd34/);
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(events.some(event => event.channel === 'tunnel:state' && event.payload.running === true), false);
  controlSocketReady = true;
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(events.some(event => event.channel === 'tunnel:state' && event.payload.running === true), true);
  manager.stopTunnel('tunnel-1');
});

test('builds local, remote, and dynamic tunnels and ignores stale tunnel events', async () => {
  class DelayedTunnelPty extends FakePty { kill() { this.killed = true; } }
  const events = [];
  const children = [];
  const spawns = [];
  const manager = new ProcessManager(
    (channel, payload) => events.push({ channel, payload }),
    () => 'KEYCHAIN_SECRET',
    () => '',
    { pty: { spawn: (command, args, options) => { const child = new DelayedTunnelPty(); children.push(child); spawns.push({ command, args, options }); return child; } }, checkTunnelReady: async () => false }
  );
  const session = {
    id: 'tunnel-session', host: 'example.com', username: 'ops', port: 2222,
    identityFile: '/tmp/tunnel key.pem', jumpHost: 'jump@gateway.example.com:10022'
  };
  await manager.startTunnel({ id: 'local-tunnel', type: 'local', bindAddress: '127.0.0.1', localPort: 18080, remoteHost: 'db.example.com', remotePort: 5432 }, session);
  assert.equal(spawns[0].command, '/usr/bin/ssh');
  assert.equal(spawns[0].args.includes('127.0.0.1:18080:db.example.com:5432'), true);
  const proxyCommand = spawns[0].args[spawns[0].args.findIndex(value => value.startsWith('ProxyCommand='))];
  assert.match(proxyCommand, /-i '\/tmp\/tunnel key\.pem'/);
  assert.match(proxyCommand, /jump@gateway\.example\.com/);
  assert.equal(spawns[0].args.includes('-J'), false);
  manager.stopTunnel('local-tunnel');

  await manager.startTunnel({ id: 'remote-tunnel', type: 'remote', bindAddress: '127.0.0.1', localHost: '127.0.0.1', localPort: 3000, remotePort: 19090 }, session);
  assert.equal(spawns[1].args.includes('127.0.0.1:19090:127.0.0.1:3000'), true);
  manager.stopTunnel('remote-tunnel');

  await manager.startTunnel({ id: 'same-tunnel', type: 'dynamic', bindAddress: '127.0.0.1', localPort: 1080 }, session);
  const oldChild = manager.tunnels.get('same-tunnel');
  manager.stopTunnel('same-tunnel');
  await manager.startTunnel({ id: 'same-tunnel', type: 'dynamic', bindAddress: '127.0.0.1', localPort: 1081 }, session);
  const newChild = manager.tunnels.get('same-tunnel');
  assert.equal(spawns[3].args.includes('127.0.0.1:1081'), true);
  events.length = 0;
  oldChild.emitData('stale tunnel output');
  oldChild.emitExit(1);
  assert.equal(manager.tunnels.get('same-tunnel'), newChild);
  assert.equal(events.some(event => event.channel === 'tunnel:log' || event.channel === 'tunnel:state'), false);
  manager.stopTunnel('same-tunnel');
  assert.equal(fs.existsSync(spawns[3].options.env.HUSTERM_SSH_ASKPASS_FILE), false);
});

test('prepares direct and jump-routed remote desktop endpoints', async () => {
  const direct = createManager();
  assert.deepEqual(await direct.prepareDesktop({
    id: 'desktop-direct',
    session: { id: 'vnc-direct', type: 'vnc', host: 'desktop.example.com', port: 5901 }
  }), {
    host: 'desktop.example.com', port: 5901, tunnelId: '', url: 'vnc://desktop.example.com:5901'
  });

  const spawns = [];
  const secretSessionIds = [];
  const manager = new ProcessManager(
    () => {},
    id => { secretSessionIds.push(id); return 'KEYCHAIN_SECRET'; },
    () => '',
    {
      pty: { spawn: (command, args, options) => { const child = new FakePty(); spawns.push({ command, args, options }); return child; } },
      checkTunnelReady: async () => true
    }
  );
  const session = {
    id: 'vnc-jumped', type: 'vnc', host: '198.51.100.81', port: 5900,
    username: 'root', identityFile: '/tmp/test-key.pem', jumpHost: 'root@gateway.example.com:10072'
  };
  const prepared = await manager.prepareDesktop({ id: 'desktop-jumped', session });
  assert.equal(prepared.host, '127.0.0.1');
  assert.equal(prepared.url, `vnc://127.0.0.1:${prepared.port}`);
  assert.equal(spawns[0].args.some(value => /^127\.0\.0\.1:\d+:198\.51\.100\.81:5900$/.test(value)), true);
  const sshPortIndex = spawns[0].args.indexOf('-p');
  assert.notEqual(sshPortIndex, -1);
  assert.equal(spawns[0].args[sshPortIndex + 1], '10072');
  assert.equal(spawns[0].args.at(-1), 'root@gateway.example.com');
  assert.equal(spawns[0].args.includes('5900'), false);
  assert.equal(spawns[0].args.some(value => value.startsWith('ProxyCommand=')), false);
  assert.deepEqual(secretSessionIds, ['vnc-jumped']);
  const reused = await manager.prepareDesktop({ id: 'desktop-jumped-again', session });
  assert.deepEqual(reused, prepared);
  const rdp = await manager.prepareDesktop({ id: 'desktop-jumped-rdp', session: { ...session, type: 'rdp', port: 3389 } });
  assert.notEqual(rdp.tunnelId, prepared.tunnelId);
  assert.equal(spawns[1].args.some(value => /^127\.0\.0\.1:\d+:198\.51\.100\.81:3389$/.test(value)), true);
  const multiHopSession = {
    ...session,
    id: 'vnc-multi-jumped',
    jumpHost: 'first@edge.example.com:10022,second@gateway.example.com:10072'
  };
  const multiHop = await manager.prepareDesktop({ id: 'desktop-multi-jumped', session: multiHopSession });
  assert.equal(spawns[2].args.at(-1), 'second@gateway.example.com');
  assert.equal(spawns[2].args[spawns[2].args.indexOf('-p') + 1], '10072');
  assert.match(spawns[2].args.find(value => value.startsWith('ProxyCommand=')), /first@edge\.example\.com/);
  assert.equal(spawns[2].args.some(value => /^127\.0\.0\.1:\d+:198\.51\.100\.81:5900$/.test(value)), true);
  assert.equal(secretSessionIds.at(-1), 'vnc-multi-jumped');
  manager.stopTunnel(multiHop.tunnelId);

  const importedSshDesktop = await manager.prepareDesktop({
    id: 'desktop-imported-ssh',
    session: {
      ...session,
      id: 'linux-host-imported',
      sshPort: 22,
      desktopViaSshSession: true
    }
  });
  assert.equal(spawns[3].args.at(-1), 'root@198.51.100.81');
  assert.match(spawns[3].args.find(value => value.startsWith('ProxyCommand=')), /root@gateway\.example\.com/);
  assert.equal(spawns[3].args.some(value => /^127\.0\.0\.1:\d+:127\.0\.0\.1:5900$/.test(value)), true);
  assert.equal(spawns[3].args.includes('5900'), false);
  assert.equal(secretSessionIds.at(-1), 'linux-host-imported');
  manager.stopTunnel(importedSshDesktop.tunnelId);

  const directSshDesktop = await manager.prepareDesktop({
    id: 'desktop-direct-ssh',
    session: {
      ...session,
      id: 'direct-ssh',
      host: 'direct.example.com',
      jumpHost: '',
      sshPort: 2201,
      desktopViaSshSession: true
    }
  });
  assert.equal(spawns[4].args.at(-1), 'root@direct.example.com');
  assert.equal(spawns[4].args[spawns[4].args.indexOf('-p') + 1], '2201');
  assert.equal(spawns[4].args.some(value => /^127\.0\.0\.1:\d+:127\.0\.0\.1:5900$/.test(value)), true);
  assert.equal(secretSessionIds.at(-1), 'direct-ssh');
  manager.stopTunnel(directSshDesktop.tunnelId);
  manager.stopTunnel(rdp.tunnelId);
  manager.stopTunnel(prepared.tunnelId);
});

test('coalesces concurrent desktop preparation for the same execution key', async () => {
  const spawns = [];
  const manager = new ProcessManager(
    () => {},
    () => '',
    () => '',
    {
      pty: { spawn: (command, args, options) => { const child = new FakePty(); spawns.push({ command, args, options, child }); return child; } },
      checkTunnelReady: async () => true,
      closeControlMaster: () => {}
    }
  );
  const session = {
    id: 'desktop-concurrent', type: 'vnc', host: '198.51.100.81', port: 5900,
    username: 'root', jumpHost: 'root@gateway.example.com:10072', desktopKey: 'desktop-concurrent-key'
  };
  const [first, second] = await Promise.all([
    manager.prepareDesktop({ id: 'desktop-concurrent-first', session }),
    manager.prepareDesktop({ id: 'desktop-concurrent-second', session })
  ]);
  assert.deepEqual(second, first);
  assert.equal(spawns.length, 1);
  assert.deepEqual(manager.getReusableDesktopEndpoint('desktop-concurrent-key'), first);
  manager.stopTunnel(first.tunnelId);
  assert.equal(manager.getReusableDesktopEndpoint('desktop-concurrent-key'), null);
});

test('ties an ephemeral Linux desktop command to its SSH tunnel and verifies the forwarded port', async () => {
  const spawns = [];
  const manager = new ProcessManager(
    () => {},
    () => '',
    () => '',
    {
      pty: { spawn: (command, args, options) => { const child = new FakePty(); spawns.push({ command, args, options, child }); return child; } },
      checkTunnelReady: async () => true,
      checkTcpPort: async (host, port) => host === '127.0.0.1' && Number.isInteger(port),
      closeControlMaster: () => {}
    }
  );
  const prepared = await manager.prepareDesktop({
    id: 'linux-full-test',
    session: {
      id: 'linux-host', type: 'vnc', host: '198.51.100.81', port: 28431, sshPort: 22,
      username: 'root', jumpHost: 'root@gateway.example.com:10072', identityFile: '/tmp/key.pem',
      desktopViaSshSession: true, desktopKey: 'linux-full:linux-host', desktopMode: 'virtual', desktopRemoteCommand: 'exec Xvnc --safe-test-command', desktopCleanupCommand: 'cleanup-safe-test-command'
    }
  });
  assert.equal(prepared.host, '127.0.0.1');
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].args[0], '-T');
  assert.equal(spawns[0].args.includes('-N'), false);
  assert.equal(spawns[0].args.at(-1), 'exec Xvnc --safe-test-command');
  assert.equal(spawns[0].args.some(value => /127\.0\.0\.1:\d+:127\.0\.0\.1:28431/.test(value)), true);
  assert.equal(prepared.desktopMode, 'virtual');
  assert.equal(manager.getReusableDesktopEndpoint('linux-full:linux-host').desktopMode, 'virtual');
  manager.stopTunnel(prepared.tunnelId);
  assert.equal(manager.tunnels.has(prepared.tunnelId), false);
});

test('starts an HTTP server only after it is reachable and then stops it', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'husterm-http-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.writeFileSync(path.join(directory, 'health.txt'), 'husterm-http-ok');
  const port = await getFreePort();
  const events = [];
  const manager = createManager(events);
  try {
    const result = await manager.startServer({ id: 'server-http', kind: 'http', port, root: directory });
    assert.equal(result.running, true);
    const response = await httpGet(`http://127.0.0.1:${port}/health.txt`);
    assert.deepEqual(response, { statusCode: 200, body: 'husterm-http-ok' });
    assert.equal(events.some(event => event.channel === 'server:state' && event.payload.running === true), true);
  } finally {
    manager.stopServer('server-http');
  }
});

test('polls until a slow HTTP child is reachable', async () => {
  class FakeServerProcess extends EventEmitter {
    constructor() { super(); this.pid = 17; this.stdout = new EventEmitter(); this.stderr = new EventEmitter(); }
    kill() { this.killed = true; }
  }
  const child = new FakeServerProcess();
  const manager = new ProcessManager(() => {}, () => '', () => '', { spawn: () => child });
  let attempts = 0;
  manager.probe = async () => ({ open: ++attempts === 3 });
  const result = await manager.startServer({ id: 'slow-http', kind: 'http', port: 18080, root: os.tmpdir() });
  assert.deepEqual(result, { id: 'slow-http', running: true, pid: 17 });
  assert.equal(attempts, 3);
  assert.equal(child.killed, undefined);
  manager.stopServer('slow-http');
});

test('a stopped HTTP startup cannot delete a replacement server with the same id', async () => {
  class FakeServerProcess extends EventEmitter {
    constructor(pid) { super(); this.pid = pid; this.stdout = new EventEmitter(); this.stderr = new EventEmitter(); }
    kill() { this.killed = true; }
  }
  const children = [];
  const manager = new ProcessManager(() => {}, () => '', () => '', {
    spawn: () => { const child = new FakeServerProcess(children.length + 1); children.push(child); return child; }
  });
  const probeResolvers = [];
  manager.probe = () => new Promise(resolve => probeResolvers.push(resolve));
  const options = { id: 'same-http', kind: 'http', port: 18081, root: os.tmpdir() };
  const first = manager.startServer(options);
  const firstRejected = assert.rejects(first, /cancelled/);
  assert.deepEqual(await manager.startServer(options), { id: 'same-http', running: false, connecting: true, pid: 1 });
  await assert.rejects(manager.startServer({ ...options, port: 18083 }), /different configuration/);
  manager.stopServer(options.id);
  const second = manager.startServer({ ...options, port: 18082 });
  children[0].emit('exit', 1);
  probeResolvers[0]({ open: false });
  probeResolvers[1]({ open: true });
  await firstRejected;
  const result = await second;
  assert.equal(result.pid, 2);
  assert.equal(manager.servers.get(options.id), children[1]);
  manager.stopServer(options.id);
});

test('serves TFTP downloads and uploads over real UDP transfers', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'husterm-tftp-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const download = Buffer.alloc(2 * 1024 * 1024 + 17, 0x5a);
  const upload = Buffer.from('husterm-tftp-upload-ok'.repeat(40));
  fs.writeFileSync(path.join(directory, 'download.bin'), download);
  const events = [];
  const manager = createManager(events);
  const port = await getFreeUdpPort();
  try {
    const started = await manager.startServer({ id: 'server-tftp', kind: 'tftp', port, root: directory });
    assert.equal(started.running, true);
    assert.deepEqual(await tftpRead(port, 'download.bin'), download);
    await tftpWrite(port, 'upload.bin', upload);
    assert.deepEqual(fs.readFileSync(path.join(directory, 'upload.bin')), upload);
    await assert.rejects(tftpWrite(port, 'upload.bin', Buffer.from('replacement')), /already exists/);
    assert.deepEqual(fs.readFileSync(path.join(directory, 'upload.bin')), upload);
    await assert.rejects(tftpRead(port, '../outside.txt'), /escapes/);
  } finally {
    manager.stopServer('server-tftp');
  }
});

test('bounds concurrent TFTP transfers and rejects excess requests', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'husterm-tftp-limit-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.writeFileSync(path.join(directory, 'small.bin'), 'x');
  const server = new TftpServer({ root: directory, port: 0, timeout: 10000, maxTransfers: 4 });
  const address = await server.start();
  const client = dgram.createSocket('udp4');
  t.after(() => { try { client.close(); } catch {} server.stop(); });
  let rejected = 0;
  client.on('message', packet => { if (packet.readUInt16BE(0) === 5) rejected += 1; });
  await Promise.all(Array.from({ length: 10 }, () => new Promise((resolve, reject) => {
    client.send(tftpRequest(1, 'small.bin'), address.port, '127.0.0.1', error => error ? reject(error) : resolve());
  })));
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(server.pendingTransfers.size, 0);
  assert.equal(server.transfers.size, 4);
  assert.equal(rejected, 6);
  server.stop();
  assert.equal(server.transfers.size, 0);
  assert.equal(server.pendingTransfers.size, 0);
});

test('does not admit delayed TFTP reads from before a stop and restart', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'husterm-tftp-generation-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.writeFileSync(path.join(directory, 'small.bin'), 'x');
  const delayedOpenCallbacks = [];
  const fileSystem = {
    open(filePath, flags, callback) {
      fs.open(filePath, flags, (error, fd) => delayedOpenCallbacks.push(() => callback(error, fd)));
    },
    close: fs.close.bind(fs),
    read: fs.read.bind(fs)
  };
  const waitFor = async predicate => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (predicate()) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('Timed out waiting for delayed TFTP open callbacks');
  };
  const server = new TftpServer({ root: directory, port: 0, timeout: 10000, maxTransfers: 4, fileSystem });
  const client = dgram.createSocket('udp4');
  t.after(() => { try { client.close(); } catch {} server.stop(); });

  let address = await server.start();
  for (let index = 0; index < 4; index += 1) client.send(tftpRequest(1, 'small.bin'), address.port, '127.0.0.1');
  await waitFor(() => delayedOpenCallbacks.length === 4);
  server.stop();
  address = await server.start();
  for (let index = 0; index < 4; index += 1) client.send(tftpRequest(1, 'small.bin'), address.port, '127.0.0.1');
  await waitFor(() => delayedOpenCallbacks.length === 8);
  delayedOpenCallbacks.splice(0).forEach(callback => callback());
  await waitFor(() => server.transfers.size === 4);
  assert.equal(server.transfers.size, server.maxTransfers);
  assert.equal(server.pendingTransfers.size, 0);
});

test('stopping TFTP during a delayed read does not send on a closed socket', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'husterm-tftp-read-stop-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.writeFileSync(path.join(directory, 'delayed.bin'), 'content');
  let releaseRead;
  const readStarted = new Promise(resolve => { releaseRead = resolve; });
  let finishRead;
  const allowRead = new Promise(resolve => { finishRead = resolve; });
  const fileSystem = {
    open: fs.open.bind(fs), close: fs.close.bind(fs),
    read: (_fd, buffer, _offset, _length, _position, callback) => {
      releaseRead();
      allowRead.then(() => callback(null, 7, buffer));
    }
  };
  const server = new TftpServer({ root: directory, port: 0, fileSystem });
  const address = await server.start();
  const client = dgram.createSocket('udp4');
  t.after(() => { try { client.close(); } catch {} server.stop(); });
  client.send(tftpRequest(1, 'delayed.bin'), address.port, '127.0.0.1');
  await readStarted;
  server.stop();
  finishRead();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(server.transfers.size, 0);
});

test('stopping TFTP while it is binding cancels startup', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'husterm-tftp-start-stop-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const manager = createManager();
  const port = await getFreeUdpPort();
  const starting = manager.startServer({ id: 'server-tftp-cancel', kind: 'tftp', port, root: directory });
  manager.stopServer('server-tftp-cancel');
  await assert.rejects(starting, /cancelled/);
  assert.equal(manager.servers.has('server-tftp-cancel'), false);
});

test('stopping TFTP during an upload destroys the stream and removes the partial file', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'husterm-tftp-write-stop-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  for (let index = 0; index < 20; index += 1) {
    const server = new TftpServer({ root: directory, port: 0 });
    const address = await server.start();
    const { socket: client } = await tftpBeginWrite(address.port, `partial-${index}.bin`);
    const transfer = [...server.transfers][0];
    const stream = transfer.hustermStream;
    const closed = stream.closed ? Promise.resolve() : once(stream, 'close');
    server.stop();
    await closed;
    client.close();
    assert.equal(stream.destroyed, true);
    assert.equal(fs.existsSync(path.join(directory, `partial-${index}.bin`)), false);
    assert.equal(fs.readdirSync(directory).some(name => name.includes('.husterm-')), false);
  }
});

test('runs SSH batch commands with bounded concurrency and ordered results', async () => {
  const events = [];
  const manager = createManager(events);
  let active = 0;
  let maximumActive = 0;
  manager.executeSshCommand = async session => {
    active += 1;
    maximumActive = Math.max(maximumActive, active);
    await new Promise(resolve => setTimeout(resolve, 15));
    active -= 1;
    if (session.id === 'b') throw new Error('authentication failed');
    return `output-${session.id}\n`;
  };
  const results = await manager.executeSshBatch({
    sessions: [{ id: 'a', host: 'a.example' }, { id: 'b', host: 'b.example' }, { id: 'c', host: 'c.example' }],
    command: 'uname -a',
    concurrency: 2,
    timeout: 5000
  });
  assert.equal(maximumActive, 2);
  assert.deepEqual(results.map(result => result.id), ['a', 'b', 'c']);
  assert.deepEqual(results.map(result => result.success), [true, false, true]);
  assert.equal(events.filter(event => event.channel === 'multi:progress').length, 3);
});

test('streams captured SSH command output without passing callbacks to child_process.spawn', async () => {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => {};
  let spawnOptions;
  const manager = new ProcessManager(() => {}, () => '', () => '', {
    spawn: (_command, _args, options) => {
      spawnOptions = options;
      queueMicrotask(() => {
        child.stdout.write('Get:1 package index\n');
        child.stderr.write('Installing x11vnc\n');
        child.stdout.end();
        child.stderr.end();
        child.emit('exit', 0);
      });
      return child;
    }
  });
  const chunks = [];
  const output = await manager.executeSshCommand(
    { id: 'stream-session', type: 'ssh', host: 'example.com', username: 'root' },
    'apt-get install -y x11vnc',
    1000,
    (data, stream) => chunks.push({ data, stream })
  );
  assert.equal(output, 'Get:1 package index\n');
  assert.deepEqual(chunks, [
    { data: 'Get:1 package index\n', stream: 'stdout' },
    { data: 'Installing x11vnc\n', stream: 'stderr' }
  ]);
  assert.equal('onOutput' in spawnOptions, false);
});

test('passes a sudo password only through SSH stdin and cancels captured SSH commands', async () => {
  const inputs = [];
  const spawnedArgs = [];
  let activeChild;
  const manager = new ProcessManager(() => {}, () => '', () => '', {
    spawn: (_command, args) => {
      spawnedArgs.push(args);
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdin.on('data', data => inputs.push(data.toString()));
      child.kill = () => child.emit('exit', 143);
      activeChild = child;
      return child;
    }
  });
  const sudoRun = manager.executeSshCommand(
    { id: 'sudo-session', type: 'ssh', host: 'example.com', username: 'operator' },
    "sudo -S -p '' -- true",
    1000,
    undefined,
    { input: 'SERVER_SECRET\n' }
  );
  await new Promise(resolve => setImmediate(resolve));
  const sudoChild = activeChild;
  sudoChild.stdout.end();
  sudoChild.stderr.end();
  sudoChild.emit('exit', 0);
  await sudoRun;
  assert.deepEqual(inputs, ['SERVER_SECRET\n']);
  assert.equal(spawnedArgs[0].some(argument => String(argument).includes('SERVER_SECRET')), false);
  assert.equal(spawnedArgs[0][0], '-T');

  const controller = new AbortController();
  const cancelled = manager.executeSshCommand(
    { id: 'cancel-session', type: 'ssh', host: 'example.com', username: 'operator' },
    'sleep 300',
    1000,
    undefined,
    { signal: controller.signal }
  );
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  await assert.rejects(cancelled, /Operation cancelled/);
});

test('prefers a reachable direct SSH path and falls back to the configured jump host', async () => {
  let directProbes = 0;
  const directManager = new ProcessManager(() => {}, () => '', () => '', { checkTcpPort: async () => { directProbes += 1; return true; } });
  const session = {
    id: 'adaptive-route', type: 'ssh', host: '198.51.100.81', port: 22,
    username: 'root', jumpHost: 'root@gateway.example.com:10072'
  };
  const direct = await directManager.resolveAdaptiveSshRoute(session);
  assert.equal(direct.route, 'direct');
  assert.equal(direct.session.jumpHost, '');
  assert.equal(session.jumpHost, 'root@gateway.example.com:10072');
  await directManager.resolveAdaptiveSshRoute(session);
  assert.equal(directProbes, 1);

  const fallbackManager = new ProcessManager(() => {}, () => '', () => '', { checkTcpPort: async () => false });
  const fallback = await fallbackManager.resolveAdaptiveSshRoute(session);
  assert.equal(fallback.route, 'jump');
  assert.equal(fallback.session.jumpHost, session.jumpHost);
});

test('applies adaptive routing to captured SSH commands', async () => {
  const session = {
    id: 'adaptive-command', type: 'ssh', host: '198.51.100.81', port: 22,
    username: 'root', identityFile: '/tmp/test.pem', jumpHost: 'root@gateway.example.com:10072'
  };
  const run = async direct => {
    let args;
    const manager = new ProcessManager(() => {}, () => '', () => '', {
      checkTcpPort: async () => direct,
      spawn: (_command, nextArgs) => {
        args = nextArgs;
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.kill = () => {};
        queueMicrotask(() => child.emit('exit', 0));
        return child;
      }
    });
    await manager.executeSshCommand(session, 'true', 1000);
    return args;
  };
  const directArgs = await run(true);
  assert.equal(directArgs.some(value => String(value).startsWith('ProxyCommand=')), false);
  const fallbackArgs = await run(false);
  assert.match(fallbackArgs.find(value => String(value).startsWith('ProxyCommand=')), /gateway\.example\.com/);
});

test('probes and scans a real TCP listener and rejects unsafe network bounds', async t => {
  const listener = net.createServer(socket => socket.end());
  await new Promise((resolve, reject) => { listener.once('error', reject); listener.listen(0, '127.0.0.1', resolve); });
  t.after(() => { try { listener.close(); } catch {} });
  const port = listener.address().port;
  const events = [];
  const manager = createManager(events);
  const opened = await manager.probe({ host: '127.0.0.1', port, timeout: 1000 });
  assert.equal(opened.open, true);
  const scanned = await manager.scanPorts({ host: '127.0.0.1', start: port, end: port, concurrency: 1, timeout: 1000 });
  assert.deepEqual(scanned.map(result => result.port), [port]);
  assert.equal(events.some(event => event.channel === 'network:scan-progress' && event.payload.scanned === 1), true);
  await new Promise(resolve => listener.close(resolve));
  const closed = await manager.probe({ host: '127.0.0.1', port, timeout: 1000 });
  assert.equal(closed.open, false);
  await assert.rejects(manager.probe({ host: '-invalid', port, timeout: 1000 }), /Invalid SSH host/);
  await assert.rejects(manager.probe({ host: 'localhost', port: 0, timeout: 1000 }), /port/i);
  await assert.rejects(manager.scanPorts({ host: 'localhost', start: 1, end: 2, concurrency: 0, timeout: 100 }), /concurrency/);
  await assert.rejects(manager.scanPorts({ host: 'localhost', start: 1, end: 2, concurrency: 1, timeout: 1 }), /timeout/);
});

test('sends a real Wake-on-LAN packet to a loopback UDP receiver', async t => {
  const receiver = dgram.createSocket('udp4');
  await new Promise((resolve, reject) => { receiver.once('error', reject); receiver.bind(0, '127.0.0.1', resolve); });
  t.after(() => { try { receiver.close(); } catch {} });
  const received = once(receiver, 'message');
  const manager = createManager();
  await manager.wakeOnLan({ mac: '00:11:22:33:44:55', address: '127.0.0.1', port: receiver.address().port });
  const [packet] = await received;
  assert.equal(packet.length, 102);
  assert.deepEqual(packet.subarray(0, 6), Buffer.alloc(6, 0xff));
  assert.deepEqual(packet.subarray(6, 12), Buffer.from([0x00, 0x11, 0x22, 0x33, 0x44, 0x55]));
  assert.throws(() => manager.wakeOnLan({ mac: '00:11:22:33:44:55', address: 'not-an-ip', port: 9 }), /IPv4/);
});

test('runs the macOS ping and netstat tools against the local machine', async () => {
  const manager = createManager();
  const pingOutput = await manager.ping('127.0.0.1');
  assert.match(pingOutput, /127\.0\.0\.1/);
  const netstatOutput = await manager.netstat();
  assert.equal(typeof netstatOutput, 'string');
  assert.throws(() => manager.ping('host;touch /tmp/not-allowed'), /Invalid hostname/);
});

test('rejects unsafe batch request bounds', async () => {
  const manager = createManager();
  await assert.rejects(manager.executeSshBatch({ sessions: [{ id: 'a', host: 'a.example' }], command: 'bad\0command', concurrency: 1 }), /Invalid batch command/);
  await assert.rejects(manager.executeSshBatch({ sessions: [{ id: 'a', host: 'a.example' }], command: 'uptime', concurrency: 17 }), /concurrency/);
});
