'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('vr', {
  pickFile: () => ipcRenderer.invoke('pick-file'),
  pickReference: () => ipcRenderer.invoke('pick-reference'),
  pickOutput: suggested => ipcRenderer.invoke('pick-output', suggested),
  analyze: (file, reference) => ipcRenderer.invoke('engine', 'analyze', { file, reference }),
  repair: (output, trim, mode, keepBroken) => ipcRenderer.invoke('engine', 'repair', { output, trim, mode, keepBroken }),
  verify: (output, gpu) => ipcRenderer.invoke('engine', 'verify', { output, gpu }),
  undo: file => ipcRenderer.invoke('engine', 'undo', { file }),
  drives: (file, output, size) => ipcRenderer.invoke('engine', 'drives', { file, output, size }),
  cancel: () => ipcRenderer.send('cancel'),
  showInFolder: p => ipcRenderer.invoke('show-in-folder', p),
  openPath: p => ipcRenderer.invoke('open-path', p),
  appInfo: () => ipcRenderer.invoke('app-info'),
  pathForFile: f => webUtils.getPathForFile(f),
  onEvent: fn => ipcRenderer.on('engine-event', (_e, ev) => fn(ev)),
  onOpenFile: fn => ipcRenderer.on('open-file', (_e, f) => fn(f)),
  getSettings: () => ipcRenderer.invoke('get-settings'),
  setSettings: patch => ipcRenderer.invoke('set-settings', patch),
  setContextMenu: on => ipcRenderer.invoke('set-context-menu', on),
  pickFolder: () => ipcRenderer.invoke('pick-folder'),
  adjustOutput: p => ipcRenderer.invoke('adjust-output', p),
  taskbar: (v, mode) => ipcRenderer.send('taskbar', v, mode),
  notify: (title, body, isError) => ipcRenderer.send('notify', title, body, isError),
});
