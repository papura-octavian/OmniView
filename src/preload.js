const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('api', {
  openDialog: () => ipcRenderer.invoke('dialog:open'),
  loadFile: (filePath) => ipcRenderer.invoke('file:load', filePath),
  decode: (filePath, version, urgent) => ipcRenderer.invoke('file:decode', filePath, version, urgent),
  promote: (filePath, version) => ipcRenderer.invoke('file:promote', filePath, version),
  siblings: (filePath) => ipcRenderer.invoke('file:siblings', filePath),
  showInFolder: (filePath) => ipcRenderer.invoke('file:showInFolder', filePath),
  confirmTrash: (filePath) => ipcRenderer.invoke('file:confirmTrash', filePath),
  trash: (filePath) => ipcRenderer.invoke('file:trash', filePath),
  saveImage: (payload) => ipcRenderer.invoke('image:save', payload),
  copyImage: (png) => ipcRenderer.invoke('image:copy', png),
  videoInfo: (filePath) => ipcRenderer.invoke('video:info', filePath),
  prepareVideo: (filePath, mode) => ipcRenderer.invoke('video:prepare', filePath, mode),
  cancelVideo: () => ipcRenderer.invoke('video:cancel'),
  closeWindow: () => ipcRenderer.invoke('window:close'),
  pathForFile: (file) => webUtils.getPathForFile(file),
  onOpenPath: (cb) => ipcRenderer.on('open-path', (_e, p) => cb(p)),
  onVideoProgress: (cb) => ipcRenderer.on('video:progress', (_e, info) => cb(info))
});
