const { app, BrowserWindow, session, desktopCapturer, ipcMain } = require('electron');
const path = require('path');
const { LoopbackCapture } = require('loopback-capture');
const { getPidFromSourceId } = require('./window-audio');

// --- Áudio isolado por app ---
// O callback do setDisplayMediaRequestHandler do Electron só aceita 'loopback'
// (som do sistema inteiro) como opção de áudio — não dá pra plugar uma
// fonte de áudio customizada por ali. Por isso o áudio isolado por processo
// é capturado à parte (loopback-capture, o mesmo mecanismo do OBS) e enviado
// pro renderer em chunks de PCM cru via IPC; lá, public/app.js remonta isso
// numa MediaStreamTrack de verdade usando Web Audio API.
let activeCapture = null;

function stopActiveCapture() {
  if (activeCapture) {
    activeCapture.stop();
    activeCapture = null;
  }
}

function setupAudioCaptureIpc() {
  ipcMain.on('audio:start', (event, pid) => {
    stopActiveCapture();
    activeCapture = new LoopbackCapture();
    activeCapture.start(pid, true, (chunk) => {
      if (!event.sender.isDestroyed()) event.sender.send('audio:chunk', chunk);
    });
  });

  ipcMain.on('audio:stop', () => {
    stopActiveCapture();
  });
}

// Ao contrário de um navegador comum, o Electron não mostra sozinho o
// seletor nativo de "compartilhar tela" — o próprio app precisa listar as
// fontes (desktopCapturer) e deixar a pessoa escolher. Sem isso,
// getDisplayMedia() no site simplesmente não faz nada.
function pickScreenSource(parentWindow) {
  return new Promise(async (resolve) => {
    const sources = await desktopCapturer.getSources({
      types: ['screen', 'window'],
      thumbnailSize: { width: 300, height: 200 },
    });

    const picker = new BrowserWindow({
      width: 900,
      height: 650,
      parent: parentWindow,
      modal: true,
      resizable: false,
      minimizable: false,
      maximizable: false,
      title: 'Escolha o que compartilhar',
      webPreferences: { preload: path.join(__dirname, 'picker-preload.js') },
    });
    picker.setMenuBarVisibility(false);

    let settled = false;
    const finish = (sourceId) => {
      if (settled) return;
      settled = true;
      resolve(sourceId);
      if (!picker.isDestroyed()) picker.close();
    };

    const onChoice = (event, sourceId) => {
      if (event.sender === picker.webContents) finish(sourceId);
    };
    ipcMain.on('picker:choice', onChoice);

    picker.on('closed', () => {
      ipcMain.removeListener('picker:choice', onChoice);
      finish(null);
    });

    await picker.loadFile(path.join(__dirname, 'picker.html'));
    picker.webContents.send(
      'picker:sources',
      sources.map((s) => ({ id: s.id, name: s.name, thumbnail: s.thumbnail.toDataURL() }))
    );
  });
}

function setupScreenSharePicker(getMainWindow) {
  session.defaultSession.setDisplayMediaRequestHandler(async (request, callback) => {
    const sourceId = await pickScreenSource(getMainWindow());
    if (!sourceId) {
      callback({}); // usuário cancelou
      return;
    }
    // Só pra achar a fonte escolhida: sem miniaturas, que são caras de gerar.
    const sources = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 0, height: 0 } });
    const chosen = sources.find((s) => s.id === sourceId);
    if (!chosen) {
      callback({});
      return;
    }

    const pid = getPidFromSourceId(chosen.id);
    // Avisa o renderer qual PID (se houver) foi escolhido, ANTES de liberar
    // o vídeo — public/app.js já está com o listener pronto quando o
    // getDisplayMedia() do lado dele resolve, então a ordem aqui importa.
    getMainWindow().webContents.send('desktop:audio-source', pid);

    if (pid) {
      // Janela específica com PID resolvido: vídeo sem áudio embutido — o
      // áudio isolado daquele processo vem por fora, via IPC (ver acima).
      callback({ video: chosen });
    } else {
      // Tela inteira (sem PID único) ou não deu pra resolver o processo:
      // cai pro som do sistema todo.
      callback({ video: chosen, audio: 'loopback' });
    }
  });
}

// Atualização automática pelas releases do GitHub (ver "publish" no
// package.json).
function setupAutoUpdater() {
  if (!app.isPackaged) return; // rodando via `npm run electron`: sem update.yml, checar só gera erro

  const { autoUpdater } = require('electron-updater');
  autoUpdater.checkForUpdatesAndNotify().catch((err) => {
    console.error('Falha ao checar atualização:', err);
  });
}

module.exports = { setupAudioCaptureIpc, setupScreenSharePicker, stopActiveCapture, setupAutoUpdater };
