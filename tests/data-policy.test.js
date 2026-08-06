const test = require('node:test');
const assert = require('node:assert/strict');
const {
  sanitizeDataPatch,
  prepareTunnelForSave,
  prepareMacroForSave,
  assertSessionDeletable,
  assertSessionSaveAllowed,
  prepareFolderForSave,
  prepareSessionMove,
  prepareFolderDelete
} = require('../electron/data-policy');

const current = {
  sessions: [{ id: 'ssh-session', type: 'ssh', host: 'example.com' }],
  settings: {
    shell: '/bin/zsh', fontFamily: 'Menlo', fontSize: 13, scrollback: 10000,
    keepAlive: 30, confirmPaste: true, showHiddenFiles: false
  }
};

test('allows validated settings and recent updates but rejects executable record patches', () => {
  const settings = sanitizeDataPatch(current, { settings: { ...current.settings, fontSize: 14 } });
  assert.equal(settings.settings.fontSize, 14);
  const recent = sanitizeDataPatch(current, { recent: [{ id: 'ssh-session', openedAt: 123 }] });
  assert.deepEqual(recent.recent, [{ id: 'ssh-session', openedAt: 123 }]);
  assert.throws(() => sanitizeDataPatch(current, { sessions: [] }), /dedicated save API/);
  assert.throws(() => sanitizeDataPatch(current, { recent: [{ id: 'unknown', openedAt: 123 }] }), /Invalid recent/);
  assert.throws(() => sanitizeDataPatch(current, { settings: { ...current.settings, shell: 'relative/zsh' } }), /default shell/);
  const paneSizes = sanitizeDataPatch(current, { settings: { ...current.settings, sidebarWidth: 320, sftpWidth: 440 } });
  assert.equal(paneSizes.settings.sidebarWidth, 320);
  assert.equal(paneSizes.settings.sftpWidth, 440);
  assert.throws(() => sanitizeDataPatch(current, { settings: { ...current.settings, sidebarWidth: 80 } }), /sidebar width/);
  assert.throws(() => sanitizeDataPatch(current, { settings: { ...current.settings, sftpWidth: 900 } }), /file workspace width/);
});

test('validates dedicated tunnel and macro saves and clears their review gate', () => {
  const tunnel = prepareTunnelForSave(current, { id: 'tunnel-1', name: 'SOCKS', type: 'dynamic', sessionId: 'ssh-session', bindAddress: '127.0.0.1', localPort: 1080, requiresReview: true });
  assert.equal(tunnel.requiresReview, false);
  assert.throws(() => prepareTunnelForSave(current, { id: 'tunnel-2', name: 'Bad', type: 'dynamic', sessionId: 'missing', bindAddress: '127.0.0.1', localPort: 1080 }), /stored SSH/);
  const macro = prepareMacroForSave({ id: 'macro-1', name: 'Checked', content: '@send QQ==', requiresReview: true });
  assert.deepEqual(macro, { id: 'macro-1', name: 'Checked', content: '@send QQ==', requiresReview: false });
});

test('preserves the local target host when saving a remote forwarding tunnel', () => {
  const tunnel = prepareTunnelForSave(current, {
    id: 'tunnel-remote', name: 'Remote app', type: 'remote', sessionId: 'ssh-session',
    bindAddress: '127.0.0.1', localHost: 'app.internal', localPort: 3000, remotePort: 19090
  });
  assert.equal(tunnel.localHost, 'app.internal');
  assert.equal(tunnel.remoteHost, undefined);
});

test('prevents deleting sessions that are still referenced by tunnels', () => {
  assert.throws(() => assertSessionDeletable({ tunnels: [{ id: 'tunnel-1', sessionId: 'ssh-session' }] }, 'ssh-session'), /linked tunnel/);
  assert.equal(assertSessionDeletable({ tunnels: [] }, 'ssh-session'), true);
});

test('prevents changing a tunnel session to an incompatible protocol', () => {
  const data = { tunnels: [{ id: 'tunnel-1', sessionId: 'ssh-session' }] };
  assert.throws(() => assertSessionSaveAllowed(data, { id: 'ssh-session', type: 'local' }), /must remain SSH or SFTP/);
  assert.equal(assertSessionSaveAllowed(data, { id: 'ssh-session', type: 'sftp' }), true);
  assert.equal(assertSessionSaveAllowed(data, { id: 'other-session', type: 'local' }), true);
});

test('validates folder creation, rename, duplicates, and session folder references', () => {
  const data = { ...current, folders: [{ id: 'production', name: 'Production', color: '#112233' }] };
  assert.deepEqual(prepareFolderForSave(data, { name: 'Staging' }, 'generated-folder'), { id: 'generated-folder', name: 'Staging' });
  assert.deepEqual(prepareFolderForSave(data, { id: 'production', name: 'Prod' }, 'unused'), { id: 'production', name: 'Prod', color: '#112233' });
  assert.throws(() => prepareFolderForSave(data, { name: 'production' }, 'duplicate'), /already exists/);
  assert.throws(() => prepareFolderForSave(data, { name: 'x'.repeat(129) }, 'too-long'), /folder name/);
  assert.equal(assertSessionSaveAllowed(data, { id: 'new-session', type: 'ssh', folderId: 'production' }), true);
  assert.throws(() => assertSessionSaveAllowed(data, { id: 'new-session', type: 'ssh', folderId: 'missing' }), /does not exist/);
});

test('moves sessions between folders and ungroups them when a folder is deleted', () => {
  const data = {
    sessions: [{ id: 'server-1', name: 'Server', type: 'ssh', folderId: 'production' }],
    folders: [{ id: 'production', name: 'Production' }, { id: 'child', name: 'Child', parentId: 'production' }, { id: 'staging', name: 'Staging' }]
  };
  const moved = prepareSessionMove(data, { sessionId: 'server-1', folderId: 'staging' });
  assert.equal(moved.folderId, 'staging');
  assert.throws(() => prepareSessionMove(data, { sessionId: 'server-1', folderId: 'missing' }), /does not exist/);
  const deleted = prepareFolderDelete(data, 'production');
  assert.deepEqual(deleted.folders.map(folder => folder.id), ['child', 'staging']);
  assert.equal(deleted.folders[0].parentId, undefined);
  assert.equal(deleted.sessions[0].folderId, undefined);
});
