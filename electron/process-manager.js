const os = require('node:os');
const net = require('node:net');
const dgram = require('node:dgram');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const pty = require('node-pty');
const { Client } = require('ssh2');
const { parseSafeExtraArgs, hostAuthority, validateSshHost, validateSshUsername, validateJumpHosts, parseJumpHosts, validateAlgorithmList, validateProxy } = require('./ssh-policy');
const { validatePortRange, createMagicPacket } = require('./network-utils');
const { TftpServer } = require('./tftp-server');
const { getX11Display } = require('./runtime-dependencies');

const SAFE_ID = /^[a-zA-Z0-9._:-]+$/;

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function getFreeTcpPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(error => error ? reject(error) : resolve(port));
    });
  });
}

function desktopUrl(type, host, port, password = '') {
  const authority = net.isIP(host) === 6 ? `[${host}]` : host;
  const credentials = type === 'vnc' && password ? `:${encodeURIComponent(password)}@` : '';
  return `${type}://${credentials}${authority}:${port}`;
}

function jumpProxyCommand(jumpHost, identityFile) {
  const jumps = parseJumpHosts(jumpHost);
  if (!jumps.length) throw new Error('SSH jump host is required');
  let proxyCommand = '';
  for (let index = 0; index < jumps.length; index += 1) {
    const jump = jumps[index];
    const next = jumps[index + 1];
    const authority = `${jump.username ? `${jump.username}@` : ''}${jump.host}`;
    const forwardHost = next ? (net.isIP(next.host) === 6 ? `[${next.host}]` : next.host) : '%h';
    const forwardPort = next ? next.port : '%p';
    proxyCommand = [
      '/usr/bin/ssh',
      '-i', shellQuote(identityFile),
      ...(proxyCommand ? ['-o', shellQuote(`ProxyCommand=${proxyCommand}`)] : []),
      '-W', shellQuote(`${forwardHost}:${forwardPort}`),
      ...(jump.port === 22 ? [] : ['-p', String(jump.port)]),
      shellQuote(authority)
    ].join(' ');
  }
  return proxyCommand;
}

class ProcessManager {
  constructor(send, getSecret, getKnownHost, dependencies = {}) {
    this.send = send;
    this.getSecret = getSecret;
    this.getKnownHost = getKnownHost;
    this.pty = dependencies.pty || pty;
    this.spawnProcess = dependencies.spawn || spawn;
    this.SshClient = dependencies.SshClient || Client;
    this.getX11Display = dependencies.getX11Display || getX11Display;
    this.checkTcpPort = dependencies.checkTcpPort || ((host, port) => new Promise(resolve => {
      const socket = net.createConnection({ host, port });
      const finish = ready => { socket.removeAllListeners(); socket.destroy(); resolve(ready); };
      socket.setTimeout(500);
      socket.once('connect', () => finish(true));
      socket.once('timeout', () => finish(false));
      socket.once('error', () => finish(false));
    }));
    this.checkTunnelReady = dependencies.checkTunnelReady || (async ({ socketPath, destination }) => {
      if (!fs.existsSync(socketPath)) return false;
      try {
        await this.runCaptured('/usr/bin/ssh', ['-S', socketPath, '-O', 'check', destination], 2000);
        return true;
      } catch {
        return false;
      }
    });
    this.closeControlMaster = dependencies.closeControlMaster || ((socketPath, destination) => {
      const child = this.spawnProcess('/usr/bin/ssh', ['-S', socketPath, '-O', 'exit', destination], { stdio: 'ignore' });
      child.on?.('error', () => {});
      child.unref?.();
    });
    this.terminals = new Map();
    this.terminalLogs = new Map();
    this.sshClients = new Map();
    this.pendingSshClients = new Map();
    this.tunnels = new Map();
    this.desktopTunnels = new Map();
    this.desktopPrepareFlights = new Map();
    this.pendingDesktopCleanups = new Set();
    this.servers = new Map();
    this.pendingHostKeys = new Map();
    this.adaptiveRouteCache = new Map();
    this.cleanupStaleAskpassFiles();
  }

  cleanupStaleAskpassFiles() {
    let entries;
    try { entries = fs.readdirSync(os.tmpdir(), { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const match = entry.name.match(/^husterm-askpass-(\d+)-[0-9a-f]{24}$/);
      if (!match || !entry.isFile()) continue;
      const ownerPid = Number(match[1]);
      if (!Number.isSafeInteger(ownerPid) || ownerPid === process.pid) continue;
      let alive = true;
      try { process.kill(ownerPid, 0); } catch (error) { if (error.code === 'ESRCH') alive = false; }
      if (!alive) {
        try { fs.rmSync(path.join(os.tmpdir(), entry.name), { force: true }); } catch { /* Best-effort stale cleanup. */ }
      }
    }
  }

  assertId(id) {
    if (!SAFE_ID.test(id)) throw new Error('Invalid process id');
  }

  askpassEnv(session) {
    const secret = session?.id ? this.getSecret(session.id) : '';
    if (!secret) return { env: {}, filePath: '' };
    const filePath = path.join(os.tmpdir(), `husterm-askpass-${process.pid}-${crypto.randomBytes(12).toString('hex')}`);
    fs.writeFileSync(filePath, `${secret}\n`, { mode: 0o600 });
    const unpacked = path.join(process.resourcesPath || '', 'app.asar.unpacked', 'electron', 'askpass.sh');
    const helper = fs.existsSync(unpacked) ? unpacked : path.join(__dirname, 'askpass.sh');
    return {
      filePath,
      env: {
        SSH_ASKPASS: helper,
        SSH_ASKPASS_REQUIRE: 'force',
        DISPLAY: process.env.DISPLAY || 'husterm-askpass',
        HUSTERM_SSH_ASKPASS_FILE: filePath
      }
    };
  }

  openLocal({ id, shell, cwd, cols = 100, rows = 30, env = {} }) {
    this.assertId(id);
    const command = shell || process.env.SHELL || '/bin/zsh';
    const child = this.pty.spawn(command, ['-l'], {
      name: 'xterm-256color', cols, rows,
      cwd: cwd || os.homedir(),
      env: { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor', ...env }
    });
    this.bindPty(id, child);
    return { id, pid: child.pid, kind: 'local' };
  }

  openSsh({ id, session, cols = 100, rows = 30 }) {
    this.assertId(id);
    const askpass = this.askpassEnv(session);
    let child;
    try {
      const display = session.x11 ? this.getX11Display(process.env) : '';
      child = this.pty.spawn('/usr/bin/ssh', this.sshArgs(session), {
        name: 'xterm-256color', cols, rows,
        cwd: os.homedir(),
        env: { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor', ...askpass.env, ...(display ? { DISPLAY: display } : {}) }
      });
    } catch (error) {
      if (askpass.filePath) fs.rmSync(askpass.filePath, { force: true });
      throw error;
    }
    child.hustermAskpassFile = askpass.filePath;
    this.bindPty(id, child);
    return { id, pid: child.pid, kind: 'ssh' };
  }

  openCommand({ id, command, args = [], cwd, environment = {}, initialOutput = '', cols = 100, rows = 30 }) {
    this.assertId(id);
    const child = this.pty.spawn(command, args, {
      name: 'xterm-256color', cols, rows,
      cwd: cwd || os.homedir(), env: { ...process.env, TERM: 'xterm-256color', ...environment }
    });
    this.bindPty(id, child);
    if (initialOutput) this.send('terminal:data', { id, data: String(initialOutput) });
    return { id, pid: child.pid, kind: 'command' };
  }

  bindPty(id, child) {
    this.closeTerminal(id);
    this.terminals.set(id, child);
    child.onData(data => {
      if (this.terminals.get(id) !== child) return;
      this.send('terminal:data', { id, data });
      this.terminalLogs.get(id)?.write(data);
    });
    child.onExit(({ exitCode, signal }) => {
      if (child.hustermAskpassFile) try { fs.rmSync(child.hustermAskpassFile, { force: true }); } catch { /* Best-effort cleanup. */ }
      if (this.terminals.get(id) !== child) return;
      this.terminals.delete(id);
      this.stopTerminalLogging(id);
      this.send('terminal:exit', { id, exitCode, signal });
    });
  }

  startTerminalLogging(id, filePath) {
    this.assertId(id);
    if (!this.terminals.has(id)) throw new Error('Terminal is not running');
    if (!path.isAbsolute(filePath)) throw new Error('Log path must be absolute');
    this.stopTerminalLogging(id);
    const stream = fs.createWriteStream(filePath, { flags: 'a', mode: 0o600 });
    stream.on('error', error => {
      this.send('terminal:log-state', { id, active: false, error: error.message });
      this.stopTerminalLogging(id);
    });
    this.terminalLogs.set(id, stream);
    this.send('terminal:log-state', { id, active: true, filePath });
    return { id, active: true, filePath };
  }

  stopTerminalLogging(id) {
    const stream = this.terminalLogs.get(id);
    if (stream) stream.end();
    this.terminalLogs.delete(id);
    this.send('terminal:log-state', { id, active: false });
    return { id, active: false };
  }

  sshArgs(session, options = {}) {
    if (session.requiresReview) throw new Error('SSH session requires review before execution');
    const args = [options.tty === false ? '-T' : '-tt'];
    const host = validateSshHost(session.host);
    const username = validateSshUsername(session.username);
    if (options.batchMode) args.push('-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10');
    if (session.port !== undefined && session.port !== '') {
      const port = validatePortRange(session.port, session.port).start;
      if (port !== 22) args.push('-p', String(port));
    }
    if (session.identityFile) args.push('-i', session.identityFile);
    if (session.x11) args.push('-Y');
    if (session.compression) args.push('-C');
    if (session.agentForwarding) args.push('-A');
    const proxy = validateProxy(session);
    if (session.jumpHost && proxy) throw new Error('SSH jump host and network proxy cannot be combined');
    if (session.jumpHost) {
      const jumpHost = validateJumpHosts(session.jumpHost);
      if (session.identityFile) args.push('-o', `ProxyCommand=${jumpProxyCommand(jumpHost, session.identityFile)}`);
      else args.push('-J', jumpHost);
    }
    if (proxy) args.push('-o', `ProxyCommand=/usr/bin/nc -X ${proxy.netcatMode} -x ${proxy.host}:${proxy.port} %h %p`);
    if (session.kexAlgorithms) args.push('-o', `KexAlgorithms=${validateAlgorithmList(session.kexAlgorithms, 'KEX algorithms')}`);
    if (session.ciphers) args.push('-o', `Ciphers=${validateAlgorithmList(session.ciphers, 'cipher list')}`);
    if (session.hostKeyAlgorithms) args.push('-o', `HostKeyAlgorithms=${validateAlgorithmList(session.hostKeyAlgorithms, 'host-key algorithms')}`);
    if (session.preferredAuthentications) args.push('-o', `PreferredAuthentications=${validateAlgorithmList(session.preferredAuthentications, 'authentication list')}`);
    if (session.pkcs11Provider) args.push('-I', session.pkcs11Provider);
    if (session.certificateFile) args.push('-o', `CertificateFile=${session.certificateFile}`);
    if (session.keepAlive) args.push('-o', `ServerAliveInterval=${Number(session.keepAlive)}`);
    if (session.extraArgs) args.push(...parseSafeExtraArgs(session.extraArgs));
    args.push(`${username ? `${username}@` : ''}${host}`);
    const remoteCommand = options.command ?? session.command;
    if (remoteCommand) args.push(remoteCommand);
    return args;
  }

  async resolveAdaptiveSshRoute(session) {
    if (session?.requiresReview) throw new Error('SSH session requires review before execution');
    const host = validateSshHost(session?.host);
    const port = validatePortRange(session?.port || 22, session?.port || 22).start;
    const proxy = validateProxy(session);
    if (session?.jumpHost && proxy) throw new Error('SSH jump host and network proxy cannot be combined');
    if (!session?.jumpHost || proxy) return { session, route: 'direct', probeMs: 0 };
    const jumpHost = validateJumpHosts(session.jumpHost);
    const cacheKey = `${host}:${port}|${jumpHost}`;
    const now = Date.now();
    let cached = this.adaptiveRouteCache.get(cacheKey);
    if (!cached || cached.expiresAt <= now) {
      const startedAt = Date.now();
      let direct = false;
      let probeTimer;
      try {
        direct = Boolean(await Promise.race([
          this.checkTcpPort(host, port),
          new Promise(resolve => { probeTimer = setTimeout(() => resolve(false), 700); })
        ]));
      } catch { direct = false; } finally { clearTimeout(probeTimer); }
      cached = {
        direct,
        probeMs: Date.now() - startedAt,
        expiresAt: Date.now() + (direct ? 30000 : 60000)
      };
      if (!this.adaptiveRouteCache.has(cacheKey) && this.adaptiveRouteCache.size >= 256) {
        this.adaptiveRouteCache.delete(this.adaptiveRouteCache.keys().next().value);
      }
      this.adaptiveRouteCache.set(cacheKey, cached);
    }
    return {
      session: cached.direct ? { ...session, jumpHost: '' } : session,
      route: cached.direct ? 'direct' : 'jump',
      probeMs: cached.probeMs
    };
  }

  readPrivateKey(filePath) {
    if (!path.isAbsolute(filePath)) throw new Error('SFTP identity file must be an absolute path');
    const resolvedPath = fs.realpathSync(filePath);
    const flags = fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW || 0);
    const descriptor = fs.openSync(resolvedPath, flags);
    try {
      const stats = fs.fstatSync(descriptor);
      if (!stats.isFile()) throw new Error('SFTP identity file must be a regular file');
      if (stats.size > 1024 * 1024) throw new Error('SFTP identity file exceeds 1 MiB');
      const output = Buffer.alloc(stats.size);
      let offset = 0;
      while (offset < output.length) {
        const bytesRead = fs.readSync(descriptor, output, offset, output.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      return offset === output.length ? output : output.subarray(0, offset);
    } finally {
      fs.closeSync(descriptor);
    }
  }

  async executeSshCommand(session, command, timeout = 30000, onOutput, options = {}) {
    const routed = (await this.resolveAdaptiveSshRoute(session)).session;
    const askpass = this.askpassEnv(routed);
    try {
      return await this.runCaptured(
        '/usr/bin/ssh',
        this.sshArgs(routed, { tty: options.tty === true, command }),
        timeout,
        { env: { ...process.env, ...askpass.env }, onOutput, input: options.input, signal: options.signal }
      );
    } finally {
      if (askpass.filePath) fs.rmSync(askpass.filePath, { force: true });
    }
  }

  async executeSshBatch({ sessions, command, concurrency = 4, timeout = 30000 }) {
    if (!Array.isArray(sessions) || !sessions.length || sessions.length > 100) throw new Error('Select between 1 and 100 SSH sessions');
    if (sessions.some(session => session?.requiresReview)) throw new Error('One or more SSH sessions require review before execution');
    if (typeof command !== 'string' || !command.trim() || command.includes('\0') || Buffer.byteLength(command, 'utf8') > 65536) throw new Error('Invalid batch command');
    const limit = Number(concurrency);
    if (!Number.isInteger(limit) || limit < 1 || limit > 16) throw new Error('Batch concurrency must be between 1 and 16');
    const numericTimeout = Number(timeout);
    if (!Number.isInteger(numericTimeout) || numericTimeout < 1000 || numericTimeout > 300000) throw new Error('Invalid batch timeout');
    const results = new Array(sessions.length);
    let cursor = 0;
    let completed = 0;
    const worker = async () => {
      while (cursor < sessions.length) {
        const index = cursor++;
        const session = sessions[index];
        const startedAt = Date.now();
        try {
          const output = await this.executeSshCommand(session, command, numericTimeout);
          results[index] = { id: session.id, name: session.name || session.host, success: true, output, duration: Date.now() - startedAt };
        } catch (error) {
          results[index] = { id: session.id, name: session.name || session.host, success: false, error: error.message, duration: Date.now() - startedAt };
        }
        completed += 1;
        this.send('multi:progress', { completed, total: sessions.length, result: results[index] });
      }
    };
    await Promise.all(Array.from({ length: Math.min(limit, sessions.length) }, worker));
    return results;
  }

  write(id, data) {
    this.terminals.get(id)?.write(data);
  }

  resize(id, cols, rows) {
    if (cols > 1 && rows > 1) this.terminals.get(id)?.resize(cols, rows);
  }

  closeTerminal(id) {
    const child = this.terminals.get(id);
    this.stopTerminalLogging(id);
    if (child) {
      child.kill();
      if (child.hustermAskpassFile) {
        try { fs.rmSync(child.hustermAskpassFile, { force: true }); } catch { /* Best-effort cleanup. */ }
      }
      this.terminals.delete(id);
    }
  }

  closeSftpClient(client) {
    if (!client) return;
    try { client.end(); } catch { /* Client may already be closed. */ }
    for (const jumpClient of client.hustermJumpClients || []) {
      try { jumpClient.end(); } catch { /* Jump client may already be closed. */ }
    }
  }

  async sftpConnect({ id, session }) {
    this.assertId(id);
    await this.sftpDisconnect(id);
    if (session.requiresReview) throw new Error('SFTP session requires review before execution');
    session = (await this.resolveAdaptiveSshRoute(session)).session;
    const host = validateSshHost(session.host);
    const port = validatePortRange(session.port || 22, session.port || 22).start;
    const username = validateSshUsername(session.username);
    if (!username) throw new Error('SFTP username is required');
    if (validateProxy(session)) throw new Error('SFTP network proxy is not supported');
    const authority = hostAuthority(host, port);
    this.pendingHostKeys.delete(id);
    const password = this.getSecret(session.id);
    const keepAlive = Number(session.keepAlive || 30);
    if (!Number.isInteger(keepAlive) || keepAlive < 0 || keepAlive > 3600) throw new Error('Invalid SFTP keepalive interval');
    let client;
    const config = {
      host,
      port,
      username,
      readyTimeout: 15000,
      keepaliveInterval: keepAlive * 1000,
      tryKeyboard: Boolean(password),
      hostHash: 'sha256',
      hostVerifier: fingerprint => {
        if (this.pendingSshClients.get(id) !== client) return false;
        const expected = this.getKnownHost(authority);
        if (expected === fingerprint) return true;
        this.pendingHostKeys.set(id, { authority, fingerprint, changed: Boolean(expected), expected });
        return false;
      }
    };
    const algorithms = {};
    if (session.kexAlgorithms) algorithms.kex = validateAlgorithmList(session.kexAlgorithms).split(',');
    if (session.ciphers) algorithms.cipher = validateAlgorithmList(session.ciphers).split(',');
    if (session.hostKeyAlgorithms) algorithms.serverHostKey = validateAlgorithmList(session.hostKeyAlgorithms).split(',');
    if (Object.keys(algorithms).length) config.algorithms = algorithms;
    if (password) {
      config.password = password;
      config.passphrase = password;
    }
    if (session.identityFile) {
      config.privateKey = this.readPrivateKey(session.identityFile);
    }
    if (process.env.SSH_AUTH_SOCK) config.agent = process.env.SSH_AUTH_SOCK;
    if (session.compression) config.compress = true;
    if (session.preferredAuthentications) {
      const supported = new Set(['none', 'password', 'publickey', 'agent', 'keyboard-interactive']);
      const methods = validateAlgorithmList(session.preferredAuthentications, 'authentication list').split(',');
      if (methods.some(method => !supported.has(method))) throw new Error('Unsupported SFTP authentication method');
      config.authHandler = methods;
    }
    const previousPending = this.pendingSshClients.get(id);
    if (previousPending) this.closeSftpClient(previousPending);
    const previousActive = this.sshClients.get(id);
    if (previousActive) { this.closeSftpClient(previousActive.client); this.sshClients.delete(id); }
    client = new this.SshClient();
    this.pendingSshClients.set(id, client);
    let clientClosed = false;
    const bindKeyboardAuthentication = sshClient => {
      if (!password) return;
      sshClient.on('keyboard-interactive', (_name, _instructions, _language, prompts, finish) => {
        finish(prompts.map(prompt => (/password|passcode|verification code/i.test(prompt.prompt) || !prompt.echo) ? password : ''));
      });
    };
    bindKeyboardAuthentication(client);
    try {
      if (session.jumpHost) {
        const jumps = parseJumpHosts(session.jumpHost);
        client.hustermJumpClients = [];
        let upstreamSocket;
        for (let index = 0; index < jumps.length; index += 1) {
          const jump = jumps[index];
          const jumpUsername = jump.username || username;
          if (!jumpUsername) throw new Error('SFTP jump host username is required');
          const jumpAuthority = hostAuthority(jump.host, jump.port);
          const jumpClient = new this.SshClient();
          client.hustermJumpClients.push(jumpClient);
          bindKeyboardAuthentication(jumpClient);
          const jumpConfig = {
            ...config,
            host: jump.host,
            port: jump.port,
            username: jumpUsername,
            ...(upstreamSocket ? { sock: upstreamSocket } : {}),
            hostVerifier: fingerprint => {
              if (this.pendingSshClients.get(id) !== client) return false;
              const expected = this.getKnownHost(jumpAuthority);
              if (expected === fingerprint) return true;
              this.pendingHostKeys.set(id, { authority: jumpAuthority, fingerprint, changed: Boolean(expected), expected });
              return false;
            }
          };
          const next = jumps[index + 1] || { host, port };
          upstreamSocket = await new Promise((resolve, reject) => {
            jumpClient.once('ready', () => jumpClient.forwardOut('127.0.0.1', 0, next.host, next.port, (error, stream) => error ? reject(error) : resolve(stream)));
            jumpClient.once('close', () => reject(new Error('SFTP jump host connection closed before forwarding')));
            jumpClient.once('error', error => {
              if (this.pendingSshClients.get(id) !== client) return reject(new Error('SFTP connection superseded'));
              const pending = this.pendingHostKeys.get(id);
              if (pending?.authority === jumpAuthority) {
                const verificationError = new Error(`SSH host key confirmation required for ${pending.authority}`);
                verificationError.code = pending.changed ? 'HOST_KEY_CHANGED' : 'HOST_KEY_UNKNOWN';
                reject(verificationError);
              } else reject(error);
            });
            jumpClient.connect(jumpConfig);
          });
          if (this.pendingSshClients.get(id) !== client) throw new Error('SFTP connection superseded');
        }
        config.sock = upstreamSocket;
      }
      const ready = new Promise((resolve, reject) => {
        client.once('ready', () => client.sftp((error, sftp) => error ? reject(error) : resolve(sftp)));
        client.once('close', () => {
          clientClosed = true;
          if (this.pendingSshClients.get(id) === client) this.pendingSshClients.delete(id);
          if (this.sshClients.get(id)?.client === client) {
            this.sshClients.delete(id);
            this.send('sftp:state', { id, connected: false });
          }
          reject(new Error('SFTP connection closed before ready'));
        });
        client.once('error', error => {
          if (this.pendingSshClients.get(id) !== client) return reject(new Error('SFTP connection superseded'));
          const pending = this.pendingHostKeys.get(id);
          if (pending) {
            const verificationError = new Error(`SSH host key confirmation required for ${pending.authority}`);
            verificationError.code = pending.changed ? 'HOST_KEY_CHANGED' : 'HOST_KEY_UNKNOWN';
            reject(verificationError);
          } else reject(error);
        });
      });
      client.connect(config);
      const sftp = await ready;
      if (clientClosed) throw new Error('SFTP connection closed before ready');
      if (this.pendingSshClients.get(id) !== client) throw new Error('SFTP connection superseded');
      this.pendingSshClients.delete(id);
      const entry = { client, sftp, epoch: crypto.randomUUID() };
      const closeEntry = () => {
        if (this.sshClients.get(id) !== entry) return;
        this.sshClients.delete(id);
        this.closeSftpClient(client);
        this.send('sftp:state', { id, connected: false });
      };
      for (const jumpClient of client.hustermJumpClients || []) jumpClient.once('close', closeEntry);
      if (typeof sftp.once === 'function') {
        sftp.once('close', closeEntry);
        sftp.once('end', closeEntry);
      }
      this.sshClients.set(id, entry);
      return { id, connected: true, epoch: entry.epoch };
    } catch (error) {
      if (this.pendingSshClients.get(id) === client) this.pendingSshClients.delete(id);
      this.closeSftpClient(client);
      throw error;
    }
  }

  getPendingHostKey(id) {
    return this.pendingHostKeys.get(id) || null;
  }

  clearPendingHostKey(id) {
    this.pendingHostKeys.delete(id);
  }

  sftpEntry(id, expectedEntry) {
    const entry = this.sshClients.get(id);
    if (!entry) throw new Error('SFTP is not connected');
    if (typeof expectedEntry === 'string' && entry.epoch !== expectedEntry) throw new Error('SFTP connection changed during operation');
    if (expectedEntry && typeof expectedEntry !== 'string' && entry !== expectedEntry) throw new Error('SFTP connection changed during operation');
    return entry;
  }

  async sftpList(id, remotePath = '.', expectedEntry) {
    const entry = this.sftpEntry(id, expectedEntry);
    return new Promise((resolve, reject) => entry.sftp.readdir(remotePath, (error, list) => {
      if (error) return reject(error);
      try {
        this.sftpEntry(id, entry);
        resolve(list.map(item => {
          const name = String(item.filename);
          if (name !== '.' && name !== '..' && (path.posix.basename(name) !== name || name.includes('\0'))) throw new Error('SFTP server returned an invalid filename');
          return {
            name,
            path: remotePath === '/' ? `/${name}` : `${remotePath.replace(/\/$/, '')}/${name}`,
            size: item.attrs.size,
            modified: item.attrs.mtime * 1000,
            mode: item.attrs.mode,
            directory: item.longname.startsWith('d'),
            symlink: item.longname.startsWith('l'),
            permissions: item.longname.slice(0, 10)
          };
        }));
      } catch (mappingError) {
        reject(mappingError);
      }
    }));
  }

  async sftpDownload(id, remotePath, localPath, expectedEntry) {
    const entry = this.sftpEntry(id, expectedEntry);
    if (!path.isAbsolute(localPath)) throw new Error('SFTP download path must be absolute');
    const temporary = path.join(path.dirname(localPath), `.${path.basename(localPath)}.husterm-${crypto.randomUUID()}.part`);
    return new Promise((resolve, reject) => {
      const finish = error => {
        if (error) {
          fs.rmSync(temporary, { force: true });
          return reject(error);
        }
        try {
          this.sftpEntry(id, entry);
          fs.chmodSync(temporary, 0o600);
          fs.renameSync(temporary, localPath);
          resolve(true);
        } catch (finishError) {
          fs.rmSync(temporary, { force: true });
          reject(finishError);
        }
      };
      try {
        entry.sftp.fastGet(remotePath, temporary, {
          mode: 0o600,
          step: (transferred, _chunk, total) => {
            try { this.sftpEntry(id, entry); this.send('sftp:progress', { id, direction: 'download', path: remotePath, transferred, total }); } catch { /* Ignore stale transfer progress. */ }
          }
        }, finish);
      } catch (error) {
        finish(error);
      }
    });
  }

  async sftpUpload(id, localPath, remotePath, expectedEntry) {
    const entry = this.sftpEntry(id, expectedEntry);
    return new Promise((resolve, reject) => entry.sftp.fastPut(localPath, remotePath, {
      step: (transferred, _chunk, total) => {
        try { this.sftpEntry(id, entry); this.send('sftp:progress', { id, direction: 'upload', path: remotePath, transferred, total }); } catch { /* Ignore stale transfer progress. */ }
      }
    }, error => {
      if (error) return reject(error);
      try { this.sftpEntry(id, entry); resolve(true); } catch (connectionError) { reject(connectionError); }
    }));
  }

  async sftpDownloadTree(id, remotePath, localPath, expectedEntry = this.sftpEntry(id)) {
    this.sftpEntry(id, expectedEntry);
    fs.mkdirSync(localPath, { recursive: true });
    const entries = await this.sftpList(id, remotePath, expectedEntry);
    for (const item of entries) {
      if (item.name === '.' || item.name === '..') continue;
      const target = path.join(localPath, item.name);
      if (item.directory) await this.sftpDownloadTree(id, item.path, target, expectedEntry);
      else await this.sftpDownload(id, item.path, target, expectedEntry);
    }
    return true;
  }

  async sftpUploadTree(id, localPath, remotePath, expectedEntry = this.sftpEntry(id)) {
    this.sftpEntry(id, expectedEntry);
    const stats = fs.lstatSync(localPath);
    if (stats.isSymbolicLink()) throw new Error('Symbolic links are not supported for recursive upload');
    if (!stats.isDirectory()) return this.sftpUpload(id, localPath, remotePath, expectedEntry);
    await this.sftpMkdir(id, remotePath, true, expectedEntry);
    for (const name of fs.readdirSync(localPath)) {
      await this.sftpUploadTree(id, path.join(localPath, name), `${remotePath.replace(/\/$/, '')}/${name}`, expectedEntry);
    }
    return true;
  }

  async sftpMkdir(id, remotePath, ignoreExisting = false, expectedEntry) {
    const entry = this.sftpEntry(id, expectedEntry);
    return new Promise((resolve, reject) => entry.sftp.mkdir(remotePath, error => {
      if (error && !(ignoreExisting && error.code === 4)) return reject(error);
      try { this.sftpEntry(id, entry); resolve(true); } catch (connectionError) { reject(connectionError); }
    }));
  }

  async sftpRename(id, oldPath, newPath, expectedEntry) {
    const entry = this.sftpEntry(id, expectedEntry);
    return new Promise((resolve, reject) => entry.sftp.rename(oldPath, newPath, error => {
      if (error) return reject(error);
      try { this.sftpEntry(id, entry); resolve(true); } catch (connectionError) { reject(connectionError); }
    }));
  }

  async sftpChmod(id, remotePath, mode, expectedEntry) {
    const entry = this.sftpEntry(id, expectedEntry);
    const numericMode = typeof mode === 'string' ? parseInt(mode, 8) : mode;
    if (!Number.isInteger(numericMode) || numericMode < 0 || numericMode > 0o7777) throw new Error('Invalid permissions mode');
    return new Promise((resolve, reject) => entry.sftp.chmod(remotePath, numericMode, error => {
      if (error) return reject(error);
      try { this.sftpEntry(id, entry); resolve(true); } catch (connectionError) { reject(connectionError); }
    }));
  }

  async sftpDelete(id, remotePath, directory = false, expectedEntry = this.sftpEntry(id)) {
    const entry = this.sftpEntry(id, expectedEntry);
    if (directory) {
      const children = await this.sftpList(id, remotePath, entry);
      for (const item of children) {
        if (item.name !== '.' && item.name !== '..') await this.sftpDelete(id, item.path, item.directory, entry);
      }
      return new Promise((resolve, reject) => entry.sftp.rmdir(remotePath, error => {
        if (error) return reject(error);
        try { this.sftpEntry(id, entry); resolve(true); } catch (connectionError) { reject(connectionError); }
      }));
    }
    return new Promise((resolve, reject) => entry.sftp.unlink(remotePath, error => {
      if (error) return reject(error);
      try { this.sftpEntry(id, entry); resolve(true); } catch (connectionError) { reject(connectionError); }
    }));
  }

  async sftpRead(id, remotePath, expectedEntry) {
    const entry = this.sftpEntry(id, expectedEntry);
    return new Promise((resolve, reject) => {
      let text = '';
      let bytes = 0;
      const stream = entry.sftp.createReadStream(remotePath, { encoding: 'utf8' });
      stream.on('data', chunk => {
        text += chunk;
        bytes += Buffer.byteLength(chunk, 'utf8');
        if (bytes > 5 * 1024 * 1024) stream.destroy(new Error('Remote file exceeds 5 MB editor limit'));
      });
      stream.on('error', reject);
      stream.on('close', () => {
        try { this.sftpEntry(id, entry); resolve(text); } catch (connectionError) { reject(connectionError); }
      });
    });
  }

  async sftpWrite(id, remotePath, content, expectedEntry) {
    const entry = this.sftpEntry(id, expectedEntry);
    if (typeof content !== 'string' || Buffer.byteLength(content, 'utf8') > 5 * 1024 * 1024) throw new Error('Remote file exceeds 5 MB editor limit');
    return new Promise((resolve, reject) => {
      const stream = entry.sftp.createWriteStream(remotePath, { encoding: 'utf8', mode: 0o600 });
      stream.on('error', reject);
      stream.on('close', () => {
        try { this.sftpEntry(id, entry); resolve(true); } catch (connectionError) { reject(connectionError); }
      });
      stream.end(content);
    });
  }

  async sftpDisconnect(id) {
    const pending = this.pendingSshClients.get(id);
    if (pending) this.closeSftpClient(pending);
    this.pendingSshClients.delete(id);
    const entry = this.sshClients.get(id);
    if (entry) this.closeSftpClient(entry.client);
    this.sshClients.delete(id);
    this.pendingHostKeys.delete(id);
  }

  async startTunnel(tunnel, session) {
    const id = tunnel.id;
    this.assertId(id);
    if (tunnel.requiresReview) throw new Error('SSH tunnel requires review before execution');
    if (session.requiresReview) throw new Error('SSH session requires review before execution');
    if (this.tunnels.has(id)) {
      const current = this.tunnels.get(id);
      return { id, running: Boolean(current.hustermReady), connecting: !current.hustermReady, pid: current.pid };
    }
    if (!['local', 'remote', 'dynamic'].includes(tunnel.type)) throw new Error('Invalid tunnel type');
    session = (await this.resolveAdaptiveSshRoute(session)).session;
    const host = validateSshHost(session.host);
    const username = validateSshUsername(session.username);
    const socketPath = path.join(os.tmpdir(), `rd-${process.pid}-${crypto.randomBytes(8).toString('hex')}`);
    const remoteCommand = tunnel.remoteCommand;
    if (remoteCommand !== undefined && (typeof remoteCommand !== 'string' || !remoteCommand || remoteCommand.includes('\0') || Buffer.byteLength(remoteCommand, 'utf8') > 65536)) {
      throw new Error('Invalid tunnel remote command');
    }
    const args = [remoteCommand ? '-T' : '-N', '-v', '-o', 'ExitOnForwardFailure=yes', '-o', 'StrictHostKeyChecking=accept-new', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=2', '-o', 'ControlMaster=yes', '-o', `ControlPath=${socketPath}`];
    if (session.port !== undefined && session.port !== '') {
      const port = validatePortRange(session.port, session.port).start;
      if (port !== 22) args.push('-p', String(port));
    }
    if (session.identityFile) args.push('-i', session.identityFile);
    const proxy = validateProxy(session);
    if (session.jumpHost && proxy) throw new Error('SSH jump host and network proxy cannot be combined');
    if (session.jumpHost) {
      const jumpHost = validateJumpHosts(session.jumpHost);
      if (session.identityFile) args.push('-o', `ProxyCommand=${jumpProxyCommand(jumpHost, session.identityFile)}`);
      else args.push('-J', jumpHost);
    }
    if (proxy) args.push('-o', `ProxyCommand=/usr/bin/nc -X ${proxy.netcatMode} -x ${proxy.host}:${proxy.port} %h %p`);
    const bind = tunnel.bindAddress || '127.0.0.1';
    if (!net.isIP(bind)) throw new Error('Tunnel bind address must be an IP address');
    validatePortRange(tunnel.localPort, tunnel.localPort);
    if (tunnel.type === 'local') {
      validateSshHost(tunnel.remoteHost);
      validatePortRange(tunnel.remotePort, tunnel.remotePort);
    }
    if (tunnel.type === 'remote') {
      validateSshHost(tunnel.localHost || '127.0.0.1');
      validatePortRange(tunnel.remotePort, tunnel.remotePort);
    }
    if (tunnel.type === 'local') args.push('-L', `${bind}:${tunnel.localPort}:${tunnel.remoteHost}:${tunnel.remotePort}`);
    if (tunnel.type === 'remote') args.push('-R', `${bind}:${tunnel.remotePort}:${tunnel.localHost || '127.0.0.1'}:${tunnel.localPort}`);
    if (tunnel.type === 'dynamic') args.push('-D', `${bind}:${tunnel.localPort}`);
    const destination = `${username ? `${username}@` : ''}${host}`;
    args.push(destination);
    if (remoteCommand) args.push(remoteCommand);
    const askpass = this.askpassEnv(session);
    let child;
    try {
      child = this.pty.spawn('/usr/bin/ssh', args, {
        name: 'xterm-256color', cols: 100, rows: 24, cwd: os.homedir(), env: { ...process.env, TERM: 'xterm-256color', ...askpass.env }
      });
    } catch (error) {
      if (askpass.filePath) fs.rmSync(askpass.filePath, { force: true });
      try { fs.rmSync(socketPath, { force: true }); } catch { /* Socket was never created. */ }
      throw error;
    }
    this.tunnels.set(id, child);
    child.hustermReady = false;
    child.hustermControlPath = socketPath;
    child.hustermDestination = destination;
    child.hustermAskpassFile = askpass.filePath;
    child.hustermLog = '';
    child.onData(data => {
      if (this.tunnels.get(id) !== child) return;
      child.hustermLog = `${child.hustermLog}${data}`.slice(-16384);
      const publicData = data.replace(/HUSTERM_LINUX_DESKTOP_READY:[A-Za-z0-9]{8}/g, 'HUSTERM_LINUX_DESKTOP_READY:[REDACTED]');
      this.send('tunnel:log', { id, data: publicData });
    });
    child.onExit(({ exitCode: code }) => {
      clearTimeout(child.hustermReadyTimer);
      clearInterval(child.hustermReadyPoll);
      if (!child.hustermControlClosePending) {
        try { fs.rmSync(socketPath, { force: true }); } catch { /* Socket may already be gone. */ }
      }
      if (child.hustermAskpassFile) try { fs.rmSync(child.hustermAskpassFile, { force: true }); } catch { /* Best-effort cleanup. */ }
      this.cleanupDesktopService(child);
      if (child.hustermDesktopKey && this.desktopTunnels.get(child.hustermDesktopKey) === id) this.desktopTunnels.delete(child.hustermDesktopKey);
      if (this.tunnels.get(id) !== child) return;
      this.tunnels.delete(id);
      this.send('tunnel:state', { id, running: false, code });
    });
    let readinessCheckActive = false;
    child.hustermReadyPoll = setInterval(async () => {
      if (readinessCheckActive || child.hustermReady || this.tunnels.get(id) !== child) return;
      readinessCheckActive = true;
      try {
        const ready = await this.checkTunnelReady({ socketPath, destination });
        if (!ready || child.hustermReady || this.tunnels.get(id) !== child) return;
        child.hustermReady = true;
        clearTimeout(child.hustermReadyTimer);
        clearInterval(child.hustermReadyPoll);
        this.send('tunnel:state', { id, running: true, connecting: false });
      } finally {
        readinessCheckActive = false;
      }
    }, 250);
    child.hustermReadyTimer = setTimeout(() => {
      if (this.tunnels.get(id) !== child || child.hustermReady) return;
      this.send('tunnel:state', { id, running: false, connecting: false, error: 'SSH tunnel did not become ready within 20 seconds' });
      child.kill();
    }, 20000);
    this.send('tunnel:state', { id, running: false, connecting: true });
    return { id, running: false, connecting: true, pid: child.pid };
  }

  async waitForTunnelReady(id, timeout = 20000) {
    const startedAt = Date.now();
    while (Date.now() - startedAt < timeout) {
      const child = this.tunnels.get(id);
      if (!child) throw new Error('Remote desktop SSH tunnel exited before it was ready');
      if (child.hustermReady) return child;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    this.stopTunnel(id);
    throw new Error('Remote desktop SSH tunnel did not become ready within 20 seconds');
  }

  async waitForDesktopPort(id, port, timeout = 20000) {
    const startedAt = Date.now();
    while (Date.now() - startedAt < timeout) {
      const child = this.tunnels.get(id);
      if (!child) throw new Error('Linux desktop service exited before it was ready');
      if (await this.checkTcpPort('127.0.0.1', port)) return child;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    const detail = this.tunnels.get(id)?.hustermLog?.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').trim();
    this.stopTunnel(id);
    throw new Error(detail ? `Linux desktop service did not become ready: ${detail.slice(-1000)}` : 'Linux desktop service did not become ready within 20 seconds');
  }

  async waitForTunnelLog(id, pattern, timeout = 5000) {
    const startedAt = Date.now();
    while (Date.now() - startedAt < timeout) {
      const child = this.tunnels.get(id);
      if (!child) throw new Error('Linux desktop service exited before it provided connection credentials');
      const match = child.hustermLog.match(pattern);
      if (match) return match;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error('Linux desktop service did not provide its one-time password');
  }

  cleanupDesktopService(child) {
    const cleanup = child?.hustermDesktopCleanup;
    if (!cleanup || child.hustermDesktopCleanupStarted) return child?.hustermDesktopCleanupPromise || Promise.resolve();
    child.hustermDesktopCleanupStarted = true;
    const pending = this.executeSshCommand(cleanup.session, cleanup.command, 15000).catch(() => {});
    child.hustermDesktopCleanupPromise = pending;
    this.pendingDesktopCleanups.add(pending);
    pending.finally(() => this.pendingDesktopCleanups.delete(pending));
    return pending;
  }

  async prepareDesktop({ id, session }) {
    if (!session || !['rdp', 'vnc'].includes(session.type)) throw new Error('Unsupported remote desktop session');
    const host = validateSshHost(session.host);
    const fallbackPort = session.type === 'rdp' ? 3389 : 5900;
    const port = validatePortRange(session.port || fallbackPort, session.port || fallbackPort).start;
    if (!session.jumpHost && !session.desktopViaSshSession) return { host, port, tunnelId: '', url: desktopUrl(session.type, host, port) };

    const key = session.desktopKey || [session.id || 'unsaved', session.type, host, port, session.sshPort, session.jumpHost, session.username, session.identityFile].join(':');
    const currentId = this.desktopTunnels.get(key);
    const current = currentId ? this.tunnels.get(currentId) : null;
    if (current?.hustermReady) {
      return { host: '127.0.0.1', port: current.hustermDesktopPort, tunnelId: currentId, url: desktopUrl(session.type, '127.0.0.1', current.hustermDesktopPort, current.hustermDesktopPassword), ...(current.hustermDesktopMode ? { desktopMode: current.hustermDesktopMode } : {}) };
    }
    const existingFlight = this.desktopPrepareFlights.get(key);
    if (existingFlight) return existingFlight;
    const flight = (async () => {
      const staleId = this.desktopTunnels.get(key);
      if (staleId) this.stopTunnel(staleId);
      const tunnelId = `desktop-${id || crypto.randomUUID()}`;
      const localPort = await getFreeTcpPort();
      const tunnel = {
        id: tunnelId,
        type: 'local',
        bindAddress: '127.0.0.1',
        localPort,
        remoteHost: session.desktopViaSshSession ? '127.0.0.1' : host,
        remotePort: port,
        ...(session.desktopRemoteCommand ? { remoteCommand: session.desktopRemoteCommand } : {})
      };
      let sshSession;
      if (session.desktopViaSshSession) {
        sshSession = { ...session, type: 'ssh', host, port: session.sshPort || 22 };
      } else {
        const jumpHost = validateJumpHosts(session.jumpHost);
        const jumpSegments = jumpHost.split(',');
        const gateway = parseJumpHosts(jumpHost).at(-1);
        sshSession = {
          ...session,
          type: 'ssh',
          host: gateway.host,
          port: gateway.port,
          username: gateway.username,
          jumpHost: jumpSegments.slice(0, -1).join(',')
        };
      }
      try {
        await this.startTunnel(tunnel, sshSession);
        const child = this.tunnels.get(tunnelId);
        if (!child) throw new Error('Remote desktop SSH tunnel failed to start');
        if (session.desktopCleanupCommand) child.hustermDesktopCleanup = { session: sshSession, command: session.desktopCleanupCommand };
        child.hustermDesktopPort = localPort;
        child.hustermDesktopMode = session.desktopMode || '';
        child.hustermDesktopRoute = session.desktopRoute === 'direct' ? 'direct' : 'jump';
        child.hustermDesktopKey = key;
        this.desktopTunnels.set(key, tunnelId);
        await this.waitForTunnelReady(tunnelId);
        if (tunnel.remoteCommand) {
          if (session.desktopPasswordFromLog) {
            const password = (await this.waitForTunnelLog(tunnelId, /HUSTERM_LINUX_DESKTOP_READY:([A-Za-z0-9]{8})/))[1];
            child.hustermDesktopPassword = password;
          } else await this.waitForDesktopPort(tunnelId, localPort);
        }
        return { host: '127.0.0.1', port: localPort, tunnelId, url: desktopUrl(session.type, '127.0.0.1', localPort, child.hustermDesktopPassword), ...(child.hustermDesktopMode ? { desktopMode: child.hustermDesktopMode } : {}) };
      } catch (error) {
        this.stopTunnel(tunnelId);
        throw error;
      }
    })();
    this.desktopPrepareFlights.set(key, flight);
    try {
      return await flight;
    } finally {
      if (this.desktopPrepareFlights.get(key) === flight) this.desktopPrepareFlights.delete(key);
    }
  }

  getReusableDesktopEndpoint(key, type = 'vnc') {
    if (typeof key !== 'string' || !key || key.length > 1024 || !['vnc', 'rdp'].includes(type)) return null;
    const tunnelId = this.desktopTunnels.get(key);
    const child = tunnelId ? this.tunnels.get(tunnelId) : null;
    if (!child?.hustermReady || !child.hustermDesktopPort) return null;
    return {
      host: '127.0.0.1',
      port: child.hustermDesktopPort,
      tunnelId,
      url: desktopUrl(type, '127.0.0.1', child.hustermDesktopPort, child.hustermDesktopPassword),
      ...(child.hustermDesktopMode ? { desktopMode: child.hustermDesktopMode } : {})
    };
  }

  stopTunnel(id) {
    const child = this.tunnels.get(id);
    if (child) {
      clearTimeout(child.hustermReadyTimer);
      clearInterval(child.hustermReadyPoll);
      this.cleanupDesktopService(child);
      if (child.hustermControlPath) {
        if (child.hustermDestination) {
          child.hustermControlClosePending = true;
          this.closeControlMaster(child.hustermControlPath, child.hustermDestination);
          const controlPath = child.hustermControlPath;
          const timer = setTimeout(() => {
            try { fs.rmSync(controlPath, { force: true }); } catch { /* Socket may already be gone. */ }
          }, 2000);
          timer.unref?.();
        } else {
          try { fs.rmSync(child.hustermControlPath, { force: true }); } catch { /* Socket may already be gone. */ }
        }
      }
      if (child.hustermAskpassFile) try { fs.rmSync(child.hustermAskpassFile, { force: true }); } catch { /* Best-effort cleanup. */ }
    }
    child?.kill();
    this.tunnels.delete(id);
    if (child?.hustermDesktopKey && this.desktopTunnels.get(child.hustermDesktopKey) === id) this.desktopTunnels.delete(child.hustermDesktopKey);
    this.send('tunnel:state', { id, running: false, connecting: false, code: 0 });
    return { id, running: false };
  }

  getDesktopEndpoint(id) {
    this.assertId(id);
    const child = this.tunnels.get(id);
    if (!child || !child.hustermDesktopPort) throw new Error('Remote desktop tunnel is not running');
    return {
      host: '127.0.0.1',
      port: child.hustermDesktopPort,
      sessionId: child.hustermDesktopKey?.startsWith('linux-full:') ? child.hustermDesktopKey.slice('linux-full:'.length) : undefined,
      password: child.hustermDesktopPassword || '',
      route: child.hustermDesktopRoute || 'jump'
    };
  }

  async startServer({ id, kind, port, root }) {
    this.assertId(id);
    validatePortRange(port, port);
    const serverRoot = path.resolve(root || os.homedir());
    if (!fs.statSync(serverRoot).isDirectory()) throw new Error('Server root must be a directory');
    const configKey = JSON.stringify({ kind, port: Number(port), root: serverRoot });
    if (this.servers.has(id)) {
      const current = this.servers.get(id);
      if (current.hustermConfigKey !== configKey) throw new Error('Server id is already used by a different configuration');
      return { id, running: Boolean(current.hustermReady), connecting: !current.hustermReady, pid: current.pid || process.pid };
    }
    if (kind === 'tftp') {
      const server = new TftpServer({
        root: serverRoot,
        host: '127.0.0.1',
        port,
        onLog: data => this.send('server:log', { id, data })
      });
      server.hustermReady = false;
      server.hustermConfigKey = configKey;
      this.servers.set(id, server);
      this.send('server:state', { id, running: false, connecting: true });
      try {
        await server.start();
      } catch (error) {
        if (this.servers.get(id) === server) this.servers.delete(id);
        this.send('server:state', { id, running: false, connecting: false, code: 1, error: error.message });
        throw error;
      }
      if (this.servers.get(id) !== server) {
        server.stop();
        throw new Error('TFTP server start was cancelled');
      }
      server.hustermReady = true;
      this.send('server:state', { id, running: true, connecting: false });
      return { id, running: true, pid: process.pid };
    }
    let command;
    let args;
    if (kind === 'http') {
      command = '/usr/bin/python3'; args = ['-m', 'http.server', String(port), '--bind', '127.0.0.1', '--directory', serverRoot];
    } else {
      throw new Error(`Unsupported embedded server: ${kind}`);
    }
    const child = this.spawnProcess(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    child.hustermReady = false;
    child.hustermConfigKey = configKey;
    this.servers.set(id, child);
    let stderr = '';
    let exited = false;
    let spawnError = null;
    const report = data => { if (this.servers.get(id) === child) this.send('server:log', { id, data: data.toString() }); };
    child.stdout.on('data', report); child.stderr.on('data', report);
    child.stderr.on('data', data => { stderr = (stderr + data).slice(-4096); });
    child.once('error', error => { spawnError = error; });
    child.on('exit', code => {
      exited = true;
      if (this.servers.get(id) !== child) return;
      this.servers.delete(id);
      this.send('server:state', { id, running: false, code });
    });
    this.send('server:state', { id, running: false, connecting: true });
    if (kind === 'http') {
      const deadline = Date.now() + 5000;
      let listening = false;
      while (!listening && Date.now() < deadline) {
        if (this.servers.get(id) !== child) {
          child.kill();
          throw new Error('HTTP server start was cancelled');
        }
        if (spawnError || exited) {
          this.servers.delete(id);
          throw spawnError || new Error(stderr.trim() || 'HTTP server exited before becoming ready');
        }
        const remaining = deadline - Date.now();
        const result = await this.probe({ host: '127.0.0.1', port, timeout: Math.max(50, Math.min(500, remaining)) });
        listening = result.open;
        if (!listening && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100));
      }
      if (this.servers.get(id) !== child) {
        child.kill();
        throw new Error('HTTP server start was cancelled');
      }
      if (spawnError || exited) {
        this.servers.delete(id);
        throw spawnError || new Error(stderr.trim() || 'HTTP server exited before becoming ready');
      }
      if (!listening) {
        child.kill();
        if (this.servers.get(id) === child) this.servers.delete(id);
        throw new Error(`HTTP server did not listen on port ${port}`);
      }
    }
    child.hustermReady = true;
    this.send('server:state', { id, running: true, connecting: false });
    return { id, running: true, pid: child.pid };
  }

  stopServer(id) {
    this.servers.get(id)?.kill();
    this.servers.delete(id);
    this.send('server:state', { id, running: false, connecting: false, code: 0 });
    return { id, running: false };
  }

  async probe({ host, port, timeout = 3000 }) {
    const safeHost = validateSshHost(host);
    const safePort = validatePortRange(port, port).start;
    const safeTimeout = Number(timeout);
    if (!Number.isInteger(safeTimeout) || safeTimeout < 50 || safeTimeout > 30000) throw new Error('Probe timeout must be between 50 and 30000 ms');
    const started = Date.now();
    return new Promise(resolve => {
      const socket = net.createConnection({ host: safeHost, port: safePort });
      const done = (open, error = '') => {
        socket.destroy();
        resolve({ host: safeHost, port: safePort, open, latency: Date.now() - started, error });
      };
      socket.setTimeout(safeTimeout);
      socket.once('connect', () => done(true));
      socket.once('timeout', () => done(false, 'timeout'));
      socket.once('error', error => done(false, error.message));
    });
  }

  async scanPorts({ host, start, end, concurrency = 128, timeout = 600 }) {
    const range = validatePortRange(start, end);
    const workerCount = Number(concurrency);
    if (!Number.isInteger(workerCount) || workerCount < 1 || workerCount > 256) throw new Error('Scan concurrency must be between 1 and 256');
    const scanTimeout = Number(timeout);
    if (!Number.isInteger(scanTimeout) || scanTimeout < 50 || scanTimeout > 30000) throw new Error('Scan timeout must be between 50 and 30000 ms');
    const ports = Array.from({ length: range.end - range.start + 1 }, (_, index) => range.start + index);
    const open = [];
    let cursor = 0;
    const worker = async () => {
      while (cursor < ports.length) {
        const port = ports[cursor++];
        const result = await this.probe({ host, port, timeout: scanTimeout });
        if (result.open) open.push(result);
        this.send('network:scan-progress', { host, port, scanned: cursor, total: ports.length, open: open.length });
      }
    };
    await Promise.all(Array.from({ length: Math.min(workerCount, ports.length) }, worker));
    return open.sort((a, b) => a.port - b.port);
  }

  runCaptured(command, args, timeout = 15000, spawnOptions = {}) {
    return new Promise((resolve, reject) => {
      const { onOutput, input, signal, ...childOptions } = spawnOptions;
      if (signal?.aborted) return reject(new Error('Operation cancelled'));
      const child = this.spawnProcess(command, args, { ...childOptions, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      let settled = false;
      const finish = (error, output) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        error ? reject(error) : resolve(output);
      };
      const abort = () => { finish(new Error('Operation cancelled')); child.kill(); };
      const timer = setTimeout(() => { finish(new Error(`${path.basename(command)} timed out`)); child.kill(); }, timeout);
      signal?.addEventListener('abort', abort, { once: true });
      child.stdout.on('data', data => { stdout = (stdout + data).slice(-2 * 1024 * 1024); onOutput?.(data.toString(), 'stdout'); });
      child.stderr.on('data', data => { stderr = (stderr + data).slice(-512 * 1024); onOutput?.(data.toString(), 'stderr'); });
      child.on('error', error => finish(error));
      child.on('exit', code => code === 0 ? finish(null, stdout) : finish(new Error(stderr.trim() || `${path.basename(command)} exited with ${code}`)));
      if (input !== undefined) child.stdin.end(String(input));
    });
  }

  ping(host) {
    if (typeof host !== 'string' || !/^[a-zA-Z0-9._:-]+$/.test(host)) throw new Error('Invalid hostname');
    return this.runCaptured('/sbin/ping', ['-c', '4', '-W', '2000', host], 12000);
  }

  netstat() {
    return this.runCaptured('/usr/sbin/netstat', ['-anv', '-p', 'tcp']);
  }

  wakeOnLan({ mac, address = '255.255.255.255', port = 9 }) {
    const packet = createMagicPacket(mac);
    if (!net.isIPv4(address)) throw new Error('Wake-on-LAN address must be an IPv4 address');
    const targetPort = validatePortRange(port, port).start;
    return new Promise((resolve, reject) => {
      const socket = dgram.createSocket('udp4');
      socket.once('error', error => { socket.close(); reject(error); });
      socket.bind(() => {
        socket.setBroadcast(true);
        socket.send(packet, targetPort, address, error => { socket.close(); error ? reject(error) : resolve(true); });
      });
    });
  }

  async destroy() {
    for (const id of [...this.terminals.keys()]) this.closeTerminal(id);
    for (const id of [...this.sshClients.keys()]) this.sftpDisconnect(id);
    for (const id of [...this.tunnels.keys()]) this.stopTunnel(id);
    for (const id of [...this.servers.keys()]) this.stopServer(id);
    this.desktopPrepareFlights.clear();
    await Promise.allSettled([...this.pendingDesktopCleanups]);
  }
}

module.exports = { ProcessManager };
