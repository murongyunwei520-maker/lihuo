const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("lihuoDesktopBridge", {
    status: () => ipcRenderer.invoke("lihuo-bridge:status"),
    retry: () => ipcRenderer.invoke("lihuo-bridge:retry"),
});
