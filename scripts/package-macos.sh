#!/bin/bash
set -euo pipefail

repo_root="$(cd "$(dirname "$0")/.." && pwd)"
stage="$(mktemp -d /tmp/saddlepoint-package.XXXXXX)"

cleanup() {
  case "$stage" in
    /tmp/saddlepoint-package.*) rm -rf -- "$stage" ;;
  esac
}
trap cleanup EXIT

cd "$repo_root"
pnpm build
pnpm --filter @saddlepoint/electron deploy --prod "$stage/app"
swiftc "$stage/app/assets/SpeechHelper.swift" \
  -o "$stage/app/assets/SpeechHelper" \
  -Xlinker -sectcreate \
  -Xlinker __TEXT \
  -Xlinker __info_plist \
  -Xlinker "$stage/app/assets/SpeechHelper.Info.plist"
pnpm exec electron-builder \
  --projectDir "$stage/app" \
  --mac dir \
  --publish never \
  --config.directories.output="$repo_root/release"

echo "Packaged Saddlepoint.app in $repo_root/release"
