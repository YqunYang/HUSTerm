# Privacy

HUSTerm has no account system, advertising, analytics, crash-reporting service, or telemetry endpoint. The application does not automatically upload session definitions, terminal contents, files, or credentials to the HUSTerm project.

## Local data

HUSTerm stores settings and session definitions in Electron's macOS user-data directory. Saved passwords and passphrases use Electron `safeStorage`, backed by the macOS Keychain when available. Private key contents stay in the original user-selected file; the session stores its path.

## Network activity

Network connections are initiated for workflows requested by the user, including SSH/SFTP, tunnels, remote desktops, browser sessions, network diagnostics, batch commands, and local HTTP/TFTP tools. Opening the OpenSSH or XQuartz help entries launches the selected public website in the default browser.

If the user approves preparation of a Linux virtual desktop, HUSTerm may run the remote system package manager against that system's configured package repositories.

## User-controlled output

Exports, downloads, logs, macros, screenshots, and copied clipboard content are controlled by the user. They may contain sensitive remote data and should be reviewed before sharing.

## Clipboard

Remote-desktop text clipboard sharing is disabled by default. When explicitly enabled, text can move between the macOS clipboard and the active remote desktop. The bridge rejects clipboard payloads larger than 1 MiB.
