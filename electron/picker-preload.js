const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('picker', {
  onSources: (callback) => ipcRenderer.on('picker:sources', (event, sources) => callback(sources)),
  choose: (id) => ipcRenderer.send('picker:choice', id),
});
