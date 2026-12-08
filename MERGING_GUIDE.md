# 🔄 Website-to-Desktop Merging Guide & Protocol

> **Engineering Protocol for Propagating Website Changes to Putman Desktop**  
> *Workflow Philosophy:* **Website First, Desktop Follows.**  
> *Rule:* Changes are perfected and verified on the Website (`Putman` repo, checked out locally as `WakeUpRunner`, Port 3000) first, then shipped to Desktop (`putman-desktop` repo, checked out as `PutmanDesktop`, Port 3334).
>
> This file is kept **identical** in both repositories: `WakeUpRunner/docs/WEBSITE_TO_DESKTOP_MERGING_GUIDE.md` and `PutmanDesktop/MERGING_GUIDE.md`. Edit one, copy it to the other.

---

## 1. Merging Governance & Mandatory Agent Protocol

When bringing changes from the Website to Desktop:
1. **Always Ask Approval First**: The agent MUST ask the user's explicit permission before touching any file in `PutmanDesktop`.
2. **Be Straightforward & Concise**: State exactly which files need merging and what will be affected without throwing long walls of text.
3. **Assess Impact**: Identify what desktop features get affected before touching code.
4. **Preserve Decoupled Ports**: Desktop prefers **Port 3334** (falls back to 3335–3339 only if taken), isolated from the website dev server on 3000. The two never talk to each other at runtime.
5. **Never Publish Without Asking**: Pushing either repo or pushing a `v*` tag (which publishes installers via CI) requires explicit user approval.

---

## 2. How the Sync Actually Works

Desktop does **not** keep a copy of the website's source. It embeds the website's **Next.js standalone production build**:

```
WakeUpRunner (Putman)                         PutmanDesktop
─────────────────────                         ─────────────
npm run build  ──►  .next/standalone/  ─┐
                    .next/static/      ─┼─ npm run sync:standalone ──►  standalone/   (gitignored)
                    public/            ─┘                                 └─ putman-sync.json (website commit)
                                                                    rust_core/ ── npm run build:rust ──► libputman_core.so / putman_core.dll
                                                                    electron-builder ──► AppImage · deb · NSIS · portable
```

- `scripts/sync-standalone.mjs` (cross-platform) copies the bundle, **strips any `.env*` files**, drops `.next/cache`, and records the bundled website commit in `standalone/putman-sync.json`.
- The website checkout is found via `$PUTMAN_WEB_DIR`, else `../Putman`, else `../WakeUpRunner`.
- `scripts/verify-bundle.mjs` (`npm run verify`) fails packaging if the UI bundle or native core is missing or an env file leaked in. Every `dist:*` script runs it first.
- At runtime `main.js` starts `standalone/server.js` in a supervised Electron `utilityProcess` on `127.0.0.1`, waits until it answers, then loads it in the window (auto-restarts on crash; only 4 crashes within 5 minutes stop the app with an error dialog, logged to `main.log`).

So **any UI change on the website reaches Desktop just by rebuilding + re-syncing**. Desktop-only code lives in `main.js`, `preload.js`, `nativeRunner.js` and `rust_core/`.

---

## 3. Shared vs. Divergent Architecture Matrix

| Domain / Layer | Shared? | Status & Porting Rules |
| :--- | :---: | :--- |
| **UI Components & Layout** | ✅ Yes | Comes from the website build automatically (`src/components/`, `src/features/`, themes, JSON viewer, command palette). |
| **LocalStorage & Object IDs** | ✅ Yes | Same code. LocalStorage is per-origin, which is why Desktop keeps a stable port (`http://localhost:3334`). |
| **Data Contracts & Types** | ✅ Yes | `WorkflowData`, `IWorkflowStepData`, and telemetry types are identical. |
| **API Execution Engine** | ❌ **NO** | **DIVERGENT.** When `window.putmanDesktop.executeStep` exists, `runnerClient.ts` sends every step to the native Rust core (reqwest + Tokio, pooled client, 25 MB body cap) instead of browser `fetch` / Edge Runner. Never port browser `fetch` or Edge Runner logic to Desktop. |
| **Server & Electron Lifecycle** | ❌ **NO** | **DIVERGENT.** Desktop-only: `main.js`, `preload.js`, `nativeRunner.js`, `rust_core/`. |

---

## 4. Preload Bridge Contract (`window.putmanDesktop`)

The website feature-detects these members. Keep them backward compatible; add, don't rename.

| Member | Used by (website) | Purpose |
| :--- | :--- | :--- |
| `isDesktop`, `platform`, `appVersion` | `runnerClient.ts`, `routeTelemetry.ts`, `CommandPalette.tsx` | Environment detection |
| `executeStep(payload)` | `runnerClient.ts` | Run one step in Rust (interpolates `{{var}}` in URL/query/headers/body, merges cookies, evaluates expected status, extracts variables) |
| `startScaleTest` / `cancelScaleTest` / `onScaleTick` / `onScaleComplete` | `tauriBridge.ts` | Native load testing |
| `getSystemInfo()` | (diagnostics) | App/Electron/engine status |
| `checkForUpdates()` | `CommandPalette.tsx` | Opens `https://putman.r8r.in/version/<appVersion>` |
| `getUpdateStatus()` | `CommandPalette.tsx` | `{ current, latest, updateAvailable, versionPageUrl }` |

---

## 5. Version Checker

| Piece | Location |
| :--- | :--- |
| Latest version (single source of truth) | Website `src/lib/releaseInfo.ts` → `LATEST_DESKTOP_VERSION` |
| JSON API polled by Desktop | `GET https://putman.r8r.in/api/version` → `{ latest, versionPage, downloads[] }` |
| Status page | `https://putman.r8r.in/version/<version>` → *Update available* / *Up to date* / *Pre-release* / *Unrecognized*, with download buttons |
| Latest-download page | `https://putman.r8r.in/version` |
| Desktop behaviour | Background check ≤ once/24 h (8 s after launch). If newer: dialog *View update / Later / Skip this version*. **Help → Check for Updates…** and the ⌘K palette item always open `/version/<current-version>`. |
| Opt-out / testing | `PUTMAN_DISABLE_UPDATE_CHECK=1`, `PUTMAN_UPDATE_API_URL=…`, `PUTMAN_VERSION_PAGE_BASE=…` |

Download URLs are built from the asset names in `releaseInfo.ts`, which **must match** the `artifactName` patterns in `PutmanDesktop/package.json`:
`Putman-Setup-<v>.exe`, `Putman-<v>-Portable.exe`, `Putman-<v>-x86_64.AppImage`, `putman-desktop_<v>_amd64.deb`.

---

## 6. Step-by-Step Merge Checklist (local)

1. **Identify the change**: UI/styling/LocalStorage → needs only a rebuild + sync. Bridge/engine → also touches `PutmanDesktop` files (ask first).
2. **Request user approval**: *"Do you approve merging [Feature Name] into Desktop (`PutmanDesktop`)?"*
3. **Build & sync** (from `PutmanDesktop/`):
   ```bash
   npm run prepare:all     # = build:web → build:rust → sync:standalone → verify
   npm start               # dev launch (Linux dev: add -- --no-sandbox if chrome-sandbox isn't root-owned)
   ```
4. **Verify**: window loads `http://localhost:3334`, Help → About shows *Rust core (loaded)*, a step against a local server succeeds. Logs: `~/.config/putman-desktop/logs/main.log` (Linux) / `%APPDATA%\putman-desktop\logs\main.log` (Windows).
5. **Package**: `npm run dist:linux` (on Linux) or `npm run dist:win` (on Windows).
   The HTTP cache is cleared automatically on the first launch of a new app version; no manual cache wipe is needed.

---

## 7. Release Checklist

1. Bump `version` in `PutmanDesktop/package.json`.
2. Bump `LATEST_DESKTOP_VERSION` (+ `LATEST_DESKTOP_RELEASE_DATE`) in website `src/lib/releaseInfo.ts`.
3. Push both repos (website deploy makes older desktops see the update; do this once installers are published, or right after CI succeeds).
4. Tag desktop: `git tag v<version> && git push origin v<version>`.
5. CI (`.github/workflows/release.yml`) on Ubuntu 22.04 + Windows: checks the tag matches `package.json`, builds web + Rust, syncs, verifies, packages, **smoke-launches the app and waits for the embedded server**, then attaches installers to the GitHub Release.
