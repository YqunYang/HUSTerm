const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const projectRoot = path.join(__dirname, '..');
const publicTextExtensions = new Set(['', '.css', '.html', '.js', '.json', '.md', '.plist', '.sh', '.yml', '.yaml']);

function listPublicTextFiles(directory = projectRoot) {
  const ignoredDirectories = new Set(['.git', 'dist', 'node_modules', 'release', 'research']);
  const files = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === '.DS_Store') continue;
    const absolutePath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!ignoredDirectories.has(entry.name)) files.push(...listPublicTextFiles(absolutePath));
      continue;
    }
    if (publicTextExtensions.has(path.extname(entry.name))) files.push(absolutePath);
  }
  return files;
}

test('ships no MobaXterm help link and excludes private release artifacts', () => {
  const renderer = fs.readFileSync(path.join(projectRoot, 'renderer', 'main.js'), 'utf8');
  const markup = fs.readFileSync(path.join(projectRoot, 'renderer', 'index.html'), 'utf8');
  const gitignore = fs.readFileSync(path.join(projectRoot, '.gitignore'), 'utf8');
  const packageJson = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'));
  const publicFiles = ['README.md', 'SECURITY.md', 'CONTRIBUTING.md', 'CHANGELOG.md', ...fs.readdirSync(path.join(projectRoot, 'electron')).map(name => `electron/${name}`), ...fs.readdirSync(path.join(projectRoot, 'renderer')).map(name => `renderer/${name}`)];
  const publicText = publicFiles.map(name => fs.readFileSync(path.join(projectRoot, name), 'utf8')).join('\n');
  assert.equal(renderer.includes('mobaxterm.mobatek.net'), false);
  assert.equal(/MobaXterm|Mobatek/i.test(renderer), false);
  assert.equal(/data-(?:menu|header)-action=["']help["']/.test(markup), false);
  const lock = require('../package-lock.json');
  assert.match(packageJson.version, /^\d+\.\d+\.\d+$/);
  assert.equal(lock.version, packageJson.version);
  assert.equal(lock.packages[''].version, packageJson.version);
  assert.match(packageJson.build.mac.extendInfo.NSLocalNetworkUsageDescription, /局域网 SSH、SFTP 和远程桌面/);
  assert.deepEqual(packageJson.build.extraResources, [
    { from: 'LICENSE', to: 'LICENSE' },
    { from: 'THIRD_PARTY_NOTICES.md', to: 'THIRD_PARTY_NOTICES.md' },
    { from: 'node_modules/electron/dist/LICENSE', to: 'LICENSE.electron.txt' },
    { from: 'node_modules/electron/dist/LICENSES.chromium.html', to: 'LICENSES.chromium.html' }
  ]);
  assert.equal(/BEGIN (?:RSA |OPENSSH |EC |DSA )?PRIVATE KEY/.test(publicText), false);
  assert.match(gitignore, /^research\/$/m);
  assert.match(gitignore, /^\*\.pem$/m);
  assert.match(gitignore, /^\*\.mxtsessions$/m);
  assert.match(gitignore, /^husterm-secrets\.json$/m);
});

test('wires bounded bidirectional text clipboard sync into the sandboxed noVNC viewer', () => {
  const viewer = fs.readFileSync(path.join(projectRoot, 'renderer', 'vnc.js'), 'utf8');
  const preload = fs.readFileSync(path.join(projectRoot, 'electron', 'vnc-preload.js'), 'utf8');
  const main = fs.readFileSync(path.join(projectRoot, 'electron', 'main.js'), 'utf8');
  const markup = fs.readFileSync(path.join(projectRoot, 'renderer', 'vnc.html'), 'utf8');
  assert.match(viewer, /let clipboardSharing = false/);
  assert.match(viewer, /addEventListener\('clipboard', receiveRemoteClipboard\)/);
  assert.match(viewer, /clipboardPasteFrom\(text\)/);
  assert.match(viewer, /MAX_CLIPBOARD_BYTES = 1024 \* 1024/);
  assert.match(preload, /desktop:clipboard-read/);
  assert.match(preload, /desktop:clipboard-write/);
  assert.match(main, /desktopViewerConfigs\.has\(event\.sender\.id\)/);
  assert.match(main, /Clipboard text exceeds the 1 MiB limit/);
  assert.match(markup, /id="clipboard"[^>]*>.*<span>共享剪贴板<\/span>/);
});

test('public text files contain no local identity or private keys', () => {
  const forbiddenPatterns = [
    [/\/Users\/(?!(?:test|example|user)\/)[A-Za-z0-9._-]+\//, 'a non-example macOS home path'],
    [/@[A-Za-z0-9._-]*MacBook-Pro\b/i, 'a developer machine prompt'],
    [/\bmy[0-9]{4}\b/i, 'a private numbered host name']
  ];
  for (const filePath of listPublicTextFiles()) {
    const contents = fs.readFileSync(filePath, 'utf8');
    const relativePath = path.relative(projectRoot, filePath);
    assert.doesNotMatch(contents, /BEGIN (?:RSA |OPENSSH |EC |DSA )?PRIVATE KEY/, `${relativePath} contains a private key`);
    for (const [pattern, description] of forbiddenPatterns) {
      assert.doesNotMatch(contents, pattern, `${relativePath} contains ${description}`);
    }
  }
});
