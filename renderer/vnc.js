import RFB from '../node_modules/@novnc/novnc/core/rfb.js';
import { encodings } from '../node_modules/@novnc/novnc/core/encodings.js';

const screen = document.querySelector('#screen');
const status = document.querySelector('#status');
const overlay = document.querySelector('#overlay');
const qualityProfiles = {
  smooth: { qualityLevel: 4, compressionLevel: 1, encoding: 'tight' },
  balanced: { qualityLevel: 6, compressionLevel: 3, encoding: 'tight' },
  hd: { qualityLevel: 9, compressionLevel: 6, encoding: 'tight' },
  lossless: { qualityLevel: 9, compressionLevel: 6, encoding: 'zrle' }
};
let config;
let rfb;
let selectedQuality = 'balanced';
let firstFrameSeen = false;
let lastClipboardText = null;
let clipboardSharing = false;
let clipboardPollQueued = false;
let remoteClipboardQueued = false;
let pendingRemoteClipboard = null;
let clipboardQueue = Promise.resolve();
const MAX_CLIPBOARD_BYTES = 1024 * 1024;
const sendClientEncodings = RFB.messages.clientEncodings;

RFB.messages.clientEncodings = (socket, values) => {
  const encoding = selectedQuality === 'lossless' && !firstFrameSeen ? 'tight' : qualityProfiles[selectedQuality]?.encoding;
  if (encoding !== 'zrle') return sendClientEncodings(socket, values);
  const preferred = [
    encodings.encodingCopyRect, encodings.encodingZRLE, encodings.encodingHextile,
    encodings.encodingZlib, encodings.encodingRaw
  ];
  const preferredSet = new Set(preferred);
  const reordered = [...preferred.filter(value => values.includes(value)), ...values.filter(value => !preferredSet.has(value))];
  return sendClientEncodings(socket, reordered);
};

function setStatus(value, error = false) {
  status.textContent = value;
  status.style.color = error ? '#ef7d83' : '#9aa8ad';
}

function configureQuality() {
  if (!rfb) return;
  const profile = qualityProfiles[selectedQuality];
  rfb.qualityLevel = profile.qualityLevel;
  rfb.compressionLevel = selectedQuality === 'lossless' && !firstFrameSeen ? 2 : profile.compressionLevel;
  if (rfb._rfbConnectionState === 'connected') rfb._sendEncodings();
}

function finishFirstFrame(connection) {
  if (firstFrameSeen || rfb !== connection) return;
  firstFrameSeen = true;
  Promise.resolve(connection._display?.flush?.()).catch(() => {}).then(() => new Promise(resolve => requestAnimationFrame(resolve))).then(() => {
    if (rfb !== connection) return;
    overlay.classList.add('hidden');
    const canvas = screen.querySelector('canvas');
    const route = config.route === 'direct' ? '直连' : '跳板';
    setStatus(`已连接 ${canvas?.width || 0}x${canvas?.height || 0} · ${route}`);
    configureQuality();
  });
}

function observeFirstFrame(connection) {
  const originalFramebufferUpdate = connection._framebufferUpdate.bind(connection);
  connection._framebufferUpdate = (...args) => {
    const complete = originalFramebufferUpdate(...args);
    if (complete && connection._FBU?.rects === 0) finishFirstFrame(connection);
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
    pendingRemoteClipboard = null;
    if (!clipboardSharing || !clipboardTextAllowed(text)) return;
    await window.hustermVnc.clipboardWrite(text);
    lastClipboardText = text;
  }).catch(() => {}).finally(() => {
    remoteClipboardQueued = false;
    if (pendingRemoteClipboard !== null) flushRemoteClipboard();
  });
}

function receiveRemoteClipboard(event) {
  const text = event.detail?.text;
  if (!clipboardSharing || !clipboardTextAllowed(text)) return;
  pendingRemoteClipboard = text;
  flushRemoteClipboard();
}

async function sendLocalClipboard() {
  if (!clipboardSharing || clipboardPollQueued || !document.hasFocus() || !rfb || rfb._rfbConnectionState !== 'connected') return;
  clipboardPollQueued = true;
  clipboardQueue = clipboardQueue.then(async () => {
    if (!clipboardSharing || !document.hasFocus() || !rfb || rfb._rfbConnectionState !== 'connected') return;
    const text = await window.hustermVnc.clipboardRead();
    if (!clipboardTextAllowed(text) || text === lastClipboardText) return;
    rfb.clipboardPasteFrom(text);
    lastClipboardText = text;
  }).catch(() => {}).finally(() => { clipboardPollQueued = false; });
  await clipboardQueue;
}

function connect() {
  if (!config?.wsUrl) throw new Error('查看器连接配置不可用');
  if (rfb) {
    try { rfb.disconnect(); } catch {}
  }
  overlay.classList.remove('hidden');
  overlay.textContent = '正在建立远程桌面连接...';
  setStatus('正在连接...');
  firstFrameSeen = false;
  rfb = new RFB(screen, config.wsUrl, { credentials: { password: config.password || '' } });
  observeFirstFrame(rfb);
  rfb.scaleViewport = true;
  rfb.resizeSession = false;
  rfb.showDotWhenNoCursor = true;
  rfb.viewOnly = false;
  configureQuality();
  rfb.addEventListener('connect', () => {
    setStatus('等待首帧...');
    lastClipboardText = null;
    sendLocalClipboard();
  });
  rfb.addEventListener('disconnect', event => {
    overlay.classList.remove('hidden');
    setStatus(event.detail?.clean ? '已断开' : '连接中断', !event.detail?.clean);
  });
  rfb.addEventListener('credentialsrequired', () => setStatus('等待 VNC 密码...'));
  rfb.addEventListener('clipboard', receiveRemoteClipboard);
}

document.querySelectorAll('[data-quality]').forEach(button => button.addEventListener('click', () => {
  selectedQuality = button.dataset.quality;
  document.querySelectorAll('[data-quality]').forEach(item => item.classList.toggle('active', item === button));
  configureQuality();
}));
document.querySelector('#scale').addEventListener('click', event => {
  if (!rfb) return;
  rfb.scaleViewport = !rfb.scaleViewport;
  event.currentTarget.classList.toggle('active', rfb.scaleViewport);
  event.currentTarget.textContent = rfb.scaleViewport ? '缩放' : '原始尺寸';
});
document.querySelector('#view-only').addEventListener('click', event => {
  if (!rfb) return;
  rfb.viewOnly = !rfb.viewOnly;
  event.currentTarget.classList.toggle('active', rfb.viewOnly);
  event.currentTarget.textContent = rfb.viewOnly ? '只读中' : '只读';
});
document.querySelector('#clipboard').addEventListener('click', event => {
  clipboardSharing = !clipboardSharing;
  lastClipboardText = null;
  pendingRemoteClipboard = null;
  event.currentTarget.classList.toggle('active', clipboardSharing);
  event.currentTarget.textContent = clipboardSharing ? '剪贴板已共享' : '共享剪贴板';
  if (clipboardSharing) sendLocalClipboard();
});
document.querySelector('#reconnect').addEventListener('click', connect);
document.querySelector('#fullscreen').addEventListener('click', () => document.documentElement.requestFullscreen?.());
document.querySelector('#close').addEventListener('click', () => window.hustermVnc.close());
const clipboardTimer = setInterval(sendLocalClipboard, 700);
window.addEventListener('focus', sendLocalClipboard);
window.addEventListener('beforeunload', () => { clearInterval(clipboardTimer); try { rfb?.disconnect(); } catch {} });

try {
  config = await window.hustermVnc.config();
  selectedQuality = config?.quality || selectedQuality;
  document.querySelectorAll('[data-quality]').forEach(button => button.classList.toggle('active', button.dataset.quality === selectedQuality));
  connect();
} catch (error) {
  overlay.textContent = error.message;
  setStatus('连接失败', true);
}
