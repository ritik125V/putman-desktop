const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const net = require('net');
const { spawn } = require('child_process');
const { executeNativeStep, startScaleBenchmark, cancelScaleBenchmark } = require('./nativeRunner');

// Disable SUID sandbox check on Linux desktop environments
if (process.platform === 'linux') {
  app.commandLine.appendSwitch('no-sandbox');
  app.commandLine.appendSwitch('disable-gpu-sandbox');
  app.commandLine.appendSwitch('ozone-platform-hint', 'auto');
  app.commandLine.appendSwitch('enable-features', 'WaylandWindowDecorations');
}

let mainWindow = null;
let serverProcess = null;
let activeTargetUrl = null;
const DESKTOP_PORT = 3334;

function isPortActive(port) {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${port}`, () => {
      resolve(true);
    });
    req.on('error', () => resolve(false));
    req.setTimeout(1000, () => {
      req.destroy();
      resolve(false);
    });
  });
}

function findAvailablePort(preferredPort = DESKTOP_PORT) {
  return new Promise((resolve) => {
    const tester = net.createServer();
    tester.once('error', () => {
      const fallback = net.createServer();
      fallback.listen(0, '127.0.0.1', () => {
        const address = fallback.address();
        const freePort = typeof address === 'object' && address ? address.port : preferredPort;
        fallback.close(() => resolve(freePort));
      });
    });
    tester.once('listening', () => {
      tester.close(() => resolve(preferredPort));
    });
    tester.listen(preferredPort, '127.0.0.1');
  });
}

function stopServer() {
  if (serverProcess) {
    try {
      serverProcess.kill();
    } catch {}
    serverProcess = null;
  }
}

async function startServerIfNeeded() {
  const port = await findAvailablePort(DESKTOP_PORT);

  // 100% self-contained embedded production server inside PutmanDesktop
  // Uses Electron's embedded Node runtime so end users do not need Node installed
  const baseDir = app.isPackaged ? process.resourcesPath : __dirname;
  const standaloneDir = path.resolve(baseDir, 'standalone');
  const standalonePath = path.resolve(standaloneDir, 'server.js');
  console.log(`[Putman Desktop] Starting isolated desktop server from: ${standalonePath}`);

  if (!fs.existsSync(standalonePath)) {
    throw new Error(`Embedded server entry not found at ${standalonePath}`);
  }

  serverProcess = spawn(process.execPath, [standalonePath], {
    cwd: standaloneDir,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      PORT: String(port),
      HOSTNAME: '127.0.0.1',
      NODE_ENV: 'production',
    },
    stdio: 'inherit',
  });

  serverProcess.on('error', (err) => {
    console.error('[Putman Desktop] Failed to start standalone server:', err);
  });

  // Wait for server to respond
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 200));
    const active = await isPortActive(port);
    if (active) {
      console.log(`[Putman Desktop] Desktop server ready on port ${port}`);
      break;
    }
  }

  return `http://localhost:${port}`;
}

function createWindow(targetUrl) {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1024,
    minHeight: 680,
    backgroundColor: '#09090b',
    icon: path.join(__dirname, 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webSecurity: true,
    },
    autoHideMenuBar: true,
    title: 'Putman',
  });

  console.log(`[Putman Desktop] Loading UI from: ${targetUrl}`);
  mainWindow.webContents.session.clearCache().catch(() => {});
  mainWindow.loadURL(targetUrl);

  mainWindow.webContents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL) => {
    console.error(`[Putman Desktop] Failed to load URL: ${validatedURL} (${errorCode}: ${errorDescription})`);
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// IPC Handlers for native OS socket execution
ipcMain.handle('putman:execute-step', async (event, payload) => {
  return await executeNativeStep(payload);
});

// IPC Handlers for real-time scale benchmark
ipcMain.on('putman:start-scale-test', (event, options) => {
  try {
    startScaleBenchmark(
      options,
      (tick) => {
        if (event.sender && !event.sender.isDestroyed()) {
          event.sender.send('putman:scale-tick', tick);
        }
      },
      (report) => {
        if (event.sender && !event.sender.isDestroyed()) {
          event.sender.send('putman:scale-complete', report);
        }
      }
    );
  } catch (err) {
    if (event.sender && !event.sender.isDestroyed()) {
      event.sender.send('putman:scale-complete', { error: err.message });
    }
  }
});

ipcMain.on('putman:cancel-scale-test', () => {
  cancelScaleBenchmark();
});

ipcMain.handle('putman:get-system-info', async () => {
  return {
    platform: process.platform,
    arch: process.arch,
    electronVersion: process.versions.electron,
    chromeVersion: process.versions.chrome,
    nodeVersion: process.versions.node,
  };
});

app.whenReady().then(async () => {
  activeTargetUrl = await startServerIfNeeded();
  createWindow(activeTargetUrl);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0 && activeTargetUrl) {
      createWindow(activeTargetUrl);
    }
  });
});

app.on('before-quit', () => {
  stopServer();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    stopServer();
    app.quit();
  }
});
