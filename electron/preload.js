const { contextBridge, ipcRenderer, webUtils } = require('electron');

const invoke = channel => payload => ipcRenderer.invoke(channel, payload);
const send = channel => payload => ipcRenderer.send(channel, payload);
const listen = channel => callback => {
  const handler = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
};

contextBridge.exposeInMainWorld('husterm', {
  bootstrap: invoke('app:bootstrap'),
  quit: send('app:quit'),
  saveData: invoke('data:save'),
  saveSession: invoke('session:save'),
  deleteSession: invoke('session:delete'),
  moveSession: invoke('session:move'),
  folder: { save: invoke('folder:save'), delete: invoke('folder:delete'), showContextMenu: send('folder:show-context-menu'), onCommand: listen('folder:command') },
  terminal: {
    openLocal: invoke('terminal:open-local'),
    openLocalSession: invoke('terminal:open-local-session'),
    openSsh: invoke('terminal:open-ssh'),
    openX11FromSession: invoke('terminal:open-x11-from-session'),
    openTool: invoke('terminal:open-tool'),
    write: send('terminal:write'),
    resize: send('terminal:resize'),
    close: send('terminal:close'),
    startLogging: invoke('terminal:start-logging'),
    stopLogging: invoke('terminal:stop-logging'),
    exportOutput: invoke('terminal:export-output'),
    printOutput: invoke('terminal:print-output'),
    onData: listen('terminal:data'),
    onExit: listen('terminal:exit'),
    onLogState: listen('terminal:log-state')
  },
  sftp: {
    connect: invoke('sftp:connect'), pendingHostKey: invoke('sftp:pending-host-key'), trustHost: invoke('sftp:trust-host'),
    list: invoke('sftp:list'), read: invoke('sftp:read'), write: invoke('sftp:write'), mkdir: invoke('sftp:mkdir'),
    rename: invoke('sftp:rename'), chmod: invoke('sftp:chmod'), delete: invoke('sftp:delete'),
    disconnect: invoke('sftp:disconnect'), download: invoke('sftp:download'), downloadDirectory: invoke('sftp:download-directory'),
    upload: invoke('sftp:upload'), uploadDropped: invoke('sftp:upload-paths'), dragDownload: invoke('sftp:drag-download'),
    pathForDroppedFile: file => webUtils.getPathForFile(file),
    showContextMenu: send('sftp:show-context-menu'), onCommand: listen('sftp:command'),
    onProgress: listen('sftp:progress'), onState: listen('sftp:state')
  },
  tunnel: { start: invoke('tunnel:start'), save: invoke('tunnel:save'), delete: invoke('tunnel:delete'), stop: invoke('tunnel:stop'), onState: listen('tunnel:state'), onLog: listen('tunnel:log') },
  server: { start: invoke('server:start'), stop: invoke('server:stop'), onState: listen('server:state'), onLog: listen('server:log') },
  network: {
    probe: invoke('network:probe'), scanPorts: invoke('network:scan-ports'), ping: invoke('network:ping'),
    netstat: invoke('network:netstat'), wakeOnLan: invoke('network:wol'), onScanProgress: listen('network:scan-progress')
  },
  multi: { execute: invoke('multi:execute'), onProgress: listen('multi:progress') },
  macro: { save: invoke('macro:save') },
  dialog: { chooseFile: invoke('dialog:choose-file') },
  dependency: {
    requestXQuartzInstall: invoke('dependency:request-xquartz-install'),
    installXQuartz: invoke('dependency:install-xquartz'),
    prepareXQuartz: invoke('dependency:prepare-xquartz')
  },
  desktop: {
    prepare: invoke('desktop:prepare'), prepareFromSession: invoke('desktop:prepare-from-session'), prepareLinux: invoke('desktop:prepare-linux'), cancelLinux: invoke('desktop:cancel-linux'), close: invoke('desktop:close'),
    openViewer: invoke('desktop:open-viewer'), viewerConfig: invoke('desktop:viewer-config'), viewerClose: invoke('desktop:viewer-close'),
    onLinuxInstallProgress: listen('desktop:linux-install-progress')
  },
  system: {
    openUrl: invoke('system:open-url'), openPath: invoke('system:open-path'), reveal: invoke('system:reveal'),
    openLocalNetworkSettings: invoke('system:open-local-network-settings')
  },
  data: { export: invoke('data:export'), import: invoke('data:import') },
  tab: { showContextMenu: send('tab:show-context-menu'), onCommand: listen('tab:command') },
  session: { showContextMenu: send('session:show-context-menu'), onCommand: listen('session:command') },
  onCommand: listen('app:command')
});
