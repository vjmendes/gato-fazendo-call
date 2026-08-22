const { contextBridge, ipcRenderer } = require('electron');

// Ponte entre o app web (public/app.js) e o processo principal do Electron,
// usada pro áudio isolado por app: o main avisa qual PID foi escolhido no
// seletor de tela e manda os pedaços de PCM cru capturados daquele
// processo; o renderer remonta isso numa trilha de áudio de verdade.
contextBridge.exposeInMainWorld('desktop', {
  isElectron: true,

  onAudioSource: (callback) => {
    ipcRenderer.removeAllListeners('desktop:audio-source');
    ipcRenderer.on('desktop:audio-source', (event, pid) => callback(pid));
  },

  onAudioChunk: (callback) => {
    ipcRenderer.removeAllListeners('audio:chunk');
    ipcRenderer.on('audio:chunk', (event, chunk) => callback(chunk));
  },

  startAppAudioCapture: (pid) => ipcRenderer.send('audio:start', pid),
  stopAppAudioCapture: () => ipcRenderer.send('audio:stop'),
});
