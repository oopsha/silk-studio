#!/bin/sh
# Signs the app bundle after `tauri build` added the Finder extension to it (the extension is signed
# by build.sh with its own entitlements, so there is no --deep). SIGN_IDENTITY defaults to ad hoc.
set -eu
APP=${1:-../../target/release/bundle/macos/Silk Zip.app}
codesign --force --sign "${SIGN_IDENTITY:--}" "$APP"
codesign --verify --strict "$APP"
