#!/usr/bin/env bash
set -e

DESKTOP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if [ -n "${PUTMAN_WEB_DIR:-}" ]; then
  WEBSITE_DIR="$PUTMAN_WEB_DIR"
elif [ -d "$DESKTOP_DIR/../Putman/.next/standalone" ]; then
  WEBSITE_DIR="$(cd "$DESKTOP_DIR/../Putman" && pwd)"
elif [ -d "$DESKTOP_DIR/../WakeUpRunner/.next/standalone" ]; then
  WEBSITE_DIR="$(cd "$DESKTOP_DIR/../WakeUpRunner" && pwd)"
else
  echo "[Putman Desktop] Error: .next/standalone not found in ../Putman or ../WakeUpRunner. Run 'npm run build' first."
  exit 1
fi
STANDALONE_DIR="$DESKTOP_DIR/standalone"

if [ ! -d "$WEBSITE_DIR/.next/standalone" ]; then
  echo "[Putman Desktop] Error: .next/standalone not found in $WEBSITE_DIR. Run 'npm run build' first."
  exit 1
fi

echo "[Putman Desktop] Syncing Next.js standalone build to $STANDALONE_DIR..."
mkdir -p "$STANDALONE_DIR"

# 1. Sync standalone bundle including all hidden dotfiles (.next/server, BUILD_ID, etc.)
cp -a "$WEBSITE_DIR/.next/standalone/." "$STANDALONE_DIR/"

# 2. Sync static chunks
mkdir -p "$STANDALONE_DIR/.next/static"
cp -r "$WEBSITE_DIR/.next/static/." "$STANDALONE_DIR/.next/static/"

# 3. Sync public assets
mkdir -p "$STANDALONE_DIR/public"
cp -r "$WEBSITE_DIR/public/." "$STANDALONE_DIR/public/"

echo "[Putman Desktop] Standalone sync completed successfully!"
