#!/usr/bin/env bash
# Thin wrapper kept for older docs: the cross-platform implementation lives in sync-standalone.mjs
set -e
exec node "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/sync-standalone.mjs" "$@"
