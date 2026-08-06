const dgram = require('node:dgram');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const OPCODE = { RRQ: 1, WRQ: 2, DATA: 3, ACK: 4, ERROR: 5 };
const BLOCK_SIZE = 512;
const MAX_UPLOAD_BYTES = 1024 * 1024 * 1024;
const DEFAULT_MAX_TRANSFERS = 32;

function makePacket(opcode, block, payload = Buffer.alloc(0)) {
  const header = Buffer.alloc(4);
  header.writeUInt16BE(opcode, 0);
  header.writeUInt16BE(block, 2);
  return Buffer.concat([header, payload]);
}

function makeError(code, message) {
  const header = Buffer.alloc(4);
  header.writeUInt16BE(OPCODE.ERROR, 0);
  header.writeUInt16BE(code, 2);
  return Buffer.concat([header, Buffer.from(String(message)), Buffer.from([0])]);
}

function parseRequest(packet) {
  if (!Buffer.isBuffer(packet) || packet.length < 6) throw new Error('Malformed TFTP request');
  const opcode = packet.readUInt16BE(0);
  if (![OPCODE.RRQ, OPCODE.WRQ].includes(opcode)) throw new Error('Unsupported TFTP request');
  const firstZero = packet.indexOf(0, 2);
  const secondZero = firstZero < 0 ? -1 : packet.indexOf(0, firstZero + 1);
  if (firstZero < 3 || secondZero < firstZero + 2) throw new Error('Malformed TFTP request');
  const filename = packet.subarray(2, firstZero).toString('utf8');
  const mode = packet.subarray(firstZero + 1, secondZero).toString('ascii').toLowerCase();
  if (mode !== 'octet') throw new Error('Only octet mode is supported');
  return { opcode, filename };
}

function containedPath(root, filename, write = false) {
  const rootPath = fs.realpathSync(root);
  const normalized = String(filename).replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized || normalized.includes('\0')) throw new Error('Invalid TFTP path');
  const candidate = path.resolve(rootPath, normalized);
  if (candidate !== rootPath && !candidate.startsWith(`${rootPath}${path.sep}`)) throw new Error('TFTP path escapes the server root');
  if (write) {
    const parent = fs.realpathSync(path.dirname(candidate));
    if (parent !== rootPath && !parent.startsWith(`${rootPath}${path.sep}`)) throw new Error('TFTP upload path escapes the server root');
    return candidate;
  }
  const real = fs.realpathSync(candidate);
  if (real !== rootPath && !real.startsWith(`${rootPath}${path.sep}`)) throw new Error('TFTP file escapes the server root');
  if (!fs.statSync(real).isFile()) throw new Error('TFTP target is not a file');
  return real;
}

class TftpServer {
  constructor({ root, host = '127.0.0.1', port = 69, timeout = 1000, retries = 5, maxTransfers = DEFAULT_MAX_TRANSFERS, onLog = () => {}, fileSystem = fs }) {
    this.root = fs.realpathSync(root);
    this.host = host;
    this.port = Number(port);
    this.timeout = timeout;
    this.retries = retries;
    this.onLog = onLog;
    this.fileSystem = fileSystem;
    if (!Number.isInteger(maxTransfers) || maxTransfers < 1 || maxTransfers > 1024) throw new Error('Invalid TFTP transfer limit');
    this.maxTransfers = maxTransfers;
    this.socket = null;
    this.startReject = null;
    this.transfers = new Set();
    this.pendingTransfers = new Set();
  }

  start() {
    if (this.socket) return Promise.resolve(this.address());
    const socket = dgram.createSocket('udp4');
    this.socket = socket;
    socket.on('message', (packet, peer) => this.handleRequest(packet, peer));
    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = error => {
        if (settled) return;
        settled = true;
        this.startReject = null;
        try { socket.close(); } catch { /* Socket may not be bound. */ }
        if (this.socket === socket) this.socket = null;
        reject(error);
      };
      this.startReject = fail;
      socket.once('error', fail);
      socket.bind(this.port, this.host, () => {
        if (this.socket !== socket) return fail(new Error('TFTP server start was cancelled'));
        settled = true;
        this.startReject = null;
        socket.removeListener('error', fail);
        socket.on('error', error => this.onLog(`TFTP server error: ${error.message}`));
        this.onLog(`TFTP listening on ${this.host}:${socket.address().port}`);
        resolve(this.address());
      });
    });
  }

  address() {
    return this.socket?.address() || null;
  }

  handleRequest(packet, peer) {
    let request;
    try {
      request = parseRequest(packet);
      if (request.opcode === OPCODE.RRQ) this.startRead(request.filename, peer);
      else this.startWrite(request.filename, peer);
    } catch (error) {
      this.socket?.send(makeError(4, error.message), peer.port, peer.address);
      this.onLog(`Rejected TFTP request from ${peer.address}:${peer.port}: ${error.message}`);
    }
  }

  reserveTransfer(peer) {
    if (!this.socket) return null;
    if (this.pendingTransfers.size + this.transfers.size >= this.maxTransfers) {
      this.socket.send(makeError(0, 'Server transfer limit reached'), peer.port, peer.address);
      this.onLog(`Rejected TFTP request from ${peer.address}:${peer.port}: transfer limit reached`);
      return null;
    }
    const reservation = Symbol('tftp-transfer');
    this.pendingTransfers.add(reservation);
    return reservation;
  }

  createTransfer(peer, reservation) {
    if (!this.pendingTransfers.delete(reservation) || !this.socket) return null;
    const socket = dgram.createSocket('udp4');
    this.transfers.add(socket);
    socket.on('error', error => { this.onLog(`TFTP transfer error: ${error.message}`); this.closeTransfer(socket); });
    socket.accepts = packetPeer => packetPeer.address === peer.address && packetPeer.port === peer.port;
    socket.bind(0, this.host);
    return socket;
  }

  closeTransfer(socket) {
    if (!this.transfers.delete(socket)) return;
    clearTimeout(socket.hustermTimer);
    socket.hustermClosed = true;
    try { socket.close(); } catch { /* Transfer already closed. */ }
  }

  sendTransfer(socket, packet, peer) {
    if (!this.transfers.has(socket) || socket.hustermClosed) return false;
    try {
      socket.send(packet, peer.port, peer.address);
      return true;
    } catch (error) {
      this.onLog(`TFTP transfer send error: ${error.message}`);
      this.closeTransfer(socket);
      return false;
    }
  }

  startRead(filename, peer) {
    let filePath;
    try { filePath = containedPath(this.root, filename); }
    catch (error) { this.socket?.send(makeError(error.code === 'ENOENT' ? 1 : 2, error.message), peer.port, peer.address); return; }
    const reservation = this.reserveTransfer(peer);
    if (!reservation) return;
    this.fileSystem.open(filePath, 'r', (openError, fd) => {
      if (openError) {
        this.pendingTransfers.delete(reservation);
        this.socket?.send(makeError(openError.code === 'ENOENT' ? 1 : 2, openError.message), peer.port, peer.address);
        return;
      }
      const socket = this.createTransfer(peer, reservation);
      if (!socket) { this.fileSystem.close(fd, () => {}); return; }
      let block = 1;
      let offset = 0;
      let attempts = 0;
      let currentPacket = null;
      let currentLength = 0;
      let closed = false;
      const closeFile = () => {
        if (closed) return;
        closed = true;
        this.fileSystem.close(fd, () => {});
      };
      const sendCurrent = () => {
        if (!currentPacket) return;
        if (!this.sendTransfer(socket, currentPacket, peer)) return;
        clearTimeout(socket.hustermTimer);
        socket.hustermTimer = setTimeout(() => {
          attempts += 1;
          if (attempts > this.retries) return this.closeTransfer(socket);
          sendCurrent();
        }, this.timeout);
      };
      const readBlock = () => {
        const buffer = Buffer.allocUnsafe(BLOCK_SIZE);
        this.fileSystem.read(fd, buffer, 0, BLOCK_SIZE, offset, (readError, bytesRead) => {
          if (!this.transfers.has(socket) || socket.hustermClosed) return;
          if (readError) {
            this.sendTransfer(socket, makeError(2, readError.message), peer);
            return this.closeTransfer(socket);
          }
          currentLength = bytesRead;
          currentPacket = makePacket(OPCODE.DATA, block, buffer.subarray(0, bytesRead));
          sendCurrent();
        });
      };
      socket.on('message', (packet, packetPeer) => {
        if (!socket.accepts(packetPeer) || packet.length < 4 || packet.readUInt16BE(0) !== OPCODE.ACK || packet.readUInt16BE(2) !== block) return;
        clearTimeout(socket.hustermTimer);
        if (currentLength < BLOCK_SIZE) {
          this.onLog(`TFTP sent ${filename} to ${peer.address}:${peer.port} (${offset + currentLength} bytes)`);
          return this.closeTransfer(socket);
        }
        offset += currentLength;
        block = (block + 1) & 0xffff;
        attempts = 0;
        currentPacket = null;
        readBlock();
      });
      socket.once('close', closeFile);
      socket.on('listening', readBlock);
    });
  }

  startWrite(filename, peer) {
    let target;
    try { target = containedPath(this.root, filename, true); }
    catch (error) { this.socket?.send(makeError(2, error.message), peer.port, peer.address); return; }
    if (fs.existsSync(target)) {
      this.socket?.send(makeError(6, 'File already exists'), peer.port, peer.address);
      return;
    }
    const reservation = this.reserveTransfer(peer);
    if (!reservation) return;
    const temporary = `${target}.husterm-${crypto.randomUUID()}.part`;
    const socket = this.createTransfer(peer, reservation);
    if (!socket) return;
    const stream = fs.createWriteStream(temporary, { flags: 'wx', mode: 0o600 });
    socket.hustermStream = stream;
    let expectedBlock = 1;
    let bytes = 0;
    let finishing = false;
    let committed = false;
    let finalBlock = null;
    let attempts = 0;
    const cleanup = () => { if (!committed) fs.rmSync(temporary, { force: true }); };
    stream.once('close', cleanup);
    const sendAck = block => this.sendTransfer(socket, makePacket(OPCODE.ACK, block), peer);
    const armTimeout = () => {
      clearTimeout(socket.hustermTimer);
      socket.hustermTimer = setTimeout(() => {
        attempts += 1;
        if (attempts > this.retries) { stream.destroy(); this.closeTransfer(socket); }
        else { sendAck((expectedBlock - 1) & 0xffff); armTimeout(); }
      }, this.timeout);
    };
    stream.on('error', error => { this.sendTransfer(socket, makeError(3, error.message), peer); this.closeTransfer(socket); });
    socket.on('message', (packet, packetPeer) => {
      if (!socket.accepts(packetPeer) || packet.length < 4 || packet.readUInt16BE(0) !== OPCODE.DATA) return;
      const block = packet.readUInt16BE(2);
      if (committed) { if (block === finalBlock) sendAck(block); return; }
      if (finishing) return;
      if (block === ((expectedBlock - 1) & 0xffff)) return sendAck(block);
      if (block !== expectedBlock) return;
      const chunk = packet.subarray(4);
      bytes += chunk.length;
      if (bytes > MAX_UPLOAD_BYTES) {
        this.sendTransfer(socket, makeError(3, 'Upload exceeds 1 GB limit'), peer);
        stream.destroy(); return this.closeTransfer(socket);
      }
      stream.write(chunk, error => {
        if (error) return;
        if (chunk.length < BLOCK_SIZE) {
          finishing = true;
          finalBlock = block;
          clearTimeout(socket.hustermTimer);
          stream.end(() => {
            try {
              fs.linkSync(temporary, target);
              committed = true;
              fs.rmSync(temporary, { force: true });
              sendAck(block);
              this.onLog(`TFTP received ${filename} from ${peer.address}:${peer.port} (${bytes} bytes)`);
              socket.hustermTimer = setTimeout(() => this.closeTransfer(socket), this.timeout);
            } catch (renameError) {
              this.sendTransfer(socket, makeError(renameError.code === 'EEXIST' ? 6 : 3, renameError.code === 'EEXIST' ? 'File already exists' : renameError.message), peer);
              cleanup();
              this.closeTransfer(socket);
            }
          });
        } else {
          sendAck(block);
          expectedBlock = (expectedBlock + 1) & 0xffff;
          attempts = 0;
          armTimeout();
        }
      });
    });
    socket.on('listening', () => { sendAck(0); armTimeout(); });
    socket.once('close', () => {
      if (!stream.destroyed) stream.destroy();
    });
  }

  stop() {
    this.pendingTransfers.clear();
    for (const transfer of [...this.transfers]) this.closeTransfer(transfer);
    const cancelStart = this.startReject;
    this.startReject = null;
    if (cancelStart) cancelStart(new Error('TFTP server start was cancelled'));
    if (this.socket) {
      try { this.socket.close(); } catch { /* Server already closed. */ }
      this.socket = null;
    }
  }

  kill() { this.stop(); }
}

module.exports = { TftpServer, OPCODE, BLOCK_SIZE, parseRequest, containedPath, makePacket };
