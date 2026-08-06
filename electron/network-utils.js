function validatePortRange(start, end) {
  const first = Number(start);
  const last = Number(end);
  if (!Number.isInteger(first) || !Number.isInteger(last) || first < 1 || last > 65535 || first > last) {
    throw new Error('Invalid port range');
  }
  if (last - first > 4095) throw new Error('Port scan range is limited to 4096 ports');
  return { start: first, end: last };
}

function parseMacAddress(value) {
  const compact = String(value).replace(/[:-]/g, '').toLowerCase();
  if (!/^[0-9a-f]{12}$/.test(compact)) throw new Error('Invalid MAC address');
  return Buffer.from(compact, 'hex');
}

function createMagicPacket(macAddress) {
  const mac = parseMacAddress(macAddress);
  return Buffer.concat([Buffer.alloc(6, 0xff), ...Array.from({ length: 16 }, () => mac)]);
}

module.exports = { validatePortRange, parseMacAddress, createMagicPacket };
