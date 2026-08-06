const path = require('node:path');
const { sanitizeImportedFolder, sanitizeImportedTunnel, sanitizeImportedMacro } = require('./session-importers');

function sanitizeDataPatch(current, next) {
  if (!next || typeof next !== 'object' || Array.isArray(next)) throw new Error('Invalid data update');
  const keys = Object.keys(next);
  if (keys.some(key => !['settings', 'recent'].includes(key))) throw new Error('Executable records require their dedicated save API');
  const patch = {};
  if (next.settings !== undefined) {
    if (!next.settings || typeof next.settings !== 'object' || Array.isArray(next.settings)) throw new Error('Invalid settings');
    const settings = { ...current.settings, ...next.settings };
    if (typeof settings.shell !== 'string' || !path.isAbsolute(settings.shell) || settings.shell.length > 1024) throw new Error('Invalid default shell');
    if (typeof settings.fontFamily !== 'string' || !settings.fontFamily.trim() || settings.fontFamily.length > 256) throw new Error('Invalid terminal font');
    if (!Number.isInteger(settings.fontSize) || settings.fontSize < 9 || settings.fontSize > 28) throw new Error('Invalid terminal font size');
    if (!Number.isInteger(settings.scrollback) || settings.scrollback < 1000 || settings.scrollback > 100000) throw new Error('Invalid terminal scrollback');
    if (!Number.isInteger(settings.keepAlive) || settings.keepAlive < 0 || settings.keepAlive > 3600) throw new Error('Invalid SSH keepalive');
    if (typeof settings.confirmPaste !== 'boolean' || typeof settings.showHiddenFiles !== 'boolean') throw new Error('Invalid boolean setting');
    if (settings.sidebarWidth !== undefined && (!Number.isInteger(settings.sidebarWidth) || settings.sidebarWidth < 210 || settings.sidebarWidth > 420)) throw new Error('Invalid sidebar width');
    if (settings.sftpWidth !== undefined && (!Number.isInteger(settings.sftpWidth) || settings.sftpWidth < 280 || settings.sftpWidth > 600)) throw new Error('Invalid file workspace width');
    patch.settings = settings;
  }
  if (next.recent !== undefined) {
    if (!Array.isArray(next.recent)) throw new Error('Invalid recent sessions');
    const known = new Set(current.sessions.map(session => session.id));
    patch.recent = next.recent.slice(0, 20).map(item => {
      if (!known.has(item?.id) || !Number.isFinite(item.openedAt)) throw new Error('Invalid recent session');
      return { id: item.id, openedAt: Number(item.openedAt) };
    });
  }
  return patch;
}

function prepareTunnelForSave(data, input) {
  const tunnel = sanitizeImportedTunnel(input);
  const session = data.sessions.find(item => item.id === tunnel.sessionId);
  if (!session || !['ssh', 'sftp'].includes(session.type)) throw new Error('Tunnel requires a stored SSH or SFTP session');
  tunnel.requiresReview = false;
  return tunnel;
}

function prepareMacroForSave(input) {
  const macro = sanitizeImportedMacro(input);
  macro.requiresReview = false;
  return macro;
}

function assertSessionDeletable(data, id) {
  const references = (data.tunnels || []).filter(tunnel => tunnel.sessionId === id);
  if (references.length) throw new Error(`Delete ${references.length} linked tunnel(s) before deleting this session`);
  return true;
}

function assertSessionSaveAllowed(data, session) {
  const references = (data.tunnels || []).filter(tunnel => tunnel.sessionId === session.id);
  if (references.length && !['ssh', 'sftp'].includes(session.type)) {
    throw new Error(`This session must remain SSH or SFTP while used by ${references.length} linked tunnel(s)`);
  }
  if (session.folderId && !(data.folders || []).some(folder => folder.id === session.folderId)) {
    throw new Error('Session folder does not exist');
  }
  return true;
}

function prepareFolderForSave(data, input, generatedId) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid folder');
  const existing = input.id ? (data.folders || []).find(folder => folder.id === input.id) : null;
  if (input.id && !existing) throw new Error('Folder does not exist');
  const folder = sanitizeImportedFolder({ ...(existing || {}), id: existing?.id || generatedId, name: input.name });
  const duplicate = (data.folders || []).some(item => item.id !== folder.id && item.name.localeCompare(folder.name, undefined, { sensitivity: 'accent' }) === 0);
  if (duplicate) throw new Error('A folder with this name already exists');
  return folder;
}

function prepareSessionMove(data, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid session move');
  const session = data.sessions.find(item => item.id === input.sessionId);
  if (!session) throw new Error('Session does not exist');
  const folderId = typeof input.folderId === 'string' ? input.folderId : '';
  if (folderId && !(data.folders || []).some(folder => folder.id === folderId)) throw new Error('Session folder does not exist');
  const moved = { ...session, updatedAt: Date.now() };
  if (folderId) moved.folderId = folderId;
  else delete moved.folderId;
  return moved;
}

function prepareFolderDelete(data, id) {
  if (typeof id !== 'string' || !(data.folders || []).some(folder => folder.id === id)) throw new Error('Folder does not exist');
  return {
    folders: data.folders.filter(folder => folder.id !== id).map(folder => folder.parentId === id ? (() => { const next = { ...folder }; delete next.parentId; return next; })() : folder),
    sessions: data.sessions.map(session => {
      if (session.folderId !== id) return session;
      const next = { ...session, updatedAt: Date.now() };
      delete next.folderId;
      return next;
    })
  };
}

module.exports = {
  sanitizeDataPatch,
  prepareTunnelForSave,
  prepareMacroForSave,
  assertSessionDeletable,
  assertSessionSaveAllowed,
  prepareFolderForSave,
  prepareSessionMove,
  prepareFolderDelete
};
