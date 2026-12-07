#!/bin/bash
set -euo pipefail

if [[ "$(uname -s)" != Darwin ]]; then
  echo "macOS 앱은 Swift 명령줄 개발 도구가 설치된 Mac에서 빌드하세요." >&2
  exit 1
fi

project_root="$(cd "$(dirname "$0")/.." && pwd)"
output_dir="${1:-"$project_root/dist"}"
mkdir -p "$output_dir"
output_dir="$(cd "$output_dir" && pwd)"
stage="$(mktemp -d "${TMPDIR:-/tmp}/news-paper-mac.XXXXXX")"
trap 'rm -rf -- "$stage"' EXIT

app="$stage/뉴스 모의매매.app"
contents="$app/Contents"
resources="$contents/Resources/Project"
mkdir -p "$contents/MacOS" "$resources/apps"
cp -R "$project_root/apps/cli" "$resources/apps/"
cp -R "$project_root"/{config,src,package.json} "$resources/"

cat > "$contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>io.github.min-guni.news-paper-trading</string>
  <key>CFBundleName</key>
  <string>뉴스 모의매매</string>
  <key>CFBundleExecutable</key>
  <string>NewsPaperTrading</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>0.2.5</string>
  <key>CFBundleVersion</key>
  <string>7</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
PLIST

cat "$project_root/apps/macos/Settings.swift" "$project_root/apps/macos/Strategy.swift" "$project_root/apps/macos/Desktop.swift" > "$stage/main.swift"
for arch in arm64 x86_64; do
  xcrun swiftc -D DESKTOP_APP -O -target "$arch-apple-macosx13.0" \
    -module-cache-path "$stage/module-cache" "$stage/main.swift" -o "$stage/$arch"
done
xcrun lipo -create "$stage/arm64" "$stage/x86_64" -output "$contents/MacOS/NewsPaperTrading"
codesign --sign - "$app"
codesign --verify --strict "$app"
ditto -c -k --keepParent "$app" "$stage/news-paper-trading-mac.zip"
mv -f "$stage/news-paper-trading-mac.zip" "$output_dir/news-paper-trading-mac.zip"
printf '%s\n' "$output_dir/news-paper-trading-mac.zip"
