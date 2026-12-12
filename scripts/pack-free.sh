#!/bin/bash
# Build a FREE (no Apple Developer account) distributable macOS .dmg.
#
# There is no paid cert, so we ad-hoc sign the app (a local, free signature that just makes the
# bundle internally consistent so it launches on Apple Silicon) and ship it in a plain drag-to-
# Applications .dmg. The recipient clears the download quarantine once with `xattr -cr` (see
# PACKAGING.md) and it runs. This is the standard way to hand a Mac app to a colleague for free.
set -euo pipefail
cd "$(dirname "$0")/.."
# OUT: where to build. Defaults to release/. Set it elsewhere (e.g. OUT=release/next) when a copy
# of the app is running from release/mac-universal, so the build never deletes the open app.
OUT="${OUT:-release}"

echo "==> Compiling the app (electron-vite)"
npm run build

echo "==> Packaging the universal .app (unsigned)"
rm -rf "$OUT/mac-universal" "$OUT"/*.dmg 2>/dev/null || true
# Full universal build (per electron-builder.yml). We discard the .dmg it makes (its app is
# unsigned) and re-package below after ad-hoc signing.
CSC_IDENTITY_AUTO_DISCOVERY=false npx electron-builder --mac \
  -c.directories.output="$OUT" -c.mac.identity=null -c.mac.hardenedRuntime=false -c.mac.notarize=false

APP="$OUT/mac-universal/LinkedIn Outreach.app"
[ -d "$APP" ] || { echo "ERROR: built app not found at $APP"; exit 1; }
rm -f "$OUT"/*.dmg "$OUT"/*.blockmap 2>/dev/null || true  # drop electron-builder's unsigned dmg

echo "==> Ad-hoc signing $APP"
codesign --force --deep --sign - "$APP"
codesign --verify --deep --strict "$APP" && echo "    signature verifies (ad-hoc)"

VERSION=$(node -p "require('./package.json').version")
DMG="$OUT/LinkedIn-Outreach-${VERSION}.dmg"
VOL="LinkedIn Outreach ${VERSION}"
echo "==> Building $DMG (branded installer window)"
rm -f "$DMG"

# Build the DMG the classic way: stage it read-WRITE, mount it, and let FINDER apply the window
# layout + background picture, then compress it read-only.
#
# Why not electron-builder's dmg target? It synthesises the .DS_Store background *alias* itself, and
# that alias did not resolve on a real Mac (window size + icon positions applied, the picture never
# showed). Having Finder set the background means Finder writes the alias in its own context, which
# is what every DMG that actually shows a backdrop does.
#
# Eject any stale volume of the same name first — a duplicate mount becomes "<name> 1", and then the
# background alias can't resolve. That is exactly the trap that made an earlier build look unstyled.
for v in /Volumes/"$VOL"*; do [ -d "$v" ] && hdiutil detach "$v" -quiet 2>/dev/null || true; done

STAGE="$(mktemp -d)"
cp -R "$APP" "$STAGE/"
ln -s /Applications "$STAGE/Applications"
mkdir -p "$STAGE/.background"
cp build/dmg-background.png "$STAGE/.background/background.png"

RW="$OUT/.rw-${VERSION}.dmg"
rm -f "$RW"
# Size the writable image with headroom so Finder can write .DS_Store into it.
hdiutil create -volname "$VOL" -srcfolder "$STAGE" -ov -format UDRW -fs HFS+ "$RW" >/dev/null
rm -rf "$STAGE"

MOUNT="$(hdiutil attach -readwrite -noverify -noautoopen "$RW" | grep -o '/Volumes/.*' | head -1)"
[ -n "$MOUNT" ] || { echo "ERROR: could not mount $RW"; exit 1; }
echo "    staged at $MOUNT"

# Finder applies the look. If Automation permission is refused this fails harmlessly and we still
# ship a working (if plain) DMG rather than no DMG.
osascript <<APPLESCRIPT || echo "    NOTE: Finder styling was refused (grant Automation→Finder if you want the backdrop)"
tell application "Finder"
  tell disk "$VOL"
    open
    set current view of container window to icon view
    set toolbar visible of container window to false
    set statusbar visible of container window to false
    set the bounds of container window to {200, 140, 800, 560}
    set opts to the icon view options of container window
    set arrangement of opts to not arranged
    set icon size of opts to 110
    set text size of opts to 12
    set background picture of opts to file ".background:background.png"
    set position of item "LinkedIn Outreach.app" of container window to {155, 200}
    set position of item "Applications" of container window to {445, 200}
    update without registering applications
    delay 2
    close
  end tell
end tell
APPLESCRIPT

sync
hdiutil detach "$MOUNT" -quiet || hdiutil detach "$MOUNT" -force -quiet
hdiutil convert "$RW" -format UDZO -imagekey zlib-level=9 -o "$DMG" >/dev/null
rm -f "$RW"

[ -f "$DMG" ] || { echo "ERROR: expected $DMG to be built"; exit 1; }

echo ""
echo "✅ Done: $DMG"
echo "   Send this file. On the other Mac: open it, drag the app to Applications, then run once:"
echo "     xattr -cr \"/Applications/LinkedIn Outreach.app\""
echo "   and open it from Applications."
