# Putman Desktop

**Native desktop application for [Putman](https://github.com/ritik125V/Putman)** — GPU-accelerated Chromium UI paired with a multi-threaded **Rust Tokio OS socket engine** (`0 CORS`, unrestricted headers, sub-millisecond latency, and high-throughput load testing).

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Website Repo](https://img.shields.io/badge/UI-ritik125V%2FPutman-black)](https://github.com/ritik125V/Putman)
[![Rust Core](https://img.shields.io/badge/Core-Rust_Tokio_FFI-dea584?logo=rust)](rust_core/Cargo.toml)

---

## Download (End Users)

Get the latest version at **[putman.r8r.in/version](https://putman.r8r.in/version)** or from the **[Releases](https://github.com/ritik125V/putman-desktop/releases)** page (no Node.js or Rust installation required):

| Platform | File | Notes |
| :--- | :--- | :--- |
| **Windows** (x64) | `Putman-Setup-<version>.exe` | Installer: choose the folder, Start Menu + desktop shortcuts |
| **Windows** (x64) | `Putman-<version>-Portable.exe` | No install, runs from anywhere |
| **Linux** (x86_64) | `Putman-<version>-x86_64.AppImage` | `chmod +x` and run, works on most distros |
| **Debian / Ubuntu** (amd64) | `putman-desktop_<version>_amd64.deb` | `sudo apt install ./putman-desktop_<version>_amd64.deb` |

### Updates
Putman checks `putman.r8r.in/api/version` at most once a day and tells you when a newer version exists. **Help → Check for Updates…** (or `Ctrl+K` → *Check for updates*) opens `putman.r8r.in/version/<your-version>`, which shows whether you're up to date and links the new installers. Installing over an existing version keeps your workflows. To disable the background check, set `PUTMAN_DISABLE_UPDATE_CHECK=1`.

### Troubleshooting
- Logs: `~/.config/putman-desktop/logs/main.log` (Linux), `%APPDATA%\putman-desktop\logs\main.log` (Windows), or **Help → Open Logs Folder**.
- Putman runs a single instance; launching it again focuses the open window.
- The embedded UI uses `127.0.0.1:3334` (falls back to 3335–3339 if busy).

---

## Key Capabilities

- **Zero-CORS Native OS Sockets**: Executes HTTP requests directly through compiled Rust (`libputman_core.so` / `.dylib` / `putman_core.dll`) via `koffi` FFI with `rustls` TLS — supports arbitrary restricted headers (`User-Agent`, `Origin`, `Referer`, `Cookie`) and local/LAN/private endpoints.
- **Self-Contained Runtime**: Runs the embedded Next.js production server in a supervised Electron `utilityProcess` on `127.0.0.1:3334` (auto-restarts on crash, isolated from website dev servers). Requests run off the main thread, so the UI never freezes.
- **Hardened Shell**: Single instance, context isolation, external links open in your browser, device permissions denied, window size/position remembered.
- **AutoCannon-Grade Scale Testing**: Multi-threaded Tokio load runner with real-time percentiles streamed to Electron via IPC.
- **100% Web UI Parity**: Syncs directly from [Putman](https://github.com/ritik125V/Putman) (`Putman dark`, `Orion N5`, JSON tree viewer, HTML/media inspector, Tiny URL import, AST scanner, PDF audit reports).

---

## Build From Source

### Prerequisites
- **Node.js** `22+` (20.9+ works)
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
npm run prepare:all   # build:web → build:rust → sync:standalone → verify
npm start
```
`prepare:all` finds the website at `../Putman` or `../WakeUpRunner` (override with `PUTMAN_WEB_DIR`).

### 4. Package Installers Locally
```bash
npm run dist:linux   # .AppImage + .deb (on Linux)
npm run dist:win     # NSIS installer + portable .exe (on Windows)
```

### 5. Releasing
Push a `v<version>` tag matching `package.json`; CI builds and smoke-tests Linux + Windows installers and attaches them to the GitHub Release. Full checklist (including bumping `LATEST_DESKTOP_VERSION` on the website) in [MERGING_GUIDE.md](MERGING_GUIDE.md).

---

## License

MIT License — see [LICENSE](LICENSE).
