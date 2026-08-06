const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const { validateSshHost, validateSshUsername, validateJumpHosts } = require('./ssh-policy');
const { validatePortRange } = require('./network-utils');

const SESSION_TYPES = new Set(['ssh', 'sftp', 'telnet', 'rsh', 'mosh', 'rdp', 'vnc', 'ftp', 'xdmcp', 'serial', 'local', 'file', 'browser', 'wsl', 'aws-s3']);
const HOST_SESSION_TYPES = new Set(['ssh', 'sftp', 'telnet', 'rsh', 'mosh', 'rdp', 'vnc', 'ftp', 'xdmcp']);
const LOCAL_ACTION_TYPES = new Set(['serial', 'local', 'file', 'browser', 'wsl', 'aws-s3']);
const SAFE_ID = /^[a-zA-Z0-9._:-]{1,128}$/;

function boundedText(value, label, maximum = 256, required = false) {
  const text = typeof value === 'string' ? value.trim() : '';
  if ((required && !text) || text.length > maximum || text.includes('\0')) throw new Error(`Invalid imported ${label}`);
  return text;
}

function safeImportedId(value, label) {
  const id = boundedText(value, `${label} id`, 128, true);
  if (!SAFE_ID.test(id)) throw new Error(`Invalid imported ${label} id`);
  return id;
}

function validateSessionSchema(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid session');
  const session = { ...input, type: String(input.type || 'ssh').toLowerCase() };
  if (!SESSION_TYPES.has(session.type)) throw new Error(`Unsupported session type: ${session.type}`);
  if (HOST_SESSION_TYPES.has(session.type)) {
    session.host = validateSshHost(session.host);
    if (session.port !== undefined && session.port !== '') {
      const port = Number(session.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid session port');
      session.port = port;
    }
  }
  if (session.jumpHost) session.jumpHost = validateJumpHosts(session.jumpHost);
  if (session.imported !== undefined && typeof session.imported !== 'boolean') throw new Error('Invalid imported session marker');
  if (session.type === 'serial' && session.serialPath && !String(session.serialPath).startsWith('/dev/')) throw new Error('Serial device must be under /dev');
  if (session.type === 'file' && session.localPath && !path.isAbsolute(session.localPath)) throw new Error('File session path must be absolute');
  if (session.type === 'browser' && session.url) {
    const url = new URL(session.url);
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Browser session requires an HTTP(S) URL');
  }
  if (session.type === 'wsl' && session.distribution && !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(session.distribution)) throw new Error('Invalid container name');
  return session;
}

function sanitizeImportedSession(input) {
  const session = validateSessionSchema(input);

  // Imported files are data, not authority to load native libraries or supply OpenSSH arguments.
  delete session.pkcs11Provider;
  delete session.privateKey;
  delete session.extraArgs;

  const containsAction = LOCAL_ACTION_TYPES.has(session.type) || Boolean(
    session.command || session.localPath || session.url || session.serialPath || session.distribution || session.awsProfile ||
    session.identityFile || session.certificateFile
  );
  if (containsAction) session.requiresReview = true;
  return session;
}

function sanitizeImportedFolder(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid imported folder');
  const folder = {
    id: safeImportedId(input.id, 'folder'),
    name: boundedText(input.name, 'folder name', 128, true)
  };
  if (input.parentId) folder.parentId = safeImportedId(input.parentId, 'folder parent');
  if (typeof input.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(input.color)) folder.color = input.color;
  return folder;
}

function sanitizeImportedTunnel(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid imported tunnel');
  const type = boundedText(input.type, 'tunnel type', 16, true).toLowerCase();
  if (!['local', 'remote', 'dynamic'].includes(type)) throw new Error('Invalid imported tunnel type');
  const bindAddress = boundedText(input.bindAddress || '127.0.0.1', 'tunnel bind address', 45, true);
  if (!net.isIP(bindAddress)) throw new Error('Invalid imported tunnel bind address');
  const tunnel = {
    id: safeImportedId(input.id, 'tunnel'),
    name: boundedText(input.name, 'tunnel name', 128, true),
    type,
    sessionId: safeImportedId(input.sessionId, 'tunnel session'),
    bindAddress,
    localPort: validatePortRange(input.localPort, input.localPort).start,
    requiresReview: true
  };
  if (type === 'local') {
    tunnel.remoteHost = validateSshHost(input.remoteHost);
    tunnel.remotePort = validatePortRange(input.remotePort, input.remotePort).start;
  } else if (type === 'remote') {
    tunnel.localHost = validateSshHost(input.localHost || '127.0.0.1');
    tunnel.remotePort = validatePortRange(input.remotePort, input.remotePort).start;
  }
  return tunnel;
}

function sanitizeImportedMacro(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid imported macro');
  const content = typeof input.content === 'string' ? input.content : '';
  if (Buffer.byteLength(content, 'utf8') > 1024 * 1024 || content.includes('\0')) throw new Error('Invalid imported macro content');
  return {
    id: safeImportedId(input.id, 'macro'),
    name: boundedText(input.name, 'macro name', 128, true),
    content,
    requiresReview: true
  };
}

function deduplicateImportedSessions(existingSessions, importedRecords) {
  const sessionKey = session => `${session.type}:${session.username || ''}@${session.host || ''}:${session.port || ''}:${session.name}`;
  const existingByKey = new Map(existingSessions.map(session => [sessionKey(session), session.id]));
  const sourceIdMap = new Map();
  const newSessions = [];
  for (const record of importedRecords) {
    const key = sessionKey(record.session);
    const existingId = existingByKey.get(key);
    const targetId = existingId || record.session.id;
    if (record.sourceId) sourceIdMap.set(record.sourceId, targetId);
    if (existingId) continue;
    newSessions.push(record.session);
    existingByKey.set(key, record.session.id);
  }
  return { newSessions, sourceIdMap };
}

function parseCsvRows(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quoted) {
      if (char === '"' && text[index + 1] === '"') { field += '"'; index += 1; }
      else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"') quoted = true;
    else if (char === ',') { row.push(field); field = ''; }
    else if (char === '\n') { row.push(field.replace(/\r$/, '')); rows.push(row); row = []; field = ''; }
    else field += char;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  if (quoted) throw new Error('Unterminated quoted CSV field');
  return rows;
}

function parseCsvSessions(text) {
  const rows = parseCsvRows(text).filter(row => row.some(field => field.trim()));
  if (!rows.length) return [];
  const headers = rows.shift().map(header => header.trim().toLowerCase().replace(/[ _-]/g, ''));
  const get = (row, names) => {
    const index = headers.findIndex(header => names.includes(header));
    return index >= 0 ? row[index]?.trim() || '' : '';
  };
  return rows.map(row => {
    const type = (get(row, ['type', 'protocol', 'sessiontype']) || 'ssh').toLowerCase();
    const host = get(row, ['host', 'hostname', 'remotehost', 'server']);
    return {
      name: get(row, ['name', 'session', 'sessionname']) || host,
      type,
      host,
      port: Number(get(row, ['port'])) || undefined,
      username: get(row, ['username', 'user', 'login']),
      identityFile: get(row, ['identityfile', 'privatekey', 'keyfile']),
      jumpHost: get(row, ['jumphost', 'proxyjump', 'gateway']),
      folderName: get(row, ['folder', 'group'])
    };
  }).filter(session => session.name && (session.host || ['local', 'file', 'browser'].includes(session.type)));
}

function parseOpenSshConfig(text) {
  const sessions = [];
  let current = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/\s+#.*$/, '').trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^(\S+)\s*[= ]\s*(.*)$/);
    if (!match) continue;
    const key = match[1].toLowerCase();
    const value = match[2].trim().replace(/^"|"$/g, '');
    if (key === 'host') {
      if (current) sessions.push(current);
      const alias = value.split(/\s+/).find(item => !/[*!?]/.test(item));
      current = alias ? { name: alias, type: 'ssh', host: alias } : null;
      continue;
    }
    if (!current) continue;
    if (key === 'hostname') current.host = value;
    if (key === 'user') current.username = value;
    if (key === 'port') current.port = Number(value) || 22;
    if (key === 'identityfile') current.identityFile = value.replace(/^~(?=\/)/, process.env.HOME || '~');
    if (key === 'proxyjump') current.jumpHost = value;
    if (key === 'forwardagent') current.agentForwarding = /^(yes|true)$/i.test(value);
    if (key === 'compression') current.compression = /^(yes|true)$/i.test(value);
    if (key === 'serveraliveinterval') current.keepAlive = Number(value) || undefined;
  }
  if (current) sessions.push(current);
  return sessions.filter(session => session.host);
}

function decodeRegistryString(value) {
  const quoted = value.match(/^"(.*)"$/)?.[1] ?? value;
  return quoted.replace(/\\\\/g, '\\').replace(/\\"/g, '"');
}

function parsePuttyRegistry(text) {
  const sessions = [];
  let current = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const section = rawLine.match(/^\[HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\(.+)]$/i);
    if (section) {
      if (current) sessions.push(current);
      let name = section[1];
      try { name = decodeURIComponent(name); } catch { /* Keep original registry key. */ }
      current = { name, type: 'ssh', host: name };
      continue;
    }
    if (!current) continue;
    const value = rawLine.match(/^"([^"]+)"=(.*)$/);
    if (!value) continue;
    const key = value[1].toLowerCase();
    const data = value[2].startsWith('dword:') ? parseInt(value[2].slice(6), 16) : decodeRegistryString(value[2]);
    if (key === 'hostname') current.host = data;
    if (key === 'username') current.username = data;
    if (key === 'portnumber') current.port = Number(data);
    if (key === 'protocol') current.type = String(data).toLowerCase() === 'raw' ? 'telnet' : String(data).toLowerCase();
    if (key === 'publickeyfile') current.identityFile = data;
    if (key === 'compression') current.compression = Boolean(data);
  }
  if (current) sessions.push(current);
  return sessions.filter(session => session.host);
}

function decodeMobaXtermText(input) {
  if (typeof input === 'string') return input.replace(/^\uFEFF/, '');
  const buffer = Buffer.from(input);
  if (buffer.length > 10 * 1024 * 1024) throw new Error('MobaXterm session file exceeds 10 MB');
  if (buffer.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))) return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(3));
  if (buffer.subarray(0, 2).equals(Buffer.from([0xff, 0xfe]))) return new TextDecoder('utf-16le', { fatal: true }).decode(buffer.subarray(2));
  if (buffer.subarray(0, 2).equals(Buffer.from([0xfe, 0xff]))) return new TextDecoder('utf-16be', { fatal: true }).decode(buffer.subarray(2));
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buffer); }
  catch { return new TextDecoder('gb18030', { fatal: true }).decode(buffer); }
}

function resolveImportedIdentityFile(value, homeDirectory, fileSystem = fs) {
  const original = typeof value === 'string' ? value.trim() : '';
  if (!/^[a-zA-Z]:[\\/]/.test(original) || !homeDirectory) return original;
  const filename = path.win32.basename(original);
  if (!filename || filename === '.' || filename === '..' || filename.length > 255 || filename.includes('\0')) return original;
  // MobaXterm stores Windows paths. On macOS users commonly keep the matching
  // key one or two folders below Desktop (for example Desktop/Work/keys).
  // Search only user-owned, mode-600 regular files and keep the traversal small.
  const directories = ['.ssh', 'Desktop', 'Documents', 'Downloads'].map(directory => path.join(homeDirectory, directory));
  const isPrivateKey = (candidate, expectedDirectory) => {
    try {
      if (fileSystem.lstatSync(candidate).isSymbolicLink()) return '';
      const resolved = fileSystem.realpathSync(candidate);
      const stat = fileSystem.statSync(resolved);
      const ownedByUser = typeof process.getuid !== 'function' || stat.uid === process.getuid();
      const resolvedDirectory = fileSystem.realpathSync(expectedDirectory);
      if (path.dirname(resolved) !== resolvedDirectory || !stat.isFile() || stat.size <= 0 || stat.size > 1024 * 1024 || (stat.mode & 0o777) !== 0o600 || !ownedByUser) return '';
      return resolved;
    } catch { return ''; }
  };
  let visited = 0;
  for (const directory of directories) {
    let root;
    try { root = fileSystem.realpathSync(directory); } catch { continue; }
    const direct = isPrivateKey(path.join(root, filename), root);
    if (direct) return direct;
    const pending = [{ directory: root, depth: 0 }];
    while (pending.length && visited < 2000) {
      const current = pending.shift();
      if (current.depth >= 4) continue;
      let entries;
      try { entries = fileSystem.readdirSync(current.directory, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        if (++visited >= 2000) break;
        const candidate = path.join(current.directory, entry.name);
        if (entry.isFile?.() && entry.name === filename) {
          const resolved = isPrivateKey(candidate, current.directory);
          if (resolved) return resolved;
        } else if (entry.isDirectory?.() && !entry.isSymbolicLink?.()) {
          pending.push({ directory: candidate, depth: current.depth + 1 });
        }
      }
    }
  }
  return original;
}

function repairImportedIdentityPaths(data, homeDirectory, fileSystem = fs) {
  const importedFolders = new Map((data.folders || []).filter(folder => folder.importedAt).map(folder => [folder.id, folder.importedAt]));
  let changed = false;
  const sessions = (data.sessions || []).map(session => {
    const inheritedImportedAt = !session.importedAt ? importedFolders.get(session.folderId) : undefined;
    let next = session;
    if (inheritedImportedAt && session.identityFile) {
      next = { ...session, importedAt: inheritedImportedAt, requiresReview: true };
      changed = true;
    }
    if (!next.importedAt || !next.requiresReview) return next;
    const identityFile = resolveImportedIdentityFile(next.identityFile, homeDirectory, fileSystem);
    if (!identityFile || identityFile === next.identityFile) return next;
    changed = true;
    return { ...next, identityFile };
  });
  return { sessions, changed };
}

function parseMobaXtermSessions(input) {
  const text = decodeMobaXtermText(input);
  if (!/^\s*\[Bookmarks\]\s*$/im.test(text)) throw new Error('Invalid MobaXterm sessions file');
  const sessions = [];
  const folders = [];
  const folderIds = new Map();
  let activeFolderId;
  let unsupported = 0;
  let malformed = 0;
  let inBookmarks = false;

  const ensureFolderPath = value => {
    let parentId;
    let key = '';
    for (const rawName of String(value || '').split(/[\\/]+/).filter(Boolean)) {
      const name = boundedText(rawName, 'folder name', 128, true);
      key = key ? `${key}/${name}` : name;
      if (!folderIds.has(key)) {
        const id = `mxt-folder-${folders.length + 1}`;
        folders.push({ id, name, ...(parentId ? { parentId } : {}) });
        folderIds.set(key, id);
      }
      parentId = folderIds.get(key);
    }
    return parentId;
  };

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    const section = line.match(/^\[([^\]]+)]$/);
    if (section) {
      inBookmarks = section[1].trim().toLowerCase() === 'bookmarks';
      continue;
    }
    if (!inBookmarks || !line || line.startsWith(';') || line.startsWith('#') || !line.includes('=')) continue;
    const separator = line.indexOf('=');
    const key = line.slice(0, separator).trim();
    const value = line.slice(separator + 1);
    if (/^SubRep$/i.test(key)) {
      activeFolderId = ensureFolderPath(value.trim());
      continue;
    }
    if (/^ImgNum$/i.test(key)) continue;
    const fields = value.split('%');
    if (!/^#\d+#\d+$/.test(fields[0] || '')) {
      malformed += 1;
      continue;
    }
    if (!/^#\d+#0$/.test(fields[0])) {
      unsupported += 1;
      continue;
    }
    const name = boundedText(key, 'session name', 128, true);
    const host = validateSshHost(fields[1]);
    const portText = fields[2]?.trim() || '';
    if (portText && !/^\d{1,5}$/.test(portText)) throw new Error('Invalid MobaXterm SSH port');
    const port = portText ? validatePortRange(Number(portText), Number(portText)).start : 22;
    const username = validateSshUsername(fields[3]);
    const gatewayHost = boundedText(fields[8], 'SSH gateway host', 253);
    const gatewayPortText = fields[9]?.trim() || '';
    const gatewayUsername = validateSshUsername(fields[10]);
    let jumpHost = '';
    if (gatewayHost || gatewayPortText || gatewayUsername) {
      if (!gatewayHost) throw new Error('Invalid MobaXterm SSH gateway host');
      const validatedGatewayHost = validateSshHost(gatewayHost);
      if (gatewayPortText && !/^\d{1,5}$/.test(gatewayPortText)) throw new Error('Invalid MobaXterm SSH gateway port');
      const gatewayPort = gatewayPortText ? validatePortRange(Number(gatewayPortText), Number(gatewayPortText)).start : 22;
      jumpHost = validateJumpHosts(`${gatewayUsername ? `${gatewayUsername}@` : ''}${validatedGatewayHost}:${gatewayPort}`);
    }
    const sessionIdentityFile = boundedText(fields[14], 'identity file', 1024);
    const gatewayIdentityFile = boundedText(fields[15], 'SSH gateway identity file', 1024);
    if (sessionIdentityFile && gatewayIdentityFile && sessionIdentityFile !== gatewayIdentityFile) {
      throw new Error('MobaXterm session uses different destination and gateway identity files');
    }
    const identityFile = sessionIdentityFile || gatewayIdentityFile;
    sessions.push({
      name,
      type: 'ssh',
      host,
      port,
      username,
      ...(identityFile ? { identityFile } : {}),
      ...(jumpHost ? { jumpHost } : {}),
      ...(activeFolderId ? { folderId: activeFolderId } : {})
    });
  }
  if (malformed) throw new Error(`This MobaXterm file contains ${malformed} malformed bookmark entr${malformed === 1 ? 'y' : 'ies'}`);
  if (unsupported) throw new Error(`This MobaXterm file contains ${unsupported} unsupported session type(s)`);
  if (!sessions.length) throw new Error('No supported MobaXterm sessions were found');
  return { sessions, folders };
}

function parseSessionFile(filePath, input) {
  const extension = path.extname(filePath).toLowerCase();
  if (extension === '.mxtsessions') return parseMobaXtermSessions(input);
  const text = Buffer.isBuffer(input) ? input.toString('utf8') : String(input);
  if (extension === '.csv') return { sessions: parseCsvSessions(text) };
  if (extension === '.reg') return { sessions: parsePuttyRegistry(text) };
  if (extension === '.json') return JSON.parse(text);
  return { sessions: parseOpenSshConfig(text) };
}

module.exports = {
  SESSION_TYPES,
  validateSessionSchema,
  sanitizeImportedSession,
  sanitizeImportedFolder,
  sanitizeImportedTunnel,
  sanitizeImportedMacro,
  deduplicateImportedSessions,
  parseCsvRows,
  parseCsvSessions,
  parseOpenSshConfig,
  parsePuttyRegistry,
  decodeMobaXtermText,
  resolveImportedIdentityFile,
  repairImportedIdentityPaths,
  parseMobaXtermSessions,
  parseSessionFile
};
