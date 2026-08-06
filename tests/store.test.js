const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { JsonStore, migrateLegacyStoreFiles } = require('../electron/store');

test('copies legacy RelayDeck data into HUSTerm storage without overwriting new data', t => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'husterm-legacy-store-'));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const legacy = path.join(parent, 'relaydeck');
  const current = path.join(parent, 'husterm');
  fs.mkdirSync(legacy);
  fs.writeFileSync(path.join(legacy, 'relaydeck.json'), JSON.stringify({ version: 2, sessions: [{ id: 'legacy' }] }), { mode: 0o600 });
  fs.writeFileSync(path.join(legacy, 'relaydeck-secrets.json'), JSON.stringify({ legacy: 'encrypted' }), { mode: 0o600 });

  assert.equal(migrateLegacyStoreFiles(current, legacy), true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(current, 'husterm.json'), 'utf8')).sessions[0].id, 'legacy');
  assert.equal(JSON.parse(fs.readFileSync(path.join(current, 'husterm-secrets.json'), 'utf8')).legacy, 'encrypted');
  assert.equal(fs.statSync(path.join(current, 'husterm.json')).mode & 0o777, 0o600);

  fs.writeFileSync(path.join(current, 'husterm.json'), JSON.stringify({ version: 2, sessions: [{ id: 'current' }] }), { mode: 0o600 });
  assert.equal(migrateLegacyStoreFiles(current, legacy), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(current, 'husterm.json'), 'utf8')).sessions[0].id, 'current');
});

test('backs up valid data and recovers it without overwriting a corrupt file', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'husterm-store-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = new JsonStore(directory);
  store.saveData({ sessions: [{ id: 'first', type: 'ssh', name: 'First', host: 'first.example.test' }] });
  store.saveData({ sessions: [{ id: 'second', type: 'ssh', name: 'Second', host: 'second.example.test' }] });

  const dataPath = path.join(directory, 'husterm.json');
  fs.writeFileSync(dataPath, '{broken json', { mode: 0o600 });
  const recovered = new JsonStore(directory);

  assert.equal(recovered.data.sessions[0].id, 'first');
  assert.equal(JSON.parse(fs.readFileSync(dataPath, 'utf8')).sessions[0].id, 'first');
  const corruptFile = fs.readdirSync(directory).find(name => name.startsWith('husterm.json.corrupt-'));
  assert.ok(corruptFile);
  assert.equal(fs.readFileSync(path.join(directory, corruptFile), 'utf8'), '{broken json');
});
