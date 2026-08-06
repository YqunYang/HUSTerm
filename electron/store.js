const fs = require('node:fs');
const path = require('node:path');
const { safeStorage } = require('electron');
const { sanitizeImportedSession, sanitizeImportedFolder, sanitizeImportedTunnel, sanitizeImportedMacro } = require('./session-importers');

const DEFAULT_DATA = {
  version: 2,
  sessions: [],
  folders: [],
  tunnels: [],
  macros: [],
  knownHosts: {},
  settings: {
    theme: 'dark',
    shell: process.env.SHELL || '/bin/zsh',
    fontSize: 13,
    fontFamily: 'SFMono-Regular, Menlo, Monaco, monospace',
    scrollback: 10000,
    confirmPaste: true,
    keepAlive: 30,
    showHiddenFiles: false,
    sidebarWidth: 268,
    sftpWidth: 360
  },
  recent: []
};

function keepValid(items, sanitize) {
  if (!Array.isArray(items)) return [];
  const valid = [];
  for (const item of items) {
    try { valid.push(sanitize(item)); } catch { /* Invalid persisted entries are quarantined by omission. */ }
  }
  return valid;
}

function migrateData(input) {
  const sourceVersion = Number(input?.version || 0);
  const data = { ...structuredClone(DEFAULT_DATA), ...(input && typeof input === 'object' ? input : {}) };
  data.sessions = Array.isArray(data.sessions) ? data.sessions.flatMap(session => {
    if (!session?.importedAt || session.requiresReview === false) return [{ ...session, ...(session?.importedAt ? { imported: true } : {}) }];
    try { return [{ ...sanitizeImportedSession(session), imported: true }]; } catch { return []; }
  }) : [];
  if (sourceVersion < 2) {
    data.folders = keepValid(data.folders, sanitizeImportedFolder);
    data.tunnels = keepValid(data.tunnels, sanitizeImportedTunnel);
    data.macros = keepValid(data.macros, sanitizeImportedMacro);
  }
  data.version = 2;
  return data;
}

function migrateLegacyStoreFiles(userDataPath, legacyUserDataPath) {
  if (!legacyUserDataPath || path.resolve(userDataPath) === path.resolve(legacyUserDataPath)) return false;
  const files = [
    ['relaydeck.json', 'husterm.json'],
    ['relaydeck.json.bak', 'husterm.json.bak'],
    ['relaydeck-secrets.json', 'husterm-secrets.json'],
    ['relaydeck-secrets.json.bak', 'husterm-secrets.json.bak']
  ];
  let migrated = false;
  for (const [legacyName, nextName] of files) {
    const source = path.join(legacyUserDataPath, legacyName);
    const target = path.join(userDataPath, nextName);
    if (!fs.existsSync(source) || fs.existsSync(target)) continue;
    fs.mkdirSync(userDataPath, { recursive: true, mode: 0o700 });
    fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(target, 0o600);
    migrated = true;
  }
  return migrated;
}

class JsonStore {
  constructor(userDataPath) {
    this.dataPath = path.join(userDataPath, 'husterm.json');
    this.secretPath = path.join(userDataPath, 'husterm-secrets.json');
    this.data = structuredClone(DEFAULT_DATA);
    this.secrets = {};
    this.load();
  }

  load() {
    const persisted = this.readJson(this.dataPath, {});
    this.data = migrateData(persisted);
    this.secrets = this.readJson(this.secretPath, {});
    if (persisted.version !== this.data.version) this.writeJson(this.dataPath, this.data);
  }

  readJson(file, fallback) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      if (error?.code === 'ENOENT') return fallback;
      const corruptPath = `${file}.corrupt-${Date.now()}`;
      try { fs.renameSync(file, corruptPath); } catch { /* Preserve the original when possible. */ }
      const backupPath = `${file}.bak`;
      try {
        const recovered = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
        fs.copyFileSync(backupPath, file);
        fs.chmodSync(file, 0o600);
        console.error(`Recovered invalid HUSTerm data from ${backupPath}; original preserved at ${corruptPath}`);
        return recovered;
      } catch {
        console.error(`Unable to parse HUSTerm data; original preserved at ${corruptPath}`);
      }
      return fallback;
    }
  }

  writeJson(file, value) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(value, null, 2), { mode: 0o600 });
    if (fs.existsSync(file)) {
      try {
        JSON.parse(fs.readFileSync(file, 'utf8'));
        fs.copyFileSync(file, `${file}.bak`);
        fs.chmodSync(`${file}.bak`, 0o600);
      } catch { /* Never replace a known-good backup with invalid data. */ }
    }
    fs.renameSync(temp, file);
    fs.chmodSync(file, 0o600);
  }

  snapshot() {
    return structuredClone(this.data);
  }

  saveData(next) {
    this.data = { ...this.data, ...next };
    this.writeJson(this.dataPath, this.data);
    return this.snapshot();
  }

  setSecret(id, secret) {
    if (!secret) {
      delete this.secrets[id];
    } else {
      if (!safeStorage.isEncryptionAvailable()) {
        throw new Error('macOS Keychain encryption is unavailable');
      }
      this.secrets[id] = safeStorage.encryptString(secret).toString('base64');
    }
    this.writeJson(this.secretPath, this.secrets);
  }

  getSecret(id) {
    const encoded = this.secrets[id];
    if (!encoded || !safeStorage.isEncryptionAvailable()) return '';
    try {
      return safeStorage.decryptString(Buffer.from(encoded, 'base64'));
    } catch {
      return '';
    }
  }

  deleteSecret(id) {
    delete this.secrets[id];
    this.writeJson(this.secretPath, this.secrets);
  }
}

module.exports = { JsonStore, DEFAULT_DATA, migrateData, migrateLegacyStoreFiles };
