#!/usr/bin/env bash
set -e

DESKTOP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUST_CORE_DIR="$DESKTOP_DIR/rust_core"

echo "[Putman Desktop] Building native Rust core in release mode..."
cargo build --release --manifest-path "$RUST_CORE_DIR/Cargo.toml"

echo "[Putman Desktop] Verifying libputman_core.so..."
ls -lh "$RUST_CORE_DIR/target/release/libputman_core.so"
echo "[Putman Desktop] Native Rust core build complete!"
