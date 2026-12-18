const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const { createServer } = require('node:net');
const { WebSocket } = require('ws');
const { bridgeDesktopConnection, openDesktopBridge } = require('../electron/desktop-bridge');

class Peer extends EventEmitter {
  writable = true;
  writableLength = 0;
  readyState = WebSocket.OPEN;
  bufferedAmount = 0;
  paused = false;
  pingCount = 0;
  destroyed = 0;
  terminated = 0;
  writeResult = true;
  writes = [];
  sends = [];

  setNoDelay() {}
  pause() { this.paused = true; }
  resume() { this.paused = false; }
  write(data) { this.writes.push(data.toString()); return this.writeResult; }
  send(data, options, callback) { this.sends.push({ data: data.toString(), options, callback }); }
  ping() { this.pingCount += 1; this.emit('ping'); }
  destroy() { this.destroyed += 1; this.emit('destroyed'); }
  terminate() { this.terminated += 1; }
}

test('desktop bridge applies backpressure in both directions without dropping data', () => {
  const ws = new Peer();
  const tcp = new Peer();
  const close = bridgeDesktopConnection(ws, tcp, { highWater: 1024, lowWater: 256 });
  ws.bufferedAmount = 1024;
  tcp.emit('data', Buffer.from('screen'));
  assert.equal(tcp.paused, true);
  assert.equal(ws.sends[0].data, 'screen');
  assert.deepEqual(ws.sends[0].options, { binary: true, compress: false });
  ws.bufferedAmount = 256;
  ws.sends[0].callback();
  assert.equal(tcp.paused, false);

  tcp.writeResult = false;
  ws.emit('message', Buffer.from('input'), true);
  assert.equal(ws.paused, true);
  assert.deepEqual(tcp.writes, ['input']);
  tcp.emit('drain');
  assert.equal(ws.paused, false);
  close();
  ws.emit('error', new Error('late socket error'));
  assert.equal(tcp.destroyed, 1);
  assert.equal(ws.terminated, 1);
});

test('idle websocket pongs keep the bridge open; missing pongs close both peers', { timeout: 1000 }, async t => {
  const ws = new Peer();
  const tcp = new Peer();
  const close = bridgeDesktopConnection(ws, tcp, { pingMs: 5 });
  t.after(close);
  // Keep a ref'ed timer for the test: production heartbeat timers are unref'ed.
  const timeout = setTimeout(() => tcp.emit('error', new Error('Bridge heartbeat did not resolve')), 500);
  t.after(() => clearTimeout(timeout));
  const healthy = new Promise(resolve => {
    ws.on('ping', function echo() {
      ws.emit('pong');
      if (ws.pingCount === 3) { ws.off('ping', echo); resolve(); }
    });
  });
  const expectClose = once(tcp, 'destroyed');
  // The first three pings receive a pong; afterward the peer goes silent.
  await Promise.race([healthy, expectClose]);
  assert.equal(ws.pingCount, 3);
  assert.equal(tcp.destroyed, 0);
  await expectClose;
  assert.equal(tcp.destroyed, 1);
  assert.equal(ws.terminated, 1);
  assert.equal(ws.pingCount, 5);
});

test('a stalled input queue times out without waiting for a websocket pong', { timeout: 1000 }, async () => {
  const ws = new Peer();
  const tcp = new Peer();
  bridgeDesktopConnection(ws, tcp, { stallMs: 10 });
  tcp.writeResult = false;
  ws.emit('message', Buffer.from('input'), true);
  await new Promise(resolve => setTimeout(resolve, 35));
  assert.equal(tcp.destroyed, 1);
  assert.equal(ws.terminated, 1);
});

test('opening a replacement desktop connection releases the previous TCP and websocket peers', { timeout: 2000 }, async t => {
  const server = createServer();
  t.after(() => server.close());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const bridge = openDesktopBridge({ host: '127.0.0.1', port: server.address().port }, '/vnc/test');
  t.after(bridge.close);
  const port = await bridge.ready;
  const firstPeer = once(server, 'connection');
  const first = new WebSocket(`ws://127.0.0.1:${port}/vnc/test`);
  t.after(() => first.terminate());
  const firstOpen = once(first, 'open');
  const [firstTcp] = await firstPeer;
  firstTcp.resume();
  await firstOpen;
  const firstClosed = Promise.all([once(first, 'close'), once(firstTcp, 'close')]);
  const replacementPeer = once(server, 'connection');
  const replacement = new WebSocket(`ws://127.0.0.1:${port}/vnc/test`);
  t.after(() => replacement.terminate());
  const [replacementTcp] = await replacementPeer;
  replacementTcp.resume();
  await firstClosed;
  const message = once(replacement, 'message');
  replacementTcp.write('screen data');
  assert.equal((await message)[0].toString(), 'screen data');
  const replacementClosed = Promise.all([once(replacement, 'close'), once(replacementTcp, 'close')]);
  bridge.close();
  await replacementClosed;
});
