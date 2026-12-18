const net = require('node:net');
const { WebSocket, WebSocketServer } = require('ws');

const MAX_PAYLOAD = 8 * 1024 * 1024;
const HIGH_WATER = 512 * 1024;
const LOW_WATER = 128 * 1024;
const STALL_MS = 20_000;
const PING_MS = 15_000;

function bridgeDesktopConnection(ws, tcp, options = {}) {
  const { highWater = HIGH_WATER, lowWater = LOW_WATER, stallMs = STALL_MS, pingMs = PING_MS, onClose } = options;
  let closed = false;
  let downloadTimer;
  let uploadTimer;
  let missedPongs = 0;

  function close() {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    clearTimeout(downloadTimer);
    clearTimeout(uploadTimer);
    tcp.destroy();
    ws.terminate();
    onClose?.();
  }

  const heartbeat = setInterval(() => {
    if (ws.readyState !== WebSocket.OPEN) return close();
    // Pausing reads also pauses pong handling. The pressure timer covers that
    // case, and a local pong alone can't establish remote desktop health.
    if (uploadTimer || downloadTimer) return;
    if (missedPongs >= 2) return close();
    missedPongs += 1;
    ws.ping(error => { if (error) close(); });
  }, pingMs);
  heartbeat.unref();

  tcp.setNoDelay(true);
  ws.on('pong', () => { missedPongs = 0; });
  tcp.on('data', data => {
    if (ws.readyState !== WebSocket.OPEN) return close();
    ws.send(data, { binary: true, compress: false }, error => {
      if (closed) return;
      if (error) return close();
      if (downloadTimer && ws.bufferedAmount <= lowWater) {
        clearTimeout(downloadTimer);
        downloadTimer = undefined;
        missedPongs = 0;
        tcp.resume();
      }
    });
    if (!closed && !downloadTimer && ws.bufferedAmount >= highWater) {
      tcp.pause();
      downloadTimer = setTimeout(close, stallMs).unref();
    }
  });
  ws.on('message', (data, isBinary) => {
    if (closed) return;
    // A burst of messages already read by ws may still arrive after pause().
    if (!isBinary || !tcp.writable || tcp.writableLength + data.length > MAX_PAYLOAD) return close();
    if (!tcp.write(data) && !uploadTimer) {
      ws.pause();
      uploadTimer = setTimeout(close, stallMs).unref();
    }
  });
  tcp.on('drain', () => {
    if (closed || !uploadTimer) return;
    clearTimeout(uploadTimer);
    uploadTimer = undefined;
    missedPongs = 0;
    ws.resume();
  });
  tcp.on('error', close);
  tcp.on('close', close);
  ws.on('error', close);
  ws.on('close', close);
  return close;
}

function openDesktopBridge(endpoint, path) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, path, maxPayload: MAX_PAYLOAD, perMessageDeflate: false });
  const ready = new Promise((resolve, reject) => {
    server.once('listening', () => resolve(server.address().port));
    server.on('error', reject);
    server.once('close', () => reject(new Error('Local desktop bridge closed before it was ready')));
  });
  let closeConnection;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    closeConnection?.();
    server.close();
  };
  server.on('connection', ws => {
    if (closed) return ws.terminate();
    closeConnection?.();
    closeConnection = bridgeDesktopConnection(ws, net.connect(endpoint.port, endpoint.host), {
      onClose: () => { closeConnection = undefined; }
    });
  });
  return { ready, close };
}

module.exports = { bridgeDesktopConnection, openDesktopBridge };
