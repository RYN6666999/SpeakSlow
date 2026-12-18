const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("copilotAPI", {
  getState: () => ipcRenderer.invoke("copilot-get-state"),
  toggle: () => ipcRenderer.invoke("copilot-toggle"),
  dispatch: (text, options) => ipcRenderer.invoke("copilot-dispatch", text, options),
  cancel: (options) => ipcRenderer.invoke("copilot-cancel", options),
  transcribeUtterance: (wavBytes) => ipcRenderer.invoke("copilot-transcribe-utterance", wavBytes),
  onStateChanged: (callback) => {
    const handler = (_event, state) => callback(state);
    ipcRenderer.on("copilot-state-changed", handler);
    return () => ipcRenderer.removeListener("copilot-state-changed", handler);
  },
});
