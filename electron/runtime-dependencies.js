const fs = require('node:fs');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const XQUARTZ_EXECUTABLES = [
  '/Applications/Utilities/XQuartz.app/Contents/MacOS/X11.bin',
  '/Applications/XQuartz.app/Contents/MacOS/X11.bin',
  '/opt/X11/bin/Xquartz'
];

const HOMEBREW_EXECUTABLES = ['/opt/homebrew/bin/brew', '/usr/local/bin/brew'];

function firstExecutable(candidates, existsSync = fs.existsSync) {
  return candidates.find(candidate => existsSync(candidate)) || '';
}

function getRuntimeExecutables(existsSync = fs.existsSync) {
  return {
    ssh: firstExecutable(['/usr/bin/ssh'], existsSync),
    sftp: firstExecutable(['/usr/bin/sftp'], existsSync),
    telnet: firstExecutable(['/opt/homebrew/bin/telnet', '/usr/local/bin/telnet', '/usr/bin/telnet'], existsSync),
    rsh: firstExecutable(['/opt/homebrew/bin/rsh', '/usr/local/bin/rsh', '/usr/bin/rsh'], existsSync),
    mosh: firstExecutable(['/opt/homebrew/bin/mosh', '/usr/local/bin/mosh'], existsSync),
    xquartz: firstExecutable(XQUARTZ_EXECUTABLES, existsSync),
    freerdp: firstExecutable(['/opt/homebrew/bin/xfreerdp', '/usr/local/bin/xfreerdp'], existsSync),
    serial: firstExecutable(['/usr/bin/screen'], existsSync),
    aws: firstExecutable(['/opt/homebrew/bin/aws', '/usr/local/bin/aws'], existsSync),
    docker: firstExecutable(['/opt/homebrew/bin/docker', '/usr/local/bin/docker', '/usr/bin/docker'], existsSync),
    curl: firstExecutable(['/usr/bin/curl'], existsSync)
  };
}

function getHomebrewExecutable(existsSync = fs.existsSync) {
  return firstExecutable(HOMEBREW_EXECUTABLES, existsSync);
}

function getXQuartzAppPath(executable) {
  const marker = String(executable || '').indexOf('.app/');
  return marker >= 0 ? executable.slice(0, marker + 4) : '';
}

function getX11Display(environment = process.env, spawnSyncImpl = spawnSync) {
  const inherited = String(environment.DISPLAY || '').trim();
  if (inherited && inherited !== 'husterm-askpass') return inherited;
  try {
    const result = spawnSyncImpl('/bin/launchctl', ['getenv', 'DISPLAY'], {
      encoding: 'utf8', timeout: 2000, windowsHide: true
    });
    if (result.status !== 0) return '';
    const display = String(result.stdout || '').trim();
    return display.length <= 4096 && !display.includes('\0') ? display : '';
  } catch {
    return '';
  }
}

class InstallAuthorizationGate {
  constructor(options = {}) {
    this.now = options.now || Date.now;
    this.randomBytes = options.randomBytes || crypto.randomBytes;
    this.ttlMs = options.ttlMs || 60_000;
    this.tokens = new Map();
    this.owner = '';
  }

  issue() {
    const now = this.now();
    this.tokens.clear();
    const token = this.randomBytes(24).toString('hex');
    this.tokens.set(token, now + this.ttlMs);
    return token;
  }

  acquire(token, owner) {
    if (this.owner) throw new Error('XQuartz installation is already running');
    const expiresAt = this.tokens.get(token);
    this.tokens.delete(token);
    if (!expiresAt || expiresAt <= this.now()) throw new Error('XQuartz installation approval is missing or expired');
    this.owner = owner;
  }

  release(owner) {
    if (this.owner === owner) this.owner = '';
  }

  get busy() {
    return Boolean(this.owner);
  }
}

module.exports = {
  XQUARTZ_EXECUTABLES,
  HOMEBREW_EXECUTABLES,
  firstExecutable,
  getRuntimeExecutables,
  getHomebrewExecutable,
  getXQuartzAppPath,
  getX11Display,
  InstallAuthorizationGate
};
