'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('confirmToastApi', {
  action: (action, id) => ipcRenderer.send('confirm-toast:action', { action: String(action || ''), id: String(id || '') }),
  ready: () => ipcRenderer.send('confirm-toast:ready'),
  onState: (cb) => {
    const fn = (_e, state) => cb(state);
    ipcRenderer.on('confirm-toast:state', fn);
    return () => ipcRenderer.removeListener('confirm-toast:state', fn);
  },
});
