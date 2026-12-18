# HUSTerm

[![Release](https://img.shields.io/github/v/release/YqunYang/HUSTerm)](https://github.com/YqunYang/HUSTerm/releases)
[![License](https://img.shields.io/github/license/YqunYang/HUSTerm)](../LICENSE)

HUSTerm is an open-source remote operations workspace for macOS. It combines terminal sessions, multi-hop SSH, SFTP file management, tunnels, batch execution, X11, and remote desktop workflows in one application.

Current stable release: [v1.0.3](https://github.com/YqunYang/HUSTerm/releases/tag/v1.0.3). The Linux desktop viewer now starts in balanced mode without a second automatic full-screen refresh. If a working desktop stops responding, it tries to reconnect once over the existing SSH tunnel.

Officially supported: macOS 13 or newer on Apple Silicon. HUSTerm is not an iOS application. Intel Mac, Windows, and Linux clients are not currently tested or supported.

[Chinese documentation](../README.md)

![HUSTerm file workspace](images/husterm-files.png)

## Features

- Local and SSH terminals with grouped split views, search, logs, output export, broadcast input, and macros.
- Multi-hop SSH jump hosts, key/password/agent authentication, host-key confirmation, and direct-route preference.
- Session-aware SFTP with recursive transfers, Finder drag and drop, progress, remote editing, permissions, native context menus, and path completion.
- Local, remote, and dynamic SSH tunnels.
- Linux physical Xorg desktop sharing with an automatic XFCE/TigerVNC virtual desktop fallback for headless, Wayland, or display-less systems.
- Built-in Linux VNC viewer with opt-in bidirectional text clipboard sharing, native RDP/VNC launching, and X11 forwarding.
- Session folders, favorites, active-session navigation, and imports from OpenSSH, PuTTY, CSV, and `.mxtsessions` files.
- Batch commands, macros, port scans, Ping, Netstat, Wake-on-LAN, HTTP, and TFTP tools.

## Install

Download the arm64 DMG or ZIP from GitHub Releases. Move HUSTerm to Applications, then open it from Finder.

The community build is ad-hoc signed and is not Apple-notarized. On first launch, macOS may require an explicit approval from Finder's **Open** command or **System Settings > Privacy & Security**. When connecting to a private LAN or Tailscale target, also allow HUSTerm under **Privacy & Security > Local Network**. See [INSTALL.md](INSTALL.md).

## Develop

Requires macOS 13 or newer and Node.js 22.12 or newer.

```bash
npm ci
npm start
npm run check:all
npm audit --omit=dev
npm run dist
```

See [ARCHITECTURE.md](ARCHITECTURE.md), [PRIVACY.md](PRIVACY.md), [CONTRIBUTING.md](../CONTRIBUTING.md), and [SECURITY.md](../SECURITY.md) before changing privileged or remote-execution code.

## Trademark notice

MobaXterm is a trademark of Mobatek. HUSTerm is independent and is not affiliated with, endorsed by, or sponsored by Mobatek. The `.mxtsessions` importer exists only so users can migrate their own session configuration. This repository contains no MobaXterm program, package, documentation, or proprietary asset.

Developed by Yuqun Yang (杨钰群), HUST Institute of Medical Equipment Science and Engineering. HUSTerm is a personal open-source project and is not official software or an official position of Huazhong University of Science and Technology.

Released under the [MIT License](../LICENSE).

Third-party components are listed in [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md).
