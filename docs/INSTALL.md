# Installation and Release Verification

## Supported system

- macOS 13 or newer
- Apple Silicon (arm64)
- Network access to the target services
- XQuartz only when X11 forwarding is used

HUSTerm is a macOS desktop application, not an iOS application. Intel Mac builds are not included. To upgrade, quit HUSTerm before replacing it in Applications.

## Install from DMG

1. Download `HUSTerm-1.0.3-arm64.dmg` and `SHA256SUMS.txt` from the [same GitHub release](https://github.com/YqunYang/HUSTerm/releases/tag/v1.0.3).
2. Verify the checksum:

   ```bash
   shasum -a 256 HUSTerm-1.0.3-arm64.dmg
   ```

3. Check that the hash matches the DMG entry in `SHA256SUMS.txt`. Open the DMG and drag HUSTerm into Applications.
4. Open HUSTerm from Finder.

## Install from ZIP

1. Download and verify `HUSTerm-1.0.3-arm64.zip` against its entry in `SHA256SUMS.txt`.
2. Extract it and move `HUSTerm.app` to Applications.
3. Open HUSTerm from Finder.

## Gatekeeper notice

The community artifacts are ad-hoc signed but not Apple-notarized. If macOS blocks the first launch:

1. Control-click or right-click HUSTerm in Finder and choose **Open**.
2. Confirm **Open** in the system dialog.
3. If required, open **System Settings > Privacy & Security** and explicitly allow HUSTerm.

Do not disable Gatekeeper globally.

## Local Network permission

When HUSTerm first connects to a private LAN, local DNS, or Tailscale address, macOS may ask whether the application can find and communicate with devices on the local network. Choose **Allow**. If the prompt was dismissed, open **System Settings > Privacy & Security > Local Network** and enable HUSTerm, then reconnect.

This permission does not create a network route. When access is already enabled, confirm that the Mac is connected to the intended LAN or that VPN/Tailscale provides a route to the target subnet.

## Optional dependencies

- X11 forwarding requires [XQuartz](https://www.xquartz.org/). HUSTerm checks whether it is already installed before offering installation.
- A Linux full desktop may require remote XFCE, TigerVNC, or x11vnc packages. HUSTerm explains the operation, reports installation progress, and asks for the remote account's `sudo` password only when required.

## Uninstall

Quit HUSTerm and move `/Applications/HUSTerm.app` to Trash. Application preferences and encrypted secrets remain in the macOS user-data directory so an upgrade does not erase sessions. Remove that data separately only when you intentionally want to erase all HUSTerm settings.
