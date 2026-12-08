/**
 * Putman Desktop — preload bridge
 * Exposes a minimal, typed surface as `window.putmanDesktop` (contextIsolation on, no Node in renderer).
 * Contract consumed by the website UI: src/core/engine/runnerClient.ts, src/lib/tauriBridge.ts,
 * src/components/CommandPalette.tsx (WakeUpRunner).
 */
const { contextBridge, ipcRenderer } = require('electron');

const versionArg = process.argv.find((arg) => arg.startsWith('--putman-app-version='));
const appVersion = versionArg ? versionArg.split('=')[1] : 'unknown';

contextBridge.exposeInMainWorld('putmanDesktop', {
  isDesktop: true,
  platform: process.platform,
  appVersion,

  // Native execution (Rust core)
  executeStep: (payload) => ipcRenderer.invoke('putman:execute-step', payload),
  getSystemInfo: () => ipcRenderer.invoke('putman:get-system-info'),

  // Scale testing
  startScaleTest: (options) => ipcRenderer.send('putman:start-scale-test', options),
  cancelScaleTest: () => ipcRenderer.send('putman:cancel-scale-test'),
  onScaleTick: (callback) => {
    const handler = (_event, tick) => callback(tick);
    ipcRenderer.on('putman:scale-tick', handler);
    return () => ipcRenderer.removeListener('putman:scale-tick', handler);
  },
  onScaleComplete: (callback) => {
    const handler = (_event, report) => callback(report);
    ipcRenderer.on('putman:scale-complete', handler);
    return () => ipcRenderer.removeListener('putman:scale-complete', handler);
  },

  // Version checker: opens https://putman.r8r.in/version/<appVersion> in the system browser
  checkForUpdates: () => ipcRenderer.invoke('putman:open-version-page'),
  // { current, latest, updateAvailable, versionPageUrl }
  getUpdateStatus: () => ipcRenderer.invoke('putman:get-update-status'),
});
