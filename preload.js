'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('dsapi', {
  getConfig: () => ipcRenderer.invoke('cfg:get'),
  saveConfig: (c) => ipcRenderer.invoke('cfg:save', c),
  previewHotwords: (c) => ipcRenderer.invoke('hotwords:preview', c),
  resizeIndicator: (h) => ipcRenderer.send('indicator:resize', h),
  getRuntime: () => ipcRenderer.invoke('runtime:get'),
  startRun: () => ipcRenderer.invoke('run:start'),
  getService: () => ipcRenderer.invoke('svc:get'),
  startService: () => ipcRenderer.invoke('svc:start'),
  stopService: () => ipcRenderer.invoke('svc:stop'),
  stopRun: () => ipcRenderer.invoke('run:stop'),
  interject: (text) => ipcRenderer.invoke('interject', text),
  getPermissions: () => ipcRenderer.invoke('perm:get'),
  openPermission: (which) => ipcRenderer.invoke('perm:open', which),
  getAllPermissions: () => ipcRenderer.invoke('perm:getAll'),
  requestPermission: (which) => ipcRenderer.invoke('perm:request', which),
  closePermissions: () => ipcRenderer.invoke('perm:closeWin'),
  onStatus: (cb) => { const fn = (_e, s) => cb(s); ipcRenderer.on('status', fn); return () => ipcRenderer.removeListener('status', fn); },
  onLog: (cb) => { const fn = (_e, l) => cb(l); ipcRenderer.on('log', fn); return () => ipcRenderer.removeListener('log', fn); },
  onInterjection: (cb) => { const fn = (_e, i) => cb(i); ipcRenderer.on('interjection', fn); return () => ipcRenderer.removeListener('interjection', fn); },
  onStep: (cb) => { const fn = (_e, d) => cb(d); ipcRenderer.on('step', fn); return () => ipcRenderer.removeListener('step', fn); },
  onPlan: (cb) => { const fn = (_e, d) => cb(d); ipcRenderer.on('plan', fn); return () => ipcRenderer.removeListener('plan', fn); },
  onVoice: (cb) => { const fn = (_e, v) => cb(v); ipcRenderer.on('voice', fn); return () => ipcRenderer.removeListener('voice', fn); },
  onService: (cb) => { const fn = (_e, s) => cb(s); ipcRenderer.on('service', fn); return () => ipcRenderer.removeListener('service', fn); },
  onConfig: (cb) => { const fn = (_e, c) => cb(c); ipcRenderer.on('config', fn); return () => ipcRenderer.removeListener('config', fn); },
});
