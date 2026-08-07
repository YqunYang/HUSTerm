const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const { app, BrowserWindow, Menu, ipcMain, dialog, shell, nativeTheme, clipboard } = require('electron');
const net = require('node:net');
const { WebSocketServer } = require('ws');
const { JsonStore, migrateLegacyStoreFiles } = require('./store');
const { ProcessManager } = require('./process-manager');
const {
  parseSessionFile,
  validateSessionSchema,
  sanitizeImportedSession,
  sanitizeImportedFolder,
  sanitizeImportedTunnel,
  sanitizeImportedMacro,
  deduplicateImportedSessions,
  resolveImportedIdentityFile,
  repairImportedIdentityPaths
} = require('./session-importers');
const { resolveSessionForExecution, resolveTunnelExecution, deriveDesktopSessionForExecution } = require('./execution-policy');
const {
  sanitizeDataPatch,
  prepareTunnelForSave,
  prepareMacroForSave,
  assertSessionDeletable,
  assertSessionSaveAllowed,
  prepareFolderForSave,
  prepareSessionMove,
  prepareFolderDelete
} = require('./data-policy');
const { stripAnsi, limitOutput, safeOutputFilename, createPrintHtml } = require('./terminal-output');
const {
  getRuntimeExecutables,
  getHomebrewExecutable,
  getXQuartzAppPath,
  getX11Display,
  InstallAuthorizationGate
} = require('./runtime-dependencies');
const { resolveToolCommand } = require('./tool-command-policy');
const {
  LINUX_DESKTOP_CHECK,
  LINUX_DESKTOP_PRIVILEGE_CHECK,
  buildLinuxDesktopInstallCommand,
  parseLinuxDesktopCheck,
  isLocalProxyClosureError,
  buildLinuxDesktopCommand,
  buildLinuxDesktopCleanupCommand,
  createLinuxDesktopPort,
  createLinuxDesktopToken
} = require('./linux-desktop');

let mainWindow;
let store;
let processes;
const xQuartzInstallGate = new InstallAuthorizationGate();
let xQuartzPromptInProgress = false;
const linuxDesktopFlights = new Map();
let quitCleanupComplete = false;
let quitCleanupPromise = null;
const desktopViewers = new Map();
const desktopViewerConfigs = new Map();
const desktopTunnelStopTimers = new Map();
const DESKTOP_TUNNEL_GRACE_MS = 15000;
const XQUARTZ_PASSWORD_NOTICE = [
  '\r\n\x1b[1;33mHUSTerm 本机密码提示\x1b[0m',
  '现在先不要输入密码。请等待下方出现以“[HUSTerm]”开头的密码提示。',
  '届时请输入这台 Mac 的登录密码，不是 SSH 或服务器密码；真实密码输入不会显示字符，输完按回车。\r\n\r\n'
].join('\r\n');
const XQUARTZ_SUDO_PROMPT = '[HUSTerm] 请输入本机 macOS 登录/管理员密码（不是服务器密码；输入不会显示）: ';

function safeTransferName(value) {
  if (typeof value !== 'string' || !value || value === '.' || value === '..' || path.basename(value) !== value || value.includes('\0')) {
    throw new Error('Invalid transfer item name');
  }
  return value;
}

async function validateLocalUploadPaths(localPaths) {
  if (!Array.isArray(localPaths) || localPaths.length < 1 || localPaths.length > 100) throw new Error('Select between 1 and 100 local items');
  const stack = [...localPaths];
  let inspected = 0;
  while (stack.length) {
    const localPath = stack.pop();
    if (typeof localPath !== 'string' || !path.isAbsolute(localPath)) throw new Error('Dropped item is not a valid local path');
    const stats = await fs.promises.lstat(localPath);
    if (stats.isSymbolicLink()) throw new Error('Symbolic links are not supported for upload');
    if (stats.isDirectory()) stack.push(...(await fs.promises.readdir(localPath)).map(name => path.join(localPath, name)));
    else if (!stats.isFile()) throw new Error('Only regular files and directories can be uploaded');
    inspected += 1;
    if (inspected > 100000) throw new Error('Upload contains too many local items');
  }
}

function uniqueDownloadDirectory(parent, defaultName) {
  const safeName = safeTransferName(defaultName);
  let target = path.join(parent, safeName);
  for (let suffix = 2; fs.existsSync(target); suffix += 1) target = path.join(parent, `${safeName} (${suffix})`);
  return target;
}

async function uploadSftpPaths({ id, remotePath, epoch }, localPaths) {
  await validateLocalUploadPaths(localPaths);
  const names = localPaths.map(localPath => safeTransferName(path.basename(localPath)));
  const remoteEntries = await processes.sftpList(id, remotePath, epoch);
  const existing = new Set(remoteEntries.map(item => item.name));
  const collisions = names.filter(name => existing.has(name));
  if (collisions.length) {
    const result = await dialog.showMessageBox(mainWindow, {
      type: 'warning',
      title: '远程项目已存在',
      message: `${collisions.slice(0, 5).join('、')}${collisions.length > 5 ? ` 等 ${collisions.length} 项` : ''} 已存在`,
      detail: '继续会覆盖同名文件；同名目录会合并，并覆盖其中的同名文件。',
      buttons: ['取消', '覆盖并继续'],
      defaultId: 0,
      cancelId: 0
    });
    if (result.response !== 1) return [];
  }
  const uploaded = [];
  for (let index = 0; index < localPaths.length; index += 1) {
    const target = `${remotePath.replace(/\/$/, '')}/${names[index]}`;
    await processes.sftpUploadTree(id, localPaths[index], target, epoch);
    uploaded.push(target);
  }
  return uploaded;
}

const sftpDragExports = new Set();

function removeSftpDragExport(directory) {
  sftpDragExports.delete(directory);
  fs.rmSync(directory, { recursive: true, force: true });
}

async function startSftpNativeDrag(event, { id, remotePath, defaultName, directory, epoch }) {
  const safeName = safeTransferName(defaultName);
  const exportDirectory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'husterm-drag-'));
  await fs.promises.chmod(exportDirectory, 0o700);
  sftpDragExports.add(exportDirectory);
  const target = path.join(exportDirectory, safeName);
  try {
    if (directory) await processes.sftpDownloadTree(id, remotePath, target, epoch);
    else await processes.sftpDownload(id, remotePath, target, epoch);
    if (event.sender.isDestroyed()) throw new Error('File window closed before the drag was ready');
    const icon = await app.getFileIcon(target, { size: 'normal' });
    event.sender.startDrag({ file: target, icon });
    const cleanup = setTimeout(() => removeSftpDragExport(exportDirectory), 60_000);
    cleanup.unref?.();
    return true;
  } catch (error) {
    removeSftpDragExport(exportDirectory);
    throw error;
  }
}

function repairStoredImportedIdentityPaths() {
  const repaired = repairImportedIdentityPaths(store.data, os.homedir());
  if (repaired.changed) store.saveData({ sessions: repaired.sessions });
}

if (process.env.NODE_ENV === 'test' && process.env.HUSTERM_TEST_USER_DATA) {
  app.setPath('userData', path.resolve(process.env.HUSTERM_TEST_USER_DATA));
}

const send = (channel, payload) => {
  if (channel === 'terminal:exit') xQuartzInstallGate.release(payload?.id);
  if (channel === 'tunnel:state' && payload?.id && payload.running === false && payload.connecting === false) {
    const stopTimer = desktopTunnelStopTimers.get(payload.id);
    if (stopTimer) clearTimeout(stopTimer);
    desktopTunnelStopTimers.delete(payload.id);
    const viewer = desktopViewers.get(payload.id);
    if (viewer) closeDesktopViewer(viewer, { destroyWindow: true, tunnelAlreadyStopped: true });
  }
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
};

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 980,
    minHeight: 640,
    title: 'HUSTerm',
    backgroundColor: '#111416',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 16, y: 14 },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webviewTag: false
    }
  });
  restrictWindowNavigation(mainWindow);
  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  if (process.argv.includes('--dev')) mainWindow.webContents.openDevTools({ mode: 'detach' });
}

function restrictWindowNavigation(window) {
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event, url) => {
    if (url !== window.webContents.getURL()) event.preventDefault();
  });
}

function cancelDesktopTunnelStop(tunnelId) {
  const timer = desktopTunnelStopTimers.get(tunnelId);
  if (timer) clearTimeout(timer);
  desktopTunnelStopTimers.delete(tunnelId);
}

function stopDesktopTunnel(tunnelId) {
  cancelDesktopTunnelStop(tunnelId);
  return processes?.stopTunnel(tunnelId);
}

function scheduleDesktopTunnelStop(tunnelId) {
  cancelDesktopTunnelStop(tunnelId);
  const timer = setTimeout(() => {
    desktopTunnelStopTimers.delete(tunnelId);
    processes?.stopTunnel(tunnelId);
  }, DESKTOP_TUNNEL_GRACE_MS);
  timer.unref?.();
  desktopTunnelStopTimers.set(tunnelId, timer);
}

function closeDesktopViewer(viewer, options = {}) {
  if (!viewer || viewer.closed) return;
  viewer.closed = true;
  const ownsTunnel = desktopViewers.get(viewer.tunnelId) === viewer;
  if (ownsTunnel) desktopViewers.delete(viewer.tunnelId);
  if (viewer.webContentsId !== undefined) desktopViewerConfigs.delete(viewer.webContentsId);
  try { viewer.wss.close(); } catch { /* Best effort. */ }
  for (const socket of viewer.sockets) socket.destroy?.();
  viewer.sockets.clear();
  try { viewer.wss._server?.close?.(); } catch { /* Best effort. */ }
  if (options.destroyWindow && viewer.window && !viewer.window.isDestroyed()) viewer.window.destroy();
  if (!ownsTunnel || !viewer.tunnelId) return;
  if (options.stopTunnel) stopDesktopTunnel(viewer.tunnelId);
  else if (!options.tunnelAlreadyStopped) scheduleDesktopTunnelStop(viewer.tunnelId);
}

async function openLinuxDesktopViewer(tunnelId, quality) {
  if (typeof tunnelId !== 'string' || !tunnelId) throw new Error('Invalid desktop tunnel id');
  cancelDesktopTunnelStop(tunnelId);
  const existing = desktopViewers.get(tunnelId);
  if (existing?.window && !existing.window.isDestroyed()) {
    existing.window.focus();
    return { opened: true, reused: true };
  }
  const endpoint = processes.getDesktopEndpoint(tunnelId);
  const defaultQuality = endpoint.route === 'direct' ? 'lossless' : 'balanced';
  if (!['smooth', 'balanced', 'hd', 'lossless'].includes(quality)) quality = defaultQuality;
  const token = crypto.randomBytes(24).toString('hex');
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0, path: `/vnc/${token}`, maxPayload: 8 * 1024 * 1024 });
  const sockets = new Set();
  wss.on('connection', (ws) => {
    const tcp = net.connect(endpoint.port, endpoint.host);
    sockets.add(tcp);
    ws.binaryType = 'nodebuffer';
    let finished = false;
    let paused = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      sockets.delete(tcp);
      tcp.destroy();
      try { ws.close(); } catch {}
    };
    tcp.on('data', data => {
      if (ws.readyState !== 1) return;
      if (ws.bufferedAmount > 8 * 1024 * 1024) { tcp.pause(); paused = true; }
      ws.send(data, error => {
        if (error) return finish();
        if (paused && ws.bufferedAmount < 2 * 1024 * 1024 && !finished) { paused = false; tcp.resume(); }
      });
    });
    tcp.on('error', finish); tcp.on('close', finish);
    ws.on('message', data => { if (tcp.writable && Buffer.byteLength(data) <= 8 * 1024 * 1024) tcp.write(data); });
    ws.on('close', finish); ws.on('error', finish);
  });
  await new Promise((resolve, reject) => { wss.once('listening', resolve); wss.once('error', reject); });
  const address = wss.address();
  const wsPort = typeof address === 'object' && address ? address.port : 0;
  if (!wsPort) { wss.close(); throw new Error('Unable to start local VNC proxy'); }
  const viewer = {
    tunnelId, wss, sockets,
    window: null,
    webContentsId: undefined,
    closed: false,
    config: { wsUrl: `ws://127.0.0.1:${wsPort}/vnc/${token}`, password: endpoint.password, quality, route: endpoint.route }
  };
  try {
    const viewerWindow = new BrowserWindow({
      width: 1440, height: 900, minWidth: 720, minHeight: 480,
      title: 'HUSTerm Linux Desktop', backgroundColor: '#111416',
      webPreferences: {
        preload: path.join(__dirname, 'vnc-preload.js'), contextIsolation: true,
        sandbox: true, nodeIntegration: false
      }
    });
    viewer.window = viewerWindow;
    restrictWindowNavigation(viewerWindow);
    viewer.webContentsId = viewerWindow.webContents.id;
    desktopViewers.set(tunnelId, viewer);
    desktopViewerConfigs.set(viewerWindow.webContents.id, viewer.config);
    viewerWindow.on('closed', () => closeDesktopViewer(viewer));
    await viewerWindow.loadFile(path.join(__dirname, '..', 'renderer', 'vnc.html'));
    return { opened: true, reused: false };
  } catch (error) {
    closeDesktopViewer(viewer, { stopTunnel: true, destroyWindow: true });
    throw error;
  }
}

function createMenu() {
  const template = [
    { role: 'appMenu', submenu: [
      { role: 'about' },
      { type: 'separator' },
      { label: 'Settings…', accelerator: 'CmdOrCtrl+,', click: () => send('app:command', 'settings') },
      { type: 'separator' }, { role: 'services' }, { type: 'separator' }, { role: 'hide' }, { role: 'hideOthers' }, { role: 'quit' }
    ] },
    { label: 'File', submenu: [
      { label: 'New Local Terminal', accelerator: 'CmdOrCtrl+T', click: () => send('app:command', 'new-local') },
      { label: 'New Session…', accelerator: 'CmdOrCtrl+N', click: () => send('app:command', 'new-session') },
      { label: 'Quick Connect…', accelerator: 'CmdOrCtrl+K', click: () => send('app:command', 'quick-connect') },
      { type: 'separator' },
      { label: 'Import Sessions…', click: () => send('app:command', 'import') },
      { label: 'Export Sessions…', click: () => send('app:command', 'export') },
      { type: 'separator' }, { role: 'close' }
    ] },
    { role: 'editMenu' },
    { label: 'View', submenu: [
      { role: 'reload' }, { role: 'toggleDevTools' }, { type: 'separator' },
      { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen' }
    ] },
    { label: 'Session', submenu: [
      { label: 'Reconnect', accelerator: 'CmdOrCtrl+Shift+R', click: () => send('app:command', 'reconnect') },
      { label: 'Duplicate Tab', accelerator: 'CmdOrCtrl+Shift+D', click: () => send('app:command', 'duplicate') },
      { label: 'Close Tab', accelerator: 'CmdOrCtrl+W', click: () => send('app:command', 'close-tab') },
      { type: 'separator' },
      { label: 'Toggle Broadcast Input', accelerator: 'CmdOrCtrl+Shift+B', click: () => send('app:command', 'broadcast') }
    ] },
    { role: 'windowMenu' },
    { role: 'help', submenu: [
      { label: 'HUSTerm 使用说明与关于', click: () => send('app:command', 'about') },
      { type: 'separator' },
      { label: 'OpenSSH Manual', click: () => shell.openExternal('https://man.openbsd.org/ssh') },
      { label: 'XQuartz', click: () => shell.openExternal('https://www.xquartz.org/') }
    ] }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function sanitizeSession(session) {
  const validated = validateSessionSchema(session);
  const allowed = [
    'id', 'name', 'type', 'host', 'port', 'username', 'folderId', 'identityFile',
    'privateKey', 'jumpHost', 'x11', 'compression', 'agentForwarding', 'keepAlive',
    'command', 'extraArgs', 'color', 'favorite', 'tags', 'serialPath', 'baudRate',
    'remotePath', 'url', 'localPath', 'awsProfile', 'bucket', 'ftpTls', 'viewOnly',
    'distribution', 'proxyType', 'proxyHost', 'proxyPort', 'createdAt', 'updatedAt'
    , 'kexAlgorithms', 'ciphers', 'hostKeyAlgorithms', 'preferredAuthentications',
    'pkcs11Provider', 'certificateFile', 'requiresReview', 'importedAt', 'imported'
  ];
  return Object.fromEntries(allowed.filter(key => validated[key] !== undefined).map(key => [key, validated[key]]));
}

function showTabContextMenu(options = {}) {
  const command = action => send('tab:command', { id: options.id, action });
  const template = [
    { label: '重命名标签…', click: () => command('rename') },
    { label: options.pinned ? '取消固定' : '固定标签', click: () => command('pin') },
    { label: '复制标签', click: () => command('duplicate') },
    { type: 'separator' },
    { label: '保存终端输出…', click: () => command('export-output') },
    { label: options.logging ? '停止日志记录' : '开始日志记录…', click: () => command(options.logging ? 'stop-logging' : 'start-logging') },
    { label: '打印终端输出…', click: () => command('print-output') },
    { type: 'separator' },
    { label: '关闭标签', click: () => command('close') },
    { label: '关闭左侧标签', enabled: Boolean(options.hasLeft), click: () => command('close-left') },
    { label: '关闭右侧标签', enabled: Boolean(options.hasRight), click: () => command('close-right') },
    { label: '关闭其他标签', enabled: Boolean(options.hasOthers), click: () => command('close-others') }
  ];
  Menu.buildFromTemplate(template).popup({ window: mainWindow });
}

function showSessionContextMenu(options = {}) {
  const session = store.data.sessions.find(item => item.id === options.id);
  if (!session) return;
  const command = (action, extra = {}) => send('session:command', { id: session.id, action, ...extra });
  const supportsDesktop = ['ssh', 'sftp'].includes(session.type) && !session.requiresReview;
  const supportsFiles = ['ssh', 'sftp'].includes(session.type) && !session.requiresReview;
  const folders = [...store.data.folders].sort((left, right) => left.name.localeCompare(right.name, 'zh-CN', { numeric: true, sensitivity: 'base' }));
  const template = [
    { label: '连接', click: () => command('connect') },
    { label: '在文件工作区打开', enabled: supportsFiles, click: () => command('files') },
    {
      label: '远程桌面',
      enabled: supportsDesktop,
      submenu: [
        { label: 'Linux', submenu: [
          { label: '完整桌面（当前物理桌面）', click: () => command('linux-full-desktop') },
          { type: 'separator' },
          { label: 'X11 图形程序终端', click: () => command('linux-x11') },
          { label: '启动 virt-manager', click: () => command('linux-virt-manager') }
        ] },
        { label: 'Windows', submenu: [
          { label: 'RDP', click: () => command('desktop-rdp') }
        ] },
        { label: 'macOS', submenu: [
          { label: '屏幕共享（VNC）', click: () => command('desktop-vnc') }
        ] }
      ]
    },
    { type: 'separator' },
    {
      label: '移动到分组',
      submenu: [
        { label: '未分组', type: 'radio', checked: !session.folderId, click: () => command('move', { folderId: '' }) },
        ...folders.map(folder => ({ label: folder.name, type: 'radio', checked: session.folderId === folder.id, click: () => command('move', { folderId: folder.id }) }))
      ]
    },
    { label: '编辑会话…', click: () => command('edit') }
  ];
  Menu.buildFromTemplate(template).popup({ window: mainWindow });
}

function showFolderContextMenu(options = {}) {
  const folder = store.data.folders.find(item => item.id === options.id);
  if (!folder) return;
  const command = action => send('folder:command', { id: folder.id, action });
  Menu.buildFromTemplate([
    { label: '重命名分组…', click: () => command('rename') },
    { type: 'separator' },
    { label: '删除分组…', click: () => command('delete') }
  ]).popup({ window: mainWindow });
}

function showSftpContextMenu(options = {}) {
  if (typeof options.path !== 'string' || !options.path.startsWith('/')) return;
  const directory = options.directory === true;
  const command = action => send('sftp:command', {
    action,
    path: options.path,
    directory,
    connectionId: options.connectionId,
    epoch: options.epoch
  });
  Menu.buildFromTemplate([
    { label: directory ? '打开目录' : '编辑文件', click: () => command('open') },
    { label: '下载到本地…', click: () => command('download') },
    { type: 'separator' },
    { label: '重命名…', click: () => command('rename') },
    { label: '修改权限…', click: () => command('chmod') },
    { label: '复制远程路径', click: () => { clipboard.writeText(options.path); command('path-copied'); } },
    { type: 'separator' },
    { label: directory ? '删除目录…' : '删除文件…', click: () => command('delete') }
  ]).popup({ window: mainWindow });
}

async function printTerminalOutput(title, output) {
  const printWindow = new BrowserWindow({ show: false, parent: mainWindow, webPreferences: { sandbox: true } });
  const html = createPrintHtml(title, output);
  try {
    await printWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    return await new Promise((resolve, reject) => {
      printWindow.webContents.print({ silent: false, printBackground: true }, (success, reason) => {
        if (success || /cancel/i.test(reason || '')) resolve(success);
        else reject(new Error(reason || 'Printing failed'));
      });
    });
  } finally {
    if (!printWindow.isDestroyed()) printWindow.destroy();
  }
}

function registerIpc() {
  ipcMain.handle('app:bootstrap', () => {
    const executables = getRuntimeExecutables();
    if (process.env.NODE_ENV === 'test' && process.env.HUSTERM_TEST_XQUARTZ_MISSING === '1') executables.xquartz = '';
    if (process.env.NODE_ENV === 'test' && process.env.HUSTERM_TEST_XQUARTZ_PRESENT === '1') executables.xquartz = '/Applications/Utilities/XQuartz.app/Contents/MacOS/X11.bin';
    return {
      data: store.snapshot(),
      platform: process.platform,
      arch: process.arch,
      home: os.homedir(),
      hostname: os.hostname(),
      version: app.getVersion(),
      darkMode: nativeTheme.shouldUseDarkColors,
      executables,
      capabilities: Object.fromEntries(Object.entries(executables).map(([key, value]) => [key, Boolean(value)]))
    };
  });
  ipcMain.on('app:quit', () => app.quit());

  ipcMain.handle('data:save', (_event, next) => store.saveData(sanitizeDataPatch(store.data, next)));
  ipcMain.handle('session:save', (_event, input) => {
    const session = sanitizeSession(validateSessionSchema(input.session));
    if (session.requiresReview === false) delete session.importedAt;
    if (!session.id) session.id = crypto.randomUUID();
    assertSessionSaveAllowed(store.data, session);
    session.updatedAt = Date.now();
    if (!session.createdAt) session.createdAt = session.updatedAt;
    const sessions = store.data.sessions.filter(item => item.id !== session.id);
    sessions.push(session);
    store.saveData({ sessions });
    if (typeof input.password === 'string') store.setSecret(session.id, input.password);
    return { ...session, hasSecret: Boolean(store.getSecret(session.id)) };
  });
  ipcMain.handle('session:delete', (_event, id) => {
    assertSessionDeletable(store.data, id);
    store.saveData({ sessions: store.data.sessions.filter(item => item.id !== id) });
    store.deleteSecret(id);
    return true;
  });
  ipcMain.handle('session:move', (_event, input) => {
    const moved = prepareSessionMove(store.data, input);
    store.saveData({ sessions: [...store.data.sessions.filter(item => item.id !== moved.id), moved] });
    return moved;
  });
  ipcMain.handle('folder:save', (_event, input) => {
    const folder = prepareFolderForSave(store.data, input, crypto.randomUUID());
    store.saveData({ folders: [...store.data.folders.filter(item => item.id !== folder.id), folder] });
    return folder;
  });
  ipcMain.handle('folder:delete', (_event, id) => {
    const patch = prepareFolderDelete(store.data, id);
    return store.saveData(patch);
  });

  ipcMain.handle('terminal:open-local', (_event, options) => processes.openLocal({
    id: options.id,
    shell: store.data.settings.shell,
    cols: options.cols,
    rows: options.rows
  }));
  ipcMain.handle('terminal:open-local-session', (_event, options) => {
    const session = resolveSessionForExecution(store.data, options.session, ['local']);
    return processes.openLocal({ id: options.id, shell: session.command || store.data.settings.shell, cols: options.cols, rows: options.rows });
  });
  ipcMain.handle('terminal:open-ssh', async (_event, options) => {
    const session = resolveSessionForExecution(store.data, options.session, ['ssh', 'sftp']);
    const routed = await processes.resolveAdaptiveSshRoute(session);
    return processes.openSsh({ ...options, session: routed.session });
  });
  ipcMain.handle('terminal:open-x11-from-session', async (_event, options = {}) => {
    const session = resolveSessionForExecution(store.data, { id: options.sessionId }, ['ssh', 'sftp']);
    const commands = {
      'virt-manager': 'command -v virt-manager >/dev/null 2>&1 || { echo "virt-manager is not installed"; exit 127; }; exec virt-manager --debug'
    };
    if (options.tool && (typeof options.tool !== 'string' || !Object.hasOwn(commands, options.tool))) throw new Error('Unsupported Linux GUI tool');
    if (!getX11Display()) throw new Error('XQuartz DISPLAY is unavailable; log out of macOS and sign in again before using Linux GUI tools');
    const routed = await processes.resolveAdaptiveSshRoute(session);
    return processes.openSsh({
      id: options.id,
      cols: options.cols,
      rows: options.rows,
      session: { ...routed.session, x11: true, ...(options.tool ? { command: commands[options.tool] } : {}) }
    });
  });
  ipcMain.handle('terminal:open-tool', (_event, options) => {
    const session = resolveSessionForExecution(store.data, options.session, ['rdp', 'telnet', 'rsh', 'mosh', 'serial', 'xdmcp', 'aws-s3', 'wsl']);
    const tool = resolveToolCommand(session, getRuntimeExecutables());
    return processes.openCommand({ id: options.id, ...tool, cols: options.cols, rows: options.rows });
  });
  ipcMain.handle('desktop:prepare', (_event, options = {}) => {
    const session = resolveSessionForExecution(store.data, options.session, ['rdp', 'vnc']);
    return processes.prepareDesktop({ id: options.id || crypto.randomUUID(), session });
  });
  ipcMain.handle('desktop:prepare-from-session', (_event, options = {}) => {
    const session = deriveDesktopSessionForExecution(store.data, options);
    return processes.prepareDesktop({ id: crypto.randomUUID(), session });
  });
  ipcMain.handle('desktop:prepare-linux', async (_event, options = {}) => {
    const session = resolveSessionForExecution(store.data, { id: options.sessionId }, ['ssh', 'sftp']);
    const sudoPassword = options.sudoPassword;
    if (sudoPassword !== undefined && (typeof sudoPassword !== 'string' || !sudoPassword || sudoPassword.length > 1024 || /[\0\r\n]/.test(sudoPassword))) {
      throw new Error('Invalid sudo password');
    }
    const progress = (phase, message, output = '') => send('desktop:linux-install-progress', {
      sessionId: session.id,
      sessionName: session.name || session.host,
      phase,
      message,
      output
    });
    const existing = linuxDesktopFlights.get(session.id);
    if (existing) {
      progress('busy', '安装或连接任务已在进行中，可取消后重试');
      return { status: 'busy' };
    }
    const controller = new AbortController();
    const throwIfCancelled = () => {
      if (controller.signal.aborted) throw new Error('Operation cancelled');
    };
    const executeProbe = async (routedSession, command) => {
      let lastError;
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        try {
          return await processes.executeSshCommand(routedSession, command, 30000, undefined, { signal: controller.signal });
        } catch (error) {
          lastError = error;
          const explicitlyProxied = routedSession.proxyType && routedSession.proxyType !== 'none';
          if (attempt === 3 || explicitlyProxied || !isLocalProxyClosureError(error)) throw error;
          progress('retrying', '检测到本机代理瞬时中断，正在直连重试', `${error.message}\n第 ${attempt + 1} 次连接…\n`);
          await new Promise(resolve => setTimeout(resolve, attempt * 300));
          throwIfCancelled();
        }
      }
      throw lastError;
    };
    const flight = (async () => {
      let prepared;
      try {
        const desktopKey = `linux-full:${session.id}`;
        const reusable = processes.getReusableDesktopEndpoint(desktopKey, 'vnc');
        if (reusable) {
          progress('ready', '已复用刚才的安全桌面连接');
          return { status: 'ready', reused: true, ...reusable };
        }
        progress('routing', '正在检测点对点直连路径');
        const route = await processes.resolveAdaptiveSshRoute(session);
        throwIfCancelled();
        const routedSession = route.session;
        let routeMessage = routedSession.proxyType && routedSession.proxyType !== 'none'
          ? `正在通过会话代理 ${routedSession.proxyHost}:${routedSession.proxyPort} 连接`
          : '目标服务器可直接连接（未使用会话代理）';
        if (route.route === 'direct' && session.jumpHost) routeMessage = `点对点路径可用，已绕过 SSH 跳板机（探测 ${route.probeMs}ms）`;
        else if (route.route === 'jump') routeMessage = '点对点路径不可用，已自动切换到 SSH 跳板机';
        progress('route', routeMessage, `${routeMessage}\n`);
        progress('checking', '正在检查 Linux 图形环境和桌面组件');
        let desktopCheck = parseLinuxDesktopCheck(await executeProbe(routedSession, LINUX_DESKTOP_CHECK));
        const modeLabel = desktopCheck.mode === 'physical' ? '已检测到可控制的物理 Xorg 桌面' : '未检测到可控制的物理 Xorg，将使用独立虚拟桌面';
        progress('detected', modeLabel, `${modeLabel}\n`);
        if (!desktopCheck.installed) {
          const privilegeOutput = await executeProbe(routedSession, LINUX_DESKTOP_PRIVILEGE_CHECK);
          const privilege = privilegeOutput.match(/(?:^|\n)(ROOT|SUDO_NOPASS|SUDO_PASSWORD|UNPRIVILEGED)(?:\n|$)/)?.[1];
          if (privilege === 'UNPRIVILEGED' || !privilege) throw new Error('当前 SSH 账号没有 sudo 权限，无法安装 Linux 桌面组件');
          if (privilege === 'SUDO_PASSWORD' && sudoPassword === undefined) {
            progress('sudo-required', '需要服务器 sudo 密码');
            return { status: 'sudo-required' };
          }
          const componentLabel = desktopCheck.mode === 'physical' ? 'x11vnc 物理桌面组件' : 'XFCE 和 TigerVNC 虚拟桌面组件';
          progress('prompt', `需要安装 ${componentLabel}`);
          const result = await dialog.showMessageBox(mainWindow, {
            type: 'question',
            title: '安装 Linux 完整桌面支持？',
            message: `${session.name || session.host} 尚未安装完整桌面组件`,
            detail: desktopCheck.mode === 'physical'
              ? 'HUSTerm 已找到正在运行的 Xorg 桌面，将从 Linux 官方软件源安装 x11vnc 后镜像该物理桌面。VNC 仅监听远程 localhost，经 SSH 隧道访问。'
              : 'HUSTerm 未找到可控制的物理 Xorg 会话。将从 Linux 官方软件源安装 XFCE 和 TigerVNC，启动不依赖 HDMI 的 1920×1080 独立虚拟桌面。VNC 仅监听远程 localhost，经 SSH 隧道访问。',
            buttons: ['安装并连接', '取消'],
            defaultId: 0,
            cancelId: 1,
            noLink: true
          });
          if (result.response !== 0) {
            progress('cancelled', '已取消安装');
            return { status: 'cancelled' };
          }
          progress('installing', `正在从 Linux 软件源安装 ${componentLabel}`);
          const installPrivilege = privilege === 'ROOT' ? 'root' : privilege === 'SUDO_NOPASS' ? 'sudo-nopass' : 'sudo-password';
          const installMode = async mode => processes.executeSshCommand(
            routedSession,
            buildLinuxDesktopInstallCommand(installPrivilege, mode),
            300000,
            output => progress('output', '正在安装组件', output),
            { signal: controller.signal, ...(sudoPassword !== undefined ? { input: `${sudoPassword}\n` } : {}) }
          );
          const requestedMode = desktopCheck.mode;
          await installMode(requestedMode);
          desktopCheck = parseLinuxDesktopCheck(await executeProbe(routedSession, LINUX_DESKTOP_CHECK));
          if (!desktopCheck.installed && desktopCheck.mode !== requestedMode) {
            const fallbackLabel = desktopCheck.mode === 'virtual' ? '物理显示不可用，继续安装 XFCE 和 TigerVNC 虚拟桌面' : '检测到可用物理 Xorg，继续安装 x11vnc';
            progress('detected', fallbackLabel, `${fallbackLabel}\n`);
            await installMode(desktopCheck.mode);
            desktopCheck = parseLinuxDesktopCheck(await executeProbe(routedSession, LINUX_DESKTOP_CHECK));
          }
          if (!desktopCheck.installed) throw new Error(`Linux 桌面组件安装不完整: ${desktopCheck.missing.join(', ') || '未知组件'}`);
          progress('installed', '安装成功，正在准备远程桌面');
        } else {
          progress('installed', desktopCheck.mode === 'physical' ? '物理桌面组件已就绪' : '虚拟桌面组件已就绪');
        }
        progress('connecting', desktopCheck.mode === 'physical' ? '正在镜像物理 Xorg 桌面并建立 SSH 隧道' : '正在启动 1920×1080 XFCE 虚拟桌面并建立 SSH 隧道');
        const remotePort = createLinuxDesktopPort();
        const token = createLinuxDesktopToken();
        const desktopSession = {
          ...deriveDesktopSessionForExecution(store.data, { sessionId: session.id, type: 'vnc' }),
          jumpHost: routedSession.jumpHost,
          port: remotePort,
          desktopKey,
          desktopPasswordFromLog: true,
          desktopMode: desktopCheck.mode,
          desktopRoute: route.route,
          desktopRemoteCommand: buildLinuxDesktopCommand(remotePort, token, desktopCheck.mode),
          desktopCleanupCommand: buildLinuxDesktopCleanupCommand(remotePort, token)
        };
        throwIfCancelled();
        prepared = await processes.prepareDesktop({ id: crypto.randomUUID(), session: desktopSession });
        throwIfCancelled();
        progress('ready', desktopCheck.mode === 'physical' ? '物理桌面已就绪，正在打开查看器' : '独立虚拟桌面已就绪，正在打开查看器');
        return { status: 'ready', desktopMode: desktopCheck.mode, ...prepared };
      } catch (error) {
        if (controller.signal.aborted || error.message === 'Operation cancelled') {
          if (prepared?.tunnelId) processes.stopTunnel(prepared.tunnelId);
          progress('cancelled', '已取消 Linux 远程桌面任务');
          return { status: 'cancelled' };
        }
        progress('failed', '安装或连接失败', error.message);
        throw error;
      }
    })();
    const record = { promise: flight, controller };
    linuxDesktopFlights.set(session.id, record);
    try {
      return await flight;
    } finally {
      if (linuxDesktopFlights.get(session.id) === record) linuxDesktopFlights.delete(session.id);
    }
  });
  ipcMain.handle('desktop:cancel-linux', (_event, options = {}) => {
    const sessionId = typeof options.sessionId === 'string' ? options.sessionId : '';
    const record = linuxDesktopFlights.get(sessionId);
    if (!record) return false;
    record.controller.abort();
    return true;
  });
  ipcMain.handle('desktop:close', (_event, id) => {
    const viewer = desktopViewers.get(id);
    if (viewer) closeDesktopViewer(viewer, { stopTunnel: true, destroyWindow: true });
    else stopDesktopTunnel(id);
    return { id, running: false };
  });
  ipcMain.handle('desktop:open-viewer', (_event, options = {}) => openLinuxDesktopViewer(options.tunnelId, options.quality));
  ipcMain.handle('desktop:viewer-config', event => desktopViewerConfigs.get(event.sender.id) || null);
  ipcMain.handle('desktop:clipboard-read', event => {
    if (!desktopViewerConfigs.has(event.sender.id)) throw new Error('Desktop viewer is not authorized');
    return clipboard.readText().slice(0, 1024 * 1024);
  });
  ipcMain.handle('desktop:clipboard-write', (event, text) => {
    if (!desktopViewerConfigs.has(event.sender.id)) throw new Error('Desktop viewer is not authorized');
    if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > 1024 * 1024) throw new Error('Clipboard text exceeds the 1 MiB limit');
    clipboard.writeText(text);
    return true;
  });
  ipcMain.handle('desktop:viewer-close', event => {
    const viewer = [...desktopViewers.values()].find(item => item.window?.webContents.id === event.sender.id);
    if (viewer?.window && !viewer.window.isDestroyed()) viewer.window.close();
    return true;
  });
  ipcMain.handle('dependency:request-xquartz-install', async () => {
    const executable = getRuntimeExecutables().xquartz;
    if (executable) return { status: 'installed', executable };
    if (xQuartzInstallGate.busy || xQuartzPromptInProgress) return { status: 'busy' };
    xQuartzPromptInProgress = true;
    try {
      const brew = getHomebrewExecutable();
      if (!brew) {
        const result = await dialog.showMessageBox(mainWindow, {
          type: 'warning',
          title: '需要安装 XQuartz',
          message: 'X11 图形会话需要 XQuartz',
          detail: '未检测到 Homebrew。可以打开 XQuartz 官网下载安装包，安装完成后返回 HUSTerm 重新连接。',
          buttons: ['打开 XQuartz 官网', '取消'],
          defaultId: 0,
          cancelId: 1
        });
        if (result.response === 0) {
          await shell.openExternal('https://www.xquartz.org/');
          return { status: 'external' };
        }
        return { status: 'cancelled' };
      }
      const result = await dialog.showMessageBox(mainWindow, {
        type: 'question',
        title: '安装 XQuartz（需要本机密码）？',
        message: 'X11 图形会话需要 XQuartz',
        detail: 'HUSTerm 将在应用内终端运行“brew install --cask xquartz”。若出现密码提示，请输入这台 Mac 的登录/管理员密码，不是 SSH 或服务器密码。输入密码时不会显示字符。',
        buttons: ['安装', '取消'],
        defaultId: 0,
        cancelId: 1,
        noLink: true
      });
      return result.response === 0
        ? { status: 'approved', authorization: xQuartzInstallGate.issue() }
        : { status: 'cancelled' };
    } finally {
      xQuartzPromptInProgress = false;
    }
  });
  ipcMain.handle('dependency:install-xquartz', (_event, options) => {
    xQuartzInstallGate.acquire(options?.authorization, options?.id);
    const executable = getRuntimeExecutables().xquartz;
    try {
      if (executable) {
        return {
          status: 'installed',
          executable,
          ...processes.openCommand({ id: options.id, command: '/usr/bin/true', args: [], cols: options.cols, rows: options.rows })
        };
      }
      const brew = getHomebrewExecutable();
      if (!brew) throw new Error('Homebrew 不可用，无法自动安装 XQuartz');
      return {
        status: 'started',
        ...processes.openCommand({
          id: options.id,
          command: brew,
          args: ['install', '--cask', 'xquartz'],
          environment: { SUDO_PROMPT: XQUARTZ_SUDO_PROMPT },
          initialOutput: XQUARTZ_PASSWORD_NOTICE,
          cols: options.cols,
          rows: options.rows
        })
      };
    } catch (error) {
      xQuartzInstallGate.release(options?.id);
      throw error;
    }
  });
  ipcMain.handle('dependency:prepare-xquartz', async (_event, options = {}) => {
    const executable = getRuntimeExecutables().xquartz;
    if (!executable) return { status: 'missing', executable: '', display: '' };
    let display = getX11Display();
    if (display) return { status: 'ready', executable, display };
    const appPath = getXQuartzAppPath(executable);
    if (appPath) {
      const openError = await shell.openPath(appPath);
      if (openError) throw new Error(`无法启动 XQuartz: ${openError}`);
    }
    const attempts = options.waitForDisplay === true ? 20 : 1;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      display = getX11Display();
      if (display) return { status: 'ready', executable, display };
      if (attempt + 1 < attempts) await new Promise(resolve => setTimeout(resolve, 250));
    }
    return { status: 'restart-required', executable, display: '' };
  });
  ipcMain.on('terminal:write', (_event, { id, data }) => processes.write(id, data));
  ipcMain.on('terminal:resize', (_event, { id, cols, rows }) => processes.resize(id, cols, rows));
  ipcMain.on('terminal:close', (_event, id) => {
    processes.closeTerminal(id);
    xQuartzInstallGate.release(id);
  });
  ipcMain.handle('terminal:start-logging', async (_event, { id, title }) => {
    const result = await dialog.showSaveDialog(mainWindow, { defaultPath: safeOutputFilename(`${title || 'terminal'}-log`) });
    if (result.canceled || !result.filePath) return false;
    return processes.startTerminalLogging(id, path.resolve(result.filePath));
  });
  ipcMain.handle('terminal:stop-logging', (_event, id) => processes.stopTerminalLogging(id));
  ipcMain.handle('terminal:export-output', async (_event, { title, output }) => {
    const result = await dialog.showSaveDialog(mainWindow, { defaultPath: safeOutputFilename(title) });
    if (result.canceled || !result.filePath) return false;
    fs.writeFileSync(result.filePath, stripAnsi(limitOutput(output)), { mode: 0o600 });
    return result.filePath;
  });
  ipcMain.handle('terminal:print-output', (_event, { title, output }) => printTerminalOutput(title || 'Terminal output', limitOutput(output)));
  ipcMain.on('tab:show-context-menu', (_event, options) => showTabContextMenu(options));
  ipcMain.on('session:show-context-menu', (_event, options) => showSessionContextMenu(options));
  ipcMain.on('folder:show-context-menu', (_event, options) => showFolderContextMenu(options));
  ipcMain.on('sftp:show-context-menu', (_event, options) => showSftpContextMenu(options));

  ipcMain.handle('sftp:connect', (_event, options) => processes.sftpConnect({ ...options, session: resolveSessionForExecution(store.data, options.session, ['ssh', 'sftp']) }));
  ipcMain.handle('sftp:pending-host-key', (_event, id) => processes.getPendingHostKey(id));
  ipcMain.handle('sftp:trust-host', (_event, id) => {
    const pending = processes.getPendingHostKey(id);
    if (!pending) throw new Error('No pending SSH host key');
    const knownHosts = { ...store.data.knownHosts, [pending.authority]: pending.fingerprint };
    store.saveData({ knownHosts });
    processes.clearPendingHostKey(id);
    return { authority: pending.authority, fingerprint: pending.fingerprint };
  });
  ipcMain.handle('sftp:list', (_event, { id, path: remotePath, epoch }) => processes.sftpList(id, remotePath, epoch));
  ipcMain.handle('sftp:read', (_event, { id, path: remotePath, epoch }) => processes.sftpRead(id, remotePath, epoch));
  ipcMain.handle('sftp:write', (_event, { id, path: remotePath, content, epoch }) => processes.sftpWrite(id, remotePath, content, epoch));
  ipcMain.handle('sftp:mkdir', (_event, { id, path: remotePath, epoch }) => processes.sftpMkdir(id, remotePath, false, epoch));
  ipcMain.handle('sftp:rename', (_event, { id, oldPath, newPath, epoch }) => processes.sftpRename(id, oldPath, newPath, epoch));
  ipcMain.handle('sftp:chmod', (_event, { id, path: remotePath, mode, epoch }) => processes.sftpChmod(id, remotePath, mode, epoch));
  ipcMain.handle('sftp:delete', (_event, { id, path: remotePath, directory, epoch }) => processes.sftpDelete(id, remotePath, directory, epoch));
  ipcMain.handle('sftp:disconnect', (_event, id) => processes.sftpDisconnect(id));
  ipcMain.handle('sftp:download', async (_event, { id, remotePath, defaultName, epoch }) => {
    const result = await dialog.showSaveDialog(mainWindow, { defaultPath: safeTransferName(defaultName) });
    if (result.canceled || !result.filePath) return false;
    await processes.sftpDownload(id, remotePath, result.filePath, epoch);
    return result.filePath;
  });
  ipcMain.handle('sftp:download-directory', async (_event, { id, remotePath, defaultName, epoch }) => {
    const safeName = safeTransferName(defaultName);
    const result = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory', 'createDirectory'] });
    if (result.canceled || !result.filePaths[0]) return false;
    const target = uniqueDownloadDirectory(result.filePaths[0], safeName);
    await processes.sftpDownloadTree(id, remotePath, target, epoch);
    return target;
  });
  ipcMain.handle('sftp:upload', async (_event, { id, remotePath, epoch }) => {
    const result = await dialog.showOpenDialog(mainWindow, { properties: ['openFile', 'openDirectory', 'multiSelections'] });
    if (result.canceled) return [];
    return uploadSftpPaths({ id, remotePath, epoch }, result.filePaths);
  });
  ipcMain.handle('sftp:upload-paths', async (_event, { id, remotePath, epoch, localPaths }) => {
    return uploadSftpPaths({ id, remotePath, epoch }, localPaths);
  });
  ipcMain.handle('sftp:drag-download', (event, options) => startSftpNativeDrag(event, options));

  ipcMain.handle('tunnel:start', (_event, { tunnel }) => {
    const resolved = resolveTunnelExecution(store.data, tunnel);
    return processes.startTunnel(resolved.tunnel, resolved.session);
  });
  ipcMain.handle('tunnel:save', (_event, input) => {
    const tunnel = prepareTunnelForSave(store.data, input);
    store.saveData({ tunnels: [...store.data.tunnels.filter(item => item.id !== tunnel.id), tunnel] });
    return tunnel;
  });
  ipcMain.handle('tunnel:delete', (_event, id) => {
    processes.stopTunnel(id);
    store.saveData({ tunnels: store.data.tunnels.filter(item => item.id !== id) });
    return true;
  });
  ipcMain.handle('tunnel:stop', (_event, id) => processes.stopTunnel(id));
  ipcMain.handle('server:start', (_event, options) => processes.startServer(options));
  ipcMain.handle('server:stop', (_event, id) => processes.stopServer(id));
  ipcMain.handle('network:probe', (_event, options) => processes.probe(options));
  ipcMain.handle('network:scan-ports', (_event, options) => processes.scanPorts(options));
  ipcMain.handle('network:ping', (_event, host) => processes.ping(host));
  ipcMain.handle('network:netstat', () => processes.netstat());
  ipcMain.handle('network:wol', (_event, options) => processes.wakeOnLan(options));
  ipcMain.handle('multi:execute', (_event, options) => processes.executeSshBatch({ ...options, sessions: options.sessions.map(session => resolveSessionForExecution(store.data, session, ['ssh'])) }));
  ipcMain.handle('macro:save', (_event, input) => {
    const macro = prepareMacroForSave(input);
    store.saveData({ macros: [...store.data.macros.filter(item => item.id !== macro.id), macro] });
    return macro;
  });

  ipcMain.handle('dialog:choose-file', async (_event, options = {}) => {
    const result = await dialog.showOpenDialog(mainWindow, { properties: [options.directory ? 'openDirectory' : 'openFile'] });
    return result.canceled ? '' : result.filePaths[0];
  });
  ipcMain.handle('system:open-url', (_event, url) => {
    const parsed = new URL(url);
    if (!['https:', 'http:', 'vnc:', 'rdp:', 'ftp:', 'ftps:'].includes(parsed.protocol)) throw new Error('Unsupported URL protocol');
    return shell.openExternal(url);
  });
  ipcMain.handle('system:open-path', (_event, target) => shell.openPath(path.resolve(target)));
  ipcMain.handle('system:reveal', (_event, target) => shell.showItemInFolder(path.resolve(target)));
  ipcMain.handle('system:open-local-network-settings', () => {
    if (process.platform !== 'darwin') return false;
    return shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork');
  });

  ipcMain.handle('data:export', async () => {
    const result = await dialog.showSaveDialog(mainWindow, { defaultPath: 'husterm-sessions.json' });
    if (result.canceled || !result.filePath) return false;
    const exported = { version: 2, sessions: store.data.sessions, folders: store.data.folders, tunnels: store.data.tunnels, macros: store.data.macros };
    fs.writeFileSync(result.filePath, JSON.stringify(exported, null, 2));
    return result.filePath;
  });
  ipcMain.handle('data:import', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      filters: [
        { name: 'Session files', extensions: ['mxtsessions', 'json', 'csv', 'reg', 'conf', 'config'] },
        { name: 'MobaXterm sessions', extensions: ['mxtsessions'] },
        { name: 'HUSTerm JSON', extensions: ['json'] }, { name: 'CSV', extensions: ['csv'] },
        { name: 'PuTTY Registry', extensions: ['reg'] }, { name: 'OpenSSH config', extensions: ['conf', 'config'] }
      ],
      properties: ['openFile']
    });
    if (result.canceled) return false;
    const imported = parseSessionFile(result.filePaths[0], fs.readFileSync(result.filePaths[0]));
    const importedAt = Date.now();
    const folderIdMap = new Map();
    const importedFolders = Array.isArray(imported.folders) ? imported.folders.map(input => {
      const source = sanitizeImportedFolder({ ...input, id: input.id || crypto.randomUUID() });
      const id = crypto.randomUUID();
      folderIdMap.set(source.id, id);
      return { ...source, id, importedAt };
    }).map(folder => ({ ...folder, parentId: folder.parentId ? folderIdMap.get(folder.parentId) : undefined })) : [];
    const sessionIdMap = new Map();
    const importedSessionRecords = Array.isArray(imported.sessions) ? imported.sessions.map(input => {
      const session = sanitizeImportedSession({
        ...input,
        identityFile: resolveImportedIdentityFile(input.identityFile, os.homedir())
      });
      const id = crypto.randomUUID();
      if (session.folderId && folderIdMap.has(session.folderId)) session.folderId = folderIdMap.get(session.folderId);
      return { sourceId: typeof input.id === 'string' ? input.id : '', session: { ...sanitizeSession(session), id, imported: true, importedAt } };
    }) : [];
    const deduplicated = deduplicateImportedSessions(store.data.sessions, importedSessionRecords);
    const newSessions = deduplicated.newSessions;
    for (const [sourceId, targetId] of deduplicated.sourceIdMap) sessionIdMap.set(sourceId, targetId);
    const knownSessionIds = new Set([...store.data.sessions.map(session => session.id), ...newSessions.map(session => session.id)]);
    const importedTunnels = Array.isArray(imported.tunnels) ? imported.tunnels.map(input => {
      const sessionId = sessionIdMap.get(input.sessionId) || input.sessionId;
      const tunnel = sanitizeImportedTunnel({ ...input, id: input.id || crypto.randomUUID(), sessionId });
      return { ...tunnel, id: crypto.randomUUID(), importedAt };
    }).filter(tunnel => knownSessionIds.has(tunnel.sessionId)) : [];
    const importedMacros = Array.isArray(imported.macros) ? imported.macros.map(input => ({
      ...sanitizeImportedMacro({ ...input, id: input.id || crypto.randomUUID() }),
      id: crypto.randomUUID(),
      importedAt
    })) : [];
    const merged = {
      sessions: [...store.data.sessions, ...newSessions],
      folders: [...store.data.folders, ...importedFolders],
      tunnels: [...store.data.tunnels, ...importedTunnels],
      macros: [...store.data.macros, ...importedMacros]
    };
    return store.saveData(merged);
  });
}

app.whenReady().then(() => {
  const userDataPath = app.getPath('userData');
  if (process.env.NODE_ENV !== 'test') {
    migrateLegacyStoreFiles(userDataPath, path.join(path.dirname(userDataPath), 'relaydeck'));
  }
  store = new JsonStore(userDataPath);
  repairStoredImportedIdentityPaths();
  processes = new ProcessManager(send, id => store.getSecret(id), authority => store.data.knownHosts[authority]);
  registerIpc();
  createMenu();
  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('before-quit', event => {
  if (!processes || quitCleanupComplete) return;
  event.preventDefault();
  if (!quitCleanupPromise) {
    for (const directory of [...sftpDragExports]) removeSftpDragExport(directory);
    for (const viewer of [...desktopViewers.values()]) closeDesktopViewer(viewer, { stopTunnel: true, destroyWindow: true });
    for (const timer of desktopTunnelStopTimers.values()) clearTimeout(timer);
    desktopTunnelStopTimers.clear();
    const timeout = new Promise(resolve => setTimeout(resolve, 5000));
    quitCleanupPromise = Promise.race([processes.destroy(), timeout]).catch(() => {}).finally(() => {
      quitCleanupComplete = true;
      app.exit(0);
    });
  }
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
