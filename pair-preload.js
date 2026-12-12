const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('pairDialog', {
  info: () => ipcRenderer.invoke('remote:info'),
  reset: () => ipcRenderer.invoke('remote:reset'),
  setKey: (key) => ipcRenderer.invoke('remote:setKey', key),
  disable: () => ipcRenderer.send('remote:disable'),
  close: () => ipcRenderer.send('remote:close'),
  openTmdb: () => ipcRenderer.send('remote:tmdb'),
  onClients: (fn) => ipcRenderer.on('remote:clients', (_e, n) => fn(n)),
});
