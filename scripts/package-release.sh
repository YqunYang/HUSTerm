#!/bin/zsh

set -euo pipefail

project_dir="$(cd "$(dirname "$0")/.." && pwd)"
cd "$project_dir"

version="$(node -p "require('./package.json').version")"
if [[ ! "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  print -u2 "Invalid package version: $version"
  exit 1
fi

release_dir="$project_dir/release/v$version"
if [[ -e "$release_dir" ]]; then
  print -u2 "Release directory already exists: $release_dir"
  print -u2 "Move it aside or remove it explicitly before rebuilding."
  exit 1
fi

npm run release:verify
electron_dist="node_modules/electron/dist"
electron_plist="$electron_dist/Electron.app/Contents/Info.plist"
expected_electron="$(node -p "require('./package-lock.json').packages['node_modules/electron'].version")"
if [[ "$(plutil -extract CFBundleShortVersionString raw "$electron_plist")" != "$expected_electron" ]]; then
  print -u2 'Installed Electron does not match package-lock.json. Run npm ci before packaging.'
  exit 1
fi
lipo "$electron_dist/Electron.app/Contents/MacOS/Electron" -verify_arch arm64
npx electron-builder --mac dir --arm64 --publish never -c.electronDist="$electron_dist"

app_path="$project_dir/dist/mac-arm64/HUSTerm.app"
if [[ ! -d "$app_path" ]]; then
  print -u2 "Expected application was not produced: $app_path"
  exit 1
fi

codesign --force --deep --sign - --options runtime --entitlements "$project_dir/build/entitlements.mac.plist" "$app_path"
codesign --verify --deep --strict "$app_path"
entitlements_output="$(codesign -d --entitlements :- "$app_path" 2>/dev/null)"
signature_output="$(codesign -dv --verbose=4 "$app_path" 2>&1)"
[[ "$entitlements_output" == *'com.apple.security.cs.allow-jit'* ]] || { print -u2 'Packaged app is missing the JIT entitlement'; exit 1; }
[[ "$signature_output" == *'runtime'* ]] || { print -u2 'Packaged app is missing the hardened runtime flag'; exit 1; }
local_network_usage="$(plutil -extract NSLocalNetworkUsageDescription raw "$app_path/Contents/Info.plist" 2>/dev/null || true)"
[[ -n "$local_network_usage" ]] || { print -u2 'Packaged app is missing NSLocalNetworkUsageDescription'; exit 1; }

for notice in LICENSE THIRD_PARTY_NOTICES.md LICENSE.electron.txt LICENSES.chromium.html; do
  if [[ ! -f "$app_path/Contents/Resources/$notice" ]]; then
    print -u2 "Missing packaged license notice: $notice"
    exit 1
  fi
done

mkdir -p "$release_dir"
zip_path="$release_dir/HUSTerm-$version-arm64.zip"
dmg_path="$release_dir/HUSTerm-$version-arm64.dmg"

ditto -c -k --sequesterRsrc --keepParent "$app_path" "$zip_path"

staging_dir="$(mktemp -d "${TMPDIR:-/tmp}/husterm-release.XXXXXX")"
cleanup() {
  rm -rf "$staging_dir"
}
trap cleanup EXIT

ditto "$app_path" "$staging_dir/HUSTerm.app"
ln -s /Applications "$staging_dir/Applications"
hdiutil create -volname "HUSTerm $version" -srcfolder "$staging_dir" -ov -format UDZO "$dmg_path"

(
  cd "$release_dir"
  shasum -a 256 "HUSTerm-$version-arm64.dmg" "HUSTerm-$version-arm64.zip" > SHA256SUMS.txt
)

print "Release artifacts created in $release_dir"
