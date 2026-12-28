// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld(
  "mate",
  Object.freeze({
    platform: process.platform,
    request: (method, body) => ipcRenderer.invoke("ade:request", method, body),
    onSessionUpdate: (fn) => {
      const handler = (_event, data) => fn(data);
      ipcRenderer.on("ade:session-update", handler);
      return () => ipcRenderer.removeListener("ade:session-update", handler);
    },
  })
);
