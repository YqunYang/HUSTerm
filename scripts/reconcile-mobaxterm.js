const fs = require('node:fs');
const path = require('node:path');
const { parseSessionFile } = require('../electron/session-importers');

const [sourcePath, identityPath, dataPath] = process.argv.slice(2);
if (!sourcePath || !identityPath || !dataPath) {
  throw new Error('Usage: node scripts/reconcile-mobaxterm.js <sessions.mxtsessions> <identity.pem> <husterm.json>');
}

const resolvedIdentity = fs.realpathSync(identityPath);
const identityStat = fs.statSync(resolvedIdentity);
const ownedByUser = typeof process.getuid !== 'function' || identityStat.uid === process.getuid();
if (!identityStat.isFile() || identityStat.size < 1 || identityStat.size > 1024 * 1024 || (identityStat.mode & 0o777) !== 0o600 || !ownedByUser) {
  throw new Error('Identity file must be an owned regular file up to 1 MB with mode 0600');
}

const imported = parseSessionFile(sourcePath, fs.readFileSync(sourcePath));
const data = JSON.parse(fs.readFileSync(dataPath, 'utf8'));
const sessionKey = session => `${session.type}:${session.username || ''}@${session.host || ''}:${session.port || 22}:${session.name || ''}`;
const sourceByKey = new Map(imported.sessions.map(session => [sessionKey(session), session]));
let updated = 0;
let jumpHosts = 0;
const importedAt = Date.now();
const sessions = (data.sessions || []).map(session => {
  const source = sourceByKey.get(sessionKey(session));
  if (!source) return session;
  updated += 1;
  if (source.jumpHost) jumpHosts += 1;
  const next = {
    ...session,
    identityFile: resolvedIdentity,
    imported: true,
    importedAt: session.importedAt || importedAt,
    requiresReview: true
  };
  if (source.jumpHost) next.jumpHost = source.jumpHost;
  else delete next.jumpHost;
  return next;
});
if (updated !== imported.sessions.length) throw new Error(`Matched ${updated} of ${imported.sessions.length} imported sessions; no data was changed`);

const backupPath = `${dataPath}.before-mobaxterm-reconcile-${Date.now()}`;
fs.copyFileSync(dataPath, backupPath, fs.constants.COPYFILE_EXCL);
fs.chmodSync(backupPath, 0o600);
const temporary = `${dataPath}.reconcile.tmp`;
fs.writeFileSync(temporary, JSON.stringify({ ...data, sessions }, null, 2), { mode: 0o600 });
fs.renameSync(temporary, dataPath);
fs.chmodSync(dataPath, 0o600);
console.log(JSON.stringify({ updated, jumpHosts, backupPath }));
