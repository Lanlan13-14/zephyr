const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('zephyrOne', {
  invoke(command, args) {
    return ipcRenderer.invoke(command, args);
  },
  // Native clipboard via main process (works even with browser clipboard-read
  // permission set to false).
  readClipboardText() {
    return ipcRenderer.invoke('one_clipboard_read_text');
  },
  writeClipboardText(text) {
    return ipcRenderer.invoke('one_clipboard_write_text', String(text ?? ''));
  },
  openExternalUrl(url) {
    return ipcRenderer.invoke('one_shell_open_external', String(url || ''));
  },
  onProgress(listener) {
    if (typeof listener !== 'function') return () => {};
    const handler = (_event, payload) => listener(payload);
    ipcRenderer.on('runtime_progress', handler);
    return () => ipcRenderer.removeListener('runtime_progress', handler);
  },
  onShown(listener) {
    if (typeof listener !== 'function') return () => {};
    const handler = () => listener();
    ipcRenderer.on('zephyr-one:shown', handler);
    return () => ipcRenderer.removeListener('zephyr-one:shown', handler);
  },
  onWindowState(listener) {
    if (typeof listener !== 'function') return () => {};
    const handler = (_event, payload) => listener(payload);
    ipcRenderer.on('zephyr-one:window-state', handler);
    return () => ipcRenderer.removeListener('zephyr-one:window-state', handler);
  },
});
