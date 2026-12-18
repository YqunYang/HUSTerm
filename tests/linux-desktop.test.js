const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const {
  LINUX_DESKTOP_CHECK,
  LINUX_DESKTOP_PRIVILEGE_CHECK,
  LINUX_DESKTOP_INSTALL,
  buildLinuxDesktopInstallCommand,
  parseLinuxDesktopCheck,
  isLocalProxyClosureError,
  buildLinuxDesktopCommand,
  buildLinuxDesktopCleanupCommand,
  createLinuxDesktopPort,
  createLinuxDesktopToken
} = require('../electron/linux-desktop');

function assertShellSyntax(command) {
  const result = spawnSync('/bin/sh', ['-n'], { input: command, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
}

test('builds a bounded localhost-only Linux full desktop service for the active Xorg seat', () => {
  const command = buildLinuxDesktopCommand(28431, '0123456789abcdef01234567');
  assert.match(command, /show-seat seat0 -p ActiveSession/);
  assert.match(command, /session_remote/);
  assert.match(command, /session_type.*wayland/);
  assert.match(command, /pgrep -u "\$uid" -x -n gnome-shell/);
  assert.match(command, /setpriv --reuid/);
  assert.match(command, /x11vnc -storepasswd "\$password"/);
  assert.match(command, /-localhost -rfbauth "\$runtime\/vnc\.pass" -forever -shared/);
  assert.match(command, /-rfbport "\$port"/);
  assert.match(command, /-wait 8 -defer 8 -wait_ui 1 -setdefer -1/);
  assert.match(command, /-noxdamage -nowf -noscr -fixscreen V=10/);
  assert.match(command, /-extra_fbur 2 -input_eagerly -speeds 0,2500,45 /);
  assert.match(command, /hd_mode=husterm-1600x900/);
  assert.match(command, /run_xrandr --output "\$display_output" --mode "\$hd_mode"/);
  assert.match(command, /run_xrandr --output "\$display_output" --mode "\$original_mode"/);
  assert.match(command, /env DISPLAY="\$display" XAUTHORITY="\$auth" xrandr/);
  assert.ok(command.indexOf('trap cleanup EXIT HUP INT TERM') < command.indexOf('xrandr --output "$display_output" --mode "$hd_mode"'));
  assert.match(command, /readlink "\/proc\/\$service_pid\/exe"/);
  assert.match(command, /pid=\$service_pid/);
  assert.match(command, /x11vnc\.pid/);
  assert.match(command, /trap cleanup EXIT HUP INT TERM/);
  assert.match(command, /seen_client=no/);
  assert.match(command, /attempt.*-lt 150/);
  assert.match(command, /sleep 0\.1/);
  assert.match(command, /idle_seconds.*-ge 20/);
  assert.match(command, /idle_seconds.*-ge 90/);
  assert.doesNotMatch(command, /-nopw|-bg|husterm-x11vnc\.log/);
  assertShellSyntax(command);
});

test('Linux desktop helpers validate generated authority values and install dependencies', () => {
  assert.match(LINUX_DESKTOP_CHECK, /HUSTERM_DESKTOP_MODE:physical/);
  assert.match(LINUX_DESKTOP_CHECK, /HUSTERM_DESKTOP_MODE:virtual/);
  assert.match(LINUX_DESKTOP_CHECK, /x11vnc/);
  assert.match(LINUX_DESKTOP_CHECK, /xrandr/);
  assert.match(LINUX_DESKTOP_CHECK, /loginctl/);
  assert.match(LINUX_DESKTOP_CHECK, /setpriv/);
  assert.match(LINUX_DESKTOP_CHECK, /readlink/);
  assert.match(LINUX_DESKTOP_PRIVILEGE_CHECK, /id -u/);
  assert.match(LINUX_DESKTOP_PRIVILEGE_CHECK, /SUDO_PASSWORD/);
  assert.match(LINUX_DESKTOP_INSTALL, /tigervnc-standalone-server/);
  assert.match(LINUX_DESKTOP_INSTALL, /xfce4/);
  assert.match(buildLinuxDesktopInstallCommand('root', 'physical'), /x11vnc x11-xserver-utils/);
  assert.doesNotMatch(buildLinuxDesktopInstallCommand('root', 'physical'), /xfce4/);
  assert.match(buildLinuxDesktopInstallCommand('sudo-nopass', 'virtual'), /^sudo -n -- sh -c/);
  assert.match(buildLinuxDesktopInstallCommand('sudo-password', 'virtual'), /^sudo -S -p/);
  assert.doesNotMatch(buildLinuxDesktopInstallCommand('sudo-password'), /Installing Linux desktop support requires/);
  assert.throws(() => buildLinuxDesktopInstallCommand('invalid'), /privilege/);
  assert.throws(() => buildLinuxDesktopInstallCommand('root', 'invalid'), /mode/);
  assert.deepEqual(parseLinuxDesktopCheck('HUSTERM_DESKTOP_MODE:physical\nINSTALLED\n'), { mode: 'physical', installed: true, missing: [] });
  assert.deepEqual(parseLinuxDesktopCheck('HUSTERM_DESKTOP_MODE:virtual\nMISSING: tigervnc xfce4\n'), { mode: 'virtual', installed: false, missing: ['tigervnc', 'xfce4'] });
  assert.throws(() => parseLinuxDesktopCheck('MISSING'), /determine/);
  assert.equal(isLocalProxyClosureError(new Error('Connection closed by 127.0.0.1 port 7890')), true);
  assert.equal(isLocalProxyClosureError(new Error('Connection closed by ::1 port 7890')), true);
  assert.equal(isLocalProxyClosureError(new Error('Connection closed by 203.0.113.60 port 22022')), false);
  assert.throws(() => buildLinuxDesktopCommand(80, '0123456789abcdef01234567'), /port/);
  assert.throws(() => buildLinuxDesktopCommand(28431, 'not-safe'), /token/);
  const cleanup = buildLinuxDesktopCleanupCommand(28431, '0123456789abcdef01234567');
  assert.match(cleanup, /husterm-\$token\.\?\?\?\?\?\?/);
  assert.match(cleanup, /-rfbport \$port/);
  assert.match(cleanup, /x11vnc\.pid/);
  const port = createLinuxDesktopPort();
  assert.equal(port >= 20000 && port < 50000, true);
  assert.match(createLinuxDesktopToken(), /^[a-f0-9]{24}$/);
  assertShellSyntax(LINUX_DESKTOP_CHECK);
});

test('builds a password-protected localhost-only XFCE TigerVNC virtual desktop', () => {
  const command = buildLinuxDesktopCommand(28431, '0123456789abcdef01234567', 'virtual');
  assert.match(command, /command -v Xtigervnc/);
  assert.match(command, /command -v xfce4-session/);
  assert.match(command, /xauth -f "\$runtime\/Xauthority" add/);
  assert.match(command, /-localhost yes/);
  assert.match(command, /-SecurityTypes VncAuth/);
  assert.match(command, /-geometry 1920x1080 -depth 24/);
  assert.match(command, /-rfbauth "\$runtime\/vnc\.pass"/);
  assert.match(command, /dbus-run-session/);
  assert.match(command, /HUSTERM_LINUX_DESKTOP_MODE:virtual/);
  assert.match(command, /HUSTERM_LINUX_DESKTOP_READY:\$password/);
  assert.match(command, /desktop\.pid/);
  assert.match(command, /vnc\.pid/);
  assert.match(command, /seen_client=no/);
  assert.doesNotMatch(command, /-SecurityTypes None|-localhost no|-nopw/);
  assertShellSyntax(command);
  assert.throws(() => buildLinuxDesktopCommand(28431, '0123456789abcdef01234567', 'invalid'), /mode/);

  const cleanup = buildLinuxDesktopCleanupCommand(28431, '0123456789abcdef01234567');
  assert.match(cleanup, /Xtigervnc/);
  assert.match(cleanup, /Xvnc/);
  assert.match(cleanup, /desktop\.pid/);
  assert.match(cleanup, /XDG_RUNTIME_DIR=\$runtime\/xdg/);
  assertShellSyntax(cleanup);
});
