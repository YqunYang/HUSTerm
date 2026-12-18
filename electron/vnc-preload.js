const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('hustermVnc', {
  config: () => ipcRenderer.invoke('desktop:viewer-config'),
  onTunnelEnded: callback => { ipcRenderer.on('desktop:viewer-tunnel-ended', () => callback()); },
  close: () => ipcRenderer.invoke('desktop:viewer-close'),
  clipboardRead: () => ipcRenderer.invoke('desktop:clipboard-read'),
  clipboardWrite: text => ipcRenderer.invoke('desktop:clipboard-write', text)
});
