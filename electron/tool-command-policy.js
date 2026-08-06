const { validateSshHost, validateSshUsername } = require('./ssh-policy');
const { validatePortRange } = require('./network-utils');

function requireExecutable(executables, name) {
  const executable = executables[name];
  if (!executable) throw new Error(`${name} executable is unavailable`);
  return executable;
}

function boundedArgument(value, label, maximum = 1024) {
  const text = String(value || '').trim();
  if (text.length > maximum || text.includes('\0') || /[\r\n]/.test(text)) throw new Error(`Invalid ${label}`);
  return text;
}

function sessionPort(session, fallback) {
  return validatePortRange(session.port || fallback, session.port || fallback).start;
}

function resolveToolCommand(session, executables) {
  if (!session || typeof session !== 'object') throw new Error('Invalid tool session');
  if (session.type === 'rdp') {
    const host = validateSshHost(session.host);
    const username = boundedArgument(session.username, 'RDP username', 256);
    return {
      command: requireExecutable(executables, 'freerdp'),
      args: [`/v:${host}:${sessionPort(session, 3389)}`, ...(username ? [`/u:${username}`] : [])]
    };
  }
  if (session.type === 'telnet') {
    return {
      command: requireExecutable(executables, 'telnet'),
      args: [validateSshHost(session.host), String(sessionPort(session, 23))]
    };
  }
  if (session.type === 'rsh') {
    const username = session.username ? validateSshUsername(session.username) : '';
    const remoteCommand = boundedArgument(session.command, 'RSH command', 4096);
    return {
      command: requireExecutable(executables, 'rsh'),
      args: [validateSshHost(session.host), ...(username ? ['-l', username] : []), ...(remoteCommand ? [remoteCommand] : [])]
    };
  }
  if (session.type === 'mosh') {
    const host = validateSshHost(session.host);
    const username = session.username ? validateSshUsername(session.username) : '';
    return {
      command: requireExecutable(executables, 'mosh'),
      args: [`${username ? `${username}@` : ''}${host}`]
    };
  }
  if (session.type === 'serial') {
    const serialPath = boundedArgument(session.serialPath, 'serial device', 1024);
    if (!/^\/dev\/(?:cu|tty)\.[a-zA-Z0-9._-]+$/.test(serialPath)) throw new Error('Invalid serial device');
    const baudRate = Number(session.baudRate || 115200);
    if (![9600, 19200, 38400, 57600, 115200, 230400].includes(baudRate)) throw new Error('Invalid serial baud rate');
    return { command: requireExecutable(executables, 'serial'), args: [serialPath, String(baudRate)] };
  }
  if (session.type === 'xdmcp') {
    return {
      command: requireExecutable(executables, 'xquartz'),
      args: ['-query', validateSshHost(session.host), '-once']
    };
  }
  if (session.type === 'aws-s3') {
    const profile = boundedArgument(session.awsProfile, 'AWS profile', 128);
    if (profile && !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(profile)) throw new Error('Invalid AWS profile');
    const bucket = boundedArgument(session.bucket, 'S3 bucket or prefix', 1024);
    if (bucket && !/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,1023}$/.test(bucket)) throw new Error('Invalid S3 bucket or prefix');
    return {
      command: requireExecutable(executables, 'aws'),
      args: ['s3', 'ls', ...(bucket ? [`s3://${bucket}`] : []), ...(profile ? ['--profile', profile] : [])]
    };
  }
  if (session.type === 'wsl') {
    const container = boundedArgument(session.distribution, 'container name', 128);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(container)) throw new Error('Invalid container name');
    const containerCommand = boundedArgument(session.command || '/bin/sh', 'container command', 1024);
    if (!/^\/[a-zA-Z0-9_./-]+$/.test(containerCommand)) throw new Error('Invalid container command');
    return {
      command: requireExecutable(executables, 'docker'),
      args: ['exec', '-it', container, containerCommand]
    };
  }
  throw new Error('Unsupported external tool session');
}

module.exports = { resolveToolCommand };
