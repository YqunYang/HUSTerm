# Changelog

All notable changes to HUSTerm are documented here. The project follows [Semantic Versioning](https://semver.org/).

## [1.0.1] - 2026-08-07

### Fixed

- Declared macOS Local Network access so installed builds can request permission before connecting to private IPv4, IPv6, local DNS, and Tailscale targets.
- Added actionable diagnostics for SSH, SFTP, remote desktop, Ping, and TCP probe failures caused by Local Network permission or a missing LAN/VPN route.
- Added a direct shortcut to the macOS Local Network privacy settings and guidance that distinguishes permission failures from SSH authentication errors.
- Made the embedded HTTP server wait for actual port readiness, avoiding startup failures on slower systems and CI runners.

## [1.0.0] - 2026-08-07

### Added

- Local and SSH terminals with independent split tab groups, search, logging, printing, output export, broadcast input, and macros.
- Saved sessions, folders, favorites, active-session navigation, drag-and-drop organization, and imports from OpenSSH, PuTTY, CSV, and `.mxtsessions` files.
- Multi-hop SSH jump hosts, direct-route preference, host-key confirmation, Keychain-backed secret storage, and advanced SSH algorithms and proxy settings.
- Session-aware SFTP workspace with path completion, remote editing, permissions, native context menus, recursive transfers, Finder drag-and-drop, and progress reporting.
- Local, remote, and dynamic SSH tunnels; batch execution; network diagnostics; Wake-on-LAN; HTTP and TFTP tools.
- Linux physical desktop sharing plus automatic XFCE/TigerVNC fallback for headless, Wayland, and display-less systems.
- Built-in Linux VNC viewer with adaptive quality and opt-in bidirectional text clipboard sharing, plus native RDP/VNC and X11 workflows.
- macOS-style resizable workspace UI, accessibility labels, tooltips, application help, and project information.

### Security

- Sandboxed renderer with context isolation and a minimal preload API.
- Review gate for imported executable sessions.
- Loopback-only desktop and forwarding endpoints.
- Bounded transfer, clipboard, network, macro, and terminal-output operations.
