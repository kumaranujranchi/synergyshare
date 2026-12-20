'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('remoteDeskDesktop', {
  isDesktop: true,
  getState: () => ipcRenderer.invoke('desktop:getState'),
  saveSettings: (next) => ipcRenderer.invoke('desktop:saveSettings', next),
  setUnattended: (secret) => ipcRenderer.invoke('desktop:setUnattended', secret),
  startHost: () => ipcRenderer.invoke('desktop:startHost'),
  stopHost: () => ipcRenderer.invoke('desktop:stopHost'),
  endSession: () => ipcRenderer.invoke('desktop:endSession'),
  togglePerm: (key, on) => ipcRenderer.invoke('desktop:togglePerm', key, on),
  copyText: (text) => ipcRenderer.invoke('desktop:copyText', text),
  onState: (cb) => ipcRenderer.on('desktop:state', (_, data) => cb(data)),
});
