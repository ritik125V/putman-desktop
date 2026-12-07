# Putman Desktop

**Native desktop application for [Putman](https://github.com/ritik125V/Putman)** — GPU-accelerated Chromium UI paired with a multi-threaded **Rust Tokio OS socket engine** (`0 CORS`, unrestricted headers, sub-millisecond latency, and high-throughput load testing).

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Website Repo](https://img.shields.io/badge/UI-ritik125V%2FPutman-black)](https://github.com/ritik125V/Putman)
[![Rust Core](https://img.shields.io/badge/Core-Rust_Tokio_FFI-dea584?logo=rust)](rust_core/Cargo.toml)

---

## Download (End Users)

Download the pre-built installer for your operating system from the **[Releases](https://github.com/ritik125V/putman-desktop/releases)** page (no Node.js or Rust installation required):

| Platform | Package |
| :--- | :--- |
| **Windows** | `.exe` Installer (`NSIS`) or Portable `.exe` |
| **macOS** | `.dmg` / `.zip` |
| **Linux** | `.AppImage` / `.deb` |

---

## Key Capabilities

- **Zero-CORS Native OS Sockets**: Executes HTTP requests directly through compiled Rust (`libputman_core.so` / `.dylib` / `putman_core.dll`) via `koffi` FFI with `rustls` TLS — supports arbitrary restricted headers (`User-Agent`, `Origin`, `Referer`, `Cookie`) and local/LAN/private endpoints.
- **Self-Contained Runtime**: Runs the embedded Next.js production server inside Electron's built-in Node runtime on `127.0.0.1:3334` (isolated from website dev servers).
- **AutoCannon-Grade Scale Testing**: Multi-threaded Tokio load runner with real-time percentiles streamed to Electron via IPC.
- **100% Web UI Parity**: Syncs directly from [Putman](https://github.com/ritik125V/Putman) (`Putman dark`, `Orion N5`, JSON tree viewer, HTML/media inspector, Tiny URL import, AST scanner, PDF audit reports).

---

## Build From Source

### Prerequisites
- **Node.js** `20.9.0+`
- **Rust toolchain** (`cargo`, `rustc`)

### 1. Clone Both Repositories Side by Side
```bash
git clone https://github.com/ritik125V/Putman.git
git clone https://github.com/ritik125V/putman-desktop.git
```

### 2. Build the Web Standalone Bundle
```bash
cd Putman
npm ci
npm run build
cd ..
```

### 3. Build Rust Core, Sync UI & Launch
```bash
cd putman-desktop
npm ci
npm run build:rust
npm run sync:standalone
npm start
```

### 4. Package Standalone Installers Locally
```bash
npm run dist:linux   # .AppImage / .deb
npm run dist:mac     # .dmg / .zip (on macOS)
npm run dist:win     # .exe NSIS + portable (on Windows)
```

---

## License

MIT License — see [LICENSE](LICENSE).
