const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('echoShortcuts', {
  getState: () => ipcRenderer.invoke('shortcuts:get'),
  save: (shortcuts) => ipcRenderer.invoke('shortcuts:save', shortcuts),
  reset: () => ipcRenderer.invoke('shortcuts:reset'),
  setRecording: (active) => ipcRenderer.send('shortcuts:recording', active),
  getAppVersion: () => ipcRenderer.invoke('app:version'),
  checkUpdates: () => ipcRenderer.invoke('updater:check'),
  onUpdateStatus: (cb) => ipcRenderer.on('updater:status', (_event, payload) => cb(payload)),
});
