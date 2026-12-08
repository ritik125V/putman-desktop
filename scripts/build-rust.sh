#!/usr/bin/env bash
# Thin wrapper kept for older docs: builds the native Rust core in release mode
set -e
cd "$(dirname "${BASH_SOURCE[0]}")/.."
exec cargo build --release --manifest-path rust_core/Cargo.toml
