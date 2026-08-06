const { validateSessionSchema } = require('./session-importers');

const BASIC_UNSAVED_SESSION_FIELDS = new Set(['type', 'name', 'host', 'port', 'username']);

function resolveSessionForExecution(data, input, allowedTypes = ['ssh', 'sftp']) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid session execution request');
  if (input.id) {
    const stored = data.sessions.find(session => session.id === input.id);
    if (!stored) throw new Error('Stored session does not exist');
    if (stored.requiresReview) throw new Error('Session requires review before execution');
    const session = validateSessionSchema(structuredClone(stored));
    if (!allowedTypes.includes(session.type)) throw new Error('Session type is not allowed for this execution path');
    return session;
  }
  for (const [key, value] of Object.entries(input)) {
    if (!BASIC_UNSAVED_SESSION_FIELDS.has(key) && value !== undefined && value !== '' && value !== false) {
      throw new Error('Unsaved quick connections cannot use advanced execution settings');
    }
  }
  const session = validateSessionSchema(input);
  if (!allowedTypes.includes(session.type)) throw new Error('Invalid quick connection type');
  return session;
}

function resolveTunnelForExecution(data, input) {
  if (!input?.id) throw new Error('Tunnel must be saved before execution');
  const stored = data.tunnels.find(tunnel => tunnel.id === input.id);
  if (!stored) throw new Error('Stored tunnel does not exist');
  if (stored.requiresReview) throw new Error('Tunnel requires review before execution');
  return structuredClone(stored);
}

function resolveTunnelExecution(data, input) {
  const tunnel = resolveTunnelForExecution(data, input);
  const session = resolveSessionForExecution(data, { id: tunnel.sessionId }, ['ssh', 'sftp']);
  return { tunnel, session };
}

function deriveDesktopSessionForExecution(data, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid remote desktop request');
  if (!['rdp', 'vnc'].includes(input.type)) throw new Error('Unsupported remote desktop type');
  if (typeof input.sessionId !== 'string' || !input.sessionId) throw new Error('Remote desktop requires a stored SSH session');
  const session = resolveSessionForExecution(data, { id: input.sessionId }, ['ssh', 'sftp']);
  return {
    ...session,
    type: input.type,
    port: input.type === 'rdp' ? 3389 : 5900,
    sshPort: session.port || 22,
    desktopViaSshSession: true
  };
}

module.exports = { resolveSessionForExecution, resolveTunnelForExecution, resolveTunnelExecution, deriveDesktopSessionForExecution };
