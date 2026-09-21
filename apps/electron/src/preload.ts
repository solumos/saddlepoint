import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("saddlepoint", {
  snapshot: () => ipcRenderer.invoke("harness:snapshot"),
  rpc: (method: string, params?: unknown) => ipcRenderer.invoke("harness:rpc", method, params),
  connection: () => ipcRenderer.invoke("harness:connection"),
  chooseWorkspace: () => ipcRenderer.invoke("workspace:choose"),
  chooseDirectory: (defaultPath?: string) => ipcRenderer.invoke("dialog:directory", defaultPath),
  chooseImages: () => ipcRenderer.invoke("dialog:images"),
  revealSkills: () => ipcRenderer.invoke("skills:reveal"),
  openExternal: (url: string) => ipcRenderer.invoke("shell:openExternal", url),
  speak: (text: string) => ipcRenderer.invoke("voice:speak", text),
  dictate: () => ipcRenderer.invoke("voice:dictate"),
  onEvent: (callback: (event: unknown) => void) => {
    const listener = (_event: unknown, payload: unknown) => callback(payload);
    ipcRenderer.on("harness:event", listener);
    return () => ipcRenderer.removeListener("harness:event", listener);
  },
});
