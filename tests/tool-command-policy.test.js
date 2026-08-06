const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveToolCommand } = require('../electron/tool-command-policy');

const executables = {
  freerdp: '/trusted/xfreerdp',
  telnet: '/trusted/telnet',
  rsh: '/trusted/rsh',
  mosh: '/trusted/mosh',
  serial: '/usr/bin/screen',
  xquartz: '/trusted/XQuartz',
  aws: '/trusted/aws',
  docker: '/trusted/docker'
};

test('builds external tool invocations from fixed executables and structured fields', () => {
  assert.deepEqual(resolveToolCommand({ type: 'telnet', host: 'example.com', port: 2323 }, executables), {
    command: '/trusted/telnet', args: ['example.com', '2323']
  });
  assert.deepEqual(resolveToolCommand({ type: 'rdp', host: 'rdp.example.com', username: 'DOMAIN\\user' }, executables), {
    command: '/trusted/xfreerdp', args: ['/v:rdp.example.com:3389', '/u:DOMAIN\\user']
  });
  assert.deepEqual(resolveToolCommand({ type: 'aws-s3', bucket: 'bucket/path', awsProfile: 'research' }, executables), {
    command: '/trusted/aws', args: ['s3', 'ls', 's3://bucket/path', '--profile', 'research']
  });
  assert.deepEqual(resolveToolCommand({ type: 'wsl', distribution: 'training-1', command: '/bin/bash' }, executables), {
    command: '/trusted/docker', args: ['exec', '-it', 'training-1', '/bin/bash']
  });
});

test('rejects unavailable tools and option-shaped or executable-like fields', () => {
  assert.throws(() => resolveToolCommand({ type: 'telnet', host: 'example.com' }, {}), /executable is unavailable/);
  assert.throws(() => resolveToolCommand({ type: 'serial', serialPath: '/tmp/fake', baudRate: 115200 }, executables), /Invalid serial device/);
  assert.throws(() => resolveToolCommand({ type: 'aws-s3', awsProfile: '--exec', bucket: 'bucket' }, executables), /Invalid AWS profile/);
  assert.throws(() => resolveToolCommand({ type: 'wsl', distribution: '--privileged', command: '/bin/sh' }, executables), /Invalid container name/);
  assert.throws(() => resolveToolCommand({ type: 'wsl', distribution: 'container', command: '/bin/sh\n/bin/evil' }, executables), /Invalid container command/);
  assert.throws(() => resolveToolCommand({ type: 'local', command: '/bin/sh' }, executables), /Unsupported external tool session/);
});
