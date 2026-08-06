const crypto = require('node:crypto');

const LINUX_DESKTOP_CHECK = [
  'set -u',
  'physical=no',
  'if command -v loginctl >/dev/null 2>&1 && command -v getent >/dev/null 2>&1 && command -v pgrep >/dev/null 2>&1; then',
  '  seat_session=$(loginctl show-seat seat0 -p ActiveSession --value 2>/dev/null || true)',
  '  if [ -n "$seat_session" ] && [ "$seat_session" != "n/a" ]; then',
  '    session_active=$(loginctl show-session "$seat_session" -p Active --value 2>/dev/null || true)',
  '    session_remote=$(loginctl show-session "$seat_session" -p Remote --value 2>/dev/null || true)',
  '    session_type=$(loginctl show-session "$seat_session" -p Type --value 2>/dev/null || true)',
  '    session_class=$(loginctl show-session "$seat_session" -p Class --value 2>/dev/null || true)',
  '    if [ "$session_active" = "yes" ] && [ "$session_remote" = "no" ] && [ "$session_type" = "x11" ] && [ "$session_class" = "user" ]; then',
  '      uid=$(loginctl show-session "$seat_session" -p User --value 2>/dev/null || true)',
  '      display=$(loginctl show-session "$seat_session" -p Display --value 2>/dev/null || true)',
  '      leader=$(loginctl show-session "$seat_session" -p Leader --value 2>/dev/null || true)',
  '      auth=""',
  '      if [ -n "$leader" ] && [ -r "/proc/$leader/environ" ]; then [ -n "$display" ] || display=$(tr "\\0" "\\n" < "/proc/$leader/environ" | sed -n "s/^DISPLAY=//p" | head -1); auth=$(tr "\\0" "\\n" < "/proc/$leader/environ" | sed -n "s/^XAUTHORITY=//p" | head -1); fi',
  '      if [ -z "$display" ] || [ -z "$auth" ]; then desktop_pid=$(pgrep -u "$uid" -x -n gnome-shell 2>/dev/null || true); if [ -n "$desktop_pid" ] && [ -r "/proc/$desktop_pid/environ" ]; then [ -n "$display" ] || display=$(tr "\\0" "\\n" < "/proc/$desktop_pid/environ" | sed -n "s/^DISPLAY=//p" | head -1); [ -n "$auth" ] || auth=$(tr "\\0" "\\n" < "/proc/$desktop_pid/environ" | sed -n "s/^XAUTHORITY=//p" | head -1); fi; fi',
  '      [ -n "$auth" ] || auth="/run/user/$uid/gdm/Xauthority"',
  '      caller_uid=$(id -u)',
  '      if { [ "$caller_uid" = "0" ] || [ "$caller_uid" = "$uid" ]; } && [ -n "$display" ] && [ -r "$auth" ]; then',
  '        physical=yes',
  '        if command -v xrandr >/dev/null 2>&1; then',
  '          display_has_output=no',
  '          if [ "$caller_uid" = "0" ] && command -v setpriv >/dev/null 2>&1; then user=$(getent passwd "$uid" | cut -d: -f1); gid=$(id -g "$user"); env DISPLAY="$display" XAUTHORITY="$auth" setpriv --reuid="$uid" --regid="$gid" --init-groups xrandr --current 2>/dev/null | awk \'$2 == "connected" { found=1 } END { exit !found }\' && display_has_output=yes; elif [ "$caller_uid" = "$uid" ]; then env DISPLAY="$display" XAUTHORITY="$auth" xrandr --current 2>/dev/null | awk \'$2 == "connected" { found=1 } END { exit !found }\' && display_has_output=yes; fi',
  '          [ "$display_has_output" = "yes" ] || physical=no',
  '        fi',
  '      fi',
  '    fi',
  '  fi',
  'fi',
  'missing=""',
  'if [ "$physical" = "yes" ]; then',
  '  echo HUSTERM_DESKTOP_MODE:physical',
  '  for dependency in x11vnc xrandr loginctl setpriv ss pgrep getent mktemp readlink; do command -v "$dependency" >/dev/null 2>&1 || missing="$missing $dependency"; done',
  'else',
  '  echo HUSTERM_DESKTOP_MODE:virtual',
  '  command -v Xtigervnc >/dev/null 2>&1 || command -v Xvnc >/dev/null 2>&1 || missing="$missing tigervnc"',
  '  command -v tigervncpasswd >/dev/null 2>&1 || command -v vncpasswd >/dev/null 2>&1 || missing="$missing vncpasswd"',
  '  command -v xfce4-session >/dev/null 2>&1 || missing="$missing xfce4"',
  '  for dependency in dbus-run-session xauth ss getent mktemp readlink od tr; do command -v "$dependency" >/dev/null 2>&1 || missing="$missing $dependency"; done',
  'fi',
  'if [ -z "$missing" ]; then echo INSTALLED; else echo "MISSING:$missing"; fi'
].join('\n');
const LINUX_DESKTOP_PRIVILEGE_CHECK = 'if [ "$(id -u)" -eq 0 ]; then echo ROOT; elif ! command -v sudo >/dev/null 2>&1; then echo UNPRIVILEGED; elif sudo -n true >/dev/null 2>&1; then echo SUDO_NOPASS; else echo SUDO_PASSWORD; fi';

function linuxDesktopInstallBody(mode) {
  const packages = mode === 'physical'
    ? 'x11vnc x11-xserver-utils util-linux procps iproute2'
    : 'tigervnc-standalone-server tigervnc-common xfce4 dbus-x11 xauth util-linux procps iproute2';
  return [
    'set -eu',
    'command -v apt-get >/dev/null 2>&1 || { echo "Only apt-based Linux installation is currently supported" >&2; exit 2; }',
    'export DEBIAN_FRONTEND=noninteractive',
    'apt-get update',
    `apt-get install -y ${packages}`
  ].join('; ');
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function buildLinuxDesktopInstallCommand(privilege = 'root', mode = 'virtual') {
  if (!['physical', 'virtual'].includes(mode)) throw new Error('Invalid Linux desktop mode');
  const body = linuxDesktopInstallBody(mode);
  if (privilege === 'root') return body;
  if (privilege === 'sudo-nopass') return `sudo -n -- sh -c ${shellQuote(body)}`;
  if (privilege === 'sudo-password') return `sudo -S -p '[HUSTerm] sudo password: ' -- sh -c ${shellQuote(body)}`;
  throw new Error('Invalid Linux desktop installation privilege');
}

function parseLinuxDesktopCheck(output) {
  const text = String(output || '').replace(/\r/g, '');
  const mode = text.match(/(?:^|\n)HUSTERM_DESKTOP_MODE:(physical|virtual)(?:\n|$)/)?.[1];
  if (!mode) throw new Error('Unable to determine the Linux desktop mode');
  const missing = text.match(/(?:^|\n)MISSING:([^\n]*)(?:\n|$)/)?.[1]?.trim().split(/\s+/).filter(Boolean) || [];
  return { mode, installed: /(?:^|\n)INSTALLED(?:\n|$)/.test(text), missing };
}

function isLocalProxyClosureError(error) {
  return /Connection closed by (?:127\.0\.0\.1|::1) port \d+/i.test(error?.message || String(error || ''));
}

const LINUX_DESKTOP_INSTALL = buildLinuxDesktopInstallCommand();

function createLinuxDesktopPort() {
  return crypto.randomInt(20000, 50000);
}

function createLinuxDesktopToken() {
  return crypto.randomBytes(12).toString('hex');
}

function buildPhysicalLinuxDesktopCommand(port, token) {
  const remotePort = Number(port);
  if (!Number.isInteger(remotePort) || remotePort < 1024 || remotePort > 65535) throw new Error('Invalid Linux desktop port');
  if (typeof token !== 'string' || !/^[a-f0-9]{24}$/.test(token)) throw new Error('Invalid Linux desktop token');
  return [
    'set -eu',
    'umask 077',
    `port=${remotePort}`,
    'seat_session=$(loginctl show-seat seat0 -p ActiveSession --value 2>/dev/null || true)',
    '[ -n "$seat_session" ] && [ "$seat_session" != "n/a" ] || { echo "No active physical Linux desktop session was found on seat0" >&2; exit 3; }',
    'session_active=$(loginctl show-session "$seat_session" -p Active --value 2>/dev/null || true)',
    'session_remote=$(loginctl show-session "$seat_session" -p Remote --value 2>/dev/null || true)',
    'session_type=$(loginctl show-session "$seat_session" -p Type --value 2>/dev/null || true)',
    'session_class=$(loginctl show-session "$seat_session" -p Class --value 2>/dev/null || true)',
    '[ "$session_active" = "yes" ] && [ "$session_remote" = "no" ] && [ "$session_class" = "user" ] || { echo "seat0 does not have an active local user desktop" >&2; exit 3; }',
    '[ "$session_type" != "wayland" ] || { echo "The active Linux desktop uses Wayland; full desktop control currently requires an Xorg login session" >&2; exit 3; }',
    '[ "$session_type" = "x11" ] || { echo "The active Linux desktop is not an Xorg session" >&2; exit 3; }',
    'uid=$(loginctl show-session "$seat_session" -p User --value)',
    'user=$(getent passwd "$uid" | cut -d: -f1)',
    '[ -n "$user" ] || { echo "Unable to resolve the active desktop user" >&2; exit 3; }',
    'gid=$(id -g "$user")',
    'caller_uid=$(id -u)',
    '[ "$caller_uid" = "0" ] || [ "$caller_uid" = "$uid" ] || { echo "Linux full desktop requires root SSH or the active desktop user" >&2; exit 3; }',
    'display=$(loginctl show-session "$seat_session" -p Display --value 2>/dev/null || true)',
    'leader=$(loginctl show-session "$seat_session" -p Leader --value 2>/dev/null || true)',
    'auth=""',
    'desktop_pid="$leader"',
    'if [ -n "$desktop_pid" ] && [ -r "/proc/$desktop_pid/environ" ]; then [ -n "$display" ] || display=$(tr "\\0" "\\n" < "/proc/$desktop_pid/environ" | sed -n "s/^DISPLAY=//p" | head -1); auth=$(tr "\\0" "\\n" < "/proc/$desktop_pid/environ" | sed -n "s/^XAUTHORITY=//p" | head -1); fi',
    'if [ -z "$display" ] || [ -z "$auth" ]; then desktop_pid=$(pgrep -u "$uid" -x -n gnome-shell 2>/dev/null || true); if [ -n "$desktop_pid" ] && [ -r "/proc/$desktop_pid/environ" ]; then [ -n "$display" ] || display=$(tr "\\0" "\\n" < "/proc/$desktop_pid/environ" | sed -n "s/^DISPLAY=//p" | head -1); [ -n "$auth" ] || auth=$(tr "\\0" "\\n" < "/proc/$desktop_pid/environ" | sed -n "s/^XAUTHORITY=//p" | head -1); fi; fi',
    '[ -n "$auth" ] || auth="/run/user/$uid/gdm/Xauthority"',
    '[ -n "$display" ] && [ -r "$auth" ] || { echo "Unable to locate the active Xorg display authorization" >&2; exit 3; }',
    'if ss -lnt 2>/dev/null | awk -v port=":$port" \'$4 ~ (port "$") { found=1 } END { exit !found }\'; then echo "The selected private VNC port is already in use" >&2; exit 4; fi',
    `runtime=$(mktemp -d "/run/user/$uid/husterm-${token}.XXXXXX" 2>/dev/null || mktemp -d "/tmp/husterm-${token}.XXXXXX")`,
    'chown "$uid:$gid" "$runtime"',
    'chmod 700 "$runtime"',
    'run_as_desktop() { if [ "$caller_uid" = "0" ]; then exec setpriv --reuid="$uid" --regid="$gid" --init-groups "$@"; else exec "$@"; fi; }',
    'run_xrandr() { run_as_desktop env DISPLAY="$display" XAUTHORITY="$auth" xrandr "$@"; }',
    'display_output=""',
    'original_mode=""',
    'hd_mode=husterm-1600x900',
    'resolution_changed=no',
    'service_pid=""',
    'watchdog_pid=""',
    'cleanup() { trap - EXIT HUP INT TERM; if [ -n "$watchdog_pid" ]; then kill "$watchdog_pid" 2>/dev/null || true; fi; if [ -n "$service_pid" ] && kill -0 "$service_pid" 2>/dev/null; then kill "$service_pid" 2>/dev/null || true; wait "$service_pid" 2>/dev/null || true; fi; if [ "$resolution_changed" = "yes" ]; then (run_xrandr --output "$display_output" --mode "$original_mode" >/dev/null 2>&1 || true); (run_xrandr --delmode "$display_output" "$hd_mode" >/dev/null 2>&1 || true); (run_xrandr --rmmode "$hd_mode" >/dev/null 2>&1 || true); fi; rm -rf -- "$runtime"; }',
    'trap cleanup EXIT HUP INT TERM',
    'display_output=$(run_xrandr --current | awk \'$2 == "connected" { print $1; exit }\')',
    'original_mode=$(run_xrandr --current | awk \'/^[[:space:]]+[0-9]+x[0-9]+/ && /\\*/ { print $1; exit }\')',
    'original_width=${original_mode%%x*}',
    'case "$original_width" in ""|*[!0-9]*) ;; *) if [ "$original_width" -lt 1600 ] && [ -n "$display_output" ]; then (run_xrandr --newmode "$hd_mode" 118.25 1600 1696 1856 2112 900 903 908 934 -hsync +vsync >/dev/null 2>&1 || true); (run_xrandr --addmode "$display_output" "$hd_mode" >/dev/null 2>&1 || true); if (run_xrandr --output "$display_output" --mode "$hd_mode" >/dev/null 2>&1); then resolution_changed=yes; fi; fi ;; esac',
    'password=$(LC_ALL=C tr -dc A-Za-z0-9 < /dev/urandom | head -c 8)',
    '(run_as_desktop x11vnc -storepasswd "$password" "$runtime/vnc.pass" >/dev/null)',
    'chmod 600 "$runtime/vnc.pass"',
    // The SSH tunnel makes the viewer look local to x11vnc. Supply realistic
    // WAN latency and favor interactive updates so framebuffer writes do not
    // build up behind mouse and keyboard input on a jump-host connection.
    'run_as_desktop x11vnc -display "$display" -auth "$auth" -localhost -rfbauth "$runtime/vnc.pass" -forever -shared -rfbport "$port" -noxdamage -nowf -noscr -fixscreen V=10 -wait 8 -defer 8 -wait_ui 1 -setdefer -1 -extra_fbur 2 -input_eagerly -speeds ,2500,45 -o "$runtime/x11vnc.log" </dev/null &',
    'service_pid=$!',
    'printf "%s\\n" "$service_pid" > "$runtime/x11vnc.pid"',
    'ready=no',
    'attempt=0; while [ "$attempt" -lt 150 ]; do attempt=$((attempt + 1)); if ! kill -0 "$service_pid" 2>/dev/null; then break; fi; exe=$(readlink "/proc/$service_pid/exe" 2>/dev/null || true); if [ "${exe##*/}" = "x11vnc" ] && ss -lntp 2>/dev/null | awk -v port=":$port" -v pid="pid=$service_pid," \'$4 ~ (port "$") && index($0, pid) { found=1 } END { exit !found }\'; then ready=yes; break; fi; sleep 0.1; done',
    'if [ "$ready" != "yes" ]; then cat "$runtime/x11vnc.log" >&2 2>/dev/null || true; exit 4; fi',
    '(seen_client=no; idle_seconds=0; while kill -0 "$service_pid" 2>/dev/null; do sleep 2; if ss -Htn 2>/dev/null | awk -v port=":$port" \'$1 == "ESTAB" && $4 ~ (port "$") { found=1 } END { exit !found }\'; then seen_client=yes; idle_seconds=0; else idle_seconds=$((idle_seconds + 2)); if { [ "$seen_client" = "yes" ] && [ "$idle_seconds" -ge 20 ]; } || { [ "$seen_client" = "no" ] && [ "$idle_seconds" -ge 90 ]; }; then kill "$service_pid" 2>/dev/null || true; exit 0; fi; fi; done) &',
    'watchdog_pid=$!',
    'echo "HUSTERM_LINUX_DESKTOP_READY:$password"',
    'wait "$service_pid"'
  ].join('\n');
}

function buildVirtualLinuxDesktopCommand(port, token) {
  const remotePort = Number(port);
  if (!Number.isInteger(remotePort) || remotePort < 1024 || remotePort > 65535) throw new Error('Invalid Linux desktop port');
  if (typeof token !== 'string' || !/^[a-f0-9]{24}$/.test(token)) throw new Error('Invalid Linux desktop token');
  return [
    'set -eu',
    'umask 077',
    `port=${remotePort}`,
    'uid=$(id -u)',
    'gid=$(id -g)',
    'user=$(id -un)',
    'home=$(getent passwd "$uid" | cut -d: -f6)',
    '[ -n "$home" ] && [ -d "$home" ] && [ -w "$home" ] || { echo "The SSH user needs a writable home directory for the virtual desktop" >&2; exit 3; }',
    'vnc_server=$(command -v Xtigervnc 2>/dev/null || command -v Xvnc 2>/dev/null || true)',
    'passwd_tool=$(command -v tigervncpasswd 2>/dev/null || command -v vncpasswd 2>/dev/null || true)',
    'desktop_command=$(command -v xfce4-session 2>/dev/null || true)',
    'dbus_launcher=$(command -v dbus-run-session 2>/dev/null || true)',
    '[ -n "$vnc_server" ] && [ -n "$passwd_tool" ] && [ -n "$desktop_command" ] && [ -n "$dbus_launcher" ] || { echo "The XFCE or TigerVNC virtual desktop components are incomplete" >&2; exit 3; }',
    'if ss -lnt 2>/dev/null | awk -v port=":$port" \'$4 ~ (port "$") { found=1 } END { exit !found }\'; then echo "The selected private VNC port is already in use" >&2; exit 4; fi',
    `runtime=$(mktemp -d "/tmp/husterm-${token}.XXXXXX")`,
    'chmod 700 "$runtime"',
    'mkdir -m 700 "$runtime/xdg"',
    'display_number=$((100 + port % 500))',
    'display_attempt=0',
    'while [ "$display_attempt" -lt 500 ]; do if [ ! -S "/tmp/.X11-unix/X$display_number" ] && [ ! -e "/tmp/.X${display_number}-lock" ]; then break; fi; display_number=$((100 + (display_number - 99) % 500)); display_attempt=$((display_attempt + 1)); done',
    '[ "$display_attempt" -lt 500 ] || { echo "No free virtual X display is available" >&2; rm -rf -- "$runtime"; exit 4; }',
    'display=":$display_number"',
    'cookie=$(od -An -N16 -tx1 /dev/urandom | tr -d " \\n")',
    'xauth -f "$runtime/Xauthority" add "$display" . "$cookie"',
    'chmod 600 "$runtime/Xauthority"',
    'password=$(LC_ALL=C tr -dc A-Za-z0-9 < /dev/urandom | head -c 8)',
    'printf "%s\\n" "$password" | "$passwd_tool" -f > "$runtime/vnc.pass"',
    'chmod 600 "$runtime/vnc.pass"',
    'service_pid=""',
    'desktop_pid=""',
    'watchdog_pid=""',
    'cleanup() { trap - EXIT HUP INT TERM; if [ -n "$watchdog_pid" ]; then kill "$watchdog_pid" 2>/dev/null || true; fi; if [ -n "$desktop_pid" ] && kill -0 "$desktop_pid" 2>/dev/null; then kill "$desktop_pid" 2>/dev/null || true; wait "$desktop_pid" 2>/dev/null || true; fi; if [ -n "$service_pid" ] && kill -0 "$service_pid" 2>/dev/null; then kill "$service_pid" 2>/dev/null || true; wait "$service_pid" 2>/dev/null || true; fi; rm -rf -- "$runtime"; }',
    'trap cleanup EXIT HUP INT TERM',
    '"$vnc_server" "$display" -localhost yes -rfbport "$port" -rfbauth "$runtime/vnc.pass" -SecurityTypes VncAuth -geometry 1920x1080 -depth 24 -auth "$runtime/Xauthority" > "$runtime/vnc.log" 2>&1 &',
    'service_pid=$!',
    'printf "%s\\n" "$service_pid" > "$runtime/vnc.pid"',
    'ready=no',
    'attempt=0; while [ "$attempt" -lt 150 ]; do attempt=$((attempt + 1)); if ! kill -0 "$service_pid" 2>/dev/null; then break; fi; exe=$(readlink "/proc/$service_pid/exe" 2>/dev/null || true); case "${exe##*/}" in Xtigervnc|Xvnc) if ss -lntp 2>/dev/null | awk -v port=":$port" -v pid="pid=$service_pid," \'$4 ~ (port "$") && index($0, pid) { found=1 } END { exit !found }\'; then ready=yes; break; fi ;; esac; sleep 0.1; done',
    'if [ "$ready" != "yes" ]; then cat "$runtime/vnc.log" >&2 2>/dev/null || true; exit 4; fi',
    'env HOME="$home" USER="$user" LOGNAME="$user" DISPLAY="$display" XAUTHORITY="$runtime/Xauthority" XDG_RUNTIME_DIR="$runtime/xdg" "$dbus_launcher" -- "$desktop_command" > "$runtime/desktop.log" 2>&1 &',
    'desktop_pid=$!',
    'printf "%s\\n" "$desktop_pid" > "$runtime/desktop.pid"',
    'sleep 1',
    'if ! kill -0 "$desktop_pid" 2>/dev/null; then cat "$runtime/desktop.log" >&2 2>/dev/null || true; exit 4; fi',
    '(seen_client=no; idle_seconds=0; while kill -0 "$service_pid" 2>/dev/null; do sleep 2; if ss -Htn 2>/dev/null | awk -v port=":$port" \'$1 == "ESTAB" && $4 ~ (port "$") { found=1 } END { exit !found }\'; then seen_client=yes; idle_seconds=0; else idle_seconds=$((idle_seconds + 2)); if { [ "$seen_client" = "yes" ] && [ "$idle_seconds" -ge 20 ]; } || { [ "$seen_client" = "no" ] && [ "$idle_seconds" -ge 90 ]; }; then kill "$service_pid" 2>/dev/null || true; exit 0; fi; fi; done) &',
    'watchdog_pid=$!',
    'echo "HUSTERM_LINUX_DESKTOP_MODE:virtual"',
    'echo "HUSTERM_LINUX_DESKTOP_READY:$password"',
    'wait "$service_pid"'
  ].join('\n');
}

function buildLinuxDesktopCommand(port, token, mode = 'physical') {
  if (mode === 'physical') return buildPhysicalLinuxDesktopCommand(port, token);
  if (mode === 'virtual') return buildVirtualLinuxDesktopCommand(port, token);
  throw new Error('Invalid Linux desktop mode');
}

function buildLinuxDesktopCleanupCommand(port, token) {
  const remotePort = Number(port);
  if (!Number.isInteger(remotePort) || remotePort < 1024 || remotePort > 65535) throw new Error('Invalid Linux desktop port');
  if (typeof token !== 'string' || !/^[a-f0-9]{24}$/.test(token)) throw new Error('Invalid Linux desktop token');
  return [
    'set -eu',
    `port=${remotePort}`,
    `token=${token}`,
    'for runtime in /run/user/[0-9]*/husterm-$token.?????? /tmp/husterm-$token.??????; do',
    '  [ -d "$runtime" ] || continue',
    '  for pid_file in "$runtime/x11vnc.pid" "$runtime/vnc.pid"; do',
    '    service_pid=$(cat "$pid_file" 2>/dev/null || true)',
    '    case "$service_pid" in ""|*[!0-9]*) continue ;; esac',
    '    if kill -0 "$service_pid" 2>/dev/null; then',
    '      exe=$(readlink "/proc/$service_pid/exe" 2>/dev/null || true)',
    '      cmd=$(tr "\\0" " " < "/proc/$service_pid/cmdline" 2>/dev/null || true)',
    '      case "${exe##*/}:$cmd" in x11vnc:*"-rfbport $port"*"$runtime"*|Xtigervnc:*"-rfbport $port"*"$runtime"*|Xvnc:*"-rfbport $port"*"$runtime"*) kill "$service_pid" 2>/dev/null || true ;; esac',
    '    fi',
    '  done',
    '  desktop_pid=$(cat "$runtime/desktop.pid" 2>/dev/null || true)',
    '  case "$desktop_pid" in ""|*[!0-9]*) desktop_pid="" ;; esac',
    '  if [ -n "$desktop_pid" ] && kill -0 "$desktop_pid" 2>/dev/null && tr "\\0" "\\n" < "/proc/$desktop_pid/environ" 2>/dev/null | grep -Fqx "XDG_RUNTIME_DIR=$runtime/xdg"; then kill "$desktop_pid" 2>/dev/null || true; fi',
    '  rm -rf -- "$runtime"',
    'done'
  ].join('\n');
}

module.exports = {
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
};
