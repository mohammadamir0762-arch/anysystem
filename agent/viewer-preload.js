'use strict';

// Bridge for "Control another device" windows. They run the normal web viewer
// and can only fetch the ID, password and server they were opened with (once).
// They get none of the host window's screen-sharing or input APIs.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld(
  'anysystemViewer',
  Object.freeze({
    launch: () => ipcRenderer.invoke('viewer:launch'),
  }),
);
