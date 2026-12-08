/**
 * Putman Desktop — Electron main process
 *
 * Responsibilities:
 *  - Single-instance app with a supervised, embedded Next.js UI server (utilityProcess) on 127.0.0.1
 *  - Native Rust execution bridge over IPC (see nativeRunner.js / preload.js)
 *  - Hardened window: external links open in the system browser, permissions denied by default
 *  - Version checker: compares the running version against https://putman.r8r.in/api/version and
 *    sends users to https://putman.r8r.in/version/<current-version>
 */
const {
  app,
  BrowserWindow,
  ipcMain,
  shell,
  dialog,
  Menu,
  utilityProcess,
  net,
} = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const netSock = require('net');
const { executeNativeStep, startScaleBenchmark, cancelScaleBenchmark, getEngineStatus } = require('./nativeRunner');

// ---------------------------------------------------------------------------
// Constants & configuration
// ---------------------------------------------------------------------------
const APP_VERSION = app.getVersion();
const APP_ID = 'in.r8r.putman.desktop';
// Stable origin = stable localStorage (workflows are stored per-origin), so prefer fixed ports.
const PREFERRED_PORTS = [3334, 3335, 3336, 3337, 3338, 3339];
const SERVER_READY_TIMEOUT_MS = 45_000;
const MAX_SERVER_RESTARTS = 3; // within SERVER_CRASH_WINDOW_MS
const SERVER_CRASH_WINDOW_MS = 5 * 60 * 1000;
const UPDATE_API_URL = process.env.PUTMAN_UPDATE_API_URL || 'https://putman.r8r.in/api/version';
const VERSION_PAGE_BASE = (process.env.PUTMAN_VERSION_PAGE_BASE || 'https://putman.r8r.in/version').replace(/\/$/, '');
const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const UPDATE_CHECK_DISABLED = process.env.PUTMAN_DISABLE_UPDATE_CHECK === '1';
const CANVAS_COLOR = '#0b0b0d';

if (process.platform === 'linux') {
  // AppImage cannot ship a SUID chrome-sandbox helper; Chromium's renderer sandbox is disabled there.
  app.commandLine.appendSwitch('no-sandbox');
  app.commandLine.appendSwitch('disable-gpu-sandbox');
  app.commandLine.appendSwitch('ozone-platform-hint', 'auto');
  app.commandLine.appendSwitch('enable-features', 'WaylandWindowDecorations');
}
if (process.platform === 'win32') {
  app.setAppUserModelId(APP_ID);
}

let mainWindow = null;
let serverProcess = null;
let serverPort = null;
let appOrigin = null;
let isQuitting = false;
let serverCrashTimes = [];
let lastUpdateInfo = null;

// ---------------------------------------------------------------------------
// Small persistent state + logging (userData)
// ---------------------------------------------------------------------------
const userDataDir = () => app.getPath('userData');
const statePath = () => path.join(userDataDir(), 'putman-state.json');
const logDir = () => path.join(userDataDir(), 'logs');

function readState() {
  try {
    return JSON.parse(fs.readFileSync(statePath(), 'utf8'));
  } catch {
    return {};
  }
}

function writeState(patch) {
  try {
    const next = { ...readState(), ...patch };
    fs.mkdirSync(userDataDir(), { recursive: true });
    fs.writeFileSync(statePath(), JSON.stringify(next, null, 2));
  } catch (e) {
    console.warn('[Putman Desktop] Could not persist state:', e.message);
  }
}

let logFile = null;
function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.map((a) => (a instanceof Error ? a.stack : String(a))).join(' ')}`;
  console.log(line);
  try {
    if (!logFile) {
      fs.mkdirSync(logDir(), { recursive: true });
      logFile = path.join(logDir(), 'main.log');
      // keep the log small: rotate when it grows past 2 MB
      if (fs.existsSync(logFile) && fs.statSync(logFile).size > 2 * 1024 * 1024) {
        fs.renameSync(logFile, path.join(logDir(), 'main.old.log'));
      }
    }
    // Synchronous on purpose: the line must be on disk even if a modal dialog or crash follows
    fs.appendFileSync(logFile, line + '\n');
  } catch {}
}

process.on('uncaughtException', (err) => log('Uncaught exception:', err));
process.on('unhandledRejection', (reason) => log('Unhandled rejection:', reason));

// ---------------------------------------------------------------------------
// Single instance
// ---------------------------------------------------------------------------
const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

// ---------------------------------------------------------------------------
// Embedded UI server
// ---------------------------------------------------------------------------
function isPortFree(port) {
  return new Promise((resolve) => {
    const tester = netSock.createServer();
    tester.once('error', () => resolve(false));
    tester.once('listening', () => tester.close(() => resolve(true)));
    tester.listen(port, '127.0.0.1');
  });
}

async function pickPort() {
  const remembered = readState().lastPort;
  const ordered = remembered ? [remembered, ...PREFERRED_PORTS.filter((p) => p !== remembered)] : PREFERRED_PORTS;
  for (const port of ordered) {
    if (await isPortFree(port)) return port;
  }
  // Last resort: any free port (localStorage will start empty on this origin)
  return new Promise((resolve) => {
    const srv = netSock.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

function probeServer(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/', timeout: 2000 }, (res) => {
      res.resume();
      resolve(res.statusCode > 0 && res.statusCode < 500);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function waitForServer(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!serverProcess) return false; // server exited during startup
    if (await probeServer(port)) return true;
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

function resolveStandaloneDir() {
  const baseDir = app.isPackaged ? process.resourcesPath : __dirname;
  return path.resolve(baseDir, 'standalone');
}

function spawnServer(port) {
  const standaloneDir = resolveStandaloneDir();
  const entry = path.join(standaloneDir, 'server.js');
  if (!fs.existsSync(entry)) {
    throw new Error(`Embedded UI server not found at ${entry}. Run "npm run sync:standalone".`);
  }

  log(`Starting embedded UI server on 127.0.0.1:${port}`);
  const child = utilityProcess.fork(entry, [], {
    cwd: standaloneDir,
    serviceName: 'Putman UI Server',
    stdio: 'pipe',
    env: {
      ...process.env,
      PORT: String(port),
      HOSTNAME: '127.0.0.1',
      NODE_ENV: 'production',
      NEXT_TELEMETRY_DISABLED: '1',
    },
  });

  child.stdout?.on('data', (d) => log('[ui-server]', String(d).trimEnd()));
  child.stderr?.on('data', (d) => log('[ui-server:err]', String(d).trimEnd()));

  child.on('exit', (code) => {
    log(`Embedded UI server exited with code ${code}`);
    if (serverProcess === child) serverProcess = null;
    if (!isQuitting) handleServerCrash();
  });

  serverProcess = child;
  return child;
}

async function startServer() {
  serverPort = await pickPort();
  spawnServer(serverPort);
  const ready = await waitForServer(serverPort, SERVER_READY_TIMEOUT_MS);
  if (!ready) throw new Error(`The embedded UI server did not become ready within ${SERVER_READY_TIMEOUT_MS / 1000}s.`);
  appOrigin = `http://localhost:${serverPort}`;
  writeState({ lastPort: serverPort });
  log(`Embedded UI server ready at ${appOrigin}`);
  return appOrigin;
}

async function handleServerCrash() {
  // Only crash loops are fatal: occasional crashes far apart are always recovered
  const now = Date.now();
  serverCrashTimes = serverCrashTimes.filter((t) => now - t < SERVER_CRASH_WINDOW_MS);
  if (serverCrashTimes.length >= MAX_SERVER_RESTARTS) {
    showFatalError(
      'Putman UI server keeps stopping',
      `The embedded server crashed ${MAX_SERVER_RESTARTS + 1} times within ${SERVER_CRASH_WINDOW_MS / 60000} minutes. Logs: ${logDir()}`
    );
    return;
  }
  serverCrashTimes.push(now);
  log(`Restarting embedded UI server (attempt ${serverCrashTimes.length}/${MAX_SERVER_RESTARTS} in window)`);
  try {
    spawnServer(serverPort);
    if (await waitForServer(serverPort, SERVER_READY_TIMEOUT_MS)) {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.reload();
    }
  } catch (e) {
    log('Server restart failed:', e);
  }
}

function stopServer() {
  if (serverProcess) {
    try {
      serverProcess.kill();
    } catch {}
    serverProcess = null;
  }
}

// ---------------------------------------------------------------------------
// Window
// ---------------------------------------------------------------------------
const SPLASH_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>Putman</title>
<style>html,body{margin:0;height:100%;background:${CANVAS_COLOR};color:#a1a1aa;font:13px system-ui,-apple-system,"Segoe UI",sans-serif;display:flex;align-items:center;justify-content:center}
.dot{width:8px;height:8px;border-radius:50%;background:#FF6C37;display:inline-block;margin-right:10px;animation:p 1s ease-in-out infinite}
@keyframes p{50%{opacity:.25}}</style></head><body><div><span class="dot"></span>Starting Putman…</div></body></html>`;

function loadWindowBounds() {
  const b = readState().windowBounds;
  return b && b.width >= 1024 && b.height >= 680 ? b : { width: 1440, height: 920 };
}

function saveWindowBounds() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  writeState({ windowBounds: mainWindow.getNormalBounds(), windowMaximized: mainWindow.isMaximized() });
}

function isAppUrl(url) {
  try {
    return Boolean(appOrigin) && new URL(url).origin === new URL(appOrigin).origin;
  } catch {
    return false;
  }
}

function openExternalSafe(url) {
  try {
    const { protocol } = new URL(url);
    if (protocol === 'https:' || protocol === 'http:' || protocol === 'mailto:') shell.openExternal(url);
  } catch {}
}

function createWindow() {
  const bounds = loadWindowBounds();
  mainWindow = new BrowserWindow({
    ...bounds,
    minWidth: 1024,
    minHeight: 680,
    show: false,
    backgroundColor: CANVAS_COLOR,
    icon: path.join(__dirname, 'icon.png'),
    autoHideMenuBar: true,
    title: 'Putman',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false, // preload needs require('electron'); renderer still has no Node access
      webSecurity: true,
      spellcheck: false,
      additionalArguments: [`--putman-app-version=${APP_VERSION}`],
    },
  });

  if (readState().windowMaximized) mainWindow.maximize();
  mainWindow.once('ready-to-show', () => mainWindow.show());

  const wc = mainWindow.webContents;

  // Links that leave the app open in the system browser; blob: (PDF reports) stay in-app.
  wc.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('blob:') || isAppUrl(url)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: { backgroundColor: CANVAS_COLOR, autoHideMenuBar: true },
      };
    }
    openExternalSafe(url);
    return { action: 'deny' };
  });

  wc.on('will-navigate', (event, url) => {
    if (url.startsWith('data:') || isAppUrl(url)) return;
    event.preventDefault();
    openExternalSafe(url);
  });

  wc.on('render-process-gone', (_e, details) => {
    log('Renderer process gone:', details.reason);
    if (!isQuitting && details.reason !== 'clean-exit' && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.reload();
    }
  });

  wc.on('did-fail-load', (_e, code, desc, url) => {
    if (code !== -3) log(`Failed to load ${url} (${code}: ${desc})`);
  });

  mainWindow.on('close', saveWindowBounds);
  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  mainWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(SPLASH_HTML)}`);
  return mainWindow;
}

function showFatalError(title, detail) {
  log(`${title}: ${detail}`);
  const choice = dialog.showMessageBoxSync({
    type: 'error',
    title: 'Putman',
    message: title,
    detail,
    buttons: ['Open Logs Folder', 'Quit'],
    defaultId: 1,
  });
  if (choice === 0) shell.openPath(logDir());
  isQuitting = true;
  app.quit();
}

// ---------------------------------------------------------------------------
// Version checker
// ---------------------------------------------------------------------------
function parseVersion(v) {
  const m = String(v || '').trim().replace(/^v/i, '').match(/^(\d+)\.(\d+)\.(\d+)/);
  return m ? m.slice(1).map(Number) : null;
}

function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

const versionPageUrl = () => `${VERSION_PAGE_BASE}/${encodeURIComponent(APP_VERSION)}`;

async function fetchLatestVersion() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await net.fetch(UPDATE_API_URL, {
      signal: controller.signal,
      headers: { Accept: 'application/json', 'User-Agent': `Putman-Desktop/${APP_VERSION}` },
      cache: 'no-store',
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const latest = data.latest || data.version;
    if (!parseVersion(latest)) throw new Error('Malformed version payload');
    lastUpdateInfo = {
      current: APP_VERSION,
      latest,
      updateAvailable: compareVersions(latest, APP_VERSION) > 0,
      checkedAt: new Date().toISOString(),
      versionPageUrl: versionPageUrl(),
    };
    return lastUpdateInfo;
  } finally {
    clearTimeout(timer);
  }
}

/** Manual check: always opens putman.r8r.in/version/<current-version>, which tells the user their status. */
function openVersionPage() {
  openExternalSafe(versionPageUrl());
}

/** Background check (at most once a day): prompts only when a newer version exists. */
async function backgroundUpdateCheck() {
  if (UPDATE_CHECK_DISABLED || readState().autoUpdateCheck === false) return;
  const { lastUpdateCheck = 0, dismissedVersion } = readState();
  if (Date.now() - lastUpdateCheck < UPDATE_CHECK_INTERVAL_MS) return;
  try {
    const info = await fetchLatestVersion();
    writeState({ lastUpdateCheck: Date.now() });
    if (!info.updateAvailable || info.latest === dismissedVersion || !mainWindow) return;
    const { response } = await dialog.showMessageBox(mainWindow, {
      type: 'info',
      title: 'Update available',
      message: `Putman ${info.latest} is available`,
      detail: `You are running version ${APP_VERSION}. Open the download page to get the latest version.`,
      buttons: ['View update', 'Later', 'Skip this version'],
      defaultId: 0,
      cancelId: 1,
    });
    if (response === 0) openVersionPage();
    if (response === 2) writeState({ dismissedVersion: info.latest });
  } catch (e) {
    log('Update check skipped:', e.message);
  }
}

// ---------------------------------------------------------------------------
// Menu
// ---------------------------------------------------------------------------
function buildMenu() {
  const template = [
    { label: 'File', submenu: [{ role: 'quit' }] },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' }, { role: 'redo' }, { type: 'separator' },
        { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload' }, { role: 'forceReload' }, { role: 'toggleDevTools' }, { type: 'separator' },
        { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Help',
      submenu: [
        { label: 'Check for Updates…', click: openVersionPage },
        { label: 'Open Logs Folder', click: () => shell.openPath(logDir()) },
        { type: 'separator' },
        { label: 'Putman Website', click: () => openExternalSafe('https://putman.r8r.in') },
        { label: 'Source Code (GitHub)', click: () => openExternalSafe('https://github.com/ritik125V/putman-desktop') },
        { type: 'separator' },
        {
          label: `About Putman ${APP_VERSION}`,
          click: () => {
            const engine = getEngineStatus();
            dialog.showMessageBox(mainWindow, {
              type: 'info',
              title: 'About Putman',
              message: `Putman Desktop ${APP_VERSION}`,
              detail: [
                `Native engine: ${engine.rustCoreLoaded ? 'Rust core (loaded)' : `Node.js fallback (${engine.error || 'unavailable'})`}`,
                `Electron ${process.versions.electron} · Chromium ${process.versions.chrome} · Node ${process.versions.node}`,
                `${process.platform} ${process.arch}`,
              ].join('\n'),
            });
          },
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------
ipcMain.handle('putman:execute-step', (_event, payload) => executeNativeStep(payload));

ipcMain.on('putman:start-scale-test', (event, options) => {
  const send = (channel, data) => {
    if (event.sender && !event.sender.isDestroyed()) event.sender.send(channel, data);
  };
  try {
    startScaleBenchmark(options, (tick) => send('putman:scale-tick', tick), (report) => send('putman:scale-complete', report));
  } catch (err) {
    send('putman:scale-complete', { error: err.message });
  }
});

ipcMain.on('putman:cancel-scale-test', () => cancelScaleBenchmark());

ipcMain.handle('putman:get-system-info', () => ({
  appVersion: APP_VERSION,
  platform: process.platform,
  arch: process.arch,
  electronVersion: process.versions.electron,
  chromeVersion: process.versions.chrome,
  nodeVersion: process.versions.node,
  engine: getEngineStatus(),
}));

ipcMain.handle('putman:open-version-page', () => {
  openVersionPage();
  return versionPageUrl();
});

ipcMain.handle('putman:get-update-status', async () => {
  if (lastUpdateInfo) return lastUpdateInfo;
  if (UPDATE_CHECK_DISABLED) return { current: APP_VERSION, latest: null, updateAvailable: false, versionPageUrl: versionPageUrl() };
  try {
    return await fetchLatestVersion();
  } catch (e) {
    return { current: APP_VERSION, latest: null, updateAvailable: false, error: e.message, versionPageUrl: versionPageUrl() };
  }
});

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------
app.whenReady().then(async () => {
  if (!hasSingleInstanceLock) return;
  log(`Putman Desktop ${APP_VERSION} starting (${process.platform}/${process.arch}, Electron ${process.versions.electron})`);
  buildMenu();

  // Deny device/permission prompts the app never needs; clipboard writes remain allowed.
  const ses = require('electron').session.defaultSession;
  ses.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(permission === 'clipboard-sanitized-write' || permission === 'clipboard-read');
  });

  // Clear the HTTP cache only after an upgrade (prevents stale UI assets without slowing every launch)
  const state = readState();
  if (state.lastRunVersion !== APP_VERSION) {
    await ses.clearCache().catch(() => {});
    writeState({ lastRunVersion: APP_VERSION });
  }

  createWindow();

  try {
    const origin = await startServer();
    if (mainWindow && !mainWindow.isDestroyed()) await mainWindow.loadURL(origin);
  } catch (e) {
    showFatalError('Putman could not start', `${e.message}\n\nLogs: ${logDir()}`);
    return;
  }

  setTimeout(backgroundUpdateCheck, 8000);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0 && appOrigin) {
      createWindow().loadURL(appOrigin);
    }
  });
});

app.on('before-quit', () => {
  isQuitting = true;
  cancelScaleBenchmark();
  stopServer();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    isQuitting = true;
    stopServer();
    app.quit();
  }
});
