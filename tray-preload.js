'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('trayApi', {
  action: (id) => ipcRenderer.send('tray:action', String(id || '')),
  close: () => ipcRenderer.send('tray:close'),
  ready: () => ipcRenderer.send('tray:ready'),
  onState: (cb) => {
    const fn = (_e, state) => cb(state);
    ipcRenderer.on('tray:state', fn);
    return () => ipcRenderer.removeListener('tray:state', fn);
  },
});
