# Architecture

HUSTerm uses Electron with a strict split between untrusted UI code and privileged system operations.

```text
Renderer (sandboxed UI)
        |
        | narrow contextBridge API
        v
Preload validation boundary
        |
        | named IPC messages
        v
Electron main process
        |
        +-- ProcessManager: PTY, SSH, SFTP, tunnels, desktop routing
        +-- JsonStore: settings and Keychain-backed secrets
        +-- Policy modules: schema, execution, import, tool, and SSH validation
        +-- Local services: noVNC bridge, HTTP/TFTP, network tools
        v
macOS and remote hosts
```

## Renderer

`renderer/` owns the visible workspace, xterm instances, file manager, forms, and the built-in noVNC client. It runs with Chromium sandboxing, context isolation, and Node.js integration disabled. It cannot spawn commands or read arbitrary local files directly.

## Preload

`electron/preload.js` and `electron/vnc-preload.js` expose small named APIs through `contextBridge`. The preload layer does not expose raw `ipcRenderer`, shell execution, or general filesystem access.

## Main process

`electron/main.js` owns windows, native dialogs and menus, data mutations, external URL handling, and IPC registration. `electron/process-manager.js` owns long-lived terminal, SFTP, tunnel, desktop, and service processes.

Policy modules validate persisted and renderer-provided data before it reaches a command or connection boundary. Stored sessions, rather than renderer copies, remain the authority for privileged execution.

## Remote desktop

Linux full-desktop routing prefers an existing physical Xorg seat. When that is unavailable because of Wayland, a missing display, or a headless host, HUSTerm can create a private XFCE/TigerVNC desktop. VNC endpoints remain on loopback and are forwarded through SSH. The main process bridges a randomized local WebSocket route to the endpoint for the sandboxed viewer.

## File transfers

SFTP operations carry a connection epoch. A reconnect invalidates stale list, editor, transfer, and context-menu operations so they cannot affect a replacement connection. Recursive transfers reject unsafe names and symbolic-link traversal.

## Tests

- `tests/*.test.js`: policy, parser, process, network, transfer, server, and security coverage.
- `tests/electron.e2e.js`: real Electron workflows through Playwright.
- `tests/real-sftp.test.js`: local OpenSSH integration when the system environment supports it.
