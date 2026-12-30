const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('echoTitlebar', {
  minimize: () => ipcRenderer.send('window:minimize'),
  toggleMaximize: () => ipcRenderer.send('window:toggle-maximize'),
  close: () => ipcRenderer.send('window:close'),
  isMaximized: () => ipcRenderer.invoke('window:is-maximized'),
  onMaximizedChange: (cb) => ipcRenderer.on('window:maximized-change', (_e, maximized) => cb(Boolean(maximized))),
  onFocusChange: (cb) => ipcRenderer.on('window:focus-change', (_e, focused) => cb(Boolean(focused))),
  getUpdateState: () => ipcRenderer.invoke('desktop:get-update-state'),
  onUpdateState: (cb) => ipcRenderer.on('desktop:update-state', (_e, state) => cb(state)),
  triggerUpdateAction: () => ipcRenderer.send('desktop:update-action'),
  onDeafenSound: (cb) => ipcRenderer.on('sound:deafen', (_e, deafened) => cb(Boolean(deafened))),
});
