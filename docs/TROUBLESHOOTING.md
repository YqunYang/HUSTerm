# Troubleshooting

## SSH works but the file workspace does not

- Confirm the active tab is an SSH or SFTP session.
- Verify the server allows the SFTP subsystem for the same account.
- If a jump host is configured, review every host-key prompt for both jump and target hosts.
- Reopen the file workspace after reconnecting the terminal.

## Jump-host connection fails

Use `user@host:port` for each jump host and separate multiple hops with commas. Confirm that the identity file is readable only by your macOS user and normally has mode `0600`. HUSTerm tries a reachable direct route first and falls back to the saved jump route.

## A LAN or Tailscale host reports “No route to host”

- Open **System Settings > Privacy & Security > Local Network** and enable HUSTerm. HUSTerm v1.0.1 declares this access and provides a settings shortcut when it detects a matching failure.
- Quit and reopen HUSTerm after changing the permission, then retry the connection.
- If HUSTerm is already enabled, verify that the Mac is on the correct LAN or that VPN/Tailscale is connected and advertises the target subnet.
- Local Network permission only authorizes access; it cannot repair a missing route, firewall rule, incorrect address, or closed port.

## X11 reports that DISPLAY is unavailable

Install XQuartz, then sign out of macOS and sign back in so the display environment is registered. HUSTerm still opens an ordinary SSH terminal when X11 is unavailable; only explicit X11 tools require a valid display.

## Linux remote desktop is black or cannot be controlled

- A physical desktop requires an active Xorg seat. Wayland or a headless host may not expose one.
- Allow HUSTerm to prepare the XFCE/TigerVNC virtual fallback when prompted.
- The first connection may spend time installing packages or starting a new desktop. Follow the visible progress output rather than closing the task immediately.
- Starting in 1.0.2 the viewer checks an idle desktop with a small image request. If a working viewer stops responding, it tries to reconnect once over the existing SSH tunnel. A still image alone does not trigger a reconnect.
- If the SSH tunnel itself has ended (for example, after switching networks), restore your network or VPN and reopen the Linux desktop from the main window. If only input is disabled, check the **只读** (view-only) button; reconnecting preserves this setting.
- Clipboard sharing is off by default and must be enabled from the viewer toolbar.

## macOS blocks the application

The community build is ad-hoc signed and not notarized. Follow the explicit approval steps in [INSTALL.md](INSTALL.md). Do not disable Gatekeeper globally.

## Reporting a problem

Include the HUSTerm version, macOS version, Mac architecture, connection type, expected behavior, and reproducible steps. Remove usernames, hostnames, addresses, paths, fingerprints, terminal output, and credentials before attaching screenshots or logs.
