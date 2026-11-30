'use strict';

// The only bridge between the host page and the native side. The page can
// read config, report session state and forward input events; nothing else.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld(
  'agent',
  Object.freeze({
    getConfig: () => ipcRenderer.invoke('agent:get-config'),
    permissions: () => ipcRenderer.invoke('agent:permissions'),
    openPermissionSettings: (kind) => ipcRenderer.invoke('agent:open-settings', String(kind)),
    setSession: (active) => ipcRenderer.send('agent:session', !!active),
    input: (msg) => ipcRenderer.send('agent:input', msg),
    attention: () => ipcRenderer.send('agent:attention'),
    openViewer: (opts) => ipcRenderer.invoke('agent:open-viewer', opts),
  }),
);
