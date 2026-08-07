const { Terminal } = window;
const { FitAddon } = window.FitAddon;
const { SearchAddon } = window.SearchAddon;

const api = window.husterm;
const $ = selector => document.querySelector(selector);
const $$ = selector => [...document.querySelectorAll(selector)];
const sessionNameCollator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });
const uid = prefix => `${prefix}-${crypto.randomUUID()}`;
const esc = value => String(value ?? '').replace(/[&<>'"]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[char]);

const protocolMeta = {
  local: { label: '本地', icon: 'square-terminal', port: '' },
  ssh: { label: 'SSH', icon: 'server', port: 22 },
  sftp: { label: 'SFTP', icon: 'folder-sync', port: 22 },
  telnet: { label: 'Telnet', icon: 'terminal', port: 23 },
  mosh: { label: 'Mosh', icon: 'radio', port: 60000 },
  rdp: { label: 'RDP', icon: 'monitor', port: 3389 },
  vnc: { label: 'VNC', icon: 'monitor-up', port: 5900 },
  ftp: { label: 'FTP', icon: 'folder-down', port: 21 },
  rsh: { label: 'RSH', icon: 'terminal', port: 514 },
  xdmcp: { label: 'XDMCP', icon: 'app-window', port: 177 },
  serial: { label: 'Serial', icon: 'usb', port: '' },
  file: { label: '文件', icon: 'file-cog', port: '' },
  browser: { label: '浏览器', icon: 'globe', port: '' },
  wsl: { label: 'WSL', icon: 'box', port: '' },
  'aws-s3': { label: 'AWS S3', icon: 'package-open', port: '' }
};

const state = {
  data: null,
  appVersion: '',
  capabilities: {},
  tabs: new Map(),
  activeTab: null,
  activeView: 'workspace',
  sidebarFilter: 'sessions',
  collapsedFolders: new Set(),
  sftp: {
    visible: false, tabId: null, sessionId: null, connectionId: null, path: '/', selected: null, epoch: null,
    follow: true, generation: 0, completionRequest: 0, transferCount: 0, pendingTarget: null, progressHideTimer: null, pathsBySession: new Map()
  },
  runningTunnels: new Set(),
  serverRunning: false,
  selectedMacro: null,
  macroRecording: null,
  executables: {},
  splitMode: 'single',
  tabGroups: [],
  activeGroupId: null,
  xQuartzInstallPromise: null,
  linuxDesktopProgress: null,
  localNetworkHelpShown: new Set()
};

function createTabGroup(tabIds = [], activeTab = tabIds[0] || null) {
  return { id: uid('tab-group'), tabIds: [...tabIds], activeTab };
}

function ensureTabGroup() {
  if (!state.tabGroups.length) {
    const group = createTabGroup();
    state.tabGroups.push(group);
    state.activeGroupId = group.id;
  }
  let group = state.tabGroups.find(item => item.id === state.activeGroupId);
  if (!group) {
    group = state.tabGroups[0];
    state.activeGroupId = group.id;
  }
  return group;
}

function groupForTab(tabId) {
  return state.tabGroups.find(group => group.tabIds.includes(tabId)) || null;
}

function visibleTabIds() {
  if (state.splitMode === 'single') return state.activeTab ? [state.activeTab] : [];
  return state.tabGroups.map(group => group.activeTab).filter(tabId => state.tabs.has(tabId));
}

function reconcileSplitMode() {
  if (!state.tabGroups.length) ensureTabGroup();
  for (const group of state.tabGroups) {
    group.tabIds = group.tabIds.filter(tabId => state.tabs.has(tabId));
    if (!group.tabIds.includes(group.activeTab)) group.activeTab = group.tabIds[0] || null;
  }
  if (state.tabGroups.length === 1) state.splitMode = 'single';
  else if (state.splitMode === 'single') state.splitMode = 'vertical';
  if (!state.tabGroups.some(group => group.id === state.activeGroupId)) state.activeGroupId = state.tabGroups[0].id;
}

function icons() {
  window.lucide?.createIcons({ attrs: { 'aria-hidden': 'true' } });
}

let tooltipAnchor = null;
let tooltipTimer = null;

function hideUiTooltip() {
  clearTimeout(tooltipTimer);
  tooltipTimer = null;
  tooltipAnchor = null;
  $('#ui-tooltip').classList.add('hidden');
}

function showUiTooltip(anchor) {
  if (tooltipAnchor !== anchor || !anchor.isConnected) return;
  const tooltip = $('#ui-tooltip');
  tooltip.textContent = anchor.dataset.tooltip;
  tooltip.classList.remove('hidden');
  const anchorRect = anchor.getBoundingClientRect();
  const tooltipRect = tooltip.getBoundingClientRect();
  const margin = 8;
  const left = Math.min(
    window.innerWidth - tooltipRect.width - margin,
    Math.max(margin, anchorRect.left + anchorRect.width / 2 - tooltipRect.width / 2)
  );
  const below = anchorRect.bottom + 7;
  const top = below + tooltipRect.height <= window.innerHeight - margin
    ? below
    : Math.max(margin, anchorRect.top - tooltipRect.height - 7);
  tooltip.style.left = `${Math.round(left)}px`;
  tooltip.style.top = `${Math.round(top)}px`;
}

function queueUiTooltip(anchor, delay = 180) {
  clearTimeout(tooltipTimer);
  $('#ui-tooltip').classList.add('hidden');
  tooltipAnchor = anchor;
  tooltipTimer = setTimeout(() => showUiTooltip(anchor), delay);
}

function bindUiTooltips() {
  document.addEventListener('pointerover', event => {
    const anchor = event.target.closest?.('[data-tooltip]');
    if (anchor && anchor !== tooltipAnchor) queueUiTooltip(anchor);
  });
  document.addEventListener('pointerout', event => {
    if (!tooltipAnchor || !tooltipAnchor.contains(event.target) || (event.relatedTarget instanceof Node && tooltipAnchor.contains(event.relatedTarget))) return;
    hideUiTooltip();
  });
  document.addEventListener('focusin', event => {
    const anchor = event.target.closest?.('[data-tooltip]');
    if (anchor) queueUiTooltip(anchor, 0);
  });
  document.addEventListener('focusout', event => {
    if (tooltipAnchor?.contains(event.target)) hideUiTooltip();
  });
  window.addEventListener('blur', hideUiTooltip);
  window.addEventListener('resize', hideUiTooltip);
}

function toast(message, type = 'info') {
  const item = document.createElement('div');
  item.className = `toast ${type}`;
  item.textContent = message;
  $('#toast-region').append(item);
  setTimeout(() => item.remove(), 3600);
}

function showError(error) {
  console.error(error);
  toast(error?.message || String(error), 'error');
}

function localNetworkFailure(error, input) {
  const policy = window.HUSTermLocalNetwork;
  if (!policy?.isLocalNetworkAccessError(error) || !policy.localNetworkTarget(input)) return null;
  return {
    target: policy.localNetworkTarget(input),
    guidance: policy.localNetworkGuidance(input),
    message: policy.explainConnectionError(error, input)
  };
}

function openLocalNetworkHelp(input) {
  const policy = window.HUSTermLocalNetwork;
  const target = policy?.localNetworkTarget(input);
  if (!target || !$('#modal-backdrop').classList.contains('hidden')) return false;
  openModal(`<div class="modal-header"><h2>无法访问局域网</h2><button type="button" class="icon-button" data-modal-close><i data-lucide="x"></i></button></div>
    <div class="modal-body">
      <p>HUSTerm 无法连接局域网目标 <code>${esc(target)}</code>。这可能是 macOS 尚未允许本地网络访问，也可能是当前网络或 VPN 没有到目标网段的路由。</p>
      <ol><li>打开“系统设置 → 隐私与安全性 → 本地网络”，允许 HUSTerm。</li><li>返回 HUSTerm 后重新连接。</li><li>若已经允许，请确认 Mac 已接入对应局域网，或 VPN/Tailscale 已发布并接受目标网段路由。</li></ol>
    </div>
    <div class="modal-footer"><button type="button" class="secondary-button" data-modal-close>稍后处理</button><button type="button" class="primary-button" id="open-local-network-settings"><i data-lucide="settings"></i>打开本地网络设置</button></div>`);
  $('#open-local-network-settings').addEventListener('click', () => api.system.openLocalNetworkSettings().catch(showError));
  return true;
}

function showConnectionError(error, input, options = {}) {
  const failure = localNetworkFailure(error, input);
  if (!failure) {
    showError(error);
    return error?.message || String(error);
  }
  console.error(error);
  toast(failure.guidance, 'error');
  const key = options.key || failure.target;
  if (options.modal !== false && !state.localNetworkHelpShown.has(key)) {
    if (openLocalNetworkHelp(input)) state.localNetworkHelpShown.add(key);
  }
  return failure.message;
}

function addLocalNetworkSettingsAction(input) {
  const footer = $('#linux-install-footer');
  if (!footer || !window.HUSTermLocalNetwork?.localNetworkTarget(input) || $('#linux-local-network-settings')) return;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'primary-button';
  button.id = 'linux-local-network-settings';
  button.innerHTML = '<i data-lucide="settings"></i>打开本地网络设置';
  button.addEventListener('click', () => api.system.openLocalNetworkSettings().catch(showError));
  footer.append(button);
  icons();
}

function formatSize(bytes) {
  if (!Number.isFinite(bytes)) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) { value /= 1024; index += 1; }
  return `${value < 10 && index ? value.toFixed(1) : Math.round(value)} ${units[index]}`;
}

function remoteJoin(parent, name) {
  return `${parent === '/' ? '' : parent.replace(/\/$/, '')}/${name}` || '/';
}

function remoteParent(remotePath) {
  return remotePath === '/' ? '/' : remotePath.split('/').slice(0, -1).join('/') || '/';
}

function longestCommonPrefix(values) {
  if (!values.length) return '';
  let prefix = values[0];
  for (const value of values.slice(1)) {
    while (prefix && !value.startsWith(prefix)) prefix = prefix.slice(0, -1);
    if (!prefix) break;
  }
  return prefix;
}

function hideSftpPathCompletions() {
  const menu = $('#sftp-path-completions');
  menu.classList.add('hidden');
  menu.innerHTML = '';
}

function chooseSftpPathCompletion(path) {
  $('#sftp-path').value = `${path.replace(/\/$/, '')}/`;
  hideSftpPathCompletions();
  $('#sftp-path').focus();
}

async function completeSftpPath() {
  const input = $('#sftp-path');
  const typed = input.value.trim();
  if (!typed || !state.sftp.connectionId || !state.sftp.epoch) return;
  const slashIndex = typed.lastIndexOf('/');
  const parentPath = slashIndex < 0 ? state.sftp.path : typed.slice(0, slashIndex) || '/';
  const inputBase = slashIndex < 0 ? '' : typed.slice(0, slashIndex + 1);
  const prefix = typed.slice(slashIndex + 1);
  const id = state.sftp.connectionId;
  const epoch = state.sftp.epoch;
  const generation = state.sftp.generation;
  const request = ++state.sftp.completionRequest;
  const list = await api.sftp.list({ id, path: parentPath, epoch });
  if (request !== state.sftp.completionRequest || generation !== state.sftp.generation || id !== state.sftp.connectionId || epoch !== state.sftp.epoch || input.value.trim() !== typed) return;
  const matches = list
    .filter(item => item.directory && item.name.startsWith(prefix))
    .sort((a, b) => sessionNameCollator.compare(a.name, b.name));
  if (!matches.length) {
    hideSftpPathCompletions();
    return toast(`没有匹配“${prefix}”的目录`, 'error');
  }
  if (matches.length === 1) {
    input.value = `${inputBase}${matches[0].name}/`;
    hideSftpPathCompletions();
    return;
  }
  const common = longestCommonPrefix(matches.map(item => item.name));
  if (common.length > prefix.length) input.value = `${inputBase}${common}`;
  const menu = $('#sftp-path-completions');
  menu.innerHTML = matches.map(item => `<button type="button" role="option" data-completion-path="${esc(item.path)}"><i data-lucide="folder"></i><span>${esc(item.name)}/</span></button>`).join('');
  menu.classList.remove('hidden');
  menu.querySelectorAll('button').forEach(button => button.addEventListener('click', () => chooseSftpPathCompletion(button.dataset.completionPath)));
  icons();
}

function relativeTime(timestamp) {
  if (!timestamp) return '—';
  const seconds = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (seconds < 60) return '刚刚';
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} 小时前`;
  return `${Math.floor(seconds / 86400)} 天前`;
}

function sessionSubtitle(session) {
  if (session.type === 'local') return session.command || 'Local shell';
  if (session.type === 'serial') return `${session.serialPath || '未选择设备'} · ${session.baudRate || 115200}`;
  const account = session.username ? `${session.username}@` : '';
  return `${account}${session.host || '未配置'}${session.port ? `:${session.port}` : ''}`;
}

function currentSession(tab = state.tabs.get(state.activeTab)) {
  return tab?.session || null;
}

function activeTabForSession(sessionId) {
  const current = state.tabs.get(state.activeTab);
  if (current?.session?.id === sessionId && !['closed', 'error'].includes(current.status)) return current;
  return [...state.tabs.values()].reverse().find(tab => tab.session?.id === sessionId && !['closed', 'error'].includes(tab.status));
}

function compareNamedRecords(left, right) {
  const leftName = String(left?.name || left?.host || '');
  const rightName = String(right?.name || right?.host || '');
  return sessionNameCollator.compare(leftName, rightName)
    || sessionNameCollator.compare(String(left?.host || ''), String(right?.host || ''))
    || String(left?.id || '').localeCompare(String(right?.id || ''), 'en');
}

function renderSessions() {
  const tree = $('#session-tree');
  const query = $('#session-search').value.trim().toLowerCase();
  let sessions = [...state.data.sessions];
  if (state.sidebarFilter === 'favorites') sessions = sessions.filter(item => item.favorite);
  if (state.sidebarFilter === 'active') {
    const active = new Set([...state.tabs.values()].filter(tab => !['closed', 'error'].includes(tab.status)).map(tab => tab.session?.id).filter(Boolean));
    sessions = sessions.filter(item => active.has(item.id));
  }
  if (query) sessions = sessions.filter(item => `${item.name} ${item.host} ${item.username} ${(item.tags || []).join(' ')}`.toLowerCase().includes(query));
  sessions.sort(compareNamedRecords);
  const folders = [{ id: '', name: '未分组' }, ...[...state.data.folders].sort(compareNamedRecords)];
  tree.innerHTML = folders.map(folder => {
    const items = sessions.filter(session => (session.folderId || '') === folder.id);
    if (!items.length && (state.sidebarFilter !== 'sessions' || query)) return '';
    const collapsed = !query && state.collapsedFolders.has(folder.id);
    return `<div class="session-group ${collapsed ? 'collapsed' : ''}" data-folder-id="${esc(folder.id)}">
      <button class="session-group-title" data-folder-toggle="${esc(folder.id)}" aria-expanded="${!collapsed}" title="${folder.id ? '单击收起；右键管理分组' : '单击收起'}"><i data-lucide="${collapsed ? 'chevron-right' : 'chevron-down'}"></i><span>${esc(folder.name)}</span></button>
      <div class="session-group-items">${items.map(session => {
        const meta = protocolMeta[session.type] || protocolMeta.ssh;
        return `<button class="session-item" data-session-id="${esc(session.id)}" draggable="true" title="左键连接；可拖到其他分组；右键查看更多操作">
          <span class="session-icon"><i data-lucide="${meta.icon}"></i></span>
          <span class="session-copy"><strong>${esc(session.name || session.host || meta.label)}</strong><small>${esc(sessionSubtitle(session))}</small></span>
          ${session.favorite ? '<i class="favorite-star" data-lucide="star"></i>' : '<span></span>'}
        </button>`;
      }).join('')}</div>
    </div>`;
  }).join('') || '<div class="empty-state">没有匹配的会话</div>';
  $$('[data-folder-toggle]').forEach(button => button.addEventListener('click', () => {
    const id = button.dataset.folderToggle;
    if (state.collapsedFolders.has(id)) state.collapsedFolders.delete(id);
    else state.collapsedFolders.add(id);
    renderSessions();
  }));
  $$('[data-folder-toggle]').filter(button => button.dataset.folderToggle).forEach(button => button.addEventListener('contextmenu', event => {
    event.preventDefault();
    api.folder.showContextMenu({ id: button.dataset.folderToggle });
  }));
  $$('.session-item').forEach(button => {
    button.addEventListener('click', () => {
      const session = state.data.sessions.find(item => item.id === button.dataset.sessionId);
      const activeTab = state.sidebarFilter === 'active' ? activeTabForSession(session?.id) : null;
      if (activeTab) activateTab(activeTab.id);
      else connectSession(session);
    });
    button.addEventListener('contextmenu', event => {
      event.preventDefault();
      api.session.showContextMenu({ id: button.dataset.sessionId });
    });
    button.addEventListener('dragstart', event => {
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('application/x-husterm-session-id', button.dataset.sessionId);
      event.dataTransfer.setData('text/plain', button.dataset.sessionId);
      requestAnimationFrame(() => button.classList.add('dragging'));
    });
    button.addEventListener('dragend', () => {
      button.classList.remove('dragging');
      $$('.session-group.drag-over').forEach(group => group.classList.remove('drag-over'));
    });
  });
  $$('.session-group').forEach(group => {
    group.addEventListener('dragover', event => {
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      group.classList.add('drag-over');
    });
    group.addEventListener('dragleave', event => {
      if (!group.contains(event.relatedTarget)) group.classList.remove('drag-over');
    });
    group.addEventListener('drop', event => {
      event.preventDefault();
      group.classList.remove('drag-over');
      const id = event.dataTransfer.getData('application/x-husterm-session-id') || event.dataTransfer.getData('text/plain');
      const session = state.data.sessions.find(item => item.id === id);
      const folderId = group.dataset.folderId || '';
      if (session && (session.folderId || '') !== folderId) moveSessionToFolder(id, folderId).catch(showError);
    });
  });
  renderRecent();
  renderMultiTargets();
  icons();
}

function setSidebarFilter(filter) {
  state.sidebarFilter = filter;
  $$('.sidebar-segmented button').forEach(button => button.classList.toggle('active', button.dataset.sidebar === filter));
  renderSessions();
}

function renderRecent() {
  const target = $('#recent-list');
  const sessions = state.data.recent.slice(0, 5).map(recent => ({ ...state.data.sessions.find(s => s.id === recent.id), lastOpened: recent.openedAt })).filter(item => item.id);
  target.innerHTML = sessions.length ? sessions.map(session => `<div class="recent-row" data-recent-id="${esc(session.id)}"><i data-lucide="${protocolMeta[session.type]?.icon || 'server'}"></i><strong>${esc(session.name)}</strong><small>${relativeTime(session.lastOpened)}</small></div>`).join('') : '<div class="empty-state">暂无最近会话</div>';
  $$('[data-recent-id]').forEach(row => row.addEventListener('click', () => connectSession(state.data.sessions.find(item => item.id === row.dataset.recentId))));
  icons();
}

function renderCapabilities() {
  const labels = { ssh: 'OpenSSH', sftp: 'SFTP', telnet: 'Telnet', mosh: 'Mosh', xquartz: 'XQuartz', freerdp: 'FreeRDP', serial: 'Serial' };
  $('#capability-row').innerHTML = Object.entries(labels).map(([key, label]) => `<span class="capability ${state.capabilities[key] ? 'ready' : ''}"><i data-lucide="${state.capabilities[key] ? 'check' : 'minus'}"></i>${label}</span>`).join('');
  $('#x11-status').classList.toggle('available', state.capabilities.xquartz);
  $('#ssh-status').classList.toggle('available', state.capabilities.ssh);
  icons();
}

function setView(view) {
  state.activeView = view;
  $$('.view').forEach(item => item.classList.toggle('active', item.id === `${view}-view`));
  $$('.nav-button').forEach(item => item.classList.toggle('active', item.dataset.view === view));
  $$('[data-header-action]').forEach(item => {
    const action = item.dataset.headerAction;
    item.classList.toggle('selected', action === 'files' ? state.sftp.visible : action === view || (view === 'workspace' && action === 'view'));
  });
  if (view === 'tunnels') renderTunnels();
  if (view === 'tools') { renderMacros(); renderPackages(); }
}

function terminalTheme() {
  return {
    background: '#0d1012', foreground: '#d8dee2', cursor: '#63d4a1', cursorAccent: '#0d1012',
    selectionBackground: '#315c4b', black: '#1a1d1f', red: '#ef6b73', green: '#56d39b', yellow: '#e5b454',
    blue: '#62a9ff', magenta: '#c792ea', cyan: '#5ccfe6', white: '#d8dee2', brightBlack: '#69737a',
    brightRed: '#ff7b82', brightGreen: '#72e2ae', brightYellow: '#f2c56b', brightBlue: '#7ab8ff',
    brightMagenta: '#d6a5f5', brightCyan: '#78dcf0', brightWhite: '#ffffff'
  };
}

async function createTerminalTab({ name, session, opener, reopen, onExit, onClose, onOpenError, placement }) {
  setView('workspace');
  const id = uid('terminal');
  const pane = document.createElement('div');
  pane.className = 'terminal-pane';
  pane.dataset.tabId = id;
  pane.innerHTML = '<div class="terminal-surface"></div>';
  $('#terminal-stage').append(pane);
  const terminal = new Terminal({
    allowProposedApi: false,
    cursorBlink: true,
    fontSize: state.data.settings.fontSize || 13,
    fontFamily: state.data.settings.fontFamily,
    scrollback: state.data.settings.scrollback || 10000,
    theme: terminalTheme(),
    macOptionIsMeta: true,
    rightClickSelectsWord: true
  });
  const fit = new FitAddon();
  const search = new SearchAddon();
  terminal.loadAddon(fit);
  terminal.loadAddon(search);
  terminal.open(pane.querySelector('.terminal-surface'));
  const tab = { id, name, session, terminal, fit, search, pane, opener, reopen, onExit, onClose, onOpenError, status: 'connecting', outputBuffer: '', outputLog: '', outputWaiters: new Set(), pinned: false, logging: false, logPath: '' };
  state.tabs.set(id, tab);
  const group = state.tabGroups.find(item => item.id === placement?.groupId) || ensureTabGroup();
  const afterIndex = placement?.afterTabId ? group.tabIds.indexOf(placement.afterTabId) : -1;
  if (afterIndex >= 0) group.tabIds.splice(afterIndex + 1, 0, id);
  else group.tabIds.push(id);
  group.activeTab = id;
  state.activeGroupId = group.id;
  renderSessions();
  pane.addEventListener('pointerdown', event => {
    if (id === state.activeTab || event.target.closest('.xterm-viewport')) return;
    activateTab(id);
  });
  terminal.onData(data => {
    if (state.data.settings.confirmPaste && window.HUSTermPaste.requiresConfirmation(data)) {
      const preview = data.replace(/[\r\n]+/g, ' ↵ ').slice(0, 240);
      if (!confirm(`检测到多行或高风险终端输入：\n\n${preview}\n\n确认发送到终端？`)) return;
    }
    captureMacroInput(id, data);
    if ($('#broadcast-toggle').checked) {
      for (const targetId of visibleTabIds()) api.terminal.write({ id: targetId, data });
    } else {
      api.terminal.write({ id, data });
    }
  });
  terminal.onResize(({ cols, rows }) => api.terminal.resize({ id, cols, rows }));
  renderTabs();
  activateTab(id);
  requestAnimationFrame(async () => {
    if (state.tabs.get(id) !== tab) return;
    fit.fit();
    try {
      await opener(id, terminal.cols, terminal.rows);
      if (state.tabs.get(id) !== tab) return;
      tab.status = 'connected';
      renderSessions();
    } catch (error) {
      if (state.tabs.get(id) !== tab) return;
      const message = localNetworkFailure(error, session)?.message || error.message;
      terminal.writeln(`\r\n\x1b[31mHUSTerm: ${message}\x1b[0m`);
      tab.status = 'error';
      renderSessions();
      showConnectionError(error, session, { key: id });
      onOpenError?.(error);
    }
    renderTabs();
  });
  return tab;
}

function renderTabs() {
  const tabs = orderedTabs();
  $('#tabs').innerHTML = tabs.map(tab => `<button class="tab ${tab.id === state.activeTab ? 'active' : ''} ${tab.pinned ? 'pinned' : ''} ${tab.logging ? 'logging' : ''}" data-tab-id="${tab.id}"><i data-lucide="${tab.pinned ? 'pin' : tab.session ? protocolMeta[tab.session.type]?.icon || 'terminal' : 'square-terminal'}"></i><span class="tab-label">${esc(tab.name)}</span><span class="tab-close" data-close-tab="${tab.id}"><i data-lucide="x"></i></span></button>`).join('');
  $$('[data-tab-id]').forEach(button => button.addEventListener('click', event => {
    if (!event.target.closest('[data-close-tab]')) activateTab(button.dataset.tabId);
  }));
  $$('[data-tab-id]').forEach(button => button.addEventListener('contextmenu', event => {
    event.preventDefault();
    const id = button.dataset.tabId;
    const tab = state.tabs.get(id);
    showTabContextMenu(tab, tabs);
  }));
  $$('[data-close-tab]').forEach(button => button.addEventListener('click', event => { event.stopPropagation(); closeTab(button.dataset.closeTab); }));
  icons();
  if (state.tabs.size) renderTerminalLayout();
}

function showTabContextMenu(tab, tabs = orderedTabs(groupForTab(tab.id))) {
  const index = tabs.findIndex(item => item.id === tab.id);
  api.tab.showContextMenu({ id: tab.id, pinned: tab.pinned, logging: tab.logging, hasLeft: index > 0, hasRight: index < tabs.length - 1, hasOthers: tabs.length > 1 });
}

function orderedTabs(group = null) {
  const ids = group
    ? group.tabIds
    : state.tabGroups.length ? state.tabGroups.flatMap(item => item.tabIds) : [...state.tabs.keys()];
  return ids.map(id => state.tabs.get(id)).filter(Boolean);
}

function refreshTerminalTools() {
  const tab = state.tabs.get(state.activeTab);
  const logButton = $('#terminal-log-button');
  if (!logButton) return;
  logButton.classList.toggle('active', Boolean(tab?.logging));
  logButton.title = tab?.logging ? `停止日志记录${tab.logPath ? ` (${tab.logPath})` : ''}` : '开始日志记录';
}

function activateTab(id) {
  if (!state.tabs.has(id)) return;
  setView('workspace');
  const group = groupForTab(id) || ensureTabGroup();
  if (!group.tabIds.includes(id)) group.tabIds.push(id);
  group.activeTab = id;
  state.activeGroupId = group.id;
  state.activeTab = id;
  $('#welcome').classList.add('hidden');
  $('#terminal-stage').classList.remove('hidden');
  $('#terminal-toolbar').classList.remove('hidden');
  renderTerminalLayout();
  renderTabs();
  refreshTerminalTools();
  requestAnimationFrame(() => { fitVisibleTerminals(); state.tabs.get(id).terminal.focus(); });
  const session = currentSession();
  if (state.sftp.visible && state.sftp.follow) {
    if (['ssh', 'sftp'].includes(session?.type)) openSftpForActive().catch(showError);
    else clearSftpFollowTarget();
  }
}

function fitVisibleTerminals() {
  visibleTabIds().forEach(id => state.tabs.get(id)?.fit.fit());
}

function clamp(value, minimum, maximum) {
  return Math.min(maximum, Math.max(minimum, value));
}

function applyWorkspaceSizes(sidebarWidth, sftpWidth) {
  const viewportWidth = window.innerWidth;
  const maxSidebar = Math.max(210, Math.min(420, viewportWidth - 620));
  const sidebar = Math.round(clamp(Number(sidebarWidth) || 268, 210, maxSidebar));
  const maxSftp = Math.max(280, Math.min(600, viewportWidth - sidebar - 360));
  const sftp = Math.round(clamp(Number(sftpWidth) || 360, 280, maxSftp));
  document.documentElement.style.setProperty('--sidebar-width', `${sidebar}px`);
  document.documentElement.style.setProperty('--sftp-width', `${sftp}px`);
  $('#sidebar-resizer')?.setAttribute('aria-valuenow', String(sidebar));
  $('#sftp-resizer')?.setAttribute('aria-valuenow', String(sftp));
  return { sidebarWidth: sidebar, sftpWidth: sftp };
}

async function persistWorkspaceSize(kind, value) {
  state.data.settings = { ...state.data.settings, [kind]: Math.round(value) };
  await api.saveData({ settings: state.data.settings });
}

function bindPaneResizer(element, kind) {
  const isSidebar = kind === 'sidebarWidth';
  const defaultValue = isSidebar ? 268 : 360;
  const currentSize = () => parseFloat(getComputedStyle(document.documentElement).getPropertyValue(isSidebar ? '--sidebar-width' : '--sftp-width')) || defaultValue;
  const applyValue = value => applyWorkspaceSizes(
    isSidebar ? value : state.data.settings.sidebarWidth,
    isSidebar ? state.data.settings.sftpWidth : value
  );
  let startX = 0;
  let startValue = 0;
  let dragging = false;
  let fitFrame = 0;
  const scheduleFit = () => {
    cancelAnimationFrame(fitFrame);
    fitFrame = requestAnimationFrame(fitVisibleTerminals);
  };
  const finish = event => {
    if (!dragging) return;
    dragging = false;
    element.releasePointerCapture?.(event.pointerId);
    element.classList.remove('active');
    document.body.classList.remove('resizing-panes');
    const value = currentSize();
    state.data.settings[kind] = Math.round(value);
    persistWorkspaceSize(kind, value).catch(showError);
    scheduleFit();
  };
  element.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    event.preventDefault();
    dragging = true;
    startX = event.clientX;
    startValue = currentSize();
    element.setPointerCapture?.(event.pointerId);
    element.classList.add('active');
    document.body.classList.add('resizing-panes');
  });
  element.addEventListener('pointermove', event => {
    if (!dragging) return;
    const delta = event.clientX - startX;
    applyValue(startValue + (isSidebar ? delta : -delta));
    scheduleFit();
  });
  element.addEventListener('pointerup', finish);
  element.addEventListener('pointercancel', finish);
  element.addEventListener('dblclick', () => {
    const sizes = applyValue(defaultValue);
    persistWorkspaceSize(kind, sizes[kind]).catch(showError);
    scheduleFit();
  });
  element.addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    event.preventDefault();
    const direction = event.key === 'ArrowRight' ? 1 : -1;
    const sizes = applyValue(currentSize() + direction * (isSidebar ? 12 : -12));
    persistWorkspaceSize(kind, sizes[kind]).catch(showError);
    scheduleFit();
  });
}

function tabTarget(tab) {
  const session = tab.session;
  if (!session?.host) return session?.name || '本地';
  return `${session.username ? `${session.username}@` : ''}${session.host}${session.port && Number(session.port) !== 22 ? `:${session.port}` : ''}`;
}

function groupTabMarkup(tab, group) {
  const icon = tab.pinned ? 'pin' : tab.session ? protocolMeta[tab.session.type]?.icon || 'terminal' : 'square-terminal';
  return `<div class="terminal-group-tab ${tab.id === group.activeTab ? 'selected' : ''} ${tab.id === state.activeTab ? 'focused' : ''} ${tab.pinned ? 'pinned' : ''} ${tab.logging ? 'logging' : ''}" data-group-tab="${tab.id}" data-group-id="${group.id}" draggable="true" role="tab" tabindex="0" title="${esc(`${tab.name} - ${tabTarget(tab)}`)}"><span class="terminal-group-tab-status ${tab.status}"></span><i data-lucide="${icon}"></i><span class="terminal-group-tab-copy"><strong>${esc(tab.name)}</strong><small>${esc(tabTarget(tab))}</small></span><button type="button" data-close-group-tab="${tab.id}" title="关闭标签" aria-label="关闭 ${esc(tab.name)}"><i data-lucide="x"></i></button></div>`;
}

function bindTerminalGroupEvents(stage) {
  stage.querySelectorAll('[data-group-tab]').forEach(element => {
    const activate = event => {
      if (event.target.closest('[data-close-group-tab]')) return;
      if (event.type === 'keydown' && !['Enter', ' '].includes(event.key)) return;
      event.preventDefault();
      activateTab(element.dataset.groupTab);
    };
    element.addEventListener('click', activate);
    element.addEventListener('keydown', activate);
    element.addEventListener('contextmenu', event => {
      event.preventDefault();
      const tab = state.tabs.get(element.dataset.groupTab);
      if (tab) showTabContextMenu(tab);
    });
    element.addEventListener('dragstart', event => {
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', element.dataset.groupTab);
      element.classList.add('dragging');
    });
    element.addEventListener('dragend', () => {
      element.classList.remove('dragging');
      stage.querySelectorAll('.drag-over').forEach(target => target.classList.remove('drag-over'));
    });
  });
  stage.querySelectorAll('[data-close-group-tab]').forEach(button => button.addEventListener('click', event => {
    event.stopPropagation();
    closeTab(button.dataset.closeGroupTab);
  }));
  stage.querySelectorAll('[data-new-group-tab]').forEach(button => button.addEventListener('click', async () => {
    state.activeGroupId = button.dataset.newGroupTab;
    const group = ensureTabGroup();
    if (group.activeTab) state.activeTab = group.activeTab;
    await newLocal();
  }));
  stage.querySelectorAll('[data-merge-group]').forEach(button => button.addEventListener('click', () => mergeTabGroup(button.dataset.mergeGroup)));
  stage.querySelectorAll('[data-tab-group-drop]').forEach(target => {
    target.addEventListener('dragover', event => {
      if (!event.dataTransfer.types.includes('text/plain')) return;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = 'move';
      target.closest('.terminal-group').classList.add('drag-over');
    });
    target.addEventListener('dragleave', event => {
      if (!target.closest('.terminal-group').contains(event.relatedTarget)) target.closest('.terminal-group').classList.remove('drag-over');
    });
    target.addEventListener('drop', event => {
      event.preventDefault();
      event.stopPropagation();
      const tabId = event.dataTransfer.getData('text/plain');
      const groupId = target.dataset.tabGroupDrop;
      const tabElement = event.target.closest('[data-group-tab]');
      const group = state.tabGroups.find(item => item.id === groupId);
      let index = group?.tabIds.length || 0;
      if (tabElement && group) {
        index = group.tabIds.indexOf(tabElement.dataset.groupTab);
        const bounds = tabElement.getBoundingClientRect();
        if (event.clientX > bounds.left + bounds.width / 2) index += 1;
      }
      target.closest('.terminal-group').classList.remove('drag-over');
      moveTabToGroup(tabId, groupId, index);
    });
  });
}

function renderTerminalLayout() {
  const stage = $('#terminal-stage');
  stage.classList.remove('split-vertical', 'split-horizontal', 'split-quad');
  reconcileSplitMode();
  const split = state.splitMode !== 'single' && state.tabGroups.length > 1;
  if (split) stage.classList.add(`split-${state.splitMode}`);
  $('#workspace-view').classList.toggle('split-groups', split);
  const panes = [...state.tabs.values()].map(tab => tab.pane);
  panes.forEach(pane => pane.remove());
  stage.replaceChildren();
  state.tabGroups.forEach((group, groupIndex) => {
    if (!group.tabIds.includes(group.activeTab)) group.activeTab = group.tabIds[0] || null;
    const groupElement = document.createElement('section');
    groupElement.className = `terminal-group ${group.id === state.activeGroupId ? 'active' : ''}`;
    groupElement.dataset.groupId = group.id;
    const tabs = orderedTabs(group);
    groupElement.innerHTML = `<div class="terminal-group-tabs"><span class="terminal-group-index">${groupIndex + 1}</span><div class="terminal-group-tab-list" data-tab-group-drop="${group.id}" role="tablist">${tabs.map(tab => groupTabMarkup(tab, group)).join('')}</div><button type="button" class="terminal-group-action" data-new-group-tab="${group.id}" title="在此组新建本地终端"><i data-lucide="plus"></i></button>${state.tabGroups.length > 1 ? `<button type="button" class="terminal-group-action" data-merge-group="${group.id}" title="合并此分组"><i data-lucide="panel-left-close"></i></button>` : ''}</div><div class="terminal-group-content" data-tab-group-drop="${group.id}">${group.tabIds.length ? '' : `<button type="button" class="terminal-group-empty" data-new-group-tab="${group.id}" title="在此组新建本地终端" aria-label="在空分组中新建本地终端"><i data-lucide="plus"></i></button>`}</div>`;
    const content = groupElement.querySelector('.terminal-group-content');
    for (const tabId of group.tabIds) {
      const tab = state.tabs.get(tabId);
      if (!tab) continue;
      const selected = tabId === group.activeTab;
      tab.pane.classList.toggle('active', tabId === state.activeTab);
      tab.pane.classList.toggle('split-active', split && selected);
      tab.pane.classList.toggle('group-selected', selected);
      content.append(tab.pane);
    }
    stage.append(groupElement);
  });
  bindTerminalGroupEvents(stage);
  icons();
}

function moveTabToGroup(tabId, targetGroupId, targetIndex = Number.MAX_SAFE_INTEGER) {
  const tab = state.tabs.get(tabId);
  const source = groupForTab(tabId);
  const target = state.tabGroups.find(group => group.id === targetGroupId);
  if (!tab || !source || !target) return false;
  const sourceIndex = source.tabIds.indexOf(tabId);
  source.tabIds.splice(sourceIndex, 1);
  if (source === target && targetIndex > sourceIndex) targetIndex -= 1;
  targetIndex = Math.max(0, Math.min(target.tabIds.length, Number(targetIndex)));
  target.tabIds.splice(targetIndex, 0, tabId);
  if (source.activeTab === tabId) {
    source.activeTab = source.tabIds[Math.min(sourceIndex, source.tabIds.length - 1)] || null;
  }
  target.activeTab = tabId;
  state.activeGroupId = target.id;
  state.activeTab = tabId;
  reconcileSplitMode();
  renderTerminalLayout();
  renderTabs();
  requestAnimationFrame(() => { fitVisibleTerminals(); tab.terminal.focus(); });
  return true;
}

function mergeTabGroup(groupId) {
  const index = state.tabGroups.findIndex(group => group.id === groupId);
  if (index < 0 || state.tabGroups.length < 2) return;
  const source = state.tabGroups[index];
  const target = state.tabGroups[index > 0 ? index - 1 : 1];
  target.tabIds.push(...source.tabIds);
  if (source.id === state.activeGroupId) {
    target.activeTab = source.activeTab || target.activeTab;
    state.activeTab = target.activeTab;
    state.activeGroupId = target.id;
  }
  state.tabGroups.splice(index, 1);
  reconcileSplitMode();
  renderTerminalLayout();
  renderTabs();
  requestAnimationFrame(fitVisibleTerminals);
}

async function splitTabGroup(source, preferredTabId) {
  state.activeGroupId = source.id;
  while (source.tabIds.length < 2) await newLocal();
  const candidate = source.tabIds.includes(preferredTabId) && preferredTabId !== source.activeTab
    ? preferredTabId
    : [...source.tabIds].reverse().find(tabId => tabId !== source.activeTab);
  if (!candidate) return null;
  source.tabIds = source.tabIds.filter(tabId => tabId !== candidate);
  const group = createTabGroup([candidate], candidate);
  state.tabGroups.push(group);
  return group;
}

async function cycleSplit() {
  if (!state.tabs.size) await newLocal();
  const original = state.activeTab;
  const originalGroup = groupForTab(original) || ensureTabGroup();
  if (state.splitMode === 'single') {
    await splitTabGroup(originalGroup, originalGroup.tabIds.find(tabId => tabId !== original));
    state.splitMode = 'vertical';
  } else if (state.splitMode === 'vertical') {
    state.splitMode = 'horizontal';
  } else if (state.splitMode === 'horizontal') {
    while (state.tabGroups.length < 4) {
      let source = state.tabGroups.find(group => group.tabIds.length > 1);
      if (!source) source = state.tabGroups.find(group => group.id === state.activeGroupId) || state.tabGroups[0];
      await splitTabGroup(source);
    }
    state.splitMode = 'quad';
  } else {
    const activeGroup = groupForTab(state.activeTab) || state.tabGroups[0];
    const orderedGroups = [activeGroup, ...state.tabGroups.filter(group => group !== activeGroup)];
    activeGroup.tabIds = orderedGroups.flatMap(group => group.tabIds);
    activeGroup.activeTab = state.activeTab;
    state.tabGroups = [activeGroup];
    state.activeGroupId = activeGroup.id;
    state.splitMode = 'single';
  }
  const restoredGroup = groupForTab(original);
  if (restoredGroup) {
    restoredGroup.activeTab = original;
    state.activeGroupId = restoredGroup.id;
    state.activeTab = original;
  }
  renderTerminalLayout();
  renderTabs();
  requestAnimationFrame(fitVisibleTerminals);
  toast({ vertical: '垂直双分屏', horizontal: '水平双分屏', quad: '四分屏', single: '单终端模式' }[state.splitMode]);
}

function closeTab(id) {
  const tab = state.tabs.get(id);
  if (!tab) return;
  if (tab.status !== 'closed') {
    tab.status = 'cancelled';
    tab.onClose?.();
  }
  if (state.macroRecording?.tabId === id) stopMacroRecording(true);
  api.terminal.close(id);
  const group = groupForTab(id);
  const layoutGroupIndex = group ? state.tabGroups.indexOf(group) : 0;
  const groupIndex = group?.tabIds.indexOf(id) ?? -1;
  if (group) {
    group.tabIds = group.tabIds.filter(tabId => tabId !== id);
    if (group.activeTab === id) group.activeTab = group.tabIds[Math.min(groupIndex, group.tabIds.length - 1)] || null;
  }
  tab.terminal.dispose();
  tab.pane.remove();
  state.tabs.delete(id);
  reconcileSplitMode();
  renderSessions();
  if (!state.tabs.size) {
    const emptyGroup = createTabGroup();
    state.tabGroups = [emptyGroup];
    state.activeGroupId = emptyGroup.id;
    state.splitMode = 'single';
    state.activeTab = null;
    $('#welcome').classList.remove('hidden');
    $('#terminal-stage').classList.add('hidden');
    $('#terminal-toolbar').classList.add('hidden');
  } else if (state.activeTab === id) {
    const nextGroup = group?.activeTab
      ? group
      : [...state.tabGroups.slice(layoutGroupIndex), ...state.tabGroups.slice(0, layoutGroupIndex)].find(item => item.activeTab);
    const nextTabId = nextGroup?.activeTab || nextGroup?.tabIds[0];
    if (nextTabId) activateTab(nextTabId);
  }
  renderTabs();
  renderTerminalLayout();
}

async function handleTabCommand({ id, action }) {
  const tab = state.tabs.get(id);
  if (!tab) return;
  const group = groupForTab(id);
  const ids = orderedTabs(group).map(item => item.id);
  const index = ids.indexOf(id);
  if (action === 'rename') {
    const name = await askText('重命名标签', tab.name, { label: '标签名称' });
    if (state.tabs.get(id) === tab && name?.trim()) { tab.name = name.trim(); renderTabs(); }
  }
  if (action === 'pin') {
    tab.pinned = !tab.pinned;
    if (group) {
      group.tabIds = group.tabIds.filter(tabId => tabId !== id);
      const pinnedBoundary = group.tabIds.filter(tabId => state.tabs.get(tabId)?.pinned).length;
      group.tabIds.splice(pinnedBoundary, 0, id);
    }
    renderTabs();
  }
  if (action === 'duplicate') {
    if (group) { state.activeGroupId = group.id; state.activeTab = group.activeTab; }
    const placement = { groupId: group?.id, afterTabId: id };
    tab.reopen ? await tab.reopen(placement) : tab.session ? await connectSession(tab.session, placement) : await newLocal(placement);
  }
  if (action === 'close') closeTab(id);
  if (action === 'close-left') ids.slice(0, index).forEach(closeTab);
  if (action === 'close-right') ids.slice(index + 1).forEach(closeTab);
  if (action === 'close-others') ids.filter(tabId => tabId !== id).forEach(closeTab);
  if (action === 'export-output') {
    const filePath = await api.terminal.exportOutput({ title: tab.name, output: tab.outputLog });
    if (filePath) toast(`终端输出已保存到 ${filePath}`);
  }
  if (action === 'start-logging') {
    const result = await api.terminal.startLogging({ id, title: tab.name });
    if (result) { tab.logging = true; tab.logPath = result.filePath; renderTabs(); refreshTerminalTools(); }
  }
  if (action === 'stop-logging') await api.terminal.stopLogging(id);
  if (action === 'print-output') await api.terminal.printOutput({ title: tab.name, output: tab.outputLog });
}

function terminalSearchOptions() {
  return {
    caseSensitive: $('#search-case').checked,
    regex: $('#search-regex').checked,
    wholeWord: $('#search-word').checked
  };
}

async function newLocal(placement) {
  const shell = state.data.settings.shell || '/bin/zsh';
  return createTerminalTab({ name: shell.split('/').pop(), session: { type: 'local', name: '本地终端' }, opener: (id, cols, rows) => api.terminal.openLocal({ id, shell, cols, rows }), placement });
}

async function connectSession(session, placement) {
  if (!session) return;
  placement = placement || { groupId: state.activeGroupId };
  if (!protocolMeta[session.type]) return toast(`不支持的会话类型: ${session.type || 'unknown'}`, 'error');
  if (session.requiresReview) {
    const windowsIdentity = /^[a-zA-Z]:[\\/]/.test(session.identityFile || '');
    openSessionModal(session, session.type, { connectAfterSave: true, sidebarAfterSave: state.sidebarFilter });
    toast(windowsIdentity ? '请选择 macOS 私钥文件，保存后将立即连接' : '请检查导入配置，保存后将立即连接', 'error');
    return;
  }
  if (session.type === 'file') {
    await api.system.openPath(session.localPath); markRecent(session.id); return;
  }
  if (session.type === 'browser') {
    await api.system.openUrl(session.url); markRecent(session.id); return;
  }
  if (session.type === 'rdp') {
    return openDesktopSession(session);
  }
  if (session.type === 'vnc') {
    return openDesktopSession(session);
  }
  if (session.type === 'ftp') {
    await api.system.openUrl(`${session.ftpTls ? 'ftps' : 'ftp'}://${encodeURIComponent(session.host)}${session.port ? `:${session.port}` : ''}`);
    markRecent(session.id); return;
  }
  if ((session.type === 'ssh' || session.type === 'sftp') && session.x11 && !await ensureXQuartz()) return;
  let opener;
  if (session.type === 'ssh' || session.type === 'sftp') {
    opener = (id, cols, rows) => api.terminal.openSsh({ id, session, cols, rows });
  } else if (session.type === 'telnet') {
    const command = state.executables.telnet;
    if (!command) return toast('Telnet 客户端未安装', 'error');
    opener = (id, cols, rows) => api.terminal.openTool({ id, session, cols, rows });
  } else if (session.type === 'rsh') {
    const command = state.executables.rsh;
    if (!command) return toast('RSH 客户端未安装', 'error');
    opener = (id, cols, rows) => api.terminal.openTool({ id, session, cols, rows });
  } else if (session.type === 'mosh') {
    const command = state.executables.mosh;
    if (!command) return toast('Mosh 未安装', 'error');
    opener = (id, cols, rows) => api.terminal.openTool({ id, session, cols, rows });
  } else if (session.type === 'serial') {
    opener = (id, cols, rows) => api.terminal.openTool({ id, session, cols, rows });
  } else if (session.type === 'xdmcp') {
    if (!await ensureXQuartz()) return;
    opener = (id, cols, rows) => api.terminal.openTool({ id, session, cols, rows });
  } else if (session.type === 'aws-s3') {
    if (!state.executables.aws) return toast('AWS CLI 未安装', 'error');
    opener = (id, cols, rows) => api.terminal.openTool({ id, session, cols, rows });
  } else if (session.type === 'wsl') {
    if (!session.distribution) return toast('macOS 使用容器名称替代 WSL 发行版', 'error');
    opener = (id, cols, rows) => api.terminal.openTool({ id, session, cols, rows });
  } else if (session.type === 'local') {
    opener = (id, cols, rows) => api.terminal.openLocalSession({ id, session, cols, rows });
  } else {
    return toast(`会话类型尚未实现: ${session.type}`, 'error');
  }
  const tab = await createTerminalTab({ name: session.name || session.host, session, opener, placement });
  markRecent(session.id);
  if (session.type === 'sftp') await openSftpForActive();
  return tab;
}

async function openDesktopSession(session) {
  let prepared;
  try {
    prepared = await api.desktop.prepare({ id: session.id, session });
    const opened = await api.system.openUrl(prepared.url);
    if (opened === false) throw new Error(`${session.type === 'rdp' ? 'RDP' : 'VNC'} 客户端未安装或未注册对应协议`);
    markRecent(session.id);
  } catch (error) {
    if (prepared?.tunnelId) await api.desktop.close(prepared.tunnelId).catch(() => {});
    showConnectionError(error, session);
  }
}

async function openDesktopFromStoredSession(session, type) {
  let prepared;
  try {
    prepared = await api.desktop.prepareFromSession({ sessionId: session.id, type });
    const opened = await api.system.openUrl(prepared.url);
    if (opened === false) throw new Error(`${type === 'rdp' ? 'RDP' : 'VNC'} 客户端未安装或未注册对应协议`);
    markRecent(session.id);
  } catch (error) {
    if (prepared?.tunnelId) await api.desktop.close(prepared.tunnelId).catch(() => {});
    showConnectionError(error, session);
  }
}

async function openLinuxFullDesktop(session, sudoPassword, reuseProgress = false) {
  if (!reuseProgress && state.linuxDesktopProgress?.inFlight) {
    toast('Linux 远程桌面任务正在进行，请先取消或等待完成', 'error');
    return;
  }
  let prepared;
  if (!reuseProgress) openLinuxDesktopProgress(session);
  if (state.linuxDesktopProgress?.sessionId === session.id) state.linuxDesktopProgress.inFlight = true;
  try {
    prepared = await api.desktop.prepareLinux({ sessionId: session.id, ...(sudoPassword !== undefined ? { sudoPassword } : {}) });
    if (prepared?.status === 'sudo-required') {
      showLinuxDesktopSudoPrompt(session);
      return;
    }
    if (prepared?.status === 'busy') {
      finishLinuxDesktopProgress('failed', '任务仍在进行', '可取消当前任务后重试。');
      return;
    }
    if (!prepared || prepared.status === 'cancelled') {
      finishLinuxDesktopProgress('cancelled', '已取消安装');
      setTimeout(() => closeLinuxDesktopProgress(session.id), 700);
      return;
    }
    try {
      await api.desktop.openViewer({ tunnelId: prepared.tunnelId });
      finishLinuxDesktopProgress('ready', prepared.desktopMode === 'virtual' ? '连接成功，已打开独立虚拟桌面' : '连接成功，已打开物理桌面查看器');
    } catch (viewerError) {
      // Keep the native VNC client as a compatibility fallback for old tunnels
      // and environments where the embedded viewer cannot be created.
      const opened = await api.system.openUrl(prepared.url);
      if (opened === false) throw viewerError;
      finishLinuxDesktopProgress('ready', '连接成功，已打开兼容 VNC 客户端');
    }
    setTimeout(() => closeLinuxDesktopProgress(session.id), prepared.reused ? 100 : 1000);
    markRecent(session.id);
  } catch (error) {
    if (prepared?.tunnelId) await api.desktop.close(prepared.tunnelId).catch(() => {});
    if (state.linuxDesktopProgress?.phase !== 'failed') {
      const failure = localNetworkFailure(error, session);
      finishLinuxDesktopProgress('failed', '安装或连接失败', failure?.message || error?.message || String(error));
      if (failure) addLocalNetworkSettingsAction(session);
    } else {
      console.error(error);
    }
  }
}

function openLinuxDesktopProgress(session) {
  state.linuxDesktopProgress = { sessionId: session.id, output: '', inFlight: true };
  openModal(`<div class="modal-header"><h2>${esc(session.name || session.host)} Linux 完整桌面</h2><button type="button" class="icon-button" data-linux-cancel title="取消并关闭"><i data-lucide="x"></i></button></div><div class="modal-body linux-install-body"><div class="linux-install-status"><span class="linux-install-icon"><i data-lucide="loader-circle"></i></span><div><strong id="linux-install-stage">正在检查远程环境</strong><small id="linux-install-detail">请稍候，安装输出会实时显示在下方</small></div></div><div class="linux-install-track"><span></span></div><pre id="linux-install-output" class="linux-install-output">等待服务器响应...</pre></div><div id="linux-install-footer" class="modal-footer"><span class="linux-install-note">安装期间可以查看实时输出</span><button type="button" class="secondary-button" data-linux-cancel>取消</button></div>`);
  $('#modal').classList.add('modal-locked');
  bindLinuxDesktopCancel(session.id);
}

function bindLinuxDesktopCancel(sessionId) {
  $$('[data-linux-cancel]').forEach(button => button.addEventListener('click', () => cancelLinuxDesktopProgress(sessionId)));
}

function cancelLinuxDesktopProgress(sessionId) {
  if (state.linuxDesktopProgress?.sessionId !== sessionId) return;
  state.linuxDesktopProgress = null;
  $('#modal').classList.remove('modal-locked');
  closeModal();
  api.desktop.cancelLinux({ sessionId }).catch(showError);
}

function showLinuxDesktopSudoPrompt(session) {
  const progress = state.linuxDesktopProgress;
  if (!progress || progress.sessionId !== session.id || !$('#linux-install-stage')) return;
  progress.inFlight = false;
  $('#modal').classList.remove('modal-locked');
  $('.linux-install-body').dataset.phase = 'sudo-required';
  $('.linux-install-track').classList.add('complete');
  $('#linux-install-stage').textContent = '需要服务器 sudo 密码';
  $('#linux-install-detail').textContent = `请输入 ${session.username || '当前账号'} 在 ${session.name || session.host} 上的 sudo 密码，不是 Mac 密码。密码仅用于本次安装，不会保存。`;
  $('.linux-install-icon').innerHTML = '<i data-lucide="key-round"></i>';
  $('#linux-install-footer').innerHTML = `<form id="linux-sudo-form" class="linux-sudo-form"><label>服务器 sudo 密码<input name="sudoPassword" type="password" autocomplete="current-password" required autofocus></label><button type="button" class="secondary-button" data-linux-cancel>取消</button><button type="submit" class="primary-button"><i data-lucide="arrow-right"></i>继续</button></form>`;
  bindLinuxDesktopCancel(session.id);
  $('#linux-sudo-form').addEventListener('submit', event => {
    event.preventDefault();
    const password = new FormData(event.currentTarget).get('sudoPassword');
    event.currentTarget.reset();
    progress.inFlight = true;
    $('#modal').classList.add('modal-locked');
    delete $('.linux-install-body').dataset.phase;
    $('.linux-install-track').classList.remove('complete');
    $('.linux-install-icon').innerHTML = '<i data-lucide="loader-circle"></i>';
    $('#linux-install-stage').textContent = '正在验证 sudo 权限';
    $('#linux-install-detail').textContent = '验证后将显示安装确认';
    $('#linux-install-footer').innerHTML = '<span class="linux-install-note">密码不会保存</span><button type="button" class="secondary-button" data-linux-cancel>取消</button>';
    bindLinuxDesktopCancel(session.id);
    icons();
    openLinuxFullDesktop(session, password, true).catch(showError);
  });
  requestAnimationFrame(() => $('[name="sudoPassword"]')?.focus());
  icons();
}

function updateLinuxDesktopProgress(payload) {
  const progress = state.linuxDesktopProgress;
  if (!progress || progress.sessionId !== payload.sessionId || !$('#linux-install-stage')) return;
  if (payload.output) {
    const cleaned = String(payload.output).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\r/g, '\n');
    progress.output = `${progress.output}${cleaned}`.slice(-32768);
    $('#linux-install-output').textContent = progress.output.trim() || '正在等待安装输出...';
    $('#linux-install-output').scrollTop = $('#linux-install-output').scrollHeight;
  }
  const labels = {
    routing: '正在选择最快路径', route: '连接路径已确定', checking: '正在检查远程环境', detected: '图形环境已确定', retrying: '本机代理中断，正在直连重试', prompt: '等待安装确认', 'sudo-required': '需要服务器 sudo 密码', busy: '任务正在进行', installing: '正在安装桌面组件', output: '正在安装桌面组件',
    installed: '安装成功', connecting: '正在建立安全连接', ready: '远程桌面已就绪', cancelled: '安装已取消', failed: '安装或连接失败'
  };
  $('#linux-install-stage').textContent = labels[payload.phase] || payload.message || '处理中';
  $('#linux-install-detail').textContent = payload.message || '';
  if (payload.phase === 'installed') $('#linux-install-output').textContent = progress.output.trim() || 'Linux 桌面组件已就绪。';
  if (['failed', 'cancelled', 'ready'].includes(payload.phase)) finishLinuxDesktopProgress(payload.phase, payload.message, payload.phase === 'failed' ? payload.output : '');
}

function finishLinuxDesktopProgress(phase, message, detail = '') {
  const stage = $('#linux-install-stage');
  if (!stage) return;
  stage.textContent = message;
  $('#linux-install-detail').textContent = detail || (phase === 'ready' ? '可以开始控制远程 Linux 桌面' : '');
  const icon = phase === 'ready' ? 'circle-check' : phase === 'failed' ? 'circle-x' : 'circle-minus';
  $('.linux-install-icon').innerHTML = `<i data-lucide="${icon}"></i>`;
  $('.linux-install-body').dataset.phase = phase;
  $('.linux-install-track').classList.add('complete');
  if (state.linuxDesktopProgress) {
    state.linuxDesktopProgress.inFlight = false;
    state.linuxDesktopProgress.phase = phase;
  }
  if (phase === 'failed' && detail) {
    const output = $('#linux-install-output');
    const prior = state.linuxDesktopProgress?.output?.trim();
    output.textContent = [prior, detail].filter(Boolean).join('\n');
    output.scrollTop = output.scrollHeight;
  }
  if (['failed', 'cancelled'].includes(phase)) {
    $('#modal').classList.remove('modal-locked');
    $('#linux-install-footer').innerHTML = '<button class="secondary-button" data-modal-close>关闭</button>';
    $('#linux-install-footer [data-modal-close]').addEventListener('click', closeModal);
  }
  icons();
}

function closeLinuxDesktopProgress(sessionId) {
  if (state.linuxDesktopProgress?.sessionId !== sessionId || !$('#linux-install-stage')) return;
  state.linuxDesktopProgress = null;
  $('#modal').classList.remove('modal-locked');
  closeModal();
}

async function openX11FromStoredSession(session, tool = '', placement) {
  placement = placement || { groupId: state.activeGroupId };
  if (!await ensureXQuartz({ waitForDisplay: true, notifyRestartRequired: true, requireDisplay: true })) return;
  const x11Session = { ...session, x11: true };
  const tab = await createTerminalTab({
    name: tool === 'virt-manager' ? `${session.name || session.host} virt-manager` : `${session.name || session.host} X11`,
    session: x11Session,
    opener: (id, cols, rows) => api.terminal.openX11FromSession({ id, sessionId: session.id, cols, rows, ...(tool ? { tool } : {}) }),
    reopen: nextPlacement => openX11FromStoredSession(session, tool, nextPlacement),
    placement
  });
  markRecent(session.id);
  return tab;
}

async function markRecent(id) {
  if (!id) return;
  state.data.recent = [{ id, openedAt: Date.now() }, ...state.data.recent.filter(item => item.id !== id)].slice(0, 20);
  await api.saveData({ recent: state.data.recent });
  renderRecent();
}

function updateSftpFollowButton() {
  const button = $('#sftp-follow');
  button.classList.toggle('active', state.sftp.follow);
  button.setAttribute('aria-pressed', String(state.sftp.follow));
  $('#sftp-mode').textContent = state.sftp.follow ? '跟随终端' : '锁定服务器';
  button.title = state.sftp.follow ? '当前：跟随终端（点击锁定此服务器）' : '当前：已锁定（点击恢复跟随终端）';
  button.innerHTML = `<i data-lucide="${state.sftp.follow ? 'link' : 'lock-keyhole'}"></i>`;
  icons();
}

function setSftpControlsDisabled(disabled) {
  $$('#sftp-panel .path-bar button, #sftp-panel .path-bar input, #sftp-panel .file-toolbar button').forEach(control => { control.disabled = disabled; });
}

function updateSftpVisibilityButtons() {
  $('[data-header-action="files"]')?.classList.toggle('selected', state.sftp.visible);
}

function clearSftpFollowTarget() {
  if (state.sftp.transferCount > 0) {
    if (!state.sftp.pendingTarget?.explicit) state.sftp.pendingTarget = { clear: true, explicit: false };
    return;
  }
  const connectionId = state.sftp.connectionId;
  state.sftp.generation += 1;
  if (connectionId) api.sftp.disconnect(connectionId);
  state.sftp.connectionId = null;
  state.sftp.sessionId = null;
  state.sftp.tabId = null;
  state.sftp.epoch = null;
  state.sftp.selected = null;
  $('#sftp-host').textContent = '当前终端不支持文件管理';
  $('#sftp-path').value = '/';
  $('#sftp-selection').textContent = '';
  $('#sftp-count').textContent = '';
  hideSftpPathCompletions();
  $('#sftp-files').innerHTML = '<div class="empty-state">切换到 SSH/SFTP 终端，或从左侧选择服务器</div>';
  setSftpControlsDisabled(true);
}

async function openSftpForActive() {
  const tab = state.tabs.get(state.activeTab);
  if (!tab?.session || !['ssh', 'sftp'].includes(tab.session.type)) return toast('当前标签不是 SSH/SFTP 会话', 'error');
  return openSftpForSession(tab.session, { follow: true, tabId: tab.id });
}

async function openSftpForSession(session, options = {}) {
  if (!session || !['ssh', 'sftp'].includes(session.type)) throw new Error('该会话不支持 SFTP 文件管理');
  setView('workspace');
  const follow = options.follow ?? state.sftp.follow;
  const explicit = follow === false;
  const sessionId = session.id || `tab:${options.tabId || state.activeTab || uid('temporary')}`;
  const connectionId = `sftp:${sessionId}`;
  if (state.sftp.transferCount > 0 && state.sftp.connectionId !== connectionId) {
    if (explicit || !state.sftp.pendingTarget?.explicit) state.sftp.pendingTarget = { session, options: { ...options, follow }, explicit };
    if (explicit) {
      state.sftp.follow = false;
      updateSftpFollowButton();
      renderSessions();
    }
    toast('文件传输完成后将自动切换服务器');
    return;
  }
  state.sftp.follow = follow;
  state.sftp.visible = true;
  $('#sftp-panel').classList.remove('hidden');
  $('#sftp-resizer').classList.remove('hidden');
  updateSftpVisibilityButtons();
  updateSftpFollowButton();
  if (state.sftp.connectionId === connectionId && state.sftp.epoch) {
    state.sftp.tabId = options.tabId || state.sftp.tabId;
    requestAnimationFrame(fitVisibleTerminals);
    return;
  }

  const generation = ++state.sftp.generation;
  const previousConnectionId = state.sftp.connectionId;
  if (state.sftp.sessionId) state.sftp.pathsBySession.set(state.sftp.sessionId, state.sftp.path);
  if (previousConnectionId && previousConnectionId !== connectionId) await api.sftp.disconnect(previousConnectionId);
  if (generation !== state.sftp.generation) return;
  state.sftp.tabId = options.tabId || null;
  state.sftp.sessionId = sessionId;
  state.sftp.connectionId = connectionId;
  state.sftp.path = state.sftp.pathsBySession.get(sessionId) || session.remotePath || '/';
  state.sftp.selected = null;
  state.sftp.epoch = null;
  setSftpControlsDisabled(true);
  $('#sftp-host').textContent = `正在连接 ${session.username ? `${session.username}@` : ''}${session.host}...`;
  $('#sftp-path').value = state.sftp.path;
  $('#sftp-count').textContent = '';
  hideSftpPathCompletions();
  $('#sftp-files').innerHTML = '<div class="empty-state">正在建立 SFTP 连接...</div>';
  requestAnimationFrame(fitVisibleTerminals);
  try {
    const hostKeyConfirmations = Math.min(9, String(session.jumpHost || '').split(',').filter(Boolean).length + 1);
    for (let attempt = 0; attempt <= hostKeyConfirmations; attempt += 1) {
      try {
        const connected = await api.sftp.connect({ id: connectionId, session });
        if (generation !== state.sftp.generation) return api.sftp.disconnect(connectionId);
        state.sftp.epoch = connected.epoch;
        break;
      } catch (error) {
        if (generation !== state.sftp.generation) return;
        const pending = await api.sftp.pendingHostKey(connectionId);
        if (generation !== state.sftp.generation) return;
        if (!pending || attempt === hostKeyConfirmations) throw error;
        const warning = pending.changed
          ? `警告：${pending.authority} 的 SSH 主机密钥已改变。\n\n原指纹：${pending.expected}\n新指纹：${pending.fingerprint}\n\n仅在管理员确认服务器密钥确实已更换后继续。`
          : `首次连接 ${pending.authority}。\n\nSSH 主机密钥指纹：${pending.fingerprint}\n\n确认信任此主机？`;
        if (!confirm(warning)) {
          await api.sftp.disconnect(connectionId);
          throw new Error('SSH host key was not trusted');
        }
        if (generation !== state.sftp.generation) return;
        await api.sftp.trustHost(connectionId);
      }
    }
    if (generation !== state.sftp.generation) return;
    $('#sftp-host').textContent = `${session.username ? `${session.username}@` : ''}${session.host}`;
    setSftpControlsDisabled(false);
    await loadSftp(state.sftp.path, generation);
  } catch (error) {
    if (generation !== state.sftp.generation) return;
    const message = showConnectionError(error, session, { key: connectionId });
    $('#sftp-host').textContent = '连接失败';
    setSftpControlsDisabled(true);
    $('#sftp-count').textContent = '';
    $('#sftp-files').innerHTML = `<div class="empty-state">${esc(message)}</div>`;
  }
}

function hideSftp() {
  if (state.sftp.transferCount > 0) return toast('文件传输进行中，完成后才能关闭文件面板', 'error');
  const connectionId = state.sftp.connectionId;
  state.sftp.generation += 1;
  if (connectionId) api.sftp.disconnect(connectionId);
  state.sftp.visible = false;
  state.sftp.epoch = null;
  state.sftp.connectionId = null;
  state.sftp.sessionId = null;
  state.sftp.tabId = null;
  state.sftp.pendingTarget = null;
  state.sftp.completionRequest += 1;
  hideSftpPathCompletions();
  $('#sftp-panel').classList.add('hidden');
  $('#sftp-resizer').classList.add('hidden');
  updateSftpVisibilityButtons();
  requestAnimationFrame(fitVisibleTerminals);
}

async function loadSftp(remotePath, expectedGeneration = state.sftp.generation) {
  if (!state.sftp.connectionId || !state.sftp.epoch) throw new Error('SFTP 尚未连接');
  const id = state.sftp.connectionId;
  const epoch = state.sftp.epoch;
  const list = await api.sftp.list({ id, path: remotePath, epoch });
  if (expectedGeneration !== state.sftp.generation || id !== state.sftp.connectionId || epoch !== state.sftp.epoch) return;
  state.sftp.path = remotePath;
  state.sftp.pathsBySession.set(state.sftp.sessionId, remotePath);
  state.sftp.selected = null;
  $('#sftp-selection').textContent = '';
  $('#sftp-path').value = remotePath;
  const visible = state.data.settings.showHiddenFiles ? list : list.filter(item => !item.name.startsWith('.'));
  const sorted = visible.sort((a, b) => Number(b.directory) - Number(a.directory) || sessionNameCollator.compare(a.name, b.name));
  $('#sftp-count').textContent = `(${sorted.length})`;
  hideSftpPathCompletions();
  $('#sftp-files').innerHTML = sorted.map(item => `<div class="file-row" draggable="true" title="拖到 Finder 下载" data-file-path="${esc(item.path)}" data-file-name="${esc(item.name)}" data-directory="${item.directory}" data-mode="${item.mode}"><span class="file-name"><i data-lucide="${item.directory ? 'folder' : 'file'}"></i><span>${esc(item.name)}</span></span><small>${item.directory ? '—' : formatSize(item.size)}</small><small>${new Date(item.modified).toLocaleString([], { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}</small></div>`).join('') || '<div class="empty-state">空目录</div>';
  $$('.file-row').forEach(row => {
    row.addEventListener('click', () => { $$('.file-row').forEach(item => item.classList.remove('selected')); row.classList.add('selected'); state.sftp.selected = { path: row.dataset.filePath, name: row.dataset.fileName, directory: row.dataset.directory === 'true', mode: Number(row.dataset.mode) }; $('#sftp-selection').textContent = row.dataset.fileName; });
    row.addEventListener('dblclick', openSelectedSftp);
    row.addEventListener('contextmenu', event => {
      event.preventDefault();
      row.click();
      api.sftp.showContextMenu({
        path: row.dataset.filePath,
        directory: row.dataset.directory === 'true',
        connectionId: state.sftp.connectionId,
        epoch: state.sftp.epoch
      });
    });
    row.addEventListener('dragstart', event => {
      event.preventDefault();
      row.click();
      const source = { selected: { ...state.sftp.selected }, connectionId: state.sftp.connectionId, epoch: state.sftp.epoch };
      row.classList.add('dragging');
      withSftpTransfer('download', () => api.sftp.dragDownload({
        id: source.connectionId,
        remotePath: source.selected.path,
        defaultName: source.selected.name,
        directory: source.selected.directory,
        epoch: source.epoch
      })).catch(showError).finally(() => row.classList.remove('dragging'));
    });
  });
  icons();
}

async function withSftpTransfer(direction, operation) {
  if (state.sftp.transferCount > 0) throw new Error('已有文件传输正在进行，请等待完成');
  state.sftp.transferCount = 1;
  if (state.sftp.progressHideTimer) clearTimeout(state.sftp.progressHideTimer);
  state.sftp.progressHideTimer = null;
  setSftpControlsDisabled(true);
  const progress = $('#sftp-progress');
  progress.classList.remove('hidden', 'error');
  progress.setAttribute('aria-valuenow', '0');
  $('#sftp-progress > div').style.width = '0%';
  $('#sftp-progress > span').textContent = `正在准备${direction === 'upload' ? '上传' : '下载'}...`;
  let succeeded = false;
  try {
    const result = await operation();
    succeeded = true;
    progress.setAttribute('aria-valuenow', '100');
    $('#sftp-progress > div').style.width = '100%';
    $('#sftp-progress > span').textContent = `${direction === 'upload' ? '上传' : '下载'}完成`;
    return result;
  } catch (error) {
    progress.classList.add('error');
    $('#sftp-progress > span').textContent = `${direction === 'upload' ? '上传' : '下载'}失败：${error.message}`;
    throw error;
  } finally {
    state.sftp.transferCount = 0;
    if (state.sftp.connectionId && state.sftp.epoch) setSftpControlsDisabled(false);
    if (state.sftp.transferCount === 0) {
      state.sftp.progressHideTimer = setTimeout(() => {
        if (state.sftp.transferCount === 0) $('#sftp-progress').classList.add('hidden');
        state.sftp.progressHideTimer = null;
      }, succeeded ? 1400 : 2600);
      const pending = state.sftp.pendingTarget;
      state.sftp.pendingTarget = null;
      if (pending?.clear) setTimeout(clearSftpFollowTarget, 0);
      else if (pending) setTimeout(() => openSftpForSession(pending.session, pending.options).catch(showError), 0);
    }
  }
}

async function downloadSelectedSftp() {
  const selected = state.sftp.selected;
  if (!selected) return toast('请先选择远程文件或目录', 'error');
  const connection = { id: state.sftp.connectionId, epoch: state.sftp.epoch };
  try {
    const result = await withSftpTransfer('download', () => selected.directory
      ? api.sftp.downloadDirectory({ id: connection.id, remotePath: selected.path, defaultName: selected.name, epoch: connection.epoch })
      : api.sftp.download({ id: connection.id, remotePath: selected.path, defaultName: selected.name, epoch: connection.epoch }));
    if (result) toast(`已下载到 ${result}`);
  } catch (error) { showError(error); }
}

async function openSelectedSftp() {
  const selected = state.sftp.selected;
  if (!selected) return toast('请先选择远程文件或目录', 'error');
  if (state.sftp.transferCount > 0) return toast('文件传输进行中，完成后才能打开远程项目', 'error');
  return selected.directory ? loadSftp(selected.path).catch(showError) : openRemoteEditor(selected.path);
}

async function renameSelectedSftp() {
  const selected = state.sftp.selected;
  if (!selected) return toast('请先选择项目', 'error');
  const connection = { id: state.sftp.connectionId, epoch: state.sftp.epoch, path: state.sftp.path };
  const name = await askText('重命名远程项目', selected.name, { label: '新名称', validate: value => Boolean(value) && !value.includes('/'), validationMessage: '名称不能包含 /' });
  if (!name || name === selected.name) return;
  try {
    await api.sftp.rename({ id: connection.id, oldPath: selected.path, newPath: remoteJoin(remoteParent(selected.path), name), epoch: connection.epoch });
    if (connection.id === state.sftp.connectionId && connection.epoch === state.sftp.epoch) await loadSftp(connection.path);
  } catch (error) { showError(error); }
}

async function chmodSelectedSftp() {
  const selected = state.sftp.selected;
  if (!selected) return toast('请先选择项目', 'error');
  const connection = { id: state.sftp.connectionId, epoch: state.sftp.epoch, path: state.sftp.path };
  const current = (selected.mode & 0o7777).toString(8).padStart(3, '0');
  const mode = await askText('修改 Unix 权限', current, { label: '八进制权限', pattern: '[0-7]{3,4}', validate: value => /^[0-7]{3,4}$/.test(value), validationMessage: '请输入 3 或 4 位八进制权限' });
  if (!mode) return;
  try {
    await api.sftp.chmod({ id: connection.id, path: selected.path, mode, epoch: connection.epoch });
    toast('权限已更新');
    if (connection.id === state.sftp.connectionId && connection.epoch === state.sftp.epoch) await loadSftp(connection.path);
  } catch (error) { showError(error); }
}

async function deleteSelectedSftp() {
  const selected = state.sftp.selected;
  if (!selected) return toast('请先选择项目', 'error');
  const connection = { id: state.sftp.connectionId, epoch: state.sftp.epoch, path: state.sftp.path };
  if (!confirm(`永久删除远程${selected.directory ? '目录及其全部内容' : '文件'}：\n${selected.path}`)) return;
  try {
    await api.sftp.delete({ id: connection.id, path: selected.path, directory: selected.directory, epoch: connection.epoch });
    if (connection.id === state.sftp.connectionId && connection.epoch === state.sftp.epoch) await loadSftp(connection.path);
    toast('远程项目已删除');
  } catch (error) { showError(error); }
}

async function openRemoteEditor(remotePath) {
  if (state.sftp.transferCount > 0) return toast('文件传输进行中，完成后才能编辑远程文件', 'error');
  try {
    const epoch = state.sftp.epoch;
    const connectionId = state.sftp.connectionId;
    const content = await api.sftp.read({ id: connectionId, path: remotePath, epoch });
    openModal(`<div class="modal-header"><h2>${esc(remotePath)}</h2><button class="icon-button" data-modal-close><i data-lucide="x"></i></button></div><div class="modal-body"><textarea id="remote-editor" rows="22" spellcheck="false">${esc(content)}</textarea></div><div class="modal-footer"><button class="secondary-button" data-modal-close>取消</button><button class="primary-button" id="save-remote-file"><i data-lucide="save"></i>保存</button></div>`);
    $('#save-remote-file').addEventListener('click', async () => { await api.sftp.write({ id: connectionId, path: remotePath, content: $('#remote-editor').value, epoch }); closeModal(); toast('远程文件已保存'); });
  } catch (error) { showError(error); }
}

function openModal(html) {
  $('#modal').innerHTML = html;
  $('#modal-backdrop').classList.remove('hidden');
  $$('[data-modal-close]').forEach(button => button.addEventListener('click', closeModal));
  icons();
}

function closeModal() {
  $('#modal').dispatchEvent(new CustomEvent('modal:close'));
  $('#modal-backdrop').classList.add('hidden');
  $('#modal').innerHTML = '';
  $('#modal').classList.remove('about-modal');
}

function askText(title, value = '', options = {}) {
  return new Promise(resolve => {
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      resolve(result);
      closeModal();
    };
    openModal(`<form id="text-prompt-form"><div class="modal-header"><h2>${esc(title)}</h2><button type="button" class="icon-button" data-modal-close><i data-lucide="x"></i></button></div><div class="modal-body"><label>${esc(options.label || '值')}<input id="text-prompt-input" value="${esc(value)}" placeholder="${esc(options.placeholder || '')}" ${options.pattern ? `pattern="${esc(options.pattern)}"` : ''} required autofocus></label></div><div class="modal-footer"><button type="button" class="secondary-button" data-modal-close>取消</button><button type="submit" class="primary-button">确定</button></div></form>`);
    $('#modal').addEventListener('modal:close', () => { if (!settled) { settled = true; resolve(null); } }, { once: true });
    $('#text-prompt-form').addEventListener('submit', event => {
      event.preventDefault();
      const next = $('#text-prompt-input').value.trim();
      if (options.validate && !options.validate(next)) return toast(options.validationMessage || '输入无效', 'error');
      finish(next);
    });
    requestAnimationFrame(() => { $('#text-prompt-input').focus(); $('#text-prompt-input').select(); });
  });
}

async function createFolder() {
  const name = await askText('新建分组', '', { label: '分组名称', placeholder: '例如：生产环境' });
  if (!name) return;
  const folder = await api.folder.save({ name });
  state.data.folders = [...state.data.folders, folder];
  state.collapsedFolders.delete(folder.id);
  setSidebarFilter('sessions');
  toast(`已创建分组“${folder.name}”`);
}

async function renameFolder(id) {
  const current = state.data.folders.find(folder => folder.id === id);
  if (!current) return;
  const name = await askText('重命名分组', current.name, { label: '分组名称' });
  if (!name || name === current.name) return;
  const folder = await api.folder.save({ id, name });
  state.data.folders = [...state.data.folders.filter(item => item.id !== id), folder];
  renderSessions();
  toast('分组已重命名');
}

async function deleteFolder(id) {
  const folder = state.data.folders.find(item => item.id === id);
  if (!folder || !confirm(`删除分组“${folder.name}”？\n\n其中的服务器会移到“未分组”，不会被删除。`)) return;
  state.data = await api.folder.delete(id);
  state.collapsedFolders.delete(id);
  setSidebarFilter('sessions');
  toast('分组已删除，服务器已移到未分组');
}

async function moveSessionToFolder(id, folderId) {
  const moved = await api.moveSession({ sessionId: id, folderId });
  state.data.sessions = [...state.data.sessions.filter(item => item.id !== id), moved];
  if (folderId) state.collapsedFolders.delete(folderId);
  setSidebarFilter('sessions');
  const folder = state.data.folders.find(item => item.id === folderId);
  toast(`已移到“${folder?.name || '未分组'}”`);
}

function openSessionModal(existing = null, initialType = 'ssh', options = {}) {
  const session = existing || { id: '', type: initialType, name: '', host: '', port: protocolMeta[initialType]?.port || '', username: '', keepAlive: 30, baudRate: 115200 };
  const protocols = ['ssh', 'telnet', 'rsh', 'xdmcp', 'rdp', 'vnc', 'ftp', 'sftp', 'serial', 'file', 'local', 'browser', 'mosh', 'aws-s3', 'wsl'];
  const folders = [...state.data.folders].sort(compareNamedRecords);
  openModal(`<form id="session-form">
    <div class="modal-header"><h2>${existing ? '编辑会话' : '新建会话'}</h2><button type="button" class="icon-button" data-modal-close><i data-lucide="x"></i></button></div>
    <div class="modal-body">
      <div class="protocol-grid">${protocols.map(type => `<button type="button" class="protocol-option ${session.type === type ? 'active' : ''}" data-protocol="${type}"><i data-lucide="${protocolMeta[type].icon}"></i>${protocolMeta[type].label}</button>`).join('')}</div>
      <input type="hidden" name="type" value="${esc(session.type)}">
      <div class="form-grid">
        <label class="span-2">会话名称<input name="name" value="${esc(session.name)}" required></label>
        <label class="span-2">所属分组<select name="folderId"><option value="">未分组</option>${folders.map(folder => `<option value="${esc(folder.id)}" ${session.folderId === folder.id ? 'selected' : ''}>${esc(folder.name)}</option>`).join('')}</select></label>
        <label class="remote-field">远程主机<input name="host" value="${esc(session.host)}" required></label>
        <label class="remote-field">端口<input name="port" type="number" value="${esc(session.port)}" min="1" max="65535"></label>
        <label class="auth-field">用户名<input name="username" value="${esc(session.username)}" autocomplete="username"></label>
        <label class="auth-field">连接密码<input name="password" type="password" placeholder="${existing ? '留空保持不变' : '安全存入 macOS 钥匙串'}" autocomplete="new-password"></label>
        <label class="ssh-field desktop-field">私钥文件<div class="input-action"><input name="identityFile" value="${esc(session.identityFile)}"><button type="button" class="icon-button choose-identity"><i data-lucide="folder-open"></i></button></div></label>
        <label class="ssh-field desktop-field">SSH 跳板机<input name="jumpHost" value="${esc(session.jumpHost)}" placeholder="user@gateway:22"></label>
        <label class="ssh-field">代理类型<select name="proxyType"><option value="none">无</option><option value="http" ${session.proxyType==='http'?'selected':''}>HTTP CONNECT</option><option value="socks4" ${session.proxyType==='socks4'?'selected':''}>SOCKS4</option><option value="socks5" ${session.proxyType==='socks5'?'selected':''}>SOCKS5</option></select></label>
        <label class="ssh-field">代理服务器<div class="proxy-inputs"><input name="proxyHost" value="${esc(session.proxyHost)}" placeholder="proxy.example.com"><input name="proxyPort" type="number" value="${esc(session.proxyPort || 8080)}"></div></label>
        <label class="serial-field hidden">串口设备<div class="input-action"><input name="serialPath" value="${esc(session.serialPath)}"><button type="button" class="icon-button choose-serial"><i data-lucide="folder-open"></i></button></div></label>
        <label class="serial-field hidden">波特率<select name="baudRate">${[9600,19200,38400,57600,115200,230400].map(value => `<option ${Number(session.baudRate) === value ? 'selected' : ''}>${value}</option>`).join('')}</select></label>
        <label class="file-field hidden span-2">文件或目录<div class="input-action"><input name="localPath" value="${esc(session.localPath)}"><button type="button" class="icon-button choose-local-path"><i data-lucide="folder-open"></i></button></div></label>
        <label class="browser-field hidden span-2">URL<input name="url" type="url" value="${esc(session.url || '')}" placeholder="https://example.com"></label>
        <label class="aws-field hidden">AWS CLI Profile<input name="awsProfile" value="${esc(session.awsProfile)}"></label>
        <label class="aws-field hidden">S3 Bucket / Prefix<input name="bucket" value="${esc(session.bucket)}"></label>
        <label class="wsl-field hidden">容器名称<input name="distribution" value="${esc(session.distribution)}"></label>
        <label class="wsl-field hidden">容器 Shell<input name="containerCommand" value="${esc(session.command || '/bin/sh')}"></label>
        <label class="local-field hidden span-2">Shell / 命令<input name="localCommand" value="${esc(session.command || state.data.settings.shell)}"></label>
        <label class="ssh-field span-2">连接后命令<input name="remoteCommand" value="${esc(session.command)}"></label>
        <label class="ssh-field span-2">额外 OpenSSH 参数<input name="extraArgs" value="${esc(session.extraArgs)}" placeholder="-o StrictHostKeyChecking=accept-new"></label>
        <label class="ssh-field">KEX 算法<input name="kexAlgorithms" value="${esc(session.kexAlgorithms)}" placeholder="curve25519-sha256,..."></label>
        <label class="ssh-field">加密算法<input name="ciphers" value="${esc(session.ciphers)}" placeholder="chacha20-poly1305@openssh.com,..."></label>
        <label class="ssh-field">主机密钥算法<input name="hostKeyAlgorithms" value="${esc(session.hostKeyAlgorithms)}"></label>
        <label class="ssh-field">首选认证方式<input name="preferredAuthentications" value="${esc(session.preferredAuthentications)}" placeholder="publickey,keyboard-interactive,password"></label>
        <label class="ssh-field">PKCS#11 提供器<div class="input-action"><input name="pkcs11Provider" value="${esc(session.pkcs11Provider)}"><button type="button" class="icon-button choose-pkcs11"><i data-lucide="folder-open"></i></button></div></label>
        <label class="ssh-field">SSH 证书<div class="input-action"><input name="certificateFile" value="${esc(session.certificateFile)}"><button type="button" class="icon-button choose-certificate"><i data-lucide="folder-open"></i></button></div></label>
        <div class="check-row ssh-field">
          <label><input name="x11" type="checkbox" ${session.x11 ? 'checked' : ''}>X11 转发</label>
          <label><input name="compression" type="checkbox" ${session.compression ? 'checked' : ''}>压缩</label>
          <label><input name="agentForwarding" type="checkbox" ${session.agentForwarding ? 'checked' : ''}>SSH Agent</label>
          <label><input name="favorite" type="checkbox" ${session.favorite ? 'checked' : ''}>收藏</label>
        </div>
        <div class="check-row ftp-field hidden"><label><input name="ftpTls" type="checkbox" ${session.ftpTls ? 'checked' : ''}>FTPS / TLS</label></div>
        <div class="check-row vnc-field hidden"><label><input name="viewOnly" type="checkbox" ${session.viewOnly ? 'checked' : ''}>只读模式</label></div>
      </div>
    </div>
    <div class="modal-footer">${existing ? '<button type="button" class="danger-button" id="delete-session">删除</button>' : ''}<button type="button" class="secondary-button" data-modal-close>取消</button><button type="submit" class="primary-button"><i data-lucide="save"></i>${options.connectAfterSave ? '保存并连接' : '保存'}</button></div>
  </form>`);
  const setProtocol = type => {
    $('[name="type"]').value = type;
    $$('.protocol-option').forEach(button => button.classList.toggle('active', button.dataset.protocol === type));
    const remoteTypes = ['ssh', 'sftp', 'telnet', 'rsh', 'mosh', 'rdp', 'vnc', 'ftp', 'xdmcp'];
    const authTypes = ['ssh', 'sftp', 'telnet', 'rsh', 'mosh', 'rdp', 'vnc', 'ftp'];
    const remote = remoteTypes.includes(type);
    $$('.remote-field').forEach(item => { item.classList.toggle('hidden', !remote); item.querySelector('input')?.toggleAttribute('required', remote && item.querySelector('input')?.name === 'host'); });
    $$('.auth-field').forEach(item => item.classList.toggle('hidden', !authTypes.includes(type)));
    const sshType = ['ssh', 'sftp', 'mosh'].includes(type);
    const desktopType = ['rdp', 'vnc'].includes(type);
    $$('.ssh-field').forEach(item => item.classList.toggle('hidden', !sshType && !(desktopType && item.classList.contains('desktop-field'))));
    $$('.serial-field').forEach(item => item.classList.toggle('hidden', type !== 'serial'));
    $$('.file-field').forEach(item => item.classList.toggle('hidden', type !== 'file'));
    $$('.browser-field').forEach(item => {
      item.classList.toggle('hidden', type !== 'browser');
      item.querySelector('input')?.toggleAttribute('required', type === 'browser');
    });
    $$('.aws-field').forEach(item => item.classList.toggle('hidden', type !== 'aws-s3'));
    $$('.wsl-field').forEach(item => item.classList.toggle('hidden', type !== 'wsl'));
    $$('.ftp-field').forEach(item => item.classList.toggle('hidden', type !== 'ftp'));
    $$('.vnc-field').forEach(item => item.classList.toggle('hidden', type !== 'vnc'));
    $$('.local-field').forEach(item => item.classList.toggle('hidden', type !== 'local'));
    const port = $('[name="port"]');
    if (protocolMeta[type].port && (!port.value || port.value === String(protocolMeta[session.type]?.port || ''))) port.value = protocolMeta[type].port;
  };
  $$('.protocol-option').forEach(button => button.addEventListener('click', () => setProtocol(button.dataset.protocol)));
  $('.choose-identity')?.addEventListener('click', async () => { $('[name="identityFile"]').value = await api.dialog.chooseFile({}); });
  $('.choose-pkcs11')?.addEventListener('click', async () => { $('[name="pkcs11Provider"]').value = await api.dialog.chooseFile({}); });
  $('.choose-certificate')?.addEventListener('click', async () => { $('[name="certificateFile"]').value = await api.dialog.chooseFile({}); });
  $('.choose-serial')?.addEventListener('click', async () => { $('[name="serialPath"]').value = await api.dialog.chooseFile({}); });
  $('.choose-local-path')?.addEventListener('click', async () => { $('[name="localPath"]').value = await api.dialog.chooseFile({ directory: true }); });
  $('#session-form').addEventListener('submit', async event => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const type = form.get('type');
    const command = type === 'local' ? form.get('localCommand') : type === 'wsl' ? form.get('containerCommand') : form.get('remoteCommand');
    const next = { ...session, type, name: form.get('name'), folderId: form.get('folderId') || undefined, host: form.get('host'), port: Number(form.get('port')) || '', username: form.get('username'), identityFile: form.get('identityFile'), jumpHost: form.get('jumpHost'), proxyType: form.get('proxyType'), proxyHost: form.get('proxyHost'), proxyPort: Number(form.get('proxyPort')) || '', kexAlgorithms: form.get('kexAlgorithms'), ciphers: form.get('ciphers'), hostKeyAlgorithms: form.get('hostKeyAlgorithms'), preferredAuthentications: form.get('preferredAuthentications'), pkcs11Provider: form.get('pkcs11Provider'), certificateFile: form.get('certificateFile'), serialPath: form.get('serialPath'), baudRate: Number(form.get('baudRate')) || 115200, localPath: form.get('localPath'), url: form.get('url'), awsProfile: form.get('awsProfile'), bucket: form.get('bucket'), distribution: form.get('distribution'), command, extraArgs: form.get('extraArgs'), x11: form.get('x11') === 'on', compression: form.get('compression') === 'on', agentForwarding: form.get('agentForwarding') === 'on', favorite: form.get('favorite') === 'on', ftpTls: form.get('ftpTls') === 'on', viewOnly: form.get('viewOnly') === 'on', requiresReview: false };
    try {
      const saved = await api.saveSession({ session: next, password: form.get('password') || undefined });
      state.data.sessions = [...state.data.sessions.filter(item => item.id !== saved.id), saved];
      closeModal(); setSidebarFilter(options.sidebarAfterSave || 'sessions'); toast('会话已保存');
      if (options.connectAfterSave) await connectSession(saved);
      if (options.afterSave) await options.afterSave(saved);
    } catch (error) { showError(error); }
  });
  $('#delete-session')?.addEventListener('click', async () => { try { await api.deleteSession(session.id); state.data.sessions = state.data.sessions.filter(item => item.id !== session.id); closeModal(); renderSessions(); toast('会话已删除'); } catch (error) { showError(error); } });
  setProtocol(session.type);
}

function openQuickConnect() {
  openModal(`<form id="quick-form"><div class="modal-header"><h2>快速连接</h2><button type="button" class="icon-button" data-modal-close><i data-lucide="x"></i></button></div><div class="modal-body"><div class="form-grid"><label>协议<select name="type">${['ssh','sftp','telnet','rdp','vnc','ftp'].map(type => `<option value="${type}">${protocolMeta[type].label}</option>`).join('')}</select></label><label>主机<input name="host" autofocus required placeholder="server.example.com"></label><label>端口<input name="port" type="number" value="22"></label><label>用户名<input name="username"></label></div></div><div class="modal-footer"><button type="button" class="secondary-button" data-modal-close>取消</button><button class="primary-button" type="submit"><i data-lucide="plug-zap"></i>连接</button></div></form>`);
  $('[name="type"]').addEventListener('change', event => $('[name="port"]').value = protocolMeta[event.target.value].port);
  $('#quick-form').addEventListener('submit', async event => { event.preventDefault(); const form = new FormData(event.currentTarget); closeModal(); await connectSession({ type: form.get('type'), name: form.get('host'), host: form.get('host'), port: Number(form.get('port')), username: form.get('username') }); });
}

function renderTunnels() {
  $('#running-tunnels').textContent = state.runningTunnels.size;
  $('#total-tunnels').textContent = state.data.tunnels.length;
  $('#tunnel-list').innerHTML = state.data.tunnels.length ? state.data.tunnels.map(tunnel => {
    const session = state.data.sessions.find(item => item.id === tunnel.sessionId);
    let route;
    if (tunnel.type === 'dynamic') route = `${tunnel.bindAddress || '127.0.0.1'}:${tunnel.localPort} SOCKS5`;
    else if (tunnel.type === 'remote') route = `${tunnel.bindAddress || '127.0.0.1'}:${tunnel.remotePort} → ${tunnel.localHost}:${tunnel.localPort}`;
    else route = `${tunnel.bindAddress || '127.0.0.1'}:${tunnel.localPort} → ${tunnel.remoteHost}:${tunnel.remotePort}`;
    return `<div class="table-row"><span class="state-dot ${state.runningTunnels.has(tunnel.id) ? 'running' : ''}"></span><span><strong>${esc(tunnel.name)}</strong><br><small>${esc(tunnel.type.toUpperCase())}</small></span><span>${esc(route)}</span><small>${esc(session?.name || '会话缺失')}</small><span class="row-actions"><button class="icon-button" data-tunnel-toggle="${tunnel.id}" title="${state.runningTunnels.has(tunnel.id) ? '停止' : '启动'}"><i data-lucide="${state.runningTunnels.has(tunnel.id) ? 'square' : 'play'}"></i></button><button class="icon-button" data-tunnel-edit="${tunnel.id}" title="编辑"><i data-lucide="pencil"></i></button></span></div>`;
  }).join('') : '<div class="empty-state">尚未配置 SSH 隧道</div>';
  $$('[data-tunnel-toggle]').forEach(button => button.addEventListener('click', async () => {
    const tunnel = state.data.tunnels.find(item => item.id === button.dataset.tunnelToggle);
    if (state.runningTunnels.has(tunnel.id)) await api.tunnel.stop(tunnel.id);
    else {
      if (tunnel.requiresReview) {
        openTunnelModal(tunnel);
        return toast('导入的隧道需要检查并保存后才能启动', 'error');
      }
      const session = state.data.sessions.find(item => item.id === tunnel.sessionId);
      if (!session) return toast('隧道关联的 SSH 会话不存在', 'error');
      if (session.requiresReview) {
        openSessionModal(session);
        return toast('隧道关联的会话需要检查并保存后才能启动', 'error');
      }
      await api.tunnel.start({ tunnel, session });
    }
  }));
  $$('[data-tunnel-edit]').forEach(button => button.addEventListener('click', () => openTunnelModal(state.data.tunnels.find(item => item.id === button.dataset.tunnelEdit))));
  icons();
}

function openTunnelModal(existing = null) {
  const tunnel = existing || { id: uid('tunnel'), type: 'local', bindAddress: '127.0.0.1', localPort: 8080, remoteHost: '127.0.0.1', remotePort: 80 };
  const sshSessions = state.data.sessions.filter(item => ['ssh', 'sftp'].includes(item.type));
  const targetHost = tunnel.type === 'remote' ? tunnel.localHost : tunnel.remoteHost;
  openModal(`<form id="tunnel-form"><div class="modal-header"><h2>${existing ? '编辑隧道' : '新建隧道'}</h2><button type="button" class="icon-button" data-modal-close><i data-lucide="x"></i></button></div><div class="modal-body"><div class="form-grid"><label class="span-2">名称<input name="name" value="${esc(tunnel.name || '')}" required></label><label>类型<select name="type"><option value="local" ${tunnel.type==='local'?'selected':''}>本地转发</option><option value="remote" ${tunnel.type==='remote'?'selected':''}>远程转发</option><option value="dynamic" ${tunnel.type==='dynamic'?'selected':''}>动态 SOCKS5</option></select></label><label>SSH 会话<select name="sessionId" required><option value="">选择会话</option>${sshSessions.map(session => `<option value="${session.id}" ${session.id===tunnel.sessionId?'selected':''}>${esc(session.name)}</option>`).join('')}</select></label><label>绑定地址<input name="bindAddress" value="${esc(tunnel.bindAddress)}"></label><label>本地端口<input name="localPort" type="number" value="${tunnel.localPort}" required></label><label id="tunnel-target-host"><span>远程主机</span><input name="targetHost" value="${esc(targetHost || '127.0.0.1')}"></label><label id="tunnel-remote-port">远程端口<input name="remotePort" type="number" value="${tunnel.remotePort || ''}"></label></div></div><div class="modal-footer">${existing?'<button type="button" class="danger-button" id="delete-tunnel">删除</button>':''}<button type="button" class="secondary-button" data-modal-close>取消</button><button class="primary-button" type="submit">保存</button></div></form>`);
  const syncTunnelFields = () => {
    const type = $('[name="type"]').value;
    $('#tunnel-target-host').hidden = type === 'dynamic';
    $('#tunnel-remote-port').hidden = type === 'dynamic';
    $('#tunnel-target-host span').textContent = type === 'remote' ? '本地主机' : '远程主机';
  };
  $('[name="type"]').addEventListener('change', syncTunnelFields);
  syncTunnelFields();
  $('#tunnel-form').addEventListener('submit', async event => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const type = form.get('type');
    const next = {
      ...tunnel,
      name: form.get('name'), type, sessionId: form.get('sessionId'),
      bindAddress: form.get('bindAddress'), localPort: Number(form.get('localPort')),
      remotePort: Number(form.get('remotePort')), requiresReview: false
    };
    if (type === 'remote') next.localHost = form.get('targetHost');
    if (type === 'local') next.remoteHost = form.get('targetHost');
    const saved = await api.tunnel.save(next);
    state.data.tunnels = [...state.data.tunnels.filter(item => item.id !== saved.id), saved];
    closeModal();
    renderTunnels();
  });
  $('#delete-tunnel')?.addEventListener('click', async () => { await api.tunnel.delete(tunnel.id); state.data.tunnels = state.data.tunnels.filter(item => item.id !== tunnel.id); closeModal(); renderTunnels(); });
}

function renderMultiTargets() {
  const sshSessions = state.data.sessions.filter(item => item.type === 'ssh' && !item.requiresReview);
  $('#multi-sessions').innerHTML = sshSessions.map(session => `<label class="check-item"><input type="checkbox" value="${session.id}"><i data-lucide="server"></i><span>${esc(session.name)}</span></label>`).join('') || '<div class="empty-state">没有 SSH 会话</div>';
  icons();
}

async function runMulti() {
  const targets = $$('#multi-sessions input:checked').map(input => state.data.sessions.find(session => session.id === input.value));
  const command = $('#multi-command').value.trim();
  if (!targets.length || !command) return toast('请选择目标会话并输入命令', 'error');
  if ($('#multi-confirm').checked && !confirm(`在 ${targets.length} 个会话执行：\n${command}`)) return;
  const concurrency = Number($('#multi-concurrency').value);
  $('#run-multi').disabled = true;
  $('#multi-results').textContent = `准备执行 0/${targets.length}`;
  try {
    const results = await api.multi.execute({ sessions: targets, command, concurrency, timeout: 30000 });
    $('#multi-results').textContent = results.map(result => {
      const heading = `[${result.success ? 'OK' : 'FAILED'}] ${result.name} (${result.duration} ms)`;
      return `${heading}\n${result.success ? result.output.trimEnd() : result.error}`;
    }).join('\n\n');
    const failed = results.filter(result => !result.success).length;
    toast(`批量执行完成：${results.length - failed} 成功，${failed} 失败`, failed ? 'error' : 'info');
  } catch (error) {
    showError(error);
  } finally {
    $('#run-multi').disabled = false;
  }
}

function renderMacros() {
  $('#macro-list').innerHTML = state.data.macros.map(macro => `<div class="macro-item" data-macro-id="${macro.id}"><span>${esc(macro.name)}</span><i data-lucide="chevron-right"></i></div>`).join('') || '<div class="empty-state">暂无宏</div>';
  $$('[data-macro-id]').forEach(item => item.addEventListener('click', () => { state.selectedMacro = item.dataset.macroId; $('#macro-content').value = state.data.macros.find(macro => macro.id === item.dataset.macroId).content; }));
  icons();
}

function captureMacroInput(tabId, data) {
  const recording = state.macroRecording;
  if (!recording || recording.tabId !== tabId) return;
  const now = performance.now();
  recording.events.push({ delay: now - recording.lastAt, data });
  recording.lastAt = now;
}

function renderMacroRecordingState() {
  const active = Boolean(state.macroRecording);
  const toolButton = $('#record-macro');
  if (toolButton) {
    toolButton.classList.toggle('recording', active);
    toolButton.innerHTML = `<i data-lucide="${active ? 'square' : 'circle-dot'}"></i>${active ? '停止并保存' : '录制当前终端'}`;
  }
  const terminalButton = $('#terminal-record-button');
  if (terminalButton) {
    terminalButton.classList.toggle('active', active);
    terminalButton.title = active ? '停止并保存宏录制' : '录制宏';
    terminalButton.innerHTML = `<i data-lucide="${active ? 'square' : 'circle-dot'}"></i>`;
  }
  icons();
}

async function startMacroRecording() {
  const tab = state.tabs.get(state.activeTab);
  if (!tab) return toast('请先打开一个终端', 'error');
  if (!confirm('宏录制会保存当前终端中输入的全部按键，包括可能输入的密码。确认开始录制？')) return;
  state.macroRecording = { tabId: tab.id, events: [], lastAt: performance.now() };
  renderMacroRecordingState();
  setView('workspace');
  requestAnimationFrame(() => tab.terminal.focus());
  toast(`正在录制“${tab.name}”的输入`);
}

async function stopMacroRecording(discard = false) {
  const recording = state.macroRecording;
  if (!recording) return;
  state.macroRecording = null;
  renderMacroRecordingState();
  if (discard || !recording.events.length) {
    if (!discard) toast('录制中没有输入，未创建宏', 'error');
    return;
  }
  const name = await askText('保存宏录制', `录制 ${new Date().toLocaleString()}`, { label: '宏名称' });
  if (!name) return toast('录制已丢弃');
  const macro = { id: uid('macro'), name, content: window.HUSTermMacro.recordingToMacro(recording.events) };
  const saved = await api.macro.save(macro);
  state.data.macros.push(saved);
  state.selectedMacro = macro.id;
  renderMacros();
  $('#macro-content').value = macro.content;
  toast(`宏“${name}”已保存`);
}

function waitForTerminalOutput(tab, pattern, timeout = 10000) {
  const expression = new RegExp(pattern);
  if (expression.test(tab.outputBuffer)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const waiter = { expression, resolve: () => { clearTimeout(timer); resolve(); } };
    const timer = setTimeout(() => { tab.outputWaiters.delete(waiter); reject(new Error(`等待输出超时: ${pattern}`)); }, timeout);
    tab.outputWaiters.add(waiter);
  });
}

async function executeMacro(macro, callStack = []) {
  const tab = state.tabs.get(state.activeTab);
  if (!tab) throw new Error('请先打开一个终端');
  if (macro.requiresReview) throw new Error(`导入的宏“${macro.name}”需要检查并保存后才能执行`);
  if (callStack.includes(macro.id)) throw new Error(`宏循环调用: ${macro.name}`);
  const nextStack = [...callStack, macro.id];
  for (const rawLine of macro.content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('@sleep ')) {
      const milliseconds = Number(line.slice(7).trim());
      if (!Number.isFinite(milliseconds) || milliseconds < 0 || milliseconds > 300000) throw new Error(`无效延时: ${line}`);
      await new Promise(resolve => setTimeout(resolve, milliseconds));
      continue;
    }
    if (line.startsWith('@wait ')) {
      const body = line.slice(6).trim();
      const timeoutMatch = body.match(/\s+(\d+)$/);
      const timeout = timeoutMatch ? Number(timeoutMatch[1]) : 10000;
      const pattern = timeoutMatch ? body.slice(0, timeoutMatch.index).trim() : body;
      await waitForTerminalOutput(tab, pattern, timeout);
      continue;
    }
    if (line.startsWith('@call ')) {
      const name = line.slice(6).trim();
      const called = state.data.macros.find(item => item.name === name);
      if (!called) throw new Error(`找不到宏: ${name}`);
      await executeMacro(called, nextStack);
      continue;
    }
    if (line.startsWith('@send ')) {
      const encoded = line.slice(6).trim();
      if (!/^[a-zA-Z0-9+/]*={0,2}$/.test(encoded)) throw new Error('宏包含无效的按键数据');
      api.terminal.write({ id: tab.id, data: window.HUSTermMacro.base64ToBytes(encoded) });
      continue;
    }
    api.terminal.write({ id: tab.id, data: `${rawLine}\r` });
    await new Promise(resolve => setTimeout(resolve, 80));
  }
}

function renderPackages() {
  const packages = [
    ['OpenSSH', state.capabilities.ssh, '系统内置'], ['SFTP', state.capabilities.sftp, '系统内置'], ['XQuartz', state.capabilities.xquartz, 'brew install --cask xquartz'],
    ['Mosh', state.capabilities.mosh, 'brew install mosh'], ['FreeRDP', state.capabilities.freerdp, 'brew install freerdp'], ['Telnet', state.capabilities.telnet, 'brew install telnet']
  ];
  $('#package-status').innerHTML = packages.map(([name, installed, hint]) => {
    const installable = name === 'XQuartz' && !installed;
    const tag = installable ? 'button' : 'div';
    return `<${tag} class="package-item" ${installable ? 'data-install-dependency="xquartz" title="安装 XQuartz"' : ''}><i data-lucide="${installed ? 'package-check' : 'package-plus'}"></i><span><strong>${name}</strong><small>${installed ? '可用' : installable ? '点击安装' : hint}</small></span></${tag}>`;
  }).join('');
  $('[data-install-dependency="xquartz"]')?.addEventListener('click', () => ensureXQuartz());
  icons();
}

async function refreshRuntimeCapabilities() {
  const bootstrap = await api.bootstrap();
  state.capabilities = bootstrap.capabilities;
  state.executables = bootstrap.executables;
  renderCapabilities();
  renderPackages();
  return bootstrap;
}

async function prepareXQuartz(options = {}) {
  const result = await api.dependency.prepareXQuartz({ waitForDisplay: options.waitForDisplay === true });
  await refreshRuntimeCapabilities();
  if (result.status === 'ready') return 'ready';
  if (result.status === 'restart-required') {
    if (options.notifyRestartRequired) toast('XQuartz 已安装；图形转发需重新登录 macOS 后生效，普通 SSH 不受影响', 'error');
    return 'restart-required';
  }
  return 'missing';
}

async function runXQuartzInstall(authorization) {
  let settled = false;
  let finish;
  const completion = new Promise(resolve => {
    finish = value => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
  });
  const completeInstall = async exitCode => {
    try {
      if (exitCode !== 0) {
        toast(`XQuartz 安装失败，退出码 ${exitCode}`, 'error');
        finish(false);
        return;
      }
      await refreshRuntimeCapabilities();
      if (!state.capabilities.xquartz) {
        toast('安装命令已结束，但未检测到 XQuartz', 'error');
        finish(false);
        return;
      }
      const status = await prepareXQuartz({ waitForDisplay: true, notifyRestartRequired: true });
      if (status === 'ready') toast('XQuartz 已安装并启动');
      finish(status !== 'missing');
    } catch (error) {
      showError(error);
      finish(false);
    }
  };
  try {
    await createTerminalTab({
      name: '安装 XQuartz',
      session: { type: 'local', name: '安装 XQuartz' },
      opener: (id, cols, rows) => api.dependency.installXQuartz({ id, cols, rows, authorization }),
      onExit: completeInstall,
      onClose: () => {
        toast('XQuartz 安装已取消', 'error');
        finish(false);
      },
      onOpenError: () => finish(false)
    });
  } catch (error) {
    finish(false);
    throw error;
  }
  return completion;
}

async function ensureXQuartz(options = {}) {
  const accepted = status => options.requireDisplay ? status === 'ready' : status !== 'missing';
  if (state.capabilities.xquartz) {
    try {
      return accepted(await prepareXQuartz(options));
    } catch (error) {
      showError(error);
      return false;
    }
  }
  if (state.xQuartzInstallPromise) return state.xQuartzInstallPromise;
  state.xQuartzInstallPromise = (async () => {
    const request = await api.dependency.requestXQuartzInstall();
    if (request.status === 'installed') return accepted(await prepareXQuartz(options));
    if (request.status === 'external') {
      toast('已打开 XQuartz 官网，安装完成后请重新连接');
      return false;
    }
    if (request.status === 'busy') {
      toast('XQuartz 安装已在进行中', 'error');
      return false;
    }
    if (request.status !== 'approved') return false;
    const installed = await runXQuartzInstall(request.authorization);
    if (!installed || !options.requireDisplay) return installed;
    return accepted(await prepareXQuartz(options));
  })();
  try {
    return await state.xQuartzInstallPromise;
  } catch (error) {
    showError(error);
    return false;
  } finally {
    state.xQuartzInstallPromise = null;
  }
}

function openSettings() {
  const settings = state.data.settings;
  openModal(`<form id="settings-form"><div class="modal-header"><h2>设置</h2><button type="button" class="icon-button" data-modal-close><i data-lucide="x"></i></button></div><div class="modal-body"><div class="form-grid"><label class="span-2">默认 Shell<input name="shell" value="${esc(settings.shell)}"></label><label>终端字体<input name="fontFamily" value="${esc(settings.fontFamily)}"></label><label>字号<input name="fontSize" type="number" min="9" max="28" value="${settings.fontSize}"></label><label>回滚行数<input name="scrollback" type="number" min="1000" max="100000" value="${settings.scrollback}"></label><label>SSH Keepalive（秒）<input name="keepAlive" type="number" value="${settings.keepAlive}"></label><div class="check-row"><label><input name="confirmPaste" type="checkbox" ${settings.confirmPaste?'checked':''}>检测高风险粘贴</label><label><input name="showHiddenFiles" type="checkbox" ${settings.showHiddenFiles?'checked':''}>显示隐藏文件</label></div></div></div><div class="modal-footer"><button type="button" class="secondary-button" data-modal-close>取消</button><button class="primary-button" type="submit">保存</button></div></form>`);
  $('#settings-form').addEventListener('submit', async event => { event.preventDefault(); const form = new FormData(event.currentTarget); state.data.settings = { ...settings, shell: form.get('shell'), fontFamily: form.get('fontFamily'), fontSize: Number(form.get('fontSize')), scrollback: Number(form.get('scrollback')), keepAlive: Number(form.get('keepAlive')), confirmPaste: form.get('confirmPaste') === 'on', showHiddenFiles: form.get('showHiddenFiles') === 'on' }; await api.saveData({ settings: state.data.settings }); closeModal(); toast('设置已保存，新终端生效'); });
}

function openAbout() {
  openModal(`<div class="modal-header"><h2>帮助与关于 HUSTerm</h2><button type="button" class="icon-button" data-modal-close><i data-lucide="x"></i></button></div>
    <div class="modal-body about-content">
      <div class="about-identity"><span class="about-mark"><i data-lucide="terminal-square"></i></span><div><h3>HUSTerm</h3><p>面向 macOS 的远程运维工作区，把终端、文件、跳板机、隧道和远程桌面集中在一个应用中。</p></div></div>
      <section class="about-section"><h3>快速上手</h3><ol>
        <li><strong>建立连接</strong><span>点击“新建连接”，选择 SSH 等协议，填写主机、用户名和认证信息。私钥与密码分别使用本地文件权限和 macOS 钥匙串保护。</span></li>
        <li><strong>配置跳板机</strong><span>在 SSH 会话中填写 <code>user@gateway:port</code>；多跳使用英文逗号依次分隔。终端、SFTP 和远程桌面会复用同一条连接策略。</span></li>
        <li><strong>管理文件</strong><span>点击顶部“文件”打开当前 SSH/SFTP 终端的文件工作区。可用工具栏上传/下载，也可从 Finder 拖入上传，或把远程项目拖到 Finder 下载。</span></li>
        <li><strong>分屏工作</strong><span>点击“分屏”建立终端组；每组可独立选择标签，也可拖动标签到其他组。</span></li>
        <li><strong>远程桌面</strong><span>右键 Linux 会话选择完整桌面。优先使用物理 Xorg 桌面；无显示器、Wayland 或无可用桌面时自动准备独立 XFCE/TigerVNC 桌面。</span></li>
        <li><strong>共享剪贴板</strong><span>在内置 Linux 桌面查看器中主动开启“共享剪贴板”，即可双向同步文本；默认关闭，避免敏感内容在不知情时发送到远端。</span></li>
        <li><strong>调整布局</strong><span>拖动左侧栏或文件工作区边缘可改变宽度，终端会自动适配剩余空间；双击分隔线恢复默认尺寸，调整结果会自动保存。</span></li>
      </ol></section>
      <section class="about-section about-grid"><div><h3>常用操作</h3><p><kbd>⌘T</kbd> 本地终端　<kbd>⌘N</kbd> 新建会话　<kbd>⌘K</kbd> 快速连接<br><kbd>⌘W</kbd> 关闭标签　<kbd>⌘⇧R</kbd> 重连　<kbd>⌘⇧D</kbd> 复制标签</p></div><div><h3>安全与数据</h3><p>首次连接会核对 SSH 主机指纹。导入配置需复核后才能执行。远程桌面和文件服务仅通过本机回环或 SSH 转发访问，不主动暴露服务端口。</p></div></section>
      <section class="about-section"><h3>开发信息</h3><p><strong>开发者：</strong>华中科技大学 医装院 杨钰群</p><p>HUSTerm 是独立的个人开源项目，不代表学校官方软件或官方立场，采用 MIT License。</p></section>
    </div>
    <div class="modal-footer"><span class="about-version">版本 ${esc(state.appVersion || '1.0.0')} · macOS</span><button class="primary-button" data-modal-close>完成</button></div>`);
  $('#modal').classList.add('about-modal');
}

function bindUi() {
  bindUiTooltips();
  bindPaneResizer($('#sidebar-resizer'), 'sidebarWidth');
  bindPaneResizer($('#sftp-resizer'), 'sftpWidth');
  window.addEventListener('resize', () => {
    applyWorkspaceSizes(state.data.settings.sidebarWidth, state.data.settings.sftpWidth);
    requestAnimationFrame(fitVisibleTerminals);
  });
  $$('.nav-button').forEach(button => button.addEventListener('click', () => setView(button.dataset.view)));
  $$('[data-header-action]').forEach(button => button.addEventListener('click', async () => {
    const action = button.dataset.headerAction;
    if (action === 'session') {
      if (state.activeView !== 'workspace') setView('workspace');
      openSessionModal();
    }
    if (action === 'servers') { setView('tools'); $('[data-tool="servers"]').click(); }
    if (action === 'tools') setView('tools');
    if (action === 'sessions') { setView('workspace'); $('#session-search').focus(); }
    if (action === 'files') {
      setView('workspace');
      if (state.sftp.visible) hideSftp();
      else openSftpForActive().catch(showError);
    }
    if (action === 'view') setView('workspace');
    if (action === 'multi') setView('multi');
    if (action === 'tunnels') setView('tunnels');
    if (action === 'xserver') {
      if (await ensureXQuartz({ waitForDisplay: true, notifyRestartRequired: true })) {
        const executable = state.executables.xquartz;
        const appMarker = executable.indexOf('.app/');
        await api.system.openPath(appMarker >= 0 ? executable.slice(0, appMarker + 4) : executable);
      }
    }
    if (action === 'exit') api.quit();
  }));
  $$('[data-menu-action]').forEach(button => button.addEventListener('click', () => {
    const action = button.dataset.menuAction;
    if (action === 'terminal') newLocal();
    if (action === 'sessions') { setView('workspace'); $('#session-search').focus(); }
    if (action === 'view') setView('workspace');
    if (action === 'xserver') $('[data-header-action="xserver"]').click();
    if (action === 'tools') setView('tools');
    if (action === 'settings') openSettings();
    if (action === 'macros') { setView('tools'); $('[data-tool="macros"]').click(); }
  }));
  $$('.sidebar-segmented button').forEach(button => button.addEventListener('click', () => setSidebarFilter(button.dataset.sidebar)));
  $('#session-search').addEventListener('input', renderSessions);
  $('#session-search').addEventListener('keydown', event => {
    if (event.key !== 'Enter') return;
    const value = event.target.value.trim();
    const exact = state.data.sessions.find(session => session.name.toLowerCase() === value.toLowerCase());
    if (exact) return connectSession(exact);
    const match = value.match(/^(?:(?<username>[^@\s]+)@)?(?<host>\[[^\]]+\]|[^:\s]+)(?::(?<port>\d+))?$/);
    if (match) {
      const host = match.groups.host.replace(/^\[|\]$/g, '');
      connectSession({ type: 'ssh', name: value, host, username: match.groups.username || '', port: Number(match.groups.port || 22) });
    } else openQuickConnect();
  });
  $('#add-session-button').addEventListener('click', () => openSessionModal());
  $('#add-folder-button').addEventListener('click', () => createFolder().catch(showError));
  $('#quick-connect-button')?.addEventListener('click', openQuickConnect);
  $('#settings-button').addEventListener('click', openSettings);
  $('#about-button').addEventListener('click', openAbout);
  $('#new-local-button').addEventListener('click', newLocal);
  $('#show-all-sessions').addEventListener('click', () => setSidebarFilter('sessions'));
  $$('.quick-action').forEach(button => button.addEventListener('click', () => button.dataset.quick === 'local' ? newLocal() : openSessionModal(null, button.dataset.quick === 'rdp' ? 'rdp' : button.dataset.quick)));
  $('#close-sftp').addEventListener('click', hideSftp);
  $('#sftp-follow').addEventListener('click', () => {
    if (state.sftp.follow && !state.sftp.connectionId) return toast('当前没有可锁定的文件服务器，请先从左侧选择', 'error');
    state.sftp.follow = !state.sftp.follow;
    state.sftp.pendingTarget = null;
    updateSftpFollowButton();
    if (state.sftp.follow) {
      const tab = state.tabs.get(state.activeTab);
      if (['ssh', 'sftp'].includes(tab?.session?.type)) openSftpForActive().catch(showError);
      else clearSftpFollowTarget();
    }
    else toast('文件工作区已锁定到当前服务器');
  });
  $('#sftp-refresh').addEventListener('click', () => loadSftp(state.sftp.path).catch(showError));
  $('#sftp-up').addEventListener('click', () => { const parent = state.sftp.path === '/' ? '/' : state.sftp.path.split('/').slice(0, -1).join('/') || '/'; loadSftp(parent).catch(showError); });
  $('#sftp-path').addEventListener('input', () => { state.sftp.completionRequest += 1; hideSftpPathCompletions(); });
  $('#sftp-path').addEventListener('keydown', event => {
    if (event.key === 'Tab') {
      event.preventDefault();
      completeSftpPath().catch(showError);
    } else if (event.key === 'Enter') {
      hideSftpPathCompletions();
      loadSftp(event.target.value.trim() || '/').catch(showError);
    } else if (event.key === 'Escape') hideSftpPathCompletions();
  });
  $('#sftp-upload').addEventListener('click', async () => {
    const target = { id: state.sftp.connectionId, remotePath: state.sftp.path, epoch: state.sftp.epoch, generation: state.sftp.generation };
    if (!target.id || !target.epoch) return toast('请先连接文件服务器', 'error');
    try {
      const result = await withSftpTransfer('upload', () => api.sftp.upload(target));
      if (result?.length) { toast(`已上传 ${result.length} 个项目`); await loadSftp(target.remotePath, target.generation); }
    } catch (error) { showError(error); }
  });
  $('#sftp-download').addEventListener('click', downloadSelectedSftp);
  const sftpPanel = $('#sftp-panel');
  const dropOverlay = $('#sftp-drop-overlay');
  let externalDragDepth = 0;
  const hasLocalFiles = event => [...(event.dataTransfer?.types || [])].includes('Files');
  sftpPanel.addEventListener('dragenter', event => {
    if (!hasLocalFiles(event)) return;
    event.preventDefault();
    externalDragDepth += 1;
    dropOverlay.classList.remove('hidden');
  });
  sftpPanel.addEventListener('dragover', event => {
    if (!hasLocalFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  });
  sftpPanel.addEventListener('dragleave', event => {
    if (!hasLocalFiles(event)) return;
    externalDragDepth = Math.max(0, externalDragDepth - 1);
    if (!externalDragDepth) dropOverlay.classList.add('hidden');
  });
  sftpPanel.addEventListener('drop', async event => {
    if (!hasLocalFiles(event)) return;
    event.preventDefault();
    externalDragDepth = 0;
    dropOverlay.classList.add('hidden');
    const target = { id: state.sftp.connectionId, remotePath: state.sftp.path, epoch: state.sftp.epoch, generation: state.sftp.generation };
    if (!target.id || !target.epoch) return toast('请先连接文件服务器', 'error');
    try {
      const localPaths = Array.from(event.dataTransfer.files || [], file => api.sftp.pathForDroppedFile(file)).filter(Boolean);
      if (!localPaths.length) throw new Error('无法读取拖入项目的本地路径，请从 Finder 重新拖入');
      const result = await withSftpTransfer('upload', () => api.sftp.uploadDropped({ ...target, localPaths }));
      if (result?.length) { toast(`已上传 ${result.length} 个项目`); await loadSftp(target.remotePath, target.generation); }
    } catch (error) { showError(error); }
  });
  $('#sftp-new-folder').addEventListener('click', async () => {
    const name = await askText('新建远程目录', '', { label: '目录名称', validate: value => Boolean(value) && !value.includes('/'), validationMessage: '目录名称不能包含 /' }); if (!name) return;
    try { await api.sftp.mkdir({ id: state.sftp.connectionId, path: remoteJoin(state.sftp.path, name), epoch: state.sftp.epoch }); await loadSftp(state.sftp.path); } catch (error) { showError(error); }
  });
  $('#sftp-new-file').addEventListener('click', async () => {
    const name = await askText('新建远程文件', '', { label: '文件名称', validate: value => Boolean(value) && !value.includes('/'), validationMessage: '文件名称不能包含 /' }); if (!name) return;
    try { await api.sftp.write({ id: state.sftp.connectionId, path: remoteJoin(state.sftp.path, name), content: '', epoch: state.sftp.epoch }); await loadSftp(state.sftp.path); } catch (error) { showError(error); }
  });
  $('#sftp-rename').addEventListener('click', renameSelectedSftp);
  $('#sftp-chmod').addEventListener('click', chmodSelectedSftp);
  $('#sftp-delete').addEventListener('click', deleteSelectedSftp);
  $$('[data-terminal-action]').forEach(button => button.addEventListener('click', async () => {
    const tab = state.tabs.get(state.activeTab); if (!tab) return;
    const action = button.dataset.terminalAction;
    try {
    if (action === 'clear') tab.terminal.clear();
    if (action === 'find-next') tab.search.findNext($('#terminal-search-input').value, terminalSearchOptions());
    if (action === 'find-previous') tab.search.findPrevious($('#terminal-search-input').value, terminalSearchOptions());
    if (action === 'sftp') state.sftp.visible ? hideSftp() : openSftpForActive();
    if (action === 'duplicate') await handleTabCommand({ id: tab.id, action: 'duplicate' });
    if (action === 'split') await cycleSplit();
    if (action === 'reconnect') {
      const session = tab.session;
      const reopen = tab.reopen;
      const group = groupForTab(tab.id);
      const placement = { groupId: group?.id, afterTabId: tab.id };
      const replacement = reopen ? await reopen(placement) : session?.type === 'local' ? await newLocal(placement) : await connectSession(session, placement);
      if (replacement) closeTab(tab.id);
    }
    if (action === 'log') await handleTabCommand({ id: tab.id, action: tab.logging ? 'stop-logging' : 'start-logging' });
    if (action === 'save-output') await handleTabCommand({ id: tab.id, action: 'export-output' });
    if (action === 'print-output') await handleTabCommand({ id: tab.id, action: 'print-output' });
    if (action === 'record-macro') state.macroRecording ? await stopMacroRecording() : await startMacroRecording();
    } catch (error) { showError(error); }
  }));
  $('#terminal-search-input').addEventListener('keydown', event => { if (event.key === 'Enter') state.tabs.get(state.activeTab)?.search.findNext(event.target.value, terminalSearchOptions()); });
  $('#add-tunnel').addEventListener('click', () => openTunnelModal());
  $('#run-multi').addEventListener('click', runMulti);
  $('#select-all-multi').addEventListener('click', () => $$('#multi-sessions input').forEach(input => { input.checked = true; }));
  $$('.tool-tabs button').forEach(button => button.addEventListener('click', () => { $$('.tool-tabs button').forEach(item => item.classList.remove('active')); button.classList.add('active'); $$('.tool-pane').forEach(pane => pane.classList.toggle('active', pane.id === `tool-${button.dataset.tool}`)); }));
  $('#probe-button').addEventListener('click', async () => {
    const host = $('#probe-host').value;
    $('#probe-result').textContent = '探测中…';
    try {
      const result = await api.network.probe({ host, port: Number($('#probe-port').value) });
      const failure = result.error ? localNetworkFailure(result.error, host) : null;
      $('#probe-result').textContent = `${result.host}:${result.port}\n状态: ${result.open ? 'OPEN' : 'CLOSED'}\n延迟: ${result.latency} ms${result.error ? `\n错误: ${failure?.message || result.error}` : ''}`;
      if (failure) showConnectionError(result.error, host, { key: `probe:${host}` });
    } catch (error) { showConnectionError(error, host, { key: `probe:${host}` }); }
  });
  $('#ping-button').addEventListener('click', async () => {
    const host = $('#probe-host').value;
    $('#probe-result').textContent = 'Ping…';
    try { $('#probe-result').textContent = await api.network.ping(host); }
    catch (error) { $('#probe-result').textContent = showConnectionError(error, host, { key: `ping:${host}` }); }
  });
  $('#netstat-button').addEventListener('click', async () => { $('#probe-result').textContent = '读取网络连接…'; try { $('#probe-result').textContent = await api.network.netstat(); } catch (error) { showError(error); } });
  $('#scan-ports-button').addEventListener('click', async () => {
    $('#probe-result').textContent = '扫描端口…';
    try {
      const results = await api.network.scanPorts({ host: $('#probe-host').value, start: Number($('#scan-start').value), end: Number($('#scan-end').value) });
      $('#probe-result').textContent = results.length ? results.map(item => `${item.host}:${item.port} OPEN (${item.latency} ms)`).join('\n') : '未发现开放端口';
    } catch (error) { showError(error); }
  });
  $('#wol-button').addEventListener('click', async () => { try { await api.network.wakeOnLan({ mac: $('#wol-mac').value, address: $('#wol-address').value }); toast('Wake-on-LAN 数据包已发送'); } catch (error) { showError(error); } });
  $('#choose-server-root').addEventListener('click', async () => { $('#server-root').value = await api.dialog.chooseFile({ directory: true }); });
  $('#server-toggle').addEventListener('click', async () => { try { if (state.serverRunning) await api.server.stop('tool-server'); else await api.server.start({ id: 'tool-server', kind: $('#server-kind').value, port: Number($('#server-port').value), root: $('#server-root').value }); } catch (error) { showError(error); } });
  $('#add-macro').addEventListener('click', async () => { const name = await askText('新建宏', '', { label: '宏名称' }); if (!name) return; const macro = await api.macro.save({ id: uid('macro'), name, content: '' }); state.data.macros.push(macro); state.selectedMacro = macro.id; renderMacros(); $('#macro-content').value = ''; });
  $('#macro-content').addEventListener('change', async event => { const macro = state.data.macros.find(item => item.id === state.selectedMacro); if (macro) { const saved = await api.macro.save({ ...macro, content: event.target.value, requiresReview: false }); state.data.macros = [...state.data.macros.filter(item => item.id !== saved.id), saved]; toast('宏已保存'); } });
  $('#run-macro').addEventListener('click', async () => {
    const macro = state.data.macros.find(item => item.id === state.selectedMacro);
    if (!macro) return toast('请先选择一个宏', 'error');
    try { await executeMacro(macro); toast(`宏“${macro.name}”执行完成`); } catch (error) { showError(error); }
  });
  $('#record-macro').addEventListener('click', () => state.macroRecording ? stopMacroRecording() : startMacroRecording());
  $('#modal-backdrop').addEventListener('click', event => { if (event.target === $('#modal-backdrop') && !$('#modal').classList.contains('modal-locked')) closeModal(); });
  window.addEventListener('resize', fitVisibleTerminals);
}

function bindBackend() {
  api.terminal.onData(({ id, data }) => {
    const tab = state.tabs.get(id);
    if (!tab) return;
    tab.terminal.write(data);
    tab.outputBuffer = (tab.outputBuffer + data).slice(-65536);
    tab.outputLog = (tab.outputLog + data).slice(-20 * 1024 * 1024);
    for (const waiter of [...tab.outputWaiters]) {
      waiter.expression.lastIndex = 0;
      if (waiter.expression.test(tab.outputBuffer)) { tab.outputWaiters.delete(waiter); waiter.resolve(); }
    }
  });
  api.terminal.onExit(({ id, exitCode }) => {
    const tab = state.tabs.get(id);
    if (!tab) return;
    tab.status = 'closed';
    const connectionFailed = exitCode === 255
      && ['ssh', 'sftp'].includes(tab.session?.type)
      && window.HUSTermLocalNetwork?.isSshConnectionAccessError(tab.outputBuffer);
    const failure = connectionFailed ? localNetworkFailure(tab.outputBuffer, tab.session) : null;
    if (failure && !tab.localNetworkHelpShown) {
      tab.localNetworkHelpShown = true;
      tab.terminal.writeln(`\r\n\x1b[1;33mHUSTerm: ${failure.guidance}\x1b[0m`);
      showConnectionError(tab.outputBuffer, tab.session, { key: id });
    }
    tab.terminal.writeln(`\r\n\x1b[90m[进程已结束，退出码 ${exitCode}]\x1b[0m`);
    renderTabs();
    renderSessions();
    Promise.resolve(tab.onExit?.(exitCode)).catch(showError);
  });
  api.terminal.onLogState(({ id, active, filePath, error }) => {
    const tab = state.tabs.get(id);
    if (!tab) return;
    tab.logging = active;
    if (filePath) tab.logPath = filePath;
    if (!active && !error) tab.logPath = '';
    if (error) toast(`日志记录失败: ${error}`, 'error');
    renderTabs();
    refreshTerminalTools();
  });
  api.sftp.onProgress(({ id, direction, path, transferred, total }) => {
    if (id !== state.sftp.connectionId) return;
    const percent = total ? Math.round(transferred / total * 100) : 0;
    $('#sftp-progress').setAttribute('aria-valuenow', String(percent));
    $('#sftp-selection').textContent = `${direction === 'upload' ? '上传' : '下载'} ${path.split('/').pop()} ${percent}%`;
    $('#sftp-progress').classList.remove('hidden');
    $('#sftp-progress > div').style.width = `${percent}%`;
    $('#sftp-progress > span').textContent = `${direction === 'upload' ? '上传' : '下载'} ${path.split('/').pop()} ${percent}%`;
  });
  api.sftp.onState(({ id, connected }) => {
    if (connected || !state.sftp.visible || state.sftp.connectionId !== id) return;
    state.sftp.epoch = null;
    state.sftp.selected = null;
    $('#sftp-host').textContent = '连接已断开';
    $('#sftp-count').textContent = '';
    hideSftpPathCompletions();
    $('#sftp-files').innerHTML = '<div class="empty-state">SFTP 连接已断开</div>';
    toast('SFTP 连接已断开', 'error');
  });
  api.sftp.onCommand(command => {
    if (command.action === 'path-copied') return toast('远程路径已复制');
    const current = state.sftp.selected;
    const isCurrent = current
      && command.path === current.path
      && command.directory === current.directory
      && command.connectionId === state.sftp.connectionId
      && command.epoch === state.sftp.epoch;
    if (!isCurrent) return toast('文件会话或选中项已改变，请重新右键操作', 'error');
    const actions = {
      open: openSelectedSftp,
      download: downloadSelectedSftp,
      rename: renameSelectedSftp,
      chmod: chmodSelectedSftp,
      delete: deleteSelectedSftp
    };
    actions[command.action]?.();
  });
  api.network.onScanProgress(({ scanned, total, open }) => { $('#probe-result').textContent = `扫描中 ${scanned}/${total}\n已发现开放端口: ${open}`; });
  api.multi.onProgress(({ completed, total, result }) => { $('#multi-results').textContent += `\n${completed}/${total} ${result.success ? 'OK' : 'FAILED'} ${result.name}`; });
  api.tunnel.onState(({ id, running, error }) => { running ? state.runningTunnels.add(id) : state.runningTunnels.delete(id); if (error) toast(error, 'error'); renderTunnels(); });
  api.tunnel.onLog(({ id, data }) => console.info(`[tunnel ${id}]`, data));
  api.server.onState(({ running, connecting, code, error }) => { state.serverRunning = running; $('#server-toggle').disabled = Boolean(connecting); $('#server-toggle').innerHTML = `<i data-lucide="${connecting ? 'loader-circle' : running ? 'square' : 'play'}"></i>${connecting ? '启动中' : running ? '停止' : '启动'}`; $('#server-output').textContent += `\n服务${connecting ? '正在启动' : running ? '已启动' : `已停止 (${code ?? 0})`}`; if (error) toast(error, 'error'); icons(); });
  api.server.onLog(({ data }) => { $('#server-output').textContent += `\n${data}`; });
  api.desktop.onLinuxInstallProgress(updateLinuxDesktopProgress);
  api.tab.onCommand(payload => handleTabCommand(payload).catch(showError));
  api.session.onCommand(({ id, action, folderId }) => {
    const session = state.data.sessions.find(item => item.id === id);
    if (!session) return;
    if (action === 'connect') connectSession(session);
    if (action === 'files') openSftpForSession(session, { follow: false }).catch(showError);
    if (action === 'desktop-rdp') openDesktopFromStoredSession(session, 'rdp');
    if (action === 'desktop-vnc') openDesktopFromStoredSession(session, 'vnc');
    if (action === 'linux-full-desktop') openLinuxFullDesktop(session);
    if (action === 'linux-x11') openX11FromStoredSession(session);
    if (action === 'linux-virt-manager') openX11FromStoredSession(session, 'virt-manager');
    if (action === 'move') moveSessionToFolder(id, folderId).catch(showError);
    if (action === 'edit') openSessionModal(session);
  });
  api.folder.onCommand(({ id, action }) => {
    if (action === 'rename') renameFolder(id).catch(showError);
    if (action === 'delete') deleteFolder(id).catch(showError);
  });
  api.onCommand(async command => {
    if (command === 'new-local') newLocal();
    if (command === 'new-session') openSessionModal();
    if (command === 'quick-connect') openQuickConnect();
    if (command === 'settings') openSettings();
    if (command === 'about') openAbout();
    if (command === 'close-tab') closeTab(state.activeTab);
    if (command === 'duplicate') { const session = currentSession(); session ? connectSession(session) : newLocal(); }
    if (command === 'reconnect') $('[data-terminal-action="reconnect"]').click();
    if (command === 'broadcast') $('#broadcast-toggle').click();
    if (command === 'export') { const file = await api.data.export(); if (file) toast(`已导出到 ${file}`); }
    if (command === 'import') {
      try {
        const data = await api.data.import();
        if (data) { state.data = data; setSidebarFilter('sessions'); renderTunnels(); toast('会话已导入'); }
      } catch (error) { showError(error); }
    }
  });
}

async function init() {
  try {
    const bootstrap = await api.bootstrap();
    state.data = bootstrap.data;
    state.appVersion = bootstrap.version;
    state.capabilities = bootstrap.capabilities;
    state.executables = bootstrap.executables;
    applyWorkspaceSizes(state.data.settings.sidebarWidth, state.data.settings.sftpWidth);
    bindUi();
    bindBackend();
    renderSessions();
    renderCapabilities();
    renderTunnels();
    renderMacros();
    renderPackages();
    icons();
  } catch (error) {
    showError(error);
  }
}

init();
