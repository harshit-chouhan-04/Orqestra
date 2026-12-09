#!/usr/bin/env bash
set -euo pipefail

# prepare-server-ui-dist.sh — Build the UI and copy it into server/ui-dist.
# This keeps @paperclipai/server publish artifacts self-contained for static UI serving.
# When PAPERCLIP_RELEASE_REUSE_UI_DIST=1 and ui/dist already exists, reuse that
# output instead of rebuilding it again inside the release packaging flow.

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
UI_DIST="$REPO_ROOT/ui/dist"
SERVER_UI_DIST="$REPO_ROOT/server/ui-dist"

should_reuse_existing_ui_dist=false
case "${PAPERCLIP_RELEASE_REUSE_UI_DIST:-}" in
  1|true|TRUE|yes|YES)
    should_reuse_existing_ui_dist=true
    ;;
esac

if [ "$should_reuse_existing_ui_dist" = true ] && [ -f "$UI_DIST/index.html" ]; then
  echo "  -> Reusing existing @paperclipai/ui dist output"
else
  echo "  -> Building @paperclipai/ui..."
  pnpm --dir "$REPO_ROOT" --filter @paperclipai/ui build
fi

if [ ! -f "$UI_DIST/index.html" ]; then
  echo "Error: UI build output missing at $UI_DIST/index.html"
  exit 1
fi

rm -rf "$SERVER_UI_DIST"
cp -r "$UI_DIST" "$SERVER_UI_DIST"
echo "  -> Copied ui/dist to server/ui-dist"

# The consumer app (web/) ships next to the board UI. The server serves it only
# on the hosts named in server.apps.web, so packaging it is harmless otherwise.
WEB_DIST="$REPO_ROOT/web/dist"
SERVER_WEB_DIST="$REPO_ROOT/server/web-dist"
if [ "$should_reuse_existing_ui_dist" = true ] && [ -f "$WEB_DIST/index.html" ]; then
  echo "  -> Reusing existing @paperclipai/web dist output"
else
  echo "  -> Building @paperclipai/web..."
  pnpm --dir "$REPO_ROOT" --filter @paperclipai/web build
fi
if [ ! -f "$WEB_DIST/index.html" ]; then
  echo "Error: web build output missing at $WEB_DIST/index.html"
  exit 1
fi
rm -rf "$SERVER_WEB_DIST"
cp -r "$WEB_DIST" "$SERVER_WEB_DIST"
echo "  -> Copied web/dist to server/web-dist"
