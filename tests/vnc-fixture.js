const net = require('node:net');
const { once } = require('node:events');

// Minimal loopback RFB 3.8 peer. One raw rectangle, then an intentionally
// static desktop. Leave noVNC, Electron IPC and the WebSocket bridge intact.
async function startDesktopPeer(t, { fullHD = false } = {}) {
  const width = fullHD ? 1920 : 64, height = fullHD ? 1080 : 48;
  const peers = [];
  const server = net.createServer(socket => {
    const peer = { socket, clicks: 0, requests: 0, probes: 0, fullFrames: 0, encodings: [], stalled: false };
    peers.push(peer);
    socket.on('error', () => socket.destroy());
    socket.write('RFB 003.008\n');
    let pending = Buffer.alloc(0);
    const handshake = [
      [12, Buffer.from([1, 1])], // No authentication for this local fixture
      [1, Buffer.alloc(4)],
      [1, Buffer.from([width >> 8, width & 255, height >> 8, height & 255, 32, 24, 0, 1, 0, 255, 0, 255, 0, 255,
        16, 8, 0, 0, 0, 0, 0, 0, 0, 4, ...Buffer.from('Test')])]
    ];
    socket.on('data', chunk => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length) {
        if (handshake.length) {
          const [size, reply] = handshake[0];
          if (pending.length < size) return;
          pending = pending.subarray(size);
          handshake.shift();
          socket.write(reply);
          continue;
        }
        const type = pending[0];
        if (type === 2 && pending.length < 4) return;
        const size = type === 2 ? 4 + 4 * pending.readUInt16BE(2) : { 0: 20, 3: 10, 4: 8, 5: 6 }[type];
        if (!size) return socket.destroy();
        if (pending.length < size) return;
        if (type === 2) {
          const list = [];
          for (let offset = 4; offset < size; offset += 4) list.push(pending.readInt32BE(offset));
          peer.encodings.push(list);
        }
        if (type === 5 && (pending[1] & 1)) {
          peer.clicks++;
          // A tiny visible response to a click. Don't let a later update
          // overtake a pending full frame on the ordered RFB byte stream.
          if (fullHD && !peer.stalled) socket.write(Buffer.from([0,0,0,1, 0,0,0,0, 0,4,0,4, 0,0,0,0, ...Buffer.alloc(64, 214)]));
        }
        if (type === 3) {
          peer.requests++;
          if (!pending[1]) {
            const w = pending.readUInt16BE(6), h = pending.readUInt16BE(8);
            if (w === 1 && h === 1) peer.probes++;
            if (w === width && h === height) peer.fullFrames++;
            if (!peer.stalled && w <= width && h <= height) {
              const header = Buffer.alloc(16);
              header.writeUInt16BE(1, 2);
              pending.copy(header, 4, 2, 10);
              if (fullHD && peer.fullFrames === 1 && w === width && peer.encodings.at(-1)?.includes(7)) {
                header.writeInt32BE(7, 12); // Tight solid fill
                socket.write(Buffer.concat([header, Buffer.from([0x80, 31, 46, 65])]));
              } else {
                socket.write(Buffer.concat([header, Buffer.alloc(w * h * 4, 127)]));
              }
            }
          }
        }
        pending = pending.subarray(size);
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    for (const peer of peers) peer.socket.destroy();
  });
  return { peers, port: server.address().port };
}

module.exports = { startDesktopPeer };
