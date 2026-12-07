const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('putmanDesktop', {
  isDesktop: true,
  platform: process.platform,
  executeStep: (payload) => ipcRenderer.invoke('putman:execute-step', payload),
  getSystemInfo: () => ipcRenderer.invoke('putman:get-system-info'),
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
});
