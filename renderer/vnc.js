import RFB from '../node_modules/@novnc/novnc/core/rfb.js';
import { encodings } from '../node_modules/@novnc/novnc/core/encodings.js';
import { createDesktopWatchdog, desktopEncodingProfile, prioritizeDesktopEncodings } from './vnc-session.mjs';

const screen = document.querySelector('#screen');
const status = document.querySelector('#status');
const overlay = document.querySelector('#overlay');
const qualityButtons = document.querySelectorAll('[data-quality]');
let config;
let rfb;
let active;
let selectedQuality = 'balanced';
let scaleViewport = true;
let viewOnly = false;
let retryTimer;
let retryUsed = false;
let safeMode = false;
let tunnelEnded = false;
let lastClipboardText = null;
let clipboardSharing = false;
let clipboardPollQueued = false;
let remoteClipboardQueued = false;
let pendingRemoteClipboard = null;
let clipboardQueue = Promise.resolve();
const MAX_CLIPBOARD_BYTES = 1024 * 1024;
const sendClientEncodings = RFB.messages.clientEncodings;
const encodingBySocket = new WeakMap();

RFB.messages.clientEncodings = (socket, values) => sendClientEncodings(socket,
  prioritizeDesktopEncodings(values, encodingBySocket.get(socket), encodings));

function setStatus(value, error = false) {
  document.body.dataset.state = error ? 'error' : value.startsWith('已连接') ? 'connected' : 'connecting';
  status.textContent = value;
}

function setPressed(button, pressed) {
  button.classList.toggle('active', pressed);
  button.setAttribute('aria-pressed', String(pressed));
}

function configureQuality() {
  if (!active) return;
  const profile = desktopEncodingProfile(selectedQuality, safeMode);
  if (rfb.qualityLevel === profile.quality && rfb.compressionLevel === profile.compression && encodingBySocket.get(rfb._sock) === profile.encoding) return;
  encodingBySocket.set(rfb._sock, profile.encoding);
  // Both setters in noVNC immediately send SetEncodings when connected.
  // Set the two fields together so the peer only sees one complete profile.
  rfb._qualityLevel = profile.quality;
  rfb._compressionLevel = profile.compression;
  if (rfb._rfbConnectionState === 'connected') rfb._sendEncodings();
}

function requestManualQualityRefresh(session) {
  clearTimeout(session.refreshTimer);
  if (!session.firstFrame || !session.manualRefresh) return;
  // Only a deliberate switch to higher quality repaints static pixels. All
  // startup modes negotiate their final profile before requesting any pixels.
  session.refreshTimer = setTimeout(() => {
    if (active !== session) return;
    session.manualRefresh = false;
    const { connection } = session;
    RFB.messages.fbUpdateRequest(connection._sock, false, 0, 0, connection._display.width, connection._display.height);
  }, 500);
}

function observeFrames(session, connection) {
  let frameHasPixels = false;
  const handleDataRect = connection._handleDataRect.bind(connection);
  connection._handleDataRect = () => {
    const complete = handleDataRect();
    if (complete && connection._FBU.width > 0 && connection._FBU.height > 0) frameHasPixels = true;
    return complete;
  };
  const originalFramebufferUpdate = connection._framebufferUpdate.bind(connection);
  connection._framebufferUpdate = (...args) => {
    const complete = originalFramebufferUpdate(...args);
    if (!complete || !frameHasPixels) return complete;
    frameHasPixels = false;
    connection._display.flush().then(() => {
      if (active !== session) return;
      session.watchdog.frame();
      if (session.firstFrame) return;
      session.firstFrame = true;
      overlay.classList.add('hidden');
      const route = config.route === 'direct' ? '直连' : '跳板';
      setStatus(`已连接 · ${route} · ${connection._display.width} × ${connection._display.height}`);
      if (!viewOnly && document.activeElement === document.body) connection.focus({ preventScroll: true });
      if (session.manualRefresh) requestManualQualityRefresh(session);
    });
    return complete;
  };
}

function clipboardTextAllowed(text) {
  return typeof text === 'string' && new TextEncoder().encode(text).byteLength <= MAX_CLIPBOARD_BYTES;
}

function flushRemoteClipboard() {
  if (remoteClipboardQueued || pendingRemoteClipboard === null) return;
  remoteClipboardQueued = true;
  clipboardQueue = clipboardQueue.then(async () => {
    const text = pendingRemoteClipboard;
    const connection = rfb;
    pendingRemoteClipboard = null;
    if (!connection || !clipboardSharing || !clipboardTextAllowed(text)) return;
    await window.hustermVnc.clipboardWrite(text);
    if (rfb === connection) lastClipboardText = text;
  }).catch(() => {}).finally(() => {
    remoteClipboardQueued = false;
    if (pendingRemoteClipboard !== null) flushRemoteClipboard();
  });
}

function receiveRemoteClipboard(event) {
  const text = event.detail?.text;
  if (rfb !== this || !clipboardSharing || !clipboardTextAllowed(text)) return;
  pendingRemoteClipboard = text;
  flushRemoteClipboard();
}

async function sendLocalClipboard() {
  if (!clipboardSharing || clipboardPollQueued || !document.hasFocus() || !rfb || rfb._rfbConnectionState !== 'connected') return;
  clipboardPollQueued = true;
  clipboardQueue = clipboardQueue.then(async () => {
    if (!clipboardSharing || !document.hasFocus() || !rfb || rfb._rfbConnectionState !== 'connected') return;
    const connection = rfb;
    const text = await window.hustermVnc.clipboardRead();
    if (rfb !== connection || !clipboardSharing || !document.hasFocus() || !clipboardTextAllowed(text) || text === lastClipboardText) return;
    connection.clipboardPasteFrom(text);
    lastClipboardText = text;
  }).catch(() => {}).finally(() => { clipboardPollQueued = false; });
  await clipboardQueue;
}

function retireConnection() {
  if (!active) return;
  const { connection, watchdog, refreshTimer } = active;
  active = null;
  rfb = null;
  pendingRemoteClipboard = null;
  watchdog.stop();
  clearTimeout(refreshTimer);
  if (['connecting', 'connected'].includes(connection._rfbConnectionState)) connection.disconnect();
}

function connectionFailed(session, message, mayRetry = true) {
  if (active !== session) return;
  const retry = mayRetry && session.firstFrame && !retryUsed;
  retireConnection();
  overlay.classList.remove('hidden');
  if (retry) {
    retryUsed = true;
    // A renderer stall can originate in an asynchronously decoded H.264
    // frame. The recovery connection falls back to non-video encodings.
    if (message === '远程桌面未响应') safeMode = true;
    overlay.textContent = `${message}，正在重连…`;
    setStatus('正在重连…');
    retryTimer = setTimeout(connect, 750);
  } else {
    overlay.textContent = `${message}。可点击「重连」；若仍无法连接，请从主窗口重新打开桌面。`;
    setStatus(message, true);
  }
}

function showTunnelEnded() {
  tunnelEnded = true;
  clearTimeout(retryTimer);
  retireConnection();
  overlay.classList.remove('hidden');
  overlay.textContent = 'SSH 隧道已关闭，请从主窗口重新打开桌面。';
  setStatus('SSH 隧道已关闭', true);
  document.querySelector('#reconnect').disabled = true;
}

function connect() {
  if (tunnelEnded) return;
  clearTimeout(retryTimer);
  retireConnection();
  overlay.classList.remove('hidden');
  overlay.textContent = '正在建立远程桌面连接...';
  setStatus('正在连接...');
  let connection;
  try {
    if (!config?.wsUrl) throw new Error('查看器连接配置不可用');
    connection = new RFB(screen, config.wsUrl, { credentials: { password: config.password || '' } });
  } catch (error) {
    overlay.textContent = error.message;
    setStatus('连接失败', true);
    return;
  }
  const session = { connection, firstFrame: false, authFailure: '' };
  session.watchdog = createDesktopWatchdog({
    probe: () => RFB.messages.fbUpdateRequest(connection._sock, false, 0, 0, 1, 1),
    fail: message => connectionFailed(session, message)
  });
  active = session;
  rfb = connection;
  observeFrames(session, connection);
  connection.scaleViewport = scaleViewport;
  connection.resizeSession = false;
  connection.showDotCursor = true;
  connection.viewOnly = viewOnly;
  configureQuality();
  connection.addEventListener('connect', () => {
    if (active !== session) return;
    session.watchdog.connected();
    setStatus('等待首帧...');
    overlay.textContent = '正在等待远程桌面首帧...';
    lastClipboardText = null;
    sendLocalClipboard();
  });
  connection.addEventListener('disconnect', () => {
    connectionFailed(session, session.authFailure || '连接中断', !session.authFailure);
  });
  const authenticationFailed = message => {
    session.authFailure = message;
    queueMicrotask(() => connectionFailed(session, message, false));
  };
  connection.addEventListener('securityfailure', () => authenticationFailed('VNC 身份验证失败'));
  connection.addEventListener('credentialsrequired', () => authenticationFailed('VNC 需要额外的凭据'));
  connection.addEventListener('clipboard', receiveRemoteClipboard);
}

qualityButtons.forEach(button => button.addEventListener('click', () => {
  if (selectedQuality === button.dataset.quality) return;
  selectedQuality = button.dataset.quality;
  qualityButtons.forEach(item => setPressed(item, item === button));
  configureQuality();
  if (active?.connection._rfbConnectionState === 'connected') {
    active.manualRefresh = ['hd', 'lossless'].includes(selectedQuality);
    requestManualQualityRefresh(active);
  }
}));
document.querySelector('#scale').addEventListener('click', event => {
  scaleViewport = !scaleViewport;
  if (rfb) rfb.scaleViewport = scaleViewport;
  setPressed(event.currentTarget, scaleViewport);
  event.currentTarget.querySelector('span').textContent = scaleViewport ? '适应窗口' : '原始尺寸';
});
document.querySelector('#view-only').addEventListener('click', event => {
  viewOnly = !viewOnly;
  if (rfb) rfb.viewOnly = viewOnly;
  setPressed(event.currentTarget, viewOnly);
  event.currentTarget.querySelector('span').textContent = viewOnly ? '只读中' : '只读';
});
document.querySelector('#clipboard').addEventListener('click', event => {
  clipboardSharing = !clipboardSharing;
  lastClipboardText = null;
  pendingRemoteClipboard = null;
  setPressed(event.currentTarget, clipboardSharing);
  event.currentTarget.querySelector('span').textContent = clipboardSharing ? '已共享剪贴板' : '共享剪贴板';
  if (clipboardSharing) sendLocalClipboard();
});
document.querySelector('#reconnect').addEventListener('click', () => { retryUsed = false; connect(); });
document.querySelector('#fullscreen').addEventListener('click', () => {
  if (document.fullscreenElement) document.exitFullscreen();
  else document.documentElement.requestFullscreen?.();
});
document.querySelector('#close').addEventListener('click', () => window.hustermVnc.close());
const clipboardTimer = setInterval(sendLocalClipboard, 700);
const checkDesktop = () => active?.watchdog.poll();
const watchdogTimer = setInterval(checkDesktop, 2_000);
window.addEventListener('focus', () => { checkDesktop(); sendLocalClipboard(); });
window.addEventListener('beforeunload', () => {
  clearInterval(clipboardTimer);
  clearInterval(watchdogTimer);
  clearTimeout(retryTimer);
  retireConnection();
});

try {
  window.hustermVnc.onTunnelEnded(showTunnelEnded);
  config = await window.hustermVnc.config();
  if (config?.sessionName) {
    const title = document.querySelector('.title');
    title.textContent = title.title = config.sessionName;
    document.title = `${config.sessionName} · HUSTerm 远程桌面`;
  }
  selectedQuality = config?.quality || selectedQuality;
  qualityButtons.forEach(button => setPressed(button, button.dataset.quality === selectedQuality));
  if (config?.tunnelEnded) showTunnelEnded();
  else connect();
} catch (error) {
  overlay.textContent = error.message;
  setStatus('连接失败', true);
}
