# Troubleshooting

## SSH works but the file workspace does not

- Confirm the active tab is an SSH or SFTP session.
- Verify the server allows the SFTP subsystem for the same account.
- If a jump host is configured, review every host-key prompt for both jump and target hosts.
- Reopen the file workspace after reconnecting the terminal.

## Jump-host connection fails

Use `user@host:port` for each jump host and separate multiple hops with commas. Confirm that the identity file is readable only by your macOS user and normally has mode `0600`. HUSTerm tries a reachable direct route first and falls back to the saved jump route.

## X11 reports that DISPLAY is unavailable

Install XQuartz, then sign out of macOS and sign back in so the display environment is registered. HUSTerm still opens an ordinary SSH terminal when X11 is unavailable; only explicit X11 tools require a valid display.

## Linux remote desktop is black or cannot be controlled

- A physical desktop requires an active Xorg seat. Wayland or a headless host may not expose one.
- Allow HUSTerm to prepare the XFCE/TigerVNC virtual fallback when prompted.
- The first connection may spend time installing packages or starting a new desktop. Follow the visible progress output rather than closing the task immediately.
- Clipboard sharing is off by default and must be enabled from the viewer toolbar.

## macOS blocks the application

The community build is ad-hoc signed and not notarized. Follow the explicit approval steps in [INSTALL.md](INSTALL.md). Do not disable Gatekeeper globally.

## Reporting a problem

Include the HUSTerm version, macOS version, Mac architecture, connection type, expected behavior, and reproducible steps. Remove usernames, hostnames, addresses, paths, fingerprints, terminal output, and credentials before attaching screenshots or logs.
