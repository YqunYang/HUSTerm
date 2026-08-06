# HUSTerm Security Policy

## Reporting a vulnerability

Do not disclose suspected vulnerabilities, credentials, private keys, server addresses, or exported HUSTerm data in a public issue.

Use the repository's GitHub Security tab to open a private vulnerability report. Include the affected version, reproduction steps, impact, and any suggested mitigation. A complete report should be acknowledged within seven days. Public disclosure should wait until a fix is available.

## Supported versions

| Version | Supported |
| --- | --- |
| 1.x | Yes |
| < 1.0 | No |

## Security boundaries

- SSH host keys require explicit confirmation and are stored separately from session definitions.
- Saved passwords and passphrases use Electron `safeStorage`, backed by the macOS Keychain when available.
- The renderer is sandboxed with context isolation and no Node.js integration.
- VNC, temporary desktop services, and forwarded ports bind to loopback and travel through SSH rather than being exposed publicly.
- Imported sessions are review-gated before they can execute commands or open connections.

HUSTerm cannot protect a machine after its local user account, Keychain, private key files, or remote server has already been compromised.
