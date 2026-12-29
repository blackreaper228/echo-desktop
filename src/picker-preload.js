const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('echoPicker', {
  onSources: (cb) => ipcRenderer.on('picker:sources', (_event, sources) => cb(sources)),
  select: (id, withAudio) => ipcRenderer.send('picker:select', { id, withAudio }),
  cancel: () => ipcRenderer.send('picker:cancel'),
});
