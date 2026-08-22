// Versão SERVIDOR: sempre hospeda a sala (é a sua). A versão que os amigos
// recebem é electron/main-client.js — só conecta, nunca hospeda.
const { app, BrowserWindow } = require('electron');
const path = require('path');
const { startServer } = require('../server');
const { setupAudioCaptureIpc, setupScreenSharePicker, trustCertificateFor, stopActiveCapture, setupAutoUpdater } = require('./shared');

// No app desktop não faz sentido a política de autoplay do navegador
// (bloquear som até um clique) — quem abriu o app já quer ver e ouvir. Sem
// isso, o vídeo de quem assiste começaria sempre mudo até um clique manual.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

let mainWindow;

async function createWindow() {
  trustCertificateFor(['localhost', '127.0.0.1']);
  setupScreenSharePicker(() => mainWindow);
  setupAudioCaptureIpc();

  // Fora do Electron, o certificado fica junto do código-fonte (certs/).
  // Empacotado num .exe, o código roda de dentro de um app.asar somente
  // leitura — o certificado precisa ir pra uma pasta de dados real do
  // usuário (%APPDATA%/.../certs), senão a primeira gravação falha.
  const certDir = path.join(app.getPath('userData'), 'certs');
  const { port } = await startServer({ port: 3000, certDir });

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
  await mainWindow.loadURL(`https://localhost:${port}/`);
}

app.whenReady().then(createWindow).then(setupAutoUpdater);

app.on('window-all-closed', () => {
  stopActiveCapture();
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});
