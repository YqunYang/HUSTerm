const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _electron: electron } = require('playwright-core');

const projectRoot = path.join(__dirname, '..');

async function launchHUSTerm(t, extraEnv = {}, initialData = null) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'husterm-e2e-'));
  if (initialData) fs.writeFileSync(path.join(userData, 'husterm.json'), JSON.stringify(initialData));
  const application = await electron.launch({
    executablePath: process.env.HUSTERM_TEST_BINARY || require('electron'),
    args: process.env.HUSTERM_TEST_BINARY ? [] : ['.'],
    cwd: projectRoot,
    env: { ...process.env, ...extraEnv, NODE_ENV: 'test', HUSTERM_TEST_USER_DATA: userData }
  });
  t.after(async () => {
    await application.close();
    fs.rmSync(userData, { recursive: true, force: true });
  });
  const page = await application.firstWindow();
  await page.waitForLoadState('domcontentloaded');
  return { application, page, userData };
}

test('sandboxes the renderer, blocks page navigation, and has no MobaXterm help entry', async t => {
  const { application, page } = await launchHUSTerm(t);
  const preferences = await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.getLastWebPreferences());
  assert.equal(preferences.sandbox, true);
  assert.equal(preferences.contextIsolation, true);
  assert.equal(preferences.nodeIntegration, false);
  assert.equal(await page.locator('[data-menu-action="help"], [data-header-action="help"]').count(), 0);
  const originalUrl = page.url();
  await page.evaluate(() => window.open('https://example.com/blocked-by-husterm'));
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(page.url(), originalUrl);
  assert.equal((await application.windows()).length, 1);
});

test('shows HUSTerm usage, security, license, and developer information', async t => {
  const { page } = await launchHUSTerm(t);
  await page.locator('#about-button').click();
  await page.waitForSelector('#modal.about-modal');
  const content = await page.locator('#modal').textContent();
  assert.match(content, /华中科技大学 医装院 杨钰群/);
  assert.match(content, /管理文件/);
  assert.match(content, /配置跳板机/);
  assert.match(content, /共享剪贴板/);
  assert.match(content, /MIT License/);
  assert.ok(content.includes(`版本 ${require('../package.json').version}`));
  assert.doesNotMatch(content, /MobaXterm|Mobatek/i);
  await page.locator('#modal').getByRole('button', { name: '完成' }).click();
  await page.waitForSelector('#modal-backdrop', { state: 'hidden' });
});

async function openTestDesktop(t, quality, fullHD = false) {
  const { peers, port } = await require('./vnc-fixture').startDesktopPeer(t, { fullHD });
  const { application, page } = await launchHUSTerm(t, {}, { version: 2, sessions: [
    { id: 'desktop-test', type: 'ssh', host: 'desktop.example.com', name: 'Linux · Lab 01' }
  ] });
  await application.evaluate(({ app }, port) => {
    const load = process.getBuiltinModule('module').createRequire(`${app.getAppPath()}/package.json`);
    const { ProcessManager } = load('./electron/process-manager');
    ProcessManager.prototype.getDesktopEndpoint = function (id) {
      globalThis.endDesktopTunnel = () => this.send('tunnel:state', { id, running: false, code: 255 });
      return { host: '127.0.0.1', port, route: 'direct', sessionId: 'desktop-test' };
    };
  }, port);
  const [viewer] = await Promise.all([
    application.waitForEvent('window', { timeout: 8000 }),
    page.evaluate(quality => window.husterm.desktop.openViewer({ tunnelId: 'test-peer', quality }), quality)
  ]);
  const ready = () => viewer.waitForSelector('#overlay.hidden', { state: 'attached', timeout: 5000 });
  await ready();
  const canvas = viewer.locator('#screen canvas');
  return { viewer, canvas, peers, application, ready };
}

test('Linux desktop accepts clicks without a second automatic full HD refresh', async t => {
  const { viewer, canvas, peers, application } = await openTestDesktop(t, undefined, true);
  const peer = peers[0];
  const start = performance.now();
  await canvas.click();
  await viewer.waitForFunction(() => document.querySelector('#screen canvas').getContext('2d').getImageData(1, 1, 1, 1).data[0] === 214, null, { timeout: 3000 });
  t.diagnostic(`first click to visible response (local fixture): ${Math.round(performance.now() - start)} ms`);
  assert.equal(peer.clicks, 1);
  // v1.0.2 unconditionally scheduled a second full frame after 750 ms.
  await new Promise(resolve => setTimeout(resolve, 1100));
  t.diagnostic(`full screen requests: ${peer.fullFrames}`);
  assert.equal(peer.fullFrames, 1, 'another full image was requested after the first click');
  assert.equal(await viewer.locator('.title').textContent(), 'Linux · Lab 01');
  assert.match(await viewer.locator('#status').textContent(), /直连.*1920.*1080/);
  assert.equal(await viewer.locator('[data-quality].active').getAttribute('data-quality'), 'balanced');
  if (process.env.HUSTERM_VIEWER_PREVIEW) await viewer.locator('.toolbar').screenshot({ path: path.join(process.env.HUSTERM_VIEWER_PREVIEW, 'wide.png') });
  await viewer.locator('[data-quality="hd"]').click();
  await viewer.locator('[data-quality="lossless"]').click();
  await assertEventually(() => peer.fullFrames === 2, 'manual switch should repaint static content');
  const desktopWindow = await application.browserWindow(viewer);
  await desktopWindow.evaluate(win => win.setSize(720, 520));
  await viewer.waitForFunction(() => window.innerWidth <= 720);
  assert.ok(await viewer.locator('.toolbar').evaluate(el => el.scrollWidth <= el.clientWidth));
  if (process.env.HUSTERM_VIEWER_PREVIEW) await viewer.locator('.toolbar').screenshot({ path: path.join(process.env.HUSTERM_VIEWER_PREVIEW, 'compact.png') });
  await viewer.locator('#close').click();
});

test('Linux viewer paints a frame and sends input through the actual local bridge', async t => {
  const { application, viewer, canvas, ready, peers } = await openTestDesktop(t, 'lossless');
  assert.equal(await canvas.evaluate(el => el.getContext('2d').getImageData(1, 1, 1, 1).data[0]), 127);
  await canvas.click();
  await assertEventually(() => peers[0]?.clicks === 1, 'peer did not receive the first click');
  assert.equal(peers.length, 1);
  const first = peers[0];
  assert.equal(first.encodings[0].find(id => id >= 0 && id !== 1), 16, 'explicit lossless starts with ZRLE');
  const activeQuality = () => viewer.locator('[data-quality].active').getAttribute('data-quality', { timeout: 2000 });
  assert.equal(await activeQuality(), 'lossless');
  const lossless = peer => peer.encodings.some(list => list.find(id => id >= 0 && id !== 1) === 16);
  await assertEventually(() => lossless(first), 'lossless encoding was not restored');
  await viewer.locator('#view-only').click();
  await viewer.locator('#scale').click();
  if (process.env.HUSTERM_LONG_VNC_TEST === '1') {
    await assertEventually(() => first.probes >= 2, 'no follow-up after healthy idle probe', 85000);
    assert.equal(peers.length, 1, 'a static desktop was disconnected');
    assert.equal(await activeQuality(), 'lossless', 'quality changed before the interruption');
    first.stalled = true;
  } else {
    first.socket.destroy();
  }
  await assertEventually(() => peers.length === 2, 'viewer did not recover', first.stalled ? 65000 : 6000);
  await ready();
  assert.ok(first.socket.destroyed);
  assert.equal(await canvas.count(), 1);
  assert.equal(await viewer.locator('#view-only.active').count(), 1);
  assert.equal(await viewer.locator('#scale.active').count(), 0);
  assert.equal(await activeQuality(), 'lossless', 'quality changed during recovery');
  await assertEventually(() => lossless(peers[1]), 'lost the requested encoding after reconnect');
  await viewer.locator('#view-only').click();
  await canvas.click();
  await assertEventually(() => peers[1].clicks === 1, 'input failed after recovery');
  await application.evaluate(() => globalThis.endDesktopTunnel());
  await viewer.waitForSelector('#reconnect:disabled', { timeout: 3000 });
  assert.match(await viewer.locator('#overlay').textContent(), /SSH 隧道已关闭/);
  await viewer.locator('#close').click();
  await assertEventually(() => peers.every(peer => peer.socket.destroyed), 'viewer left a TCP connection open');
});

async function assertEventually(predicate, message, timeout = 3000) {
  const end = Date.now() + timeout;
  while (!predicate() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 25));
  assert.ok(predicate(), message);
}

test('explains macOS local network failures and opens the matching privacy settings', async t => {
  const session = { id: 'lan-node', name: 'LAN Node', type: 'ssh', host: '192.168.3.22', port: 15556, username: 'root' };
  const remoteOutputSession = { id: 'lan-output', name: 'LAN Output', type: 'ssh', host: '192.168.3.23', port: 22, username: 'root' };
  const { application, page } = await launchHUSTerm(t, {}, { version: 2, sessions: [session, remoteOutputSession] });
  await application.evaluate(({ ipcMain }) => {
    globalThis.__hustermLocalNetworkSettingsOpened = 0;
    ipcMain.removeHandler('terminal:open-ssh');
    ipcMain.removeHandler('system:open-local-network-settings');
    ipcMain.handle('terminal:open-ssh', (_event, options) => ({ id: options.id, pid: 4242, kind: 'ssh' }));
    ipcMain.handle('system:open-local-network-settings', () => {
      globalThis.__hustermLocalNetworkSettingsOpened += 1;
      return true;
    });
  });

  await page.locator('[data-session-id="lan-node"]').click();
  await page.waitForSelector('.tab.active');
  const tabId = await page.locator('.tab.active').getAttribute('data-tab-id');
  await application.evaluate(({ BrowserWindow }, id) => {
    const webContents = BrowserWindow.getAllWindows()[0].webContents;
    webContents.send('terminal:data', { id, data: 'ssh: connect to host 192.168.3.22 port 15556: No route to host\r\n' });
    webContents.send('terminal:exit', { id, exitCode: 255 });
  }, tabId);

  await page.getByRole('heading', { name: '无法访问局域网' }).waitFor();
  await page.waitForFunction(() => document.querySelector('.terminal-pane .xterm-rows')?.textContent.includes('允许 HUSTerm'));
  assert.match(await page.locator('.terminal-pane .xterm-rows').textContent(), /本地网络.*允许 HUSTerm/);
  assert.match(await page.locator('#modal').textContent(), /192\.168\.3\.22/);
  assert.match(await page.locator('#modal').textContent(), /VPN\/Tailscale/);
  await page.getByRole('button', { name: '打开本地网络设置' }).click();
  assert.equal(await application.evaluate(() => globalThis.__hustermLocalNetworkSettingsOpened), 1);
  await page.getByRole('button', { name: '稍后处理' }).click();
  await page.waitForSelector('#modal-backdrop', { state: 'hidden' });

  await page.locator('[data-session-id="lan-output"]').click();
  const secondTabId = await page.locator('.tab.active').getAttribute('data-tab-id');
  await application.evaluate(({ BrowserWindow }, id) => {
    const webContents = BrowserWindow.getAllWindows()[0].webContents;
    webContents.send('terminal:data', { id, data: 'remote command output: No route to host\r\n' });
    webContents.send('terminal:exit', { id, exitCode: 0 });
  }, secondTabId);
  const secondTerminal = page.locator(`.terminal-pane[data-tab-id="${secondTabId}"] .xterm-rows`);
  await page.waitForFunction(id => document.querySelector(`.terminal-pane[data-tab-id="${id}"] .xterm-rows`)?.textContent.includes('退出码 0'), secondTabId);
  assert.doesNotMatch(await secondTerminal.textContent(), /允许 HUSTerm/);
  assert.equal(await page.locator('#modal-backdrop').isHidden(), true);
});

test('offers and starts the fixed XQuartz installer from the dependency panel', async t => {
  const { application, page } = await launchHUSTerm(t, { HUSTERM_TEST_XQUARTZ_MISSING: '1' });
  assert.equal(await page.evaluate(() => typeof window.husterm.terminal.openCommand), 'undefined');
  const forgedToolError = await page.evaluate(async () => {
    try {
      await window.husterm.terminal.openTool({
        id: 'terminal-forged-tool',
        session: { type: 'wsl', distribution: 'container', command: '/bin/sh' },
        cols: 80,
        rows: 24
      });
      return '';
    } catch (error) {
      return error.message;
    }
  });
  assert.match(forgedToolError, /Unsaved quick connections cannot use advanced execution settings|Invalid quick connection type/);
  const bypassError = await page.evaluate(async () => {
    try {
      await window.husterm.dependency.installXQuartz({ id: 'terminal-bypass', cols: 80, rows: 24, authorization: 'not-approved' });
      return '';
    } catch (error) {
      return error.message;
    }
  });
  assert.match(bypassError, /approval is missing or expired/);
  await application.evaluate(({ ipcMain }) => {
    globalThis.__hustermXQuartzRequests = 0;
    globalThis.__hustermXQuartzInstalls = [];
    ipcMain.removeHandler('dependency:request-xquartz-install');
    ipcMain.removeHandler('dependency:install-xquartz');
    ipcMain.handle('dependency:request-xquartz-install', () => {
      globalThis.__hustermXQuartzRequests += 1;
      return { status: 'approved', authorization: 'e2e-approved' };
    });
    ipcMain.handle('dependency:install-xquartz', (_event, options) => {
      globalThis.__hustermXQuartzInstalls.push(options);
      return { status: 'started', id: options.id, pid: 4242, kind: 'command' };
    });
  });
  await page.locator('[data-header-action="tools"]').click();
  await page.locator('[data-tool="packages"]').click();
  await page.locator('[data-install-dependency="xquartz"]').click();
  await page.waitForFunction(() => document.querySelector('.tab-label')?.textContent === '安装 XQuartz');
  await page.waitForFunction(async () => {
    const values = await window.husterm.bootstrap();
    return values.capabilities.xquartz === false;
  });
  await application.evaluate(async () => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (globalThis.__hustermXQuartzInstalls.length === 1) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('Timed out waiting for the XQuartz installer request');
  });
  const calls = await application.evaluate(() => ({
    requests: globalThis.__hustermXQuartzRequests,
    installs: globalThis.__hustermXQuartzInstalls
  }));
  assert.equal(calls.requests, 1);
  assert.equal(calls.installs.length, 1);
  assert.equal(calls.installs[0].authorization, 'e2e-approved');
  assert.match(calls.installs[0].id, /^terminal-/);
  assert.ok(calls.installs[0].cols > 1);
  assert.ok(calls.installs[0].rows > 1);
});

test('does not start XQuartz after the install tab is immediately closed', async t => {
  const { application, page } = await launchHUSTerm(t, { HUSTERM_TEST_XQUARTZ_MISSING: '1' });
  await application.evaluate(({ ipcMain }) => {
    globalThis.__hustermCancelledInstallCalls = 0;
    ipcMain.removeHandler('dependency:request-xquartz-install');
    ipcMain.removeHandler('dependency:install-xquartz');
    ipcMain.handle('dependency:request-xquartz-install', () => ({ status: 'approved', authorization: 'cancel-test' }));
    ipcMain.handle('dependency:install-xquartz', () => {
      globalThis.__hustermCancelledInstallCalls += 1;
      return { status: 'started' };
    });
  });
  await page.locator('[data-header-action="tools"]').click();
  await page.locator('[data-tool="packages"]').click();
  await page.evaluate(() => new Promise(resolve => {
    const observer = new MutationObserver(() => {
      const close = document.querySelector('.tab-label')?.textContent === '安装 XQuartz'
        ? document.querySelector('.tab-close')
        : null;
      if (!close) return;
      observer.disconnect();
      close.click();
      resolve();
    });
    observer.observe(document.querySelector('#tabs'), { childList: true, subtree: true });
    document.querySelector('[data-install-dependency="xquartz"]').click();
  }));
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(await application.evaluate(() => globalThis.__hustermCancelledInstallCalls), 0);
});

test('clears the XQuartz single-flight state when installer startup fails', async t => {
  const { application, page } = await launchHUSTerm(t, { HUSTERM_TEST_XQUARTZ_MISSING: '1' });
  await application.evaluate(({ ipcMain }) => {
    globalThis.__hustermFailedInstallRequests = 0;
    ipcMain.removeHandler('dependency:request-xquartz-install');
    ipcMain.removeHandler('dependency:install-xquartz');
    ipcMain.handle('dependency:request-xquartz-install', () => ({
      status: 'approved',
      authorization: `failure-${++globalThis.__hustermFailedInstallRequests}`
    }));
    ipcMain.handle('dependency:install-xquartz', () => { throw new Error('simulated installer spawn failure'); });
  });
  await page.locator('[data-header-action="tools"]').click();
  await page.locator('[data-tool="packages"]').click();
  await page.locator('[data-install-dependency="xquartz"]').click();
  await page.waitForFunction(() => document.querySelector('#toast-region')?.textContent.includes('simulated installer spawn failure'));
  await page.locator('[data-header-action="tools"]').click();
  await page.locator('[data-tool="packages"]').click();
  await page.locator('[data-install-dependency="xquartz"]').click();
  await page.waitForFunction(() => document.querySelectorAll('.terminal-pane').length === 2);
  assert.equal(await application.evaluate(() => globalThis.__hustermFailedInstallRequests), 2);
});

test('opens an X11 SSH terminal when XQuartz is installed but DISPLAY needs a login refresh', async t => {
  const { application, page } = await launchHUSTerm(t, { HUSTERM_TEST_XQUARTZ_PRESENT: '1' });
  await application.evaluate(({ ipcMain }) => {
    globalThis.__hustermRestartRequiredSshOpens = 0;
    ipcMain.removeHandler('dependency:prepare-xquartz');
    ipcMain.removeHandler('terminal:open-ssh');
    ipcMain.handle('dependency:prepare-xquartz', () => ({ status: 'restart-required', executable: '/Applications/Utilities/XQuartz.app/Contents/MacOS/X11.bin', display: '' }));
    ipcMain.handle('terminal:open-ssh', (_event, options) => {
      globalThis.__hustermRestartRequiredSshOpens += 1;
      return { id: options.id, pid: 4242, kind: 'ssh' };
    });
  });
  await page.locator('[data-header-action="session"]').click();
  await page.locator('#session-form [name="name"]').fill('X11 restart-required SSH');
  await page.locator('#session-form [name="host"]').fill('x11.example.com');
  await page.locator('#session-form [name="username"]').fill('ops');
  await page.locator('#session-form [name="x11"]').check();
  await page.locator('#session-form [name="favorite"]').check();
  await page.locator('#session-form').getByRole('button', { name: '保存' }).click();
  await page.locator('[data-sidebar="favorites"]').click();
  await page.locator('.session-item').filter({ hasText: 'X11 restart-required SSH' }).click();
  await page.waitForSelector('.tab-label', { hasText: 'X11 restart-required SSH' });
  assert.equal(await application.evaluate(() => globalThis.__hustermRestartRequiredSshOpens), 1);
  assert.equal((await page.locator('#toast-region').textContent()).includes('DISPLAY'), false);
});

test('does not open an explicit Linux X11 tool when DISPLAY needs a login refresh', async t => {
  const session = {
    id: 'explicit-x11', name: 'Explicit X11', type: 'ssh', host: 'x11.example.com',
    username: 'ops', imported: true, requiresReview: false
  };
  const { application, page } = await launchHUSTerm(t, { HUSTERM_TEST_XQUARTZ_PRESENT: '1' }, { version: 2, sessions: [session], recent: [] });
  await application.evaluate(({ ipcMain }) => {
    globalThis.__hustermExplicitX11Opens = 0;
    ipcMain.removeHandler('dependency:prepare-xquartz');
    ipcMain.removeHandler('terminal:open-x11-from-session');
    ipcMain.handle('dependency:prepare-xquartz', () => ({ status: 'restart-required', executable: '/Applications/Utilities/XQuartz.app/Contents/MacOS/X11.bin', display: '' }));
    ipcMain.handle('terminal:open-x11-from-session', () => {
      globalThis.__hustermExplicitX11Opens += 1;
      return { id: 'should-not-open', pid: 4242, kind: 'ssh' };
    });
  });
  await application.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0].webContents.send('session:command', { id: 'explicit-x11', action: 'linux-virt-manager' });
  });
  await page.waitForFunction(() => document.querySelector('#toast-region')?.textContent.includes('重新登录 macOS'));
  assert.equal(await page.locator('.tab').count(), 0);
  assert.equal(await application.evaluate(() => globalThis.__hustermExplicitX11Opens), 0);
});

test('opens a saved RDP session through the native desktop client with jump settings', async t => {
  const session = {
    id: 'rdp-jumped', name: 'Windows desktop', type: 'rdp', host: '198.51.100.90', port: 3389,
    username: 'Administrator', jumpHost: 'root@gateway.example.com:10072', identityFile: '/tmp/test-key.pem', favorite: true
  };
  const { application, page } = await launchHUSTerm(t, {}, { version: 2, sessions: [session], recent: [] });
  await application.evaluate(({ ipcMain }) => {
    globalThis.__hustermDesktopPrepare = [];
    globalThis.__hustermDesktopUrls = [];
    ipcMain.removeHandler('desktop:prepare');
    ipcMain.removeHandler('system:open-url');
    ipcMain.handle('desktop:prepare', (_event, options) => {
      globalThis.__hustermDesktopPrepare.push(options);
      return { host: '127.0.0.1', port: 33901, tunnelId: 'desktop-test', url: 'rdp://127.0.0.1:33901' };
    });
    ipcMain.handle('system:open-url', (_event, url) => {
      globalThis.__hustermDesktopUrls.push(url);
      return true;
    });
  });
  await page.locator('[data-header-action="session"]').click();
  await page.locator('[data-protocol="rdp"]').click();
  assert.equal(await page.locator('.desktop-field').first().isVisible(), true);
  await page.locator('[data-modal-close]').first().click();
  await page.locator('[data-sidebar="favorites"]').click();
  await page.locator('[data-session-id="rdp-jumped"]').click();
  await application.evaluate(async () => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (globalThis.__hustermDesktopUrls.length === 1) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('Timed out waiting for the native RDP URL');
  });
  const calls = await application.evaluate(() => ({ prepare: globalThis.__hustermDesktopPrepare, urls: globalThis.__hustermDesktopUrls }));
  assert.equal(calls.prepare.length, 1);
  assert.equal(calls.prepare[0].session.id, 'rdp-jumped');
  assert.equal(calls.prepare[0].session.jumpHost, 'root@gateway.example.com:10072');
  assert.deepEqual(calls.urls, ['rdp://127.0.0.1:33901']);
});

test('offers SSH, Linux desktop, X11, and edit actions in the imported-session context menu', async t => {
  const session = {
    id: 'linux-host-imported', name: 'linux-host', type: 'ssh', host: '198.51.100.81', port: 22,
    username: 'root', jumpHost: 'root@gateway.example.test:10072',
    identityFile: '/Users/test/Desktop/migration-key.pem', imported: true, requiresReview: false
  };
  const { application, page } = await launchHUSTerm(t, { HUSTERM_TEST_XQUARTZ_PRESENT: '1' }, { version: 2, sessions: [session], recent: [] });
  for (const tool of ['constructor', 'toString', '__proto__', 'not-a-tool']) {
    const message = await page.evaluate(async value => {
      try {
        await window.husterm.terminal.openX11FromSession({ id: `invalid-${value}`, sessionId: 'linux-host-imported', tool: value, cols: 80, rows: 24 });
        return '';
      } catch (error) {
        return error.message;
      }
    }, tool);
    assert.match(message, /Unsupported Linux GUI tool/);
  }
  await application.evaluate(({ ipcMain, Menu }) => {
    globalThis.__hustermSessionContextTemplate = null;
    globalThis.__hustermDesktopFromSession = [];
    globalThis.__hustermDesktopUrls = [];
    globalThis.__hustermContextConnects = [];
    globalThis.__hustermContextX11 = [];
    globalThis.__hustermLinuxDesktop = [];
    const originalBuildFromTemplate = Menu.buildFromTemplate.bind(Menu);
    Menu.buildFromTemplate = template => {
      if (template.some(item => item.label === '远程桌面')) {
        globalThis.__hustermSessionContextTemplate = template;
        return { popup: () => {} };
      }
      return originalBuildFromTemplate(template);
    };
    ipcMain.removeHandler('desktop:prepare-from-session');
    ipcMain.removeHandler('desktop:prepare-linux');
    ipcMain.removeHandler('system:open-url');
    ipcMain.removeHandler('terminal:open-ssh');
    ipcMain.removeHandler('terminal:open-x11-from-session');
    ipcMain.removeHandler('dependency:prepare-xquartz');
    ipcMain.handle('desktop:prepare-from-session', (_event, options) => {
      globalThis.__hustermDesktopFromSession.push(options);
      const port = options.type === 'rdp' ? 33901 : 5901;
      return { host: '127.0.0.1', port, tunnelId: `desktop-${options.type}`, url: `${options.type}://127.0.0.1:${port}` };
    });
    ipcMain.handle('desktop:prepare-linux', (_event, options) => {
      globalThis.__hustermLinuxDesktop.push(options);
      return { status: 'ready', host: '127.0.0.1', port: 5999, tunnelId: 'desktop-linux', url: 'vnc://127.0.0.1:5999' };
    });
    ipcMain.handle('system:open-url', (_event, url) => {
      globalThis.__hustermDesktopUrls.push(url);
      return true;
    });
    ipcMain.handle('terminal:open-ssh', (_event, options) => {
      globalThis.__hustermContextConnects.push(options.session.id);
      return { id: options.id, pid: 4242, kind: 'ssh' };
    });
    ipcMain.handle('terminal:open-x11-from-session', (_event, options) => {
      globalThis.__hustermContextX11.push(options);
      return { id: options.id, pid: 4243, kind: 'ssh' };
    });
    ipcMain.handle('dependency:prepare-xquartz', () => ({
      status: 'ready', executable: '/Applications/Utilities/XQuartz.app/Contents/MacOS/X11.bin', display: ':0'
    }));
  });

  await page.locator('[data-session-id="linux-host-imported"]').click({ button: 'right' });
  await application.evaluate(async () => {
    for (let attempt = 0; attempt < 100 && !globalThis.__hustermSessionContextTemplate; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    if (!globalThis.__hustermSessionContextTemplate) throw new Error('Session context menu was not shown');
  });
  const menu = await application.evaluate(() => {
    const template = globalThis.__hustermSessionContextTemplate;
    const desktop = template.find(item => item.label === '远程桌面');
    const linux = desktop.submenu.find(item => item.label === 'Linux');
    const windows = desktop.submenu.find(item => item.label === 'Windows');
    const macos = desktop.submenu.find(item => item.label === 'macOS');
    return {
      labels: template.filter(item => item.label).map(item => item.label),
      desktopEnabled: desktop.enabled,
      operatingSystems: desktop.submenu.map(item => item.label),
      linuxLabels: linux.submenu.filter(item => item.label).map(item => item.label),
      windowsLabels: windows.submenu.map(item => item.label),
      macosLabels: macos.submenu.map(item => item.label)
    };
  });
  assert.deepEqual(menu.labels, ['连接', '在文件工作区打开', '远程桌面', '移动到分组', '编辑会话…']);
  assert.equal(menu.desktopEnabled, true);
  assert.deepEqual(menu.operatingSystems, ['Linux', 'Windows', 'macOS']);
  assert.deepEqual(menu.linuxLabels, ['完整桌面（当前物理桌面）', 'X11 图形程序终端', '启动 virt-manager']);
  assert.deepEqual(menu.windowsLabels, ['RDP']);
  assert.deepEqual(menu.macosLabels, ['屏幕共享（VNC）']);

  await application.evaluate(() => {
    const desktop = globalThis.__hustermSessionContextTemplate.find(item => item.label === '远程桌面');
    desktop.submenu.find(item => item.label === 'Windows').submenu.find(item => item.label === 'RDP').click();
    desktop.submenu.find(item => item.label === 'macOS').submenu.find(item => item.label === '屏幕共享（VNC）').click();
  });
  await page.waitForFunction(() => window.husterm && document.querySelector('#toast-region'));
  await application.evaluate(async () => {
    for (let attempt = 0; attempt < 100 && globalThis.__hustermDesktopUrls.length < 2; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  });
  const desktopCalls = await application.evaluate(() => ({
    prepare: globalThis.__hustermDesktopFromSession,
    urls: globalThis.__hustermDesktopUrls
  }));
  assert.deepEqual(desktopCalls.prepare, [
    { sessionId: 'linux-host-imported', type: 'rdp' },
    { sessionId: 'linux-host-imported', type: 'vnc' }
  ]);
  assert.deepEqual(desktopCalls.urls, ['rdp://127.0.0.1:33901', 'vnc://127.0.0.1:5901']);

  await application.evaluate(() => {
    const desktop = globalThis.__hustermSessionContextTemplate.find(item => item.label === '远程桌面');
    desktop.submenu.find(item => item.label === 'Linux').submenu.find(item => item.label === '完整桌面（当前物理桌面）').click();
  });
  await application.evaluate(async () => {
    for (let attempt = 0; attempt < 100 && globalThis.__hustermLinuxDesktop.length < 1; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  });
  assert.deepEqual(await application.evaluate(() => globalThis.__hustermLinuxDesktop), [{ sessionId: 'linux-host-imported' }]);
  await application.evaluate(async () => {
    for (let attempt = 0; attempt < 100 && globalThis.__hustermDesktopUrls.length < 3; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  });
  assert.equal((await application.evaluate(() => globalThis.__hustermDesktopUrls)).at(-1), 'vnc://127.0.0.1:5999');

  await application.evaluate(() => {
    const desktop = globalThis.__hustermSessionContextTemplate.find(item => item.label === '远程桌面');
    desktop.submenu.find(item => item.label === 'Linux').submenu.find(item => item.label === 'X11 图形程序终端').click();
  });
  await page.waitForSelector('.tab-label', { hasText: 'linux-host X11' });
  await application.evaluate(async () => {
    for (let attempt = 0; attempt < 100 && globalThis.__hustermContextX11.length < 1; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  });
  const x11Calls = await application.evaluate(() => globalThis.__hustermContextX11);
  assert.equal(x11Calls.length, 1);
  assert.equal(x11Calls[0].sessionId, 'linux-host-imported');
  assert.equal('session' in x11Calls[0], false);

  await application.evaluate(() => {
    const desktop = globalThis.__hustermSessionContextTemplate.find(item => item.label === '远程桌面');
    desktop.submenu.find(item => item.label === 'Linux').submenu.find(item => item.label === '启动 virt-manager').click();
  });
  await page.waitForSelector('.tab-label', { hasText: 'linux-host virt-manager' });
  await application.evaluate(async () => {
    for (let attempt = 0; attempt < 100 && globalThis.__hustermContextX11.length < 2; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  });
  const virtManagerCalls = await application.evaluate(() => globalThis.__hustermContextX11);
  assert.equal(virtManagerCalls.length, 2);
  assert.equal(virtManagerCalls[1].sessionId, 'linux-host-imported');
  assert.equal(virtManagerCalls[1].tool, 'virt-manager');

  await application.evaluate(() => globalThis.__hustermSessionContextTemplate.find(item => item.label === '连接').click());
  await application.evaluate(async () => {
    for (let attempt = 0; attempt < 100 && globalThis.__hustermContextConnects.length < 1; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  });
  assert.deepEqual(await application.evaluate(() => globalThis.__hustermContextConnects), ['linux-host-imported']);
  await application.evaluate(() => globalThis.__hustermSessionContextTemplate.find(item => item.label === '编辑会话…').click());
  await page.locator('#session-form').waitFor();
  assert.equal(await page.locator('#session-form [name="name"]').inputValue(), 'linux-host');
});

test('shows live Linux desktop installation progress and closes it after success', async t => {
  const session = {
    id: 'linux-host-progress', name: 'linux-host', type: 'ssh', host: '198.51.100.81', port: 22,
    username: 'root', jumpHost: 'root@gateway.example.com:10072', identityFile: '/tmp/key.pem', imported: true
  };
  const { application, page } = await launchHUSTerm(t, {}, { version: 2, sessions: [session], recent: [] });
  await application.evaluate(({ ipcMain, BrowserWindow }) => {
    globalThis.__hustermProgressUrls = [];
    globalThis.__hustermProgressViewers = [];
    ipcMain.removeHandler('desktop:prepare-linux');
    ipcMain.removeHandler('desktop:open-viewer');
    ipcMain.removeHandler('system:open-url');
    ipcMain.handle('desktop:prepare-linux', async event => {
      const emit = (phase, message, output = '') => event.sender.send('desktop:linux-install-progress', {
        sessionId: 'linux-host-progress', sessionName: 'linux-host', phase, message, output
      });
      emit('routing', '正在检测点对点直连路径');
      emit('route', '点对点路径不可用，已自动切换到 SSH 跳板机', '点对点路径不可用，已自动切换到 SSH 跳板机\n');
      emit('checking', '正在检查 Linux 完整桌面组件');
      emit('detected', '未检测到可控制的物理 Xorg，将使用独立虚拟桌面', '已选择 XFCE 虚拟桌面\n');
      await new Promise(resolve => setTimeout(resolve, 30));
      emit('installing', '正在从 Linux 软件源安装 XFCE 和 TigerVNC');
      emit('output', '正在安装组件', 'Get:1 package index\nSetting up tigervnc-standalone-server\nSetting up xfce4\n');
      await new Promise(resolve => setTimeout(resolve, 350));
      emit('installed', '安装成功，正在准备远程桌面');
      emit('connecting', '正在启动安全桌面服务和 SSH 隧道');
      emit('ready', '远程桌面已就绪，正在打开 macOS 屏幕共享');
      return { status: 'ready', desktopMode: 'virtual', tunnelId: 'progress-tunnel', url: 'vnc://:password@127.0.0.1:5909' };
    });
    ipcMain.handle('desktop:open-viewer', (_event, options) => {
      globalThis.__hustermProgressViewers.push(options);
      return true;
    });
    ipcMain.handle('system:open-url', (_event, url) => {
      globalThis.__hustermProgressUrls.push(url);
      return true;
    });
    BrowserWindow.getAllWindows()[0].webContents.send('session:command', { id: 'linux-host-progress', action: 'linux-full-desktop' });
  });
  await page.waitForSelector('#linux-install-stage', { state: 'visible' });
  await page.waitForFunction(() => document.querySelector('#linux-install-stage')?.textContent.includes('正在安装'));
  assert.match(await page.locator('#linux-install-output').textContent(), /SSH 跳板机/);
  assert.match(await page.locator('#linux-install-output').textContent(), /Setting up tigervnc-standalone-server/);
  assert.equal(await page.locator('#modal').evaluate(element => element.classList.contains('modal-locked')), true);
  await page.waitForFunction(() => document.querySelector('#linux-install-stage')?.textContent.includes('已打开独立虚拟桌面'));
  assert.deepEqual(await application.evaluate(() => globalThis.__hustermProgressViewers), [{ tunnelId: 'progress-tunnel' }]);
  assert.deepEqual(await application.evaluate(() => globalThis.__hustermProgressUrls), []);
  await page.waitForSelector('#modal-backdrop', { state: 'hidden' });
});

test('prompts for a server sudo password without storing it in the renderer UI', async t => {
  const session = { id: 'sudo-host-sudo', name: 'Sudo Host', type: 'ssh', host: '203.0.113.60', port: 22022, username: 'admin' };
  const { application, page } = await launchHUSTerm(t, {}, { version: 2, sessions: [session], recent: [] });
  await application.evaluate(({ ipcMain, BrowserWindow }) => {
    globalThis.__hustermSudoRequests = [];
    ipcMain.removeHandler('desktop:prepare-linux');
    ipcMain.removeHandler('desktop:open-viewer');
    ipcMain.handle('desktop:prepare-linux', (_event, options) => {
      globalThis.__hustermSudoRequests.push(options);
      if (!options.sudoPassword) return { status: 'sudo-required' };
      return { status: 'ready', tunnelId: 'sudo-tunnel', url: 'vnc://127.0.0.1:5909' };
    });
    ipcMain.handle('desktop:open-viewer', () => true);
    BrowserWindow.getAllWindows()[0].webContents.send('session:command', { id: 'sudo-host-sudo', action: 'linux-full-desktop' });
  });
  await page.waitForSelector('#linux-sudo-form');
  assert.match(await page.locator('#linux-install-detail').textContent(), /admin.*Sudo Host.*不是 Mac 密码/);
  await page.locator('#linux-sudo-form [name="sudoPassword"]').fill('server-sudo-password');
  await page.locator('#linux-sudo-form').getByRole('button', { name: '继续' }).click();
  await page.waitForFunction(() => document.querySelector('#linux-install-stage')?.textContent.includes('连接成功'));
  const requests = await application.evaluate(() => globalThis.__hustermSudoRequests);
  assert.deepEqual(requests, [
    { sessionId: 'sudo-host-sudo' },
    { sessionId: 'sudo-host-sudo', sudoPassword: 'server-sudo-password' }
  ]);
  assert.equal(await page.locator('input[value="server-sudo-password"]').count(), 0);
});

test('cancels and closes a running Linux desktop task and allows a clean retry after failure', async t => {
  const session = { id: 'linux-cancel', name: 'Cancelable Linux', type: 'ssh', host: 'linux.example.com', username: 'ops' };
  const { application, page } = await launchHUSTerm(t, {}, { version: 2, sessions: [session], recent: [] });
  await application.evaluate(({ ipcMain, BrowserWindow }) => {
    globalThis.__hustermLinuxAttempts = 0;
    globalThis.__hustermLinuxCancels = 0;
    globalThis.__hustermResolveLinux = null;
    ipcMain.removeHandler('desktop:prepare-linux');
    ipcMain.removeHandler('desktop:cancel-linux');
    ipcMain.handle('desktop:prepare-linux', event => {
      globalThis.__hustermLinuxAttempts += 1;
      if (globalThis.__hustermLinuxAttempts > 1) throw new Error('simulated installation failure');
      event.sender.send('desktop:linux-install-progress', { sessionId: 'linux-cancel', phase: 'installing', message: '正在安装', output: 'Installing package\n' });
      return new Promise(resolve => { globalThis.__hustermResolveLinux = resolve; });
    });
    ipcMain.handle('desktop:cancel-linux', () => {
      globalThis.__hustermLinuxCancels += 1;
      globalThis.__hustermResolveLinux?.({ status: 'cancelled' });
      return true;
    });
    BrowserWindow.getAllWindows()[0].webContents.send('session:command', { id: 'linux-cancel', action: 'linux-full-desktop' });
  });
  await page.waitForFunction(() => document.querySelector('#linux-install-stage')?.textContent.includes('正在安装'));
  await page.locator('#linux-install-footer [data-linux-cancel]').click();
  await page.waitForSelector('#modal-backdrop', { state: 'hidden' });
  assert.equal(await application.evaluate(() => globalThis.__hustermLinuxCancels), 1);

  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('session:command', { id: 'linux-cancel', action: 'linux-full-desktop' }));
  await page.waitForFunction(() => document.querySelector('#linux-install-stage')?.textContent.includes('安装或连接失败'));
  assert.match(await page.locator('#linux-install-output').textContent(), /simulated installation failure/);
  await page.locator('#linux-install-footer [data-modal-close]').click();
  await page.waitForSelector('#modal-backdrop', { state: 'hidden' });
  assert.equal(await application.evaluate(() => globalThis.__hustermLinuxAttempts), 2);
});

test('sorts session, favorite, and active sidebar sessions by name', async t => {
  const sessions = [
    { id: 'base-10', name: 'base10', type: 'ssh', host: 'base10.example.com', username: 'root', imported: true, favorite: true },
    { id: 'alpha', name: 'Alpha', type: 'ssh', host: 'alpha.example.com', username: 'root', imported: true, favorite: true },
    { id: 'base-2', name: 'base2', type: 'ssh', host: 'base2.example.com', username: 'root', imported: true, favorite: true }
  ];
  const recent = [
    { id: 'base-10', openedAt: 300 },
    { id: 'alpha', openedAt: 200 },
    { id: 'base-2', openedAt: 100 }
  ];
  const { application, page } = await launchHUSTerm(t, {}, { version: 2, sessions, recent });
  await application.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler('terminal:open-ssh');
    ipcMain.handle('terminal:open-ssh', (_event, options) => ({ id: options.id, pid: 4242, kind: 'ssh' }));
  });
  const expected = ['Alpha', 'base2', 'base10'];
  const visibleNames = () => page.locator('.session-copy strong').allTextContents();

  assert.deepEqual(await visibleNames(), expected);
  await page.locator('[data-sidebar="favorites"]').click();
  assert.deepEqual(await visibleNames(), expected);

  await page.locator('[data-sidebar="sessions"]').click();
  for (const id of ['base-10', 'alpha', 'base-2']) await page.locator(`[data-session-id="${id}"]`).click();
  await page.waitForFunction(() => document.querySelectorAll('.tab').length === 3);
  await page.locator('[data-sidebar="active"]').click();
  assert.deepEqual(await visibleNames(), expected);
  const alphaTabId = await page.locator('.tab').filter({ hasText: 'Alpha' }).getAttribute('data-tab-id');
  await page.locator('[data-session-id="alpha"]').click();
  assert.equal(await page.locator('.tab').count(), 3);
  assert.equal(await page.locator(`.tab.active[data-tab-id="${alphaTabId}"]`).count(), 1);
});

test('file workspace follows the active SSH terminal and can be locked to another server', async t => {
  const sessions = [
    { id: 'files-alpha', name: 'Alpha Files', type: 'ssh', host: 'alpha.example.com', username: 'ops' },
    { id: 'files-beta', name: 'Beta Files', type: 'ssh', host: 'beta.example.com', username: 'root' }
  ];
  const { application, page } = await launchHUSTerm(t, {}, { version: 2, sessions });
  await application.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler('terminal:open-ssh');
    ipcMain.handle('terminal:open-ssh', (_event, options) => ({ id: options.id, pid: 4242, kind: 'ssh' }));
    for (const channel of ['sftp:connect', 'sftp:pending-host-key', 'sftp:list', 'sftp:disconnect', 'sftp:download']) ipcMain.removeHandler(channel);
    ipcMain.handle('sftp:connect', (_event, options) => ({ connected: true, epoch: `epoch:${options.id}` }));
    ipcMain.handle('sftp:pending-host-key', () => null);
    ipcMain.handle('sftp:list', () => [{ name: 'report.txt', path: '/report.txt', size: 128, modified: Date.now(), directory: false, mode: 33188 }]);
    ipcMain.handle('sftp:disconnect', () => true);
    ipcMain.handle('sftp:download', () => {
      globalThis.__hustermDownloadStarted = true;
      return new Promise(resolve => { globalThis.__hustermFinishDownload = () => resolve('/tmp/report.txt'); });
    });
  });

  await page.locator('[data-session-id="files-alpha"]').click();
  await page.locator('[data-session-id="files-beta"]').click();
  await page.waitForFunction(() => document.querySelectorAll('.tab').length === 2);
  await page.locator('.tab').filter({ hasText: 'Alpha Files' }).click();
  await page.locator('[data-header-action="files"]').click();
  await page.waitForFunction(() => document.querySelector('#sftp-host')?.textContent === 'ops@alpha.example.com');
  assert.equal(await page.locator('#sftp-follow.active').count(), 1);
  assert.equal(await page.evaluate(() => typeof window.husterm.sftp.uploadDropped), 'function');

  await page.locator('[data-session-id="files-beta"]').click();
  await page.waitForFunction(() => document.querySelector('#sftp-host')?.textContent === 'root@beta.example.com');
  assert.equal(await page.locator('#sftp-follow.active').count(), 1);
  assert.equal(await page.locator('.tab').count(), 3);
  assert.equal(await page.locator('.tab.active').filter({ hasText: 'Beta Files' }).count(), 1);

  await application.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0].webContents.send('session:command', { id: 'files-beta', action: 'files' });
  });
  await page.waitForFunction(() => !document.querySelector('#sftp-follow')?.classList.contains('active'));

  await page.locator('.tab').filter({ hasText: 'Beta Files' }).last().click();
  await page.locator('.tab').filter({ hasText: 'Alpha Files' }).click();
  assert.equal(await page.locator('#sftp-host').textContent(), 'root@beta.example.com');
  await page.locator('#sftp-follow').click();
  await page.waitForFunction(() => document.querySelector('#sftp-host')?.textContent === 'ops@alpha.example.com');
  assert.equal(await page.locator('#sftp-follow.active').count(), 1);

  await page.locator('.file-row').filter({ hasText: 'report.txt' }).click();
  await page.locator('#sftp-download').click();
  await application.evaluate(async () => {
    for (let attempt = 0; attempt < 100 && !globalThis.__hustermDownloadStarted; attempt += 1) await new Promise(resolve => setTimeout(resolve, 10));
  });
  await page.locator('.file-row').filter({ hasText: 'report.txt' }).dblclick();
  assert.equal(await page.locator('#modal-backdrop').evaluate(element => element.classList.contains('hidden')), true);
  await page.locator('[data-session-id="files-beta"]').click();
  assert.equal(await page.locator('#sftp-host').textContent(), 'ops@alpha.example.com');
  assert.equal(await page.locator('#sftp-progress').evaluate(element => element.classList.contains('hidden')), false);
  await application.evaluate(() => globalThis.__hustermFinishDownload());
  await page.waitForFunction(() => document.querySelector('#sftp-host')?.textContent === 'root@beta.example.com');
  assert.equal(await page.locator('#sftp-follow.active').count(), 1);

  const unsafeDownloadError = await page.evaluate(async () => {
    try {
      await window.husterm.sftp.downloadDirectory({ id: 'sftp:files-beta', remotePath: '/', defaultName: '../escape', epoch: 'epoch:sftp:files-beta' });
      return '';
    } catch (error) { return error.message; }
  });
  assert.match(unsafeDownloadError, /Invalid transfer item name/);

  await page.locator('#new-local-button').click();
  await page.waitForFunction(() => document.querySelector('#sftp-host')?.textContent === '当前终端不支持文件管理');
  assert.equal(await page.locator('#sftp-upload:disabled').count(), 1);
  assert.match(await page.locator('#sftp-files').textContent(), /切换到 SSH\/SFTP 终端/);
});

test('file workspace renders every entry and completes remote directory paths with Tab', async t => {
  const session = { id: 'files-completion', name: 'Completion Files', type: 'ssh', host: 'completion.example.com', username: 'ops' };
  const { application, page } = await launchHUSTerm(t, {}, { version: 2, sessions: [session] });
  await page.setViewportSize({ width: 980, height: 640 });
  await application.evaluate(({ ipcMain }) => {
    const rootEntries = Array.from({ length: 18 }, (_, index) => ({
      name: index < 4 ? `folder-${index + 1}` : `document-${index + 1}.txt`,
      path: index < 4 ? `/folder-${index + 1}` : `/document-${index + 1}.txt`,
      directory: index < 4,
      size: index < 4 ? 0 : (index + 1) * 128,
      mode: index < 4 ? 16877 : 33188,
      modified: Date.now() - index * 1000
    }));
    const varEntries = [
      { name: 'cache', path: '/var/cache', directory: true, size: 0, mode: 16877, modified: Date.now() },
      { name: 'log', path: '/var/log', directory: true, size: 0, mode: 16877, modified: Date.now() },
      { name: 'alpha', path: '/var/alpha', directory: true, size: 0, mode: 16877, modified: Date.now() },
      { name: 'alpine', path: '/var/alpine', directory: true, size: 0, mode: 16877, modified: Date.now() },
      { name: 'lock', path: '/var/lock', directory: false, size: 32, mode: 33188, modified: Date.now() }
    ];
    ipcMain.removeHandler('terminal:open-ssh');
    ipcMain.handle('terminal:open-ssh', (_event, options) => ({ id: options.id, pid: 4242, kind: 'ssh' }));
    for (const channel of ['sftp:connect', 'sftp:pending-host-key', 'sftp:list', 'sftp:disconnect']) ipcMain.removeHandler(channel);
    ipcMain.handle('sftp:connect', () => ({ connected: true, epoch: 'completion-epoch' }));
    ipcMain.handle('sftp:pending-host-key', () => null);
    ipcMain.handle('sftp:list', (_event, options) => options.path === '/var' ? varEntries : rootEntries);
    ipcMain.handle('sftp:disconnect', () => true);
  });

  await page.locator('[data-session-id="files-completion"]').click();
  await page.locator('[data-header-action="files"]').click();
  await page.waitForFunction(() => document.querySelectorAll('#sftp-files .file-row').length === 18);
  assert.equal(await page.locator('#sftp-count').textContent(), '(18)');
  const rowLayout = await page.locator('#sftp-files .file-row').evaluateAll(rows => rows.map(row => {
    const rect = row.getBoundingClientRect();
    return { top: rect.top, bottom: rect.bottom, height: rect.height, display: getComputedStyle(row).display };
  }));
  assert.equal(rowLayout.length, 18);
  assert.equal(rowLayout.every(row => row.height === 34 && row.display === 'grid'), true);
  assert.equal(rowLayout.every((row, index) => index === 0 || row.top >= rowLayout[index - 1].bottom), true);
  const initialHitTargets = await page.locator('#sftp-files .file-row').evaluateAll(rows => rows.slice(0, 3).map(row => {
    const rect = row.getBoundingClientRect();
    return document.elementFromPoint(rect.left + 12, rect.top + rect.height / 2)?.closest('.file-row')?.dataset.fileName || null;
  }));
  assert.deepEqual(initialHitTargets, ['folder-1', 'folder-2', 'folder-3']);
  assert.equal(await page.locator('#sftp-files').evaluate(element => element.clientHeight > 68), true);
  await page.locator('#sftp-files .file-row').last().scrollIntoViewIfNeeded();
  assert.equal(await page.locator('#sftp-files .file-row').last().evaluate(row => {
    const rect = row.getBoundingClientRect();
    return document.elementFromPoint(rect.left + 12, rect.top + rect.height / 2)?.closest('.file-row') === row;
  }), true);

  const pathInput = page.locator('#sftp-path');
  await pathInput.fill('/var/lo');
  await pathInput.press('Tab');
  await page.waitForFunction(() => document.querySelector('#sftp-path')?.value === '/var/log/');
  assert.equal(await pathInput.evaluate(element => document.activeElement === element), true);

  await pathInput.fill('/var/a');
  await pathInput.press('Tab');
  await page.waitForFunction(() => document.querySelector('#sftp-path')?.value === '/var/alp');
  assert.equal(await page.locator('#sftp-path-completions button').count(), 2);
  await page.locator('#sftp-path-completions button').filter({ hasText: 'alpine/' }).click();
  assert.equal(await pathInput.inputValue(), '/var/alpine/');
  assert.equal(await page.locator('#sftp-path-completions').evaluate(element => element.classList.contains('hidden')), true);
});

test('file workspace explains toolbar icons and provides native file and directory context actions', async t => {
  const session = { id: 'files-context', name: 'Context Files', type: 'ssh', host: 'context.example.com', username: 'ops' };
  const { application, page } = await launchHUSTerm(t, {}, { version: 2, sessions: [session] });
  await page.setViewportSize({ width: 980, height: 640 });
  await application.evaluate(({ ipcMain, Menu }) => {
    globalThis.__hustermSftpContextTemplate = null;
    globalThis.__hustermContextDownloads = [];
    const originalBuildFromTemplate = Menu.buildFromTemplate.bind(Menu);
    Menu.buildFromTemplate = template => {
      if (template.some(item => item.label === '复制远程路径')) {
        globalThis.__hustermSftpContextTemplate = template;
        return { popup: () => {} };
      }
      return originalBuildFromTemplate(template);
    };
    ipcMain.removeHandler('terminal:open-ssh');
    ipcMain.handle('terminal:open-ssh', (_event, options) => ({ id: options.id, pid: 4242, kind: 'ssh' }));
    for (const channel of ['sftp:connect', 'sftp:pending-host-key', 'sftp:list', 'sftp:disconnect', 'sftp:download']) ipcMain.removeHandler(channel);
    ipcMain.handle('sftp:connect', () => ({ connected: true, epoch: 'context-epoch' }));
    ipcMain.handle('sftp:pending-host-key', () => null);
    ipcMain.handle('sftp:list', (_event, options) => options.path === '/docs' ? [] : [
      { name: 'docs', path: '/docs', directory: true, size: 0, mode: 16877, modified: Date.now() },
      { name: 'notes.txt', path: '/notes.txt', directory: false, size: 64, mode: 33188, modified: Date.now() }
    ]);
    ipcMain.handle('sftp:disconnect', () => true);
    ipcMain.handle('sftp:download', (_event, options) => {
      globalThis.__hustermContextDownloads.push(options);
      return '/tmp/notes.txt';
    });
  });

  await page.locator('[data-session-id="files-context"]').click();
  await page.locator('[data-header-action="files"]').click();
  await page.waitForFunction(() => document.querySelectorAll('#sftp-files .file-row').length === 2);

  const tooltipControls = page.locator('#sftp-panel [data-tooltip]');
  assert.equal(await tooltipControls.count(), 11);
  assert.equal(await tooltipControls.evaluateAll(elements => elements.every(element => element.dataset.tooltip && element.getAttribute('aria-label'))), true);
  for (const selector of ['#sftp-upload', '#sftp-delete', '#close-sftp']) {
    await page.locator(selector).hover();
    await page.waitForFunction(() => !document.querySelector('#ui-tooltip')?.classList.contains('hidden'));
    const bounds = await page.locator('#ui-tooltip').evaluate(element => {
      const rect = element.getBoundingClientRect();
      return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: innerWidth, height: innerHeight, text: element.textContent };
    });
    assert.ok(bounds.text.length > 2);
    assert.ok(bounds.left >= 0 && bounds.right <= bounds.width);
    assert.ok(bounds.top >= 0 && bounds.bottom <= bounds.height);
  }

  const fileRow = page.locator('.file-row').filter({ hasText: 'notes.txt' });
  const directoryRow = page.locator('.file-row').filter({ hasText: 'docs' });
  await fileRow.click({ button: 'right' });
  await application.evaluate(async () => {
    for (let attempt = 0; attempt < 100 && !globalThis.__hustermSftpContextTemplate; attempt += 1) await new Promise(resolve => setTimeout(resolve, 10));
  });
  const fileLabels = await application.evaluate(() => globalThis.__hustermSftpContextTemplate.filter(item => item.label).map(item => item.label));
  assert.deepEqual(fileLabels, ['编辑文件', '下载到本地…', '重命名…', '修改权限…', '复制远程路径', '删除文件…']);

  await directoryRow.click();
  await application.evaluate(() => globalThis.__hustermSftpContextTemplate.find(item => item.label === '下载到本地…').click());
  await page.waitForFunction(() => document.querySelector('#toast-region')?.textContent.includes('文件会话或选中项已改变'));
  assert.equal(await application.evaluate(() => globalThis.__hustermContextDownloads.length), 0);

  await fileRow.click({ button: 'right' });
  await application.evaluate(() => globalThis.__hustermSftpContextTemplate.find(item => item.label === '下载到本地…').click());
  await application.evaluate(async () => {
    for (let attempt = 0; attempt < 100 && !globalThis.__hustermContextDownloads.length; attempt += 1) await new Promise(resolve => setTimeout(resolve, 10));
  });
  const download = await application.evaluate(() => globalThis.__hustermContextDownloads[0]);
  assert.equal(download.remotePath, '/notes.txt');
  assert.equal(download.epoch, 'context-epoch');

  await directoryRow.click({ button: 'right' });
  const directoryLabels = await application.evaluate(() => globalThis.__hustermSftpContextTemplate.filter(item => item.label).map(item => item.label));
  assert.deepEqual(directoryLabels, ['打开目录', '下载到本地…', '重命名…', '修改权限…', '复制远程路径', '删除目录…']);
  await application.evaluate(() => globalThis.__hustermSftpContextTemplate.find(item => item.label === '打开目录').click());
  await page.waitForFunction(() => document.querySelector('#sftp-path')?.value === '/docs');
  assert.match(await page.locator('#sftp-files').textContent(), /空目录/);
});

test('uploads Finder drops, starts native remote drags, and shows transfer progress', async t => {
  const localDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'husterm-drop-e2e-'));
  const localFile = path.join(localDirectory, 'finder-upload.txt');
  fs.writeFileSync(localFile, 'finder upload');
  t.after(() => fs.rmSync(localDirectory, { recursive: true, force: true }));
  const session = { id: 'files-drag', name: 'Drag Files', type: 'ssh', host: 'drag.example.com', username: 'ops' };
  const { application, page } = await launchHUSTerm(t, {}, { version: 2, sessions: [session] });
  await application.evaluate(({ ipcMain }) => {
    globalThis.__hustermDroppedUpload = null;
    globalThis.__hustermNativeDrag = null;
    ipcMain.removeHandler('terminal:open-ssh');
    ipcMain.handle('terminal:open-ssh', (_event, options) => ({ id: options.id, pid: 4242, kind: 'ssh' }));
    for (const channel of ['sftp:connect', 'sftp:pending-host-key', 'sftp:list', 'sftp:disconnect', 'sftp:upload-paths', 'sftp:drag-download']) ipcMain.removeHandler(channel);
    ipcMain.handle('sftp:connect', () => ({ connected: true, epoch: 'drag-epoch' }));
    ipcMain.handle('sftp:pending-host-key', () => null);
    ipcMain.handle('sftp:list', () => [{ name: 'remote.bin', path: '/remote.bin', size: 100, modified: Date.now(), directory: false, mode: 33188 }]);
    ipcMain.handle('sftp:disconnect', () => true);
    ipcMain.handle('sftp:upload-paths', (_event, options) => {
      globalThis.__hustermDroppedUpload = options;
      return new Promise(resolve => { globalThis.__hustermFinishDroppedUpload = () => resolve(['/finder-upload.txt']); });
    });
    ipcMain.handle('sftp:drag-download', (_event, options) => {
      globalThis.__hustermNativeDrag = options;
      return new Promise(resolve => { globalThis.__hustermFinishNativeDrag = () => resolve(true); });
    });
  });

  await page.locator('[data-session-id="files-drag"]').click();
  await page.locator('[data-header-action="files"]').click();
  await page.waitForFunction(() => document.querySelectorAll('#sftp-files .file-row').length === 1);
  await page.evaluate(() => {
    const input = document.createElement('input');
    input.id = 'finder-drop-source';
    input.type = 'file';
    input.hidden = true;
    document.body.append(input);
  });
  await page.locator('#finder-drop-source').setInputFiles(localFile);
  assert.equal(await page.evaluate(() => window.husterm.sftp.pathForDroppedFile(document.querySelector('#finder-drop-source').files[0])), localFile);
  await page.evaluate(() => {
    const transfer = new DataTransfer();
    transfer.items.add(document.querySelector('#finder-drop-source').files[0]);
    document.querySelector('#sftp-panel').dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }));
  });
  await application.evaluate(async () => {
    for (let attempt = 0; attempt < 100 && !globalThis.__hustermDroppedUpload; attempt += 1) await new Promise(resolve => setTimeout(resolve, 10));
  });
  assert.deepEqual(await application.evaluate(() => globalThis.__hustermDroppedUpload.localPaths), [localFile]);
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('sftp:progress', {
    id: 'sftp:files-drag', direction: 'upload', path: '/finder-upload.txt', transferred: 25, total: 100
  }));
  await page.waitForFunction(() => document.querySelector('#sftp-progress')?.getAttribute('aria-valuenow') === '25');
  assert.match(await page.locator('#sftp-progress > span').textContent(), /上传.*25%/);
  await application.evaluate(() => globalThis.__hustermFinishDroppedUpload());
  await page.waitForFunction(() => document.querySelector('#sftp-progress > span')?.textContent === '上传完成');

  await page.evaluate(() => {
    document.querySelector('.file-row').dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: new DataTransfer() }));
  });
  await application.evaluate(async () => {
    for (let attempt = 0; attempt < 100 && !globalThis.__hustermNativeDrag; attempt += 1) await new Promise(resolve => setTimeout(resolve, 10));
  });
  assert.deepEqual(await application.evaluate(() => globalThis.__hustermNativeDrag), {
    id: 'sftp:files-drag', remotePath: '/remote.bin', defaultName: 'remote.bin', directory: false, epoch: 'drag-epoch'
  });
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('sftp:progress', {
    id: 'sftp:files-drag', direction: 'download', path: '/remote.bin', transferred: 60, total: 100
  }));
  await page.waitForFunction(() => document.querySelector('#sftp-progress')?.getAttribute('aria-valuenow') === '60');
  assert.match(await page.locator('#sftp-progress > span').textContent(), /下载.*60%/);
  await application.evaluate(() => globalThis.__hustermFinishNativeDrag());
  await page.waitForFunction(() => document.querySelector('#sftp-progress > span')?.textContent === '下载完成');
});

test('reviews an imported SSH session before opening it from the file workspace', async t => {
  const session = { id: 'review-files', name: 'Review Files', type: 'ssh', host: 'review.example.com', username: 'ops', imported: true, requiresReview: true };
  const { application, page } = await launchHUSTerm(t, {}, { version: 2, sessions: [session] });
  await application.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler('terminal:open-ssh');
    ipcMain.handle('terminal:open-ssh', (_event, options) => ({ id: options.id, pid: 4242, kind: 'ssh' }));
    for (const channel of ['sftp:connect', 'sftp:pending-host-key', 'sftp:list', 'sftp:disconnect']) ipcMain.removeHandler(channel);
    ipcMain.handle('sftp:connect', () => ({ connected: true, epoch: 'review-epoch' }));
    ipcMain.handle('sftp:pending-host-key', () => null);
    ipcMain.handle('sftp:list', () => []);
    ipcMain.handle('sftp:disconnect', () => true);
  });
  await page.locator('[data-session-id="review-files"]').click();
  await page.waitForSelector('#session-form');
  assert.equal(await page.locator('#sftp-panel').evaluate(element => element.classList.contains('hidden')), true);
  await page.locator('#session-form').getByRole('button', { name: '保存并连接' }).click();
  await page.waitForSelector('#session-form', { state: 'detached' });
  assert.equal(await page.locator('.tab').count(), 1);
  await page.locator('[data-header-action="files"]').click();
  await page.waitForFunction(() => document.querySelector('#sftp-host')?.textContent === 'ops@review.example.com');
  assert.equal(await page.locator('[data-sidebar="sessions"].active').count(), 1);
  const saved = await page.evaluate(async () => (await window.husterm.bootstrap()).data.sessions.find(item => item.id === 'review-files'));
  assert.equal(saved.requiresReview, false);
});

test('resizes and persists the session sidebar and file workspace panes', async t => {
  const session = { id: 'resize-files', name: 'Resize Files', type: 'ssh', host: 'resize.example.com', username: 'ops' };
  const { application, page } = await launchHUSTerm(t, {}, { version: 2, sessions: [session] });
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1024, 768));
  await page.waitForFunction(() => window.innerWidth <= 1024);
  await application.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler('terminal:open-ssh');
    ipcMain.handle('terminal:open-ssh', (_event, options) => ({ id: options.id, pid: 4242, kind: 'ssh' }));
    for (const channel of ['sftp:connect', 'sftp:pending-host-key', 'sftp:list', 'sftp:disconnect']) ipcMain.removeHandler(channel);
    ipcMain.handle('sftp:connect', () => ({ connected: true, epoch: 'resize-epoch' }));
    ipcMain.handle('sftp:pending-host-key', () => null);
    ipcMain.handle('sftp:list', () => []);
    ipcMain.handle('sftp:disconnect', () => true);
  });
  await page.locator('[data-session-id="resize-files"]').click();
  await page.locator('[data-header-action="files"]').click();
  await page.waitForFunction(() => document.querySelector('#sftp-host')?.textContent === 'ops@resize.example.com');

  const dragBy = async (locator, deltaX) => {
    const box = await locator.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + deltaX, box.y + box.height / 2, { steps: 8 });
    await page.mouse.up();
  };
  const sidebarBefore = await page.locator('.sidebar').evaluate(element => element.getBoundingClientRect().width);
  await dragBy(page.locator('#sidebar-resizer'), 44);
  const sidebarAfter = await page.locator('.sidebar').evaluate(element => element.getBoundingClientRect().width);
  assert.ok(sidebarAfter > sidebarBefore + 30);

  const sftpBefore = await page.locator('#sftp-panel').evaluate(element => element.getBoundingClientRect().width);
  await dragBy(page.locator('#sftp-resizer'), 48);
  const sftpAfter = await page.locator('#sftp-panel').evaluate(element => element.getBoundingClientRect().width);
  assert.ok(sftpAfter < sftpBefore - 30, `expected file workspace resize (${sftpBefore} -> ${sftpAfter})`);
  await page.waitForFunction(async maximum => {
    const settings = (await window.husterm.bootstrap()).data.settings;
    return settings.sidebarWidth > 268 && settings.sftpWidth < maximum;
  }, sftpBefore - 30);
  const persisted = await page.evaluate(async () => (await window.husterm.bootstrap()).data.settings);

  await page.reload();
  await page.waitForSelector('#sidebar-resizer');
  assert.equal(Math.round(await page.locator('.sidebar').evaluate(element => element.getBoundingClientRect().width)), persisted.sidebarWidth);
  assert.equal(Math.round(await page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--sftp-width')))), persisted.sftpWidth);

  const sidebarResizer = page.locator('#sidebar-resizer');
  const sidebarBox = await sidebarResizer.boundingBox();
  await page.mouse.dblclick(sidebarBox.x + sidebarBox.width / 2, sidebarBox.y + sidebarBox.height / 2);
  await page.waitForFunction(async () => (await window.husterm.bootstrap()).data.settings.sidebarWidth === 268);
  assert.equal(Math.round(await page.locator('.sidebar').evaluate(element => element.getBoundingClientRect().width)), 268);
});

test('creates session groups and persists drag moves, rename, and safe folder deletion', async t => {
  const { application, page } = await launchHUSTerm(t);
  const createFolder = async name => {
    await page.locator('#add-folder-button').click();
    await page.locator('#text-prompt-input').fill(name);
    await page.locator('#text-prompt-form').getByRole('button', { name: '确定' }).click();
    await page.waitForFunction(value => [...document.querySelectorAll('.session-group-title span')].some(node => node.textContent === value), name);
  };

  await createFolder('Production');
  await page.locator('#add-session-button').click();
  await page.locator('#session-form [name="name"]').fill('New Server');
  await page.locator('#session-form [name="folderId"]').selectOption({ label: 'Production' });
  await page.locator('#session-form [name="host"]').fill('new-server.example.com');
  await page.locator('#session-form [name="username"]').fill('ops');
  await page.locator('#session-form').getByRole('button', { name: '保存' }).click();
  await page.waitForSelector('#session-form', { state: 'detached' });
  assert.equal(await page.locator('[data-sidebar="sessions"].active').count(), 1);
  assert.equal(await page.locator('.session-item').filter({ hasText: 'New Server' }).count(), 1);
  assert.match(await page.locator('.session-group').filter({ hasText: 'Production' }).textContent(), /New Server/);

  await createFolder('Staging');
  const server = page.locator('.session-item').filter({ hasText: 'New Server' });
  const staging = page.locator('.session-group').filter({ hasText: 'Staging' });
  await server.dragTo(staging.locator('.session-group-title'));
  await page.waitForFunction(async () => {
    const data = (await window.husterm.bootstrap()).data;
    const session = data.sessions.find(item => item.name === 'New Server');
    const folder = data.folders.find(item => item.name === 'Staging');
    const rendered = [...document.querySelectorAll('.session-group')].find(group => group.querySelector('.session-group-title span')?.textContent === 'Staging');
    return session?.folderId === folder?.id && rendered?.textContent.includes('New Server');
  });
  const stagingId = await page.evaluate(async () => (await window.husterm.bootstrap()).data.folders.find(folder => folder.name === 'Staging').id);
  await application.evaluate(({ BrowserWindow }, id) => BrowserWindow.getAllWindows()[0].webContents.send('folder:command', { id, action: 'rename' }), stagingId);
  await page.locator('#text-prompt-input').fill('Development');
  await page.locator('#text-prompt-form').getByRole('button', { name: '确定' }).click();
  await page.waitForFunction(() => [...document.querySelectorAll('.session-group-title span')].some(node => node.textContent === 'Development'));

  page.once('dialog', dialog => dialog.accept());
  await application.evaluate(({ BrowserWindow }, id) => BrowserWindow.getAllWindows()[0].webContents.send('folder:command', { id, action: 'delete' }), stagingId);
  await page.waitForFunction(async id => {
    const data = (await window.husterm.bootstrap()).data;
    return !data.folders.some(folder => folder.id === id) && !data.sessions.find(session => session.name === 'New Server')?.folderId;
  }, stagingId);
  const ungrouped = page.locator('.session-group').filter({ has: page.locator('.session-group-title span', { hasText: '未分组' }) });
  assert.match(await ungrouped.textContent(), /New Server/);
});

test('allows the terminal scrollbar thumb to be clicked and dragged', async t => {
  const { application, page } = await launchHUSTerm(t);
  await page.locator('[data-quick="local"]').click();
  const tabId = await page.locator('.tab').getAttribute('data-tab-id');
  const output = Array.from({ length: 500 }, (_, index) => `scroll-line-${String(index).padStart(3, '0')}\r\n`).join('');
  await application.evaluate(({ BrowserWindow }, payload) => BrowserWindow.getAllWindows()[0].webContents.send('terminal:data', payload), { id: tabId, data: output });
  const viewport = page.locator('.terminal-pane.group-selected .xterm-viewport');
  await page.waitForFunction(() => {
    const element = document.querySelector('.terminal-pane.group-selected .xterm-viewport');
    return element && element.scrollHeight > element.clientHeight * 2 && element.scrollTop > 0;
  });
  const before = await viewport.evaluate(element => ({ top: element.scrollTop, max: element.scrollHeight - element.clientHeight, client: element.clientHeight, scroll: element.scrollHeight }));
  const box = await viewport.boundingBox();
  const thumbHeight = Math.max(28, before.client * before.client / before.scroll);
  const thumbTop = box.y + (before.top / before.max) * (before.client - thumbHeight);
  await page.mouse.move(box.x + box.width - 5, thumbTop + thumbHeight / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 5, Math.max(box.y + 20, thumbTop - 120), { steps: 8 });
  await page.mouse.up();
  const after = await viewport.evaluate(element => element.scrollTop);
  assert.ok(after < before.top - 20, `expected scrollbar drag to move upward (${before.top} -> ${after})`);
});

test('opens PTYs and cycles through 2/4-way terminal layouts', async t => {
  const { page } = await launchHUSTerm(t);
  await page.locator('[data-quick="local"]').click();
  await page.locator('.terminal-pane').waitFor();
  assert.equal(await page.locator('.terminal-pane').count(), 1);
  await page.locator('#terminal-stage .xterm-helper-textarea').focus();
  await page.keyboard.insertText("printf 'husterm-e2e-pty-ok\\n'");
  await page.keyboard.press('Enter');
  await page.locator('[data-terminal-action="split"]').first().click();
  await page.waitForFunction(() => document.querySelector('#terminal-stage').classList.contains('split-vertical'));
  assert.equal(await page.locator('.terminal-pane.split-active').count(), 2);
  assert.equal(await page.locator('.terminal-group').count(), 2);
  assert.deepEqual(await page.locator('.terminal-group-index').allTextContents(), ['1', '2']);
  assert.equal(await page.locator('.terminal-group-tabs').evaluateAll(headers => headers.every(header => header.getBoundingClientRect().height === 34)), true);
  await page.waitForFunction(() => document.querySelectorAll('.terminal-group-tab-status.connected').length === 2);
  assert.equal(await page.locator('.terminal-group-tab-status.connected').count(), 2);
  await page.locator('.terminal-group').nth(1).locator('[data-group-tab]').click();
  assert.equal(await page.locator('.terminal-group').nth(1).evaluate(group => group.classList.contains('active')), true);
  await page.locator('[data-terminal-action="split"]').first().click();
  await page.waitForFunction(() => document.querySelector('#terminal-stage').classList.contains('split-horizontal'));
  await page.locator('[data-terminal-action="split"]').first().click();
  await page.waitForFunction(() => document.querySelector('#terminal-stage').classList.contains('split-quad'));
  assert.equal(await page.locator('.terminal-pane.split-active').count(), 4);
  assert.equal(await page.locator('.terminal-group').count(), 4);
  assert.deepEqual(await page.locator('.terminal-group-index').allTextContents(), ['1', '2', '3', '4']);
  await page.locator('[data-terminal-action="split"]').first().click();
  await page.waitForFunction(() => !document.querySelector('#terminal-stage').className.includes('split-'));
  assert.equal(await page.locator('.terminal-group').count(), 1);
  assert.equal(await page.locator('.terminal-group-tabs').evaluate(element => getComputedStyle(element).display), 'none');
});

test('switches tabs independently inside split groups and moves them between groups', async t => {
  const { page } = await launchHUSTerm(t);
  await page.locator('[data-quick="local"]').click();
  await page.locator('[data-terminal-action="split"]').first().click();
  await page.waitForFunction(() => document.querySelectorAll('.terminal-group').length === 2);
  const groups = page.locator('.terminal-group');
  const originalSecondId = await groups.nth(1).locator('[data-group-tab]').getAttribute('data-group-tab');

  await groups.nth(0).locator('[data-new-group-tab]').click();
  await page.waitForFunction(() => document.querySelector('.terminal-group')?.querySelectorAll('[data-group-tab]').length === 2);
  const firstGroupTabs = groups.nth(0).locator('[data-group-tab]');
  const backgroundId = await firstGroupTabs.nth(0).getAttribute('data-group-tab');
  const movableId = await firstGroupTabs.nth(1).getAttribute('data-group-tab');
  await firstGroupTabs.nth(0).click();
  assert.equal(await groups.nth(0).locator('[data-group-tab].selected').getAttribute('data-group-tab'), backgroundId);
  assert.equal(await groups.nth(1).locator('[data-group-tab].selected').getAttribute('data-group-tab'), originalSecondId);

  await groups.nth(0).locator(`[data-group-tab="${movableId}"]`).dragTo(groups.nth(1).locator('.terminal-group-tab-list'));
  await page.waitForFunction(id => document.querySelectorAll('.terminal-group')[1]?.querySelector(`[data-group-tab="${id}"]`), movableId);
  assert.deepEqual(await groups.evaluateAll(items => items.map(item => item.querySelectorAll('[data-group-tab]').length)), [1, 2]);
  assert.equal(await groups.nth(1).locator('[data-group-tab].selected').getAttribute('data-group-tab'), movableId);
  assert.equal(await groups.nth(0).locator('.terminal-pane.group-selected').getAttribute('data-tab-id'), backgroundId);
  assert.equal(await groups.nth(1).locator('.terminal-pane.group-selected').getAttribute('data-tab-id'), movableId);
  assert.equal(await page.locator('.terminal-pane').count(), 3);
  await groups.nth(1).locator(`[data-group-tab="${movableId}"]`).dragTo(groups.nth(1).locator(`[data-group-tab="${originalSecondId}"]`));
  await page.waitForFunction(id => document.querySelectorAll('.terminal-group')[1]?.querySelector('[data-group-tab]')?.dataset.groupTab === id, movableId);
  assert.deepEqual(await groups.nth(1).locator('[data-group-tab]').evaluateAll(tabs => tabs.map(tab => tab.dataset.groupTab)), [movableId, originalSecondId]);

  await page.evaluate(id => {
    const source = document.querySelector(`[data-group-tab="${id}"]`);
    const target = document.querySelectorAll('.terminal-group')[1].querySelector('.terminal-group-content');
    const dataTransfer = new DataTransfer();
    source.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer }));
    target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer }));
    target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
    source.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer }));
  }, backgroundId);
  await page.waitForFunction(() => document.querySelectorAll('.terminal-group')[0]?.querySelectorAll('[data-group-tab]').length === 0);
  assert.equal(await groups.count(), 2);
  assert.equal(await groups.nth(0).locator('[data-group-tab]').count(), 0);
  assert.equal(await groups.nth(0).locator('.terminal-group-empty').isVisible(), true);

  await groups.nth(1).locator(`[data-group-tab="${movableId}"]`).dragTo(groups.nth(0).locator('.terminal-group-content'));
  await page.waitForFunction(id => document.querySelectorAll('.terminal-group')[0]?.querySelector(`[data-group-tab="${id}"]`), movableId);
  assert.deepEqual(await groups.evaluateAll(items => items.map(item => item.querySelectorAll('[data-group-tab]').length)), [1, 2]);
  assert.equal(await groups.nth(0).locator('.terminal-pane.group-selected').getAttribute('data-tab-id'), movableId);

  await groups.nth(0).locator(`[data-group-tab="${movableId}"]`).dragTo(groups.nth(1).locator('.terminal-group-content'));
  await page.waitForFunction(() => document.querySelectorAll('.terminal-group')[0]?.querySelector('.terminal-group-empty'));
  await groups.nth(0).locator('.terminal-group-empty').click();
  await page.waitForFunction(() => document.querySelectorAll('.terminal-group')[0]?.querySelectorAll('[data-group-tab]').length === 1);
  assert.equal(await groups.count(), 2);
  assert.equal(await groups.nth(0).locator('.terminal-pane.group-selected').count(), 1);
  assert.equal(await page.locator('.terminal-pane').count(), 4);

  await groups.nth(1).locator('[data-merge-group]').click();
  await page.waitForFunction(() => document.querySelectorAll('.terminal-group').length === 1);
  assert.equal(await page.locator('.tab').count(), 4);
  assert.equal(await page.locator('.terminal-group-tabs').evaluate(element => getComputedStyle(element).display), 'none');
});

test('records a macro with the in-app name dialog and replays it', async t => {
  const { page } = await launchHUSTerm(t);
  await page.locator('[data-quick="local"]').click();
  await page.locator('[data-menu-action="macros"]').click();
  page.once('dialog', dialog => dialog.accept());
  await page.locator('#record-macro').click();
  await page.waitForSelector('#terminal-record-button.active');
  await page.locator('#terminal-stage .xterm-helper-textarea').focus();
  await page.keyboard.insertText("printf 'husterm-macro-e2e-ok\\n'");
  await page.keyboard.press('Enter');
  await page.locator('#terminal-record-button').click();
  await page.locator('#text-prompt-form').waitFor();
  await page.locator('#text-prompt-input').fill('E2E recorded macro');
  await page.locator('#text-prompt-form').getByRole('button', { name: '确定' }).click();
  await page.locator('[data-menu-action="macros"]').click();
  await page.locator('[data-macro-id]').filter({ hasText: 'E2E recorded macro' }).click();
  const content = await page.locator('#macro-content').inputValue();
  assert.match(content, /@send [a-zA-Z0-9+/]+=*/);
  await page.locator('#run-macro').click();
  await page.waitForSelector('.toast:not(.error)');
});

test('handles renderer tab commands and advanced search controls', async t => {
  const { application, page } = await launchHUSTerm(t);
  await page.locator('[data-quick="local"]').click();
  const tabId = await page.locator('.tab').getAttribute('data-tab-id');
  await application.evaluate(({ BrowserWindow }, payload) => BrowserWindow.getAllWindows()[0].webContents.send('tab:command', payload), { id: tabId, action: 'rename' });
  await page.locator('#text-prompt-form').waitFor();
  await page.locator('#text-prompt-input').fill('Pinned E2E');
  await page.locator('#text-prompt-form').getByRole('button', { name: '确定' }).click();
  assert.equal(await page.locator('.tab-label').textContent(), 'Pinned E2E');
  await application.evaluate(({ BrowserWindow }, payload) => BrowserWindow.getAllWindows()[0].webContents.send('tab:command', payload), { id: tabId, action: 'pin' });
  await page.waitForSelector(`.tab[data-tab-id="${tabId}"].pinned`);
  await page.locator('#terminal-search-input').fill('husterm');
  await page.locator('.search-option[title="区分大小写"]').click();
  await page.locator('.search-option[title="正则表达式"]').click();
  await page.locator('.search-option[title="全词匹配"]').click();
  await page.locator('[data-terminal-action="find-next"]').click();
  await page.locator('[data-terminal-action="find-previous"]').click();
  assert.deepEqual(await page.locator('.search-option input:checked').count(), 3);
});

test('broadcasts terminal input to both visible split PTYs', async t => {
  const { page } = await launchHUSTerm(t);
  await page.locator('[data-quick="local"]').click();
  await page.locator('[data-terminal-action="split"]').first().click();
  await page.waitForFunction(() => document.querySelectorAll('.terminal-pane.split-active').length === 2);
  await page.locator('.terminal-group').nth(0).locator('[data-new-group-tab]').click();
  await page.waitForFunction(() => document.querySelectorAll('.terminal-pane').length === 3);
  await page.locator('#broadcast-toggle').check();
  await page.locator('.terminal-pane.active .xterm-helper-textarea').focus();
  await page.keyboard.insertText("printf 'husterm-broadcast-e2e-ok\\n'");
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => [...document.querySelectorAll('.terminal-pane.split-active .xterm-rows')].every(node => node.textContent.includes('husterm-broadcast-e2e-ok')));
  const outputs = await page.locator('.terminal-pane.split-active .xterm-rows').allTextContents();
  assert.equal(outputs.length, 2);
  assert.equal(outputs.every(output => output.includes('husterm-broadcast-e2e-ok')), true);
  const hiddenOutputs = await page.locator('.terminal-pane:not(.split-active) .xterm-rows').allTextContents();
  assert.equal(hiddenOutputs.length, 1);
  assert.equal(hiddenOutputs.every(output => !output.includes('husterm-broadcast-e2e-ok')), true);
});

test('requires confirmation for multiline paste and honors cancel and accept', async t => {
  const { page } = await launchHUSTerm(t);
  await page.locator('[data-quick="local"]').click();
  const paste = text => page.locator('.terminal-pane.active .xterm-helper-textarea').evaluate((textarea, value) => {
    const transfer = new DataTransfer();
    transfer.setData('text/plain', value);
    textarea.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: transfer }));
  }, text);

  page.once('dialog', dialog => dialog.dismiss());
  await paste("printf 'husterm-paste-cancelled\\n'\nprintf 'second-line\\n'\n");
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal((await page.locator('.terminal-pane.active .xterm-rows').textContent()).includes('husterm-paste-cancelled'), false);

  page.once('dialog', dialog => dialog.accept());
  await paste("printf 'husterm-paste-accepted\\n'\nprintf 'second-line\\n'\n");
  await page.waitForFunction(() => document.querySelector('.terminal-pane.active .xterm-rows').textContent.includes('husterm-paste-accepted'));
});

test('executes duplicate and relative tab-close commands without affecting the target tab', async t => {
  const { application, page } = await launchHUSTerm(t);
  await page.locator('[data-quick="local"]').click();
  await page.locator('[data-terminal-action="duplicate"]').click();
  await page.locator('[data-terminal-action="duplicate"]').click();
  await page.locator('[data-terminal-action="duplicate"]').click();
  await page.waitForFunction(() => document.querySelectorAll('.tab').length === 4);
  let ids = await page.locator('.tab').evaluateAll(tabs => tabs.map(tab => tab.dataset.tabId));
  const target = ids[2];
  await application.evaluate(({ BrowserWindow }, payload) => BrowserWindow.getAllWindows()[0].webContents.send('tab:command', payload), { id: target, action: 'close-left' });
  await page.waitForFunction(() => document.querySelectorAll('.tab').length === 2);
  assert.equal(await page.locator(`.tab[data-tab-id="${target}"]`).count(), 1);

  await application.evaluate(({ BrowserWindow }, payload) => BrowserWindow.getAllWindows()[0].webContents.send('tab:command', payload), { id: target, action: 'duplicate' });
  await page.waitForFunction(() => document.querySelectorAll('.tab').length === 3);
  await application.evaluate(({ BrowserWindow }, payload) => BrowserWindow.getAllWindows()[0].webContents.send('tab:command', payload), { id: target, action: 'close-others' });
  await page.waitForFunction(() => document.querySelectorAll('.tab').length === 1);

  await application.evaluate(({ BrowserWindow }, payload) => BrowserWindow.getAllWindows()[0].webContents.send('tab:command', payload), { id: target, action: 'duplicate' });
  await page.waitForFunction(() => document.querySelectorAll('.tab').length === 2);
  ids = await page.locator('.tab').evaluateAll(tabs => tabs.map(tab => tab.dataset.tabId));
  await application.evaluate(({ BrowserWindow }, payload) => BrowserWindow.getAllWindows()[0].webContents.send('tab:command', payload), { id: ids[0], action: 'close-right' });
  await page.waitForFunction(() => document.querySelectorAll('.tab').length === 1);
  assert.equal(await page.locator(`.tab[data-tab-id="${ids[0]}"]`).count(), 1);
});

test('saves a remote tunnel with its local target host through the GUI', async t => {
  const { page } = await launchHUSTerm(t);
  await page.locator('[data-header-action="session"]').click();
  await page.locator('#session-form [name="name"]').fill('Tunnel SSH');
  await page.locator('#session-form [name="host"]').fill('ssh.example.com');
  await page.locator('#session-form [name="username"]').fill('ops');
  await page.locator('#session-form').getByRole('button', { name: '保存' }).click();
  await page.waitForSelector('#session-form', { state: 'detached' });

  await page.locator('[data-header-action="tunnels"]').click();
  await page.locator('#add-tunnel').click();
  await page.locator('#tunnel-form [name="name"]').fill('Remote app');
  await page.locator('#tunnel-form [name="type"]').selectOption('remote');
  await page.locator('#tunnel-form [name="sessionId"]').selectOption({ label: 'Tunnel SSH' });
  await page.locator('#tunnel-form [name="localPort"]').fill('3000');
  await page.locator('#tunnel-form [name="targetHost"]').fill('app.internal');
  await page.locator('#tunnel-form [name="remotePort"]').fill('19090');
  assert.equal(await page.locator('#tunnel-target-host span').textContent(), '本地主机');
  await page.locator('#tunnel-form').getByRole('button', { name: '保存' }).click();
  await page.waitForSelector('#tunnel-form', { state: 'detached' });

  const saved = await page.evaluate(async () => (await window.husterm.bootstrap()).data.tunnels[0]);
  assert.equal(saved.type, 'remote');
  assert.equal(saved.localHost, 'app.internal');
  assert.equal(saved.remoteHost, undefined);
  assert.match(await page.locator('#tunnel-list').textContent(), /127\.0\.0\.1:19090 → app\.internal:3000/);
});

test('imports a GB18030 MobaXterm sessions file through the GUI', async t => {
  const { application, page, userData } = await launchHUSTerm(t);
  const fixture = path.join(userData, 'MobaXterm Sessions.mxtsessions');
  const identityFile = path.join(userData, 'id.pem');
  fs.writeFileSync(identityFile, 'test key', { mode: 0o600 });
  const encodedFolder = Buffer.from([0xc9, 0xcc, 0xc2, 0xe5]);
  const fields = ['#109#0', 'ssh.example.com', '2222', 'ops', '', '-1', '-1', '', '', '', '', '0', '0', '0', identityFile];
  fields[8] = 'gateway.example.com';
  fields[9] = '10022';
  fields[10] = 'jump';
  fields[15] = identityFile;
  fs.writeFileSync(fixture, Buffer.concat([
    Buffer.from('[Bookmarks]\r\nSubRep='), encodedFolder,
    Buffer.from(`\r\nImgNum=41\r\nImported SSH=${fields.join('%')}\r\n`)
  ]));
  await application.evaluate(({ dialog }, filePath) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filePath] });
  }, fixture);
  await application.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler('terminal:open-ssh');
    ipcMain.handle('terminal:open-ssh', (_event, options) => ({ id: options.id, pid: 4242, kind: 'ssh' }));
  });
  await page.locator('[data-header-action="session"]').click();
  await page.locator('#session-form [name="name"]').fill('Manual SSH');
  await page.locator('#session-form [name="host"]').fill('manual.example.com');
  await page.locator('#session-form [name="username"]').fill('manual');
  await page.locator('#session-form').getByRole('button', { name: '保存' }).click();
  await page.waitForSelector('#session-form', { state: 'detached' });
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('app:command', 'import'));
  await page.waitForFunction(async () => (await window.husterm.bootstrap()).data.sessions.some(session => session.host === 'ssh.example.com'));
  const data = await page.evaluate(async () => (await window.husterm.bootstrap()).data);
  const imported = data.sessions.find(session => session.host === 'ssh.example.com');
  assert.equal(imported.name, 'Imported SSH');
  assert.equal(imported.host, 'ssh.example.com');
  assert.equal(imported.port, 2222);
  assert.equal(imported.username, 'ops');
  assert.equal(imported.jumpHost, 'jump@gateway.example.com:10022');
  assert.equal(imported.imported, true);
  assert.equal(imported.requiresReview, true);
  assert.equal(data.folders[0].name, '\u5546\u6d1b');
  assert.equal(imported.folderId, data.folders[0].id);
  assert.deepEqual(await page.locator('.sidebar-segmented button span').allTextContents(), ['会话', '收藏', '活动']);
  assert.equal(await page.locator('[data-header-action="files"]').count(), 1);
  assert.equal(await page.locator('.session-item').count(), 2);
  const group = page.locator('.session-group').filter({ hasText: 'Imported SSH' });
  await group.locator('.session-group-title').click();
  assert.equal(await group.locator('.session-item').isVisible(), false);
  await group.locator('.session-group-title').click();
  assert.equal(await group.locator('.session-item').isVisible(), true);
  await group.locator('.session-item').click();
  await page.locator('#session-form').waitFor();
  assert.equal(await page.locator('#session-form [name="identityFile"]').inputValue(), identityFile);
  assert.equal(await page.locator('#session-form [name="jumpHost"]').inputValue(), 'jump@gateway.example.com:10022');
  await page.locator('#session-form [name="favorite"]').check();
  await page.locator('#session-form').getByRole('button', { name: '保存并连接' }).click();
  await page.waitForSelector('.tab');
  const reviewed = await page.evaluate(async () => (await window.husterm.bootstrap()).data.sessions.find(session => session.name === 'Imported SSH'));
  assert.equal(reviewed.requiresReview, false);
  assert.equal(reviewed.imported, true);
  assert.equal(reviewed.favorite, true);

  await page.locator('[data-sidebar="sessions"]').click();
  assert.equal(await page.locator('.session-item').count(), 2);
  assert.match(await page.locator('.session-tree').textContent(), /Manual SSH/);
  assert.match(await page.locator('.session-tree').textContent(), /Imported SSH/);
  await page.locator('[data-sidebar="favorites"]').click();
  assert.equal(await page.locator('.session-item').count(), 1);
  assert.match(await page.locator('.session-item').textContent(), /Imported SSH/);
  await page.locator('[data-sidebar="active"]').click();
  assert.equal(await page.locator('.session-item').count(), 1);
  assert.match(await page.locator('.session-item').textContent(), /Imported SSH/);
  const tabId = await page.locator('.tab').getAttribute('data-tab-id');
  await application.evaluate(({ BrowserWindow }, id) => BrowserWindow.getAllWindows()[0].webContents.send('terminal:exit', { id, exitCode: 255 }), tabId);
  await page.locator('[data-sidebar="active"]').click();
  assert.equal(await page.locator('.session-item').count(), 0);
  await page.locator('.tab-close').click();
});

test('confirms every jump and target host key before opening SFTP', async t => {
  const { application, page } = await launchHUSTerm(t);
  await application.evaluate(({ ipcMain }) => {
    globalThis.__hustermSftpConnectCount = 0;
    globalThis.__hustermSftpTrustCount = 0;
    for (const channel of ['sftp:connect', 'sftp:pending-host-key', 'sftp:trust-host', 'sftp:list', 'sftp:disconnect']) ipcMain.removeHandler(channel);
    ipcMain.handle('sftp:connect', () => {
      globalThis.__hustermSftpConnectCount += 1;
      if (globalThis.__hustermSftpConnectCount < 4) throw new Error('SSH host key confirmation required');
      return { connected: true, epoch: 'e2e-sftp-epoch' };
    });
    ipcMain.handle('sftp:pending-host-key', () => {
      if (globalThis.__hustermSftpConnectCount === 1) return { authority: 'gateway.example.com:22', fingerprint: 'GATEWAY', changed: false };
      if (globalThis.__hustermSftpConnectCount === 2) return { authority: 'gateway-two.example.com:22', fingerprint: 'GATEWAY_TWO', changed: false };
      if (globalThis.__hustermSftpConnectCount === 3) return { authority: 'target.example.com:22', fingerprint: 'TARGET', changed: false };
      return null;
    });
    ipcMain.handle('sftp:trust-host', () => ({ trusted: ++globalThis.__hustermSftpTrustCount }));
    ipcMain.handle('sftp:list', () => []);
    ipcMain.handle('sftp:disconnect', () => true);
  });
  await page.locator('[data-header-action="session"]').click();
  await page.locator('#session-form [name="name"]').fill('Jump SFTP E2E');
  await page.locator('#session-form [name="host"]').fill('target.example.com');
  await page.locator('#session-form [name="username"]').fill('ops');
  await page.locator('#session-form [name="jumpHost"]').fill('jump@gateway.example.com:22,jump@gateway-two.example.com:22');
  await page.locator('#session-form [name="favorite"]').check();
  await page.locator('#session-form').getByRole('button', { name: '保存' }).click();
  await page.locator('[data-sidebar="favorites"]').click();
  await page.locator('.session-item').click();
  await page.waitForSelector('.tab');
  let confirmations = 0;
  page.on('dialog', async dialog => { confirmations += 1; await dialog.accept(); });
  await page.locator('[data-terminal-action="sftp"]').click();
  await page.waitForFunction(() => document.querySelector('#sftp-panel') && !document.querySelector('#sftp-panel').classList.contains('hidden'));
  await page.waitForFunction(() => document.querySelector('#sftp-files')?.textContent.includes('空目录'));
  assert.equal(confirmations, 3);
  const counts = await application.evaluate(() => ({ connects: globalThis.__hustermSftpConnectCount, trusts: globalThis.__hustermSftpTrustCount }));
  assert.deepEqual(counts, { connects: 4, trusts: 3 });
});
