// App desktop: nunca hospeda nada, sempre conecta direto no servidor de
// sinalização hospedado (Render), sem tela de escolha nem campo de
// endereço. Compartilhar tela funciona normalmente pra qualquer um que
// abrir o app (cada pessoa compartilha a própria máquina).
const { app, BrowserWindow } = require('electron');
const path = require('path');
const { setupAudioCaptureIpc, setupScreenSharePicker, stopActiveCapture, setupAutoUpdater } = require('./shared');

// No app desktop não faz sentido a política de autoplay do navegador
// (bloquear som até um clique) — quem abriu o app já quer ver e ouvir. Sem
// isso, o vídeo de quem assiste começaria sempre mudo até um clique manual.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

// config.local.json (git-ignorado) permite apontar pra outro servidor em
// dev, ex: "http://localhost:3000" — sem ele, cai no serviço público de
// verdade em config.example.json.
const { serverUrl: SERVER_URL } = (() => {
  try {
    return require('./config.local.json');
  } catch {
    return require('./config.example.json');
  }
})();

let mainWindow;

async function createWindow() {
  setupScreenSharePicker(() => mainWindow);
  setupAudioCaptureIpc();

  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    // O layout (participantes à direita + telas) precisa desse mínimo pra
    // caber tudo sem cortar nada nem precisar de scroll na página.
    minWidth: 1000,
    minHeight: 640,
    title: 'Gato Fazendo Call',
    icon: path.join(__dirname, 'icon.ico'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
    },
  });

  mainWindow.setMenuBarVisibility(false);
  await mainWindow.loadURL(`${SERVER_URL}/`);
}

app.whenReady().then(createWindow).then(setupAutoUpdater);

app.on('window-all-closed', () => {
  stopActiveCapture();
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});
