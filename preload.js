const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('telemetryAPI', {
  chooseFolder: () => ipcRenderer.invoke('choose-folder'),
  getSavedFolder: () => ipcRenderer.invoke('get-saved-folder'),
  getTheme: () => ipcRenderer.invoke('get-theme'),
  saveTheme: theme => ipcRenderer.invoke('save-theme', theme),
  getExampleEnabled: () => ipcRenderer.invoke('get-example-enabled'),
  saveExampleEnabled: enabled => ipcRenderer.invoke('save-example-enabled', enabled),
  readExample: () => ipcRenderer.invoke('read-example-telemetry'),
  saveFolder: folder => ipcRenderer.invoke('save-folder', folder),
  openExternal: url => ipcRenderer.invoke('open-external', url),
  appInfo: () => ipcRenderer.invoke('app-info'),
  localization: () => ipcRenderer.invoke('localization'),
  readFolder: folder => ipcRenderer.invoke('read-telemetry-folder', folder),
  syncConfig: () => ipcRenderer.invoke('sync-config'),
  setAutoSync: enabled => ipcRenderer.invoke('sync-auto', enabled),
  listPhones: () => ipcRenderer.invoke('sync-devices'),
  syncPhone: deviceId => ipcRenderer.invoke('sync-start', deviceId),
  cancelSync: () => ipcRenderer.invoke('sync-cancel'),
  onSyncProgress: callback => {
    const listener = (_, progress) => callback(progress);
    ipcRenderer.on('sync-progress', listener);
    return () => ipcRenderer.removeListener('sync-progress', listener);
  },
  aiGetConfig: () => ipcRenderer.invoke('ai-get-config'),
  aiSaveConfig: config => ipcRenderer.invoke('ai-save-config', config),
  aiSaveKey: payload => ipcRenderer.invoke('ai-save-key', payload),
  aiClearKey: payload => ipcRenderer.invoke('ai-clear-key', payload),
  aiListModels: payload => ipcRenderer.invoke('ai-list-models', payload),
  aiEvaluate: payload => ipcRenderer.invoke('ai-evaluate', payload),
  aiCancel: () => ipcRenderer.invoke('ai-cancel'),
  aiSaveEvaluation: payload => ipcRenderer.invoke('ai-save-evaluation', payload),
  aiGetEvaluation: sessionKey => ipcRenderer.invoke('ai-get-evaluation', sessionKey),
  aiDeleteEvaluation: sessionKey => ipcRenderer.invoke('ai-delete-evaluation', sessionKey),
  onAiProgress: callback => {
    const listener = (_, progress) => callback(progress);
    ipcRenderer.on('ai-progress', listener);
    return () => ipcRenderer.removeListener('ai-progress', listener);
  }
});
