const SAFE_FLAGS = new Set(['-4', '-6', '-C', '-A', '-a', '-q', '-v', '-vv', '-vvv']);
const SAFE_OPTIONS = new Set([
  'AddressFamily', 'ConnectTimeout', 'ConnectionAttempts', 'IPQoS', 'LogLevel',
  'PreferredAuthentications', 'ServerAliveCountMax', 'ServerAliveInterval',
  'StrictHostKeyChecking', 'TCPKeepAlive', 'VerifyHostKeyDNS'
]);

function parseSafeExtraArgs(raw = '') {
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  const result = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (SAFE_FLAGS.has(token)) {
      result.push(token);
      continue;
    }
    if (token === '-o' && tokens[index + 1]) {
      const option = tokens[index + 1];
      const key = option.split('=', 1)[0];
      if (!SAFE_OPTIONS.has(key)) throw new Error(`Unsafe or unsupported SSH option: ${key}`);
      result.push('-o', option);
      index += 1;
      continue;
    }
    throw new Error(`Unsafe or unsupported SSH argument: ${token}`);
  }
  return result;
}

function validateSshHost(host) {
  if (typeof host !== 'string' || !host.trim()) throw new Error('SSH host is required');
  const normalized = host.trim();
  if (net.isIP(normalized)) return normalized;
  if (normalized.startsWith('-') || normalized.length > 253 || !/^[a-zA-Z0-9_](?:[a-zA-Z0-9._-]*[a-zA-Z0-9_])?$/.test(normalized)) {
    throw new Error('Invalid SSH host');
  }
  return normalized;
}

function validateSshUsername(username = '') {
  if (!username) return '';
  const normalized = String(username).trim();
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,63}$/.test(normalized)) throw new Error('Invalid SSH username');
  return normalized;
}

function validateJumpHosts(value = '') {
  if (!value) return '';
  const normalized = String(value).trim();
  if (!/^[a-zA-Z0-9._@,:\[\]-]+$/.test(normalized)) throw new Error('Invalid SSH jump host');
  const hops = normalized.split(',');
  if (hops.length > 8) throw new Error('Too many SSH jump hosts');
  for (const hop of hops) {
    const match = hop.match(/^(?:([a-zA-Z0-9_][a-zA-Z0-9._-]{0,63})@)?(\[[0-9a-fA-F:]+]|[a-zA-Z0-9_][a-zA-Z0-9._-]*)(?::(\d{1,5}))?$/);
    if (!match) throw new Error('Invalid SSH jump host');
    const host = match[2].replace(/^\[|\]$/g, '');
    validateSshHost(host);
    if (match[3] && (Number(match[3]) < 1 || Number(match[3]) > 65535)) throw new Error('Invalid SSH jump host port');
  }
  return normalized;
}

function parseJumpHosts(value) {
  const normalized = validateJumpHosts(value);
  if (!normalized) return [];
  return normalized.split(',').map(hop => {
    const match = hop.match(/^(?:([a-zA-Z0-9_][a-zA-Z0-9._-]{0,63})@)?(\[[0-9a-fA-F:]+]|[a-zA-Z0-9_][a-zA-Z0-9._-]*)(?::(\d{1,5}))?$/);
    if (!match) throw new Error('Invalid SSH jump host');
    return {
      username: match[1] || '',
      host: match[2].replace(/^\[|\]$/g, ''),
      port: Number(match[3] || 22)
    };
  });
}

function parseSingleJumpHost(value) {
  const jumps = parseJumpHosts(value);
  if (jumps.length !== 1) throw new Error('Exactly one SSH jump host is required');
  return jumps[0];
}

function hostAuthority(host, port = 22) {
  const normalizedHost = validateSshHost(host);
  const numericPort = Number(port || 22);
  if (!Number.isInteger(numericPort) || numericPort < 1 || numericPort > 65535) throw new Error('Invalid SSH port');
  return `${normalizedHost.toLowerCase()}:${numericPort}`;
}

function validateAlgorithmList(value, label = 'SSH algorithm list') {
  if (!value) return '';
  const normalized = String(value).replace(/\s+/g, '');
  if (!/^[a-zA-Z0-9@._+,-]+$/.test(normalized)) throw new Error(`Invalid ${label}`);
  return normalized;
}

function validateProxy(session) {
  if (!session.proxyType || session.proxyType === 'none') return null;
  const host = String(session.proxyHost || '').trim();
  const port = Number(session.proxyPort);
  if (!/^[a-zA-Z0-9._:-]+$/.test(host) || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid SSH proxy');
  const modes = { http: 'connect', socks4: '4', socks5: '5' };
  if (!modes[session.proxyType]) throw new Error('Unsupported SSH proxy type');
  return { host, port, netcatMode: modes[session.proxyType] };
}

module.exports = { parseSafeExtraArgs, hostAuthority, validateSshHost, validateSshUsername, validateJumpHosts, parseJumpHosts, parseSingleJumpHost, validateAlgorithmList, validateProxy, SAFE_FLAGS, SAFE_OPTIONS };
const net = require('node:net');
