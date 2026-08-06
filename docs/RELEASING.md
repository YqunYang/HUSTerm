# Release Process

This checklist keeps the public source tree and downloadable artifacts aligned.

## 1. Prepare the source tree

- Set the same semantic version in `package.json`, `package-lock.json`, the in-app fallback, and `CHANGELOG.md`.
- Confirm the support statement reflects what was actually tested.
- Check that `research/`, `dist/`, `release/`, session exports, keys, logs, and local configuration remain ignored.
- Search tracked files for credentials, real infrastructure data, personal absolute paths, and proprietary packages.

## 2. Verify

```bash
npm ci
npm run release:verify
```

The complete test suite starts real Electron windows and may request network or local service capabilities in isolated test fixtures.

## 3. Build local community artifacts

```bash
npm run release:mac
```

This command:

1. reruns all tests and the production dependency audit;
2. creates an Apple Silicon application bundle;
3. applies and verifies an ad-hoc signature;
4. creates versioned DMG and ZIP artifacts;
5. writes `SHA256SUMS.txt`.

It refuses to overwrite an existing version directory. Move a failed build aside or remove that exact directory deliberately before retrying.

## 4. Inspect artifacts

- Install the DMG on a clean macOS user account.
- Launch the ZIP build independently.
- Create a local terminal, connect through a test SSH host, open SFTP, and verify the Linux desktop viewer when available.
- Confirm the About dialog shows the release version.
- Verify checksums from a separate directory.

## 5. Publish

1. Commit the reviewed source tree.
2. Create an annotated tag named `v<version>` on that commit.
3. Push the branch and tag.
4. Create a GitHub Release from the tag.
5. Use the matching `CHANGELOG.md` section as release notes.
6. Upload the DMG, ZIP, and `SHA256SUMS.txt` from `release/v<version>/`.

## Signed and notarized releases

For a production distribution, replace the ad-hoc signature with a Developer ID Application certificate, enable the hardened runtime, notarize the DMG and ZIP, staple the notarization ticket where applicable, and verify with both `codesign` and `spctl`. Never commit certificates, provisioning files, Apple credentials, or notarization secrets.
