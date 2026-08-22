// Versão CLIENTE: é o que os amigos recebem. Nunca hospeda nada — sempre
// conecta direto no servidor fixo abaixo (seu Radmin VPN), sem tela de
// escolha nem campo de endereço. Compartilhar tela continua funcionando
// normalmente (cada pessoa compartilha a própria máquina).
const { app, BrowserWindow } = require('electron');
const path = require('path');
const { setupAudioCaptureIpc, setupScreenSharePicker, trustCertificateFor, stopActiveCapture, setupAutoUpdater } = require('./shared');

// No app desktop não faz sentido a política de autoplay do navegador
// (bloquear som até um clique) — quem abriu o app já quer ver e ouvir. Sem
// isso, o vídeo de quem assiste começaria sempre mudo até um clique manual.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

// O IP de verdade fica em config.local.json (git-ignorado, nunca vai pro
// repo público) — config.example.json é só o placeholder versionado.
const { serverHost: SERVER_HOST } = (() => {
  try {
    return require('./config.local.json');
  } catch {
    return require('./config.example.json');
  }
})();
const SERVER_PORT = 3000;

let mainWindow;

async function createWindow() {
  trustCertificateFor([SERVER_HOST]);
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
  await mainWindow.loadURL(`https://${SERVER_HOST}:${SERVER_PORT}/`);
}

app.whenReady().then(createWindow).then(setupAutoUpdater);

app.on('window-all-closed', () => {
  stopActiveCapture();
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});
