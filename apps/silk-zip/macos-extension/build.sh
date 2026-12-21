#!/bin/sh
# Builds build/SilkZipFinder.appex (a Finder Sync extension) without Xcode, for `bundle.macOS.files`
# in tauri.macos.conf.json. Universal by default; ARCHS="arm64" builds one architecture.
# SIGN_IDENTITY signs it (default "-", ad hoc); `tauri build` then signs the whole app bundle (bundle.macOS.signingIdentity).
set -eu
cd "$(dirname "$0")"
ARCHS=${ARCHS:-"arm64 x86_64"}
IDENTITY=${SIGN_IDENTITY:--}
APPEX=build/SilkZipFinder.appex
rm -rf build && mkdir -p "$APPEX/Contents/MacOS" build/slices
for arch in $ARCHS; do
  swiftc -O -parse-as-library -module-name SilkZipFinder -application-extension \
    -target "$arch-apple-macos13.0" -framework Cocoa -framework FinderSync \
    -Xlinker -e -Xlinker _NSExtensionMain \
    -o "build/slices/$arch" FinderSync.swift
done
lipo -create build/slices/* -output "$APPEX/Contents/MacOS/SilkZipFinder"
cp Info.plist "$APPEX/Contents/Info.plist"
codesign --force --sign "$IDENTITY" --entitlements SilkZipFinder.entitlements "$APPEX"
echo "$APPEX"
