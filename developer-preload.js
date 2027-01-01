'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('dsapi', {
  getConfig: () => ipcRenderer.invoke('cfg:get'),
  saveConfig: (patch) => ipcRenderer.invoke('cfg:save', patch),
  getRuntime: () => ipcRenderer.invoke('runtime:get'),
  menuCommand: (command) => ipcRenderer.invoke('menu:command', String(command || '')),
  dragWindow: (action, x, y) => ipcRenderer.send('window:drag', String(action || ''), Number(x) || 0, Number(y) || 0),
  getWindowState: () => ipcRenderer.invoke('window:state'),
  onWindowState: (cb) => { const fn = (_e, s) => cb(s); ipcRenderer.on('window:state', fn); return () => ipcRenderer.removeListener('window:state', fn); },
  onConfig: (cb) => {
    const fn = (_e, config) => cb(config);
    ipcRenderer.on('config', fn);
    return () => ipcRenderer.removeListener('config', fn);
  },
});
