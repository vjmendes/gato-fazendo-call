const MAX_BITRATE = 8_000_000; // ~8 Mbps, bom para 1080p60
const CAPTURE_CONSTRAINTS = {
  video: {
    width: { ideal: 1920 },
    height: { ideal: 1080 },
    frameRate: { ideal: 60, max: 60 },
  },
  audio: {
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false,
  },
  systemAudio: 'include',
};

const nameInput = document.getElementById('name-input');
const shareBtn = document.getElementById('share');
const switchShareBtn = document.getElementById('switch-share');
const statusDotEl = document.getElementById('status-dot');
const statusTextEl = document.getElementById('status-text');
const stageEl = document.getElementById('stage');
const gridEl = document.getElementById('grid');
const exitSpotlightBtn = document.getElementById('exit-spotlight');
exitSpotlightBtn.addEventListener('click', () => {
  spotlightTileId = null;
  relayoutGrid();
});
const participantsPanelEl = document.getElementById('participants-panel');
const toggleParticipantsBtn = document.getElementById('toggle-participants');
const participantsCountEl = document.getElementById('participants-count');
const participantsEmptyEl = document.getElementById('participants-empty');
const participantsListEl = document.getElementById('participants-list');

toggleParticipantsBtn.addEventListener('click', () => {
  const collapsed = participantsPanelEl.classList.toggle('collapsed');
  toggleParticipantsBtn.title = collapsed ? 'Mostrar lista de participantes' : 'Ocultar lista de participantes';
});

let myId = null;
let myName = localStorage.getItem('displayName') || `Convidado-${Math.random().toString(16).slice(2, 6)}`;
nameInput.value = myName;

function saveName() {
  const value = nameInput.value.trim() || 'Convidado';
  if (value === myName) return;
  myName = value;
  nameInput.value = value;
  localStorage.setItem('displayName', value);
  sendWS({ type: 'rename', name: value });
  const localTile = document.getElementById('tile-local');
  if (localTile) localTile.querySelector('.tile-label').textContent = `${value} (compartilhando)`;
  renderParticipants();
}
nameInput.addEventListener('blur', saveName);
nameInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') nameInput.blur();
});

let ws;
let localStream = null;
let sharing = false;
const peerConnections = new Map(); // peerId -> { pc, polite, name, sharing, makingOffer, ignoreOffer, handleSignal }

// Clicar numa tela com mais de uma em exibição a coloca em foco (quase toda
// a área do stage), com as outras em miniatura embaixo — clicar de novo na
// tela em foco volta pra grade normal. Guarda o id do elemento .tile.
let spotlightTileId = null;
function toggleSpotlight(tileElementId) {
  if (gridEl.querySelectorAll('.tile').length <= 1) return;
  spotlightTileId = spotlightTileId === tileElementId ? null : tileElementId;
  relayoutGrid();
}

// Quem está assistindo o quê, pro overlay "quem está vendo" nos tiles.
let myViewerNames = []; // nomes de quem assiste a MINHA transmissão
const viewersByPeer = new Map(); // peerId -> nomes de quem assiste a transmissão DESSE peer

function sendWS(msg) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

// Alertinha estilo Discord quando alguém começa a compartilhar a tela —
// duas notas curtas via Web Audio API, sem precisar de um arquivo de áudio.
// Volume baixo de propósito (0.12 de ganho), só pra chamar atenção sem
// assustar ninguém.
let alertAudioCtx = null;
function ensureAlertAudioContext() {
  if (!alertAudioCtx) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    alertAudioCtx = new Ctx();
  }
  if (alertAudioCtx.state === 'suspended') alertAudioCtx.resume().catch(() => {});
  return alertAudioCtx;
}
document.addEventListener('pointerdown', ensureAlertAudioContext, { once: true });

function playShareAlertSound() {
  try {
    const ctx = ensureAlertAudioContext();
    const now = ctx.currentTime;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0, now);
    gain.gain.linearRampToValueAtTime(0.12, now + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.35);
    gain.connect(ctx.destination);

    [[659.25, now], [987.77, now + 0.09]].forEach(([freq, start]) => {
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.value = freq;
      osc.connect(gain);
      osc.start(start);
      osc.stop(start + 0.3);
    });
  } catch {
    // Web Audio indisponível/bloqueada — sem som, sem quebrar o resto.
  }
}

function setConnectionStatus(state) {
  statusDotEl.className = `status-dot ${state}`;
  statusTextEl.textContent =
    state === 'online' ? 'Conectado ao servidor' :
    state === 'offline' ? 'Reconectando...' :
    'Conectando...';
}

function connectWebSocket() {
  setConnectionStatus('connecting');
  ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}`);

  ws.addEventListener('open', () => {
    setConnectionStatus('online');
    sendWS({ type: 'join', name: myName });
  });

  ws.addEventListener('close', () => {
    setConnectionStatus('offline');
    peerConnections.forEach(({ pc }) => pc.close());
    peerConnections.forEach((_, peerId) => removeTile(peerId));
    peerConnections.clear();
    viewersByPeer.clear();
    myViewerNames = [];
    renderParticipants();
    setTimeout(connectWebSocket, 2000);
  });

  ws.addEventListener('message', handleMessage);
}

async function handleMessage(event) {
  const msg = JSON.parse(event.data);

  if (msg.type === 'peers') {
    myId = msg.selfId;
    for (const p of msg.peers) {
      const entry = await ensurePeerConnection(p.id, p.name);
      entry.sharing = !!p.sharing;
    }
    renderParticipants();
  }

  if (msg.type === 'peer-joined') {
    const entry = await ensurePeerConnection(msg.id, msg.name);
    entry.sharing = !!msg.sharing;
    renderParticipants();
  }

  if (msg.type === 'peer-sharing') {
    const entry = peerConnections.get(msg.id);
    if (entry) {
      entry.sharing = msg.sharing;
      if (msg.sharing) playShareAlertSound();
      if (!msg.sharing) {
        entry.watching = false;
        entry.stream = null;
        removeTile(msg.id);
      } else if (entry.watching) {
        // Já estava marcado como "assistindo" de antes (ex: a pessoa parou e
        // religou o compartilhamento) — repete o pedido pra retomar sozinho.
        sendWS({ type: 'signal', target: msg.id, data: { watchControl: { watching: true } } });
      }
      renderParticipants();
    }
  }

  if (msg.type === 'peer-renamed') {
    const entry = peerConnections.get(msg.id);
    if (entry) {
      entry.name = msg.name;
      const tile = document.getElementById(tileId(msg.id));
      if (tile) tile.querySelector('.tile-label').textContent = msg.name;
      renderParticipants();
    }
  }

  if (msg.type === 'peer-left') {
    const entry = peerConnections.get(msg.id);
    if (entry) entry.pc.close();
    peerConnections.delete(msg.id);
    viewersByPeer.delete(msg.id);
    removeTile(msg.id);
    renderParticipants();
    broadcastViewerList(); // se essa pessoa estava assistindo a gente, tira da lista
  }

  if (msg.type === 'peer-viewers') {
    if (msg.id === myId) {
      myViewerNames = msg.watchers;
      const tile = document.getElementById('tile-local');
      if (tile) updateViewersOverlay(tile, myViewerNames);
    } else {
      viewersByPeer.set(msg.id, msg.watchers);
      const tile = document.getElementById(tileId(msg.id));
      if (tile) updateViewersOverlay(tile, msg.watchers);
    }
  }

  if (msg.type === 'signal') {
    const entry = peerConnections.get(msg.from);
    if (entry) await entry.handleSignal(msg.data);
  }
}

function applyVideoBitrate(pc) {
  const sender = pc.getSenders().find((s) => s.track && s.track.kind === 'video');
  if (!sender) return;
  const parameters = sender.getParameters();
  if (!parameters.encodings) parameters.encodings = [{}];
  parameters.encodings[0].maxBitrate = MAX_BITRATE;
  sender.setParameters(parameters).catch(() => {});
}

// VP9 comprime melhor que o padrão (VP8) pro mesmo bitrate — ganho de
// qualidade "de graça". Só aplica se o navegador suportar; nunca quebra o
// compartilhamento se não suportar.
function preferVp9(pc) {
  try {
    const transceiver = pc.getTransceivers().find((t) => t.sender.track && t.sender.track.kind === 'video');
    if (!transceiver || !transceiver.setCodecPreferences) return;
    const caps = RTCRtpSender.getCapabilities('video');
    if (!caps) return;
    const vp9 = caps.codecs.filter((c) => /VP9/i.test(c.mimeType));
    if (!vp9.length) return;
    const rest = caps.codecs.filter((c) => !/VP9/i.test(c.mimeType));
    transceiver.setCodecPreferences([...vp9, ...rest]);
  } catch {
    // sem suporte a setCodecPreferences — segue com o codec padrão
  }
}

// Só manda vídeo/áudio pra quem realmente pediu pra assistir (economiza
// upload de quem está compartilhando quando nem todo mundo está vendo), e só
// manda áudio se a pessoa não tiver mutado a transmissão do nosso lado dela.
function syncSenderTrack(pc, kind, desiredTrack) {
  const sender = pc.getSenders().find((s) => s.track && s.track.kind === kind);
  if (desiredTrack) {
    if (sender) {
      if (sender.track !== desiredTrack) sender.replaceTrack(desiredTrack);
    } else {
      pc.addTrack(desiredTrack, localStream);
      if (kind === 'video') preferVp9(pc);
    }
  } else if (sender) {
    pc.removeTrack(sender);
  }
}

function syncTracksForPeer(entry) {
  const wantVideo = !!localStream && entry.remoteWatching;
  const wantAudio = wantVideo && !entry.remoteMuted;
  syncSenderTrack(entry.pc, 'video', wantVideo ? localStream.getVideoTracks()[0] : null);
  syncSenderTrack(entry.pc, 'audio', wantAudio ? localStream.getAudioTracks()[0] : null);
}

// Manda pra sala a lista atual de quem está assistindo A MINHA transmissão —
// alimenta o overlay "quem está vendo" no meu tile local e nos tiles de quem
// estiver assistindo (pra eles verem quem mais está vendo junto).
function broadcastViewerList() {
  if (!localStream) return;
  const names = Array.from(peerConnections.values())
    .filter((e) => e.remoteWatching)
    .map((e) => e.name);
  sendWS({ type: 'viewers', watchers: names });
}

async function ensurePeerConnection(peerId, name) {
  if (peerConnections.has(peerId)) return peerConnections.get(peerId);

  // Só um dos dois lados deve iniciar a oferta quando os dois tentam
  // renegociar ao mesmo tempo ("perfect negotiation"): decide isso de forma
  // determinística e igual dos dois lados, comparando os ids.
  const polite = myId > peerId;
  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  const entry = {
    pc, polite, name, sharing: false, watching: false, stream: null, stopTimer: null,
    makingOffer: false, ignoreOffer: false,
    remoteWatching: false, // true quando ESSE peer pediu pra assistir a NOSSA transmissão
    remoteMuted: false, // true quando ESSE peer mutou a NOSSA transmissão do lado dele
  };
  peerConnections.set(peerId, entry);

  pc.addEventListener('negotiationneeded', async () => {
    try {
      entry.makingOffer = true;
      await pc.setLocalDescription();
      applyVideoBitrate(pc);
      sendWS({ type: 'signal', target: peerId, data: { description: pc.localDescription } });
    } catch (err) {
      console.error('Erro de negociação com', name, err);
    } finally {
      entry.makingOffer = false;
    }
  });

  pc.addEventListener('icecandidate', (e) => {
    if (e.candidate) {
      sendWS({ type: 'signal', target: peerId, data: { candidate: e.candidate } });
    }
  });

  // Chegar uma trilha só marca que dá pra assistir — não abre o tile
  // sozinho. Quem quiser ver clica em "Assistir" na lista de participantes.
  // Repare que "entry.sharing" NÃO é setado aqui: ele reflete se a pessoa
  // está compartilhando (mensagem peer-sharing), não se ELA está nos
  // mandando vídeo agora — como o envio é sob demanda (watchControl), a
  // trilha pode parar de chegar só porque EU parei de assistir, mesmo que a
  // pessoa continue compartilhando pra outros.
  pc.addEventListener('track', (e) => {
    if (entry.stopTimer) {
      clearTimeout(entry.stopTimer);
      entry.stopTimer = null;
    }
    entry.stream = e.streams[0];
    if (entry.watching) showRemoteTile(peerId, entry.name, entry.stream);

    e.streams[0].addEventListener('removetrack', () => {
      if (entry.stream !== e.streams[0] || e.streams[0].getVideoTracks().length > 0) return;

      // Trocar de fonte também remove a trilha antiga momentaneamente antes
      // da nova chegar — espera um instante pra ver se é só isso antes de
      // fechar o tile de vez.
      entry.stopTimer = setTimeout(() => {
        if (entry.stream !== e.streams[0]) return; // já chegou uma trilha nova nesse meio tempo
        entry.stream = null;
        removeTile(peerId);
      }, 2000);
    });
  });

  pc.addEventListener('connectionstatechange', () => {
    console.log(`peer ${name} connectionState:`, pc.connectionState);
    if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
      entry.sharing = false;
      entry.watching = false;
      entry.stream = null;
      removeTile(peerId);
      renderParticipants();
      if (entry.remoteWatching) {
        entry.remoteWatching = false;
        broadcastViewerList();
      }
    }
  });

  entry.handleSignal = async (data) => {
    if (data.watchControl) {
      entry.remoteWatching = !!data.watchControl.watching;
      syncTracksForPeer(entry);
      broadcastViewerList();
      return;
    }
    if (data.muteControl) {
      entry.remoteMuted = !!data.muteControl.muted;
      syncTracksForPeer(entry);
      return;
    }
    if (data.description) {
      const isOffer = data.description.type === 'offer';
      const collision = isOffer && (entry.makingOffer || pc.signalingState !== 'stable');
      entry.ignoreOffer = !entry.polite && collision;
      if (entry.ignoreOffer) return;

      await pc.setRemoteDescription(data.description);
      if (isOffer) {
        await pc.setLocalDescription();
        applyVideoBitrate(pc);
        sendWS({ type: 'signal', target: peerId, data: { description: pc.localDescription } });
      }
    } else if (data.candidate) {
      try {
        await pc.addIceCandidate(data.candidate);
      } catch (err) {
        if (!entry.ignoreOffer) console.error('Erro ao adicionar ICE candidate', err);
      }
    }
  };

  return entry;
}

// --- Compartilhar tela ---

shareBtn.addEventListener('click', () => {
  if (sharing) {
    stopSharing();
  } else {
    startSharing();
  }
});

switchShareBtn.addEventListener('click', () => {
  if (sharing) switchSharing();
});

let usingIsolatedAppAudio = false;

async function startSharing() {
  const stream = await pickShareStream();
  if (!stream) return; // cancelado no seletor

  localStream = stream;
  sharing = true;
  myViewerNames = [];
  shareBtn.textContent = 'Parar de compartilhar';
  switchShareBtn.hidden = false;
  showLocalTile(localStream);
  localStream.getVideoTracks()[0].addEventListener('ended', stopSharing);

  peerConnections.forEach((entry) => syncTracksForPeer(entry));
  sendWS({ type: 'sharing', sharing: true });
}

// Troca a fonte sem parar de compartilhar: pega um novo stream, substitui as
// trilhas em cada conexão já aberta (renegocia automaticamente) e só depois
// encerra as trilhas antigas.
async function switchSharing() {
  if (!sharing) return;

  const newStream = await pickShareStream();
  if (!newStream) return; // cancelado no seletor, mantém a fonte atual

  const oldStream = localStream;
  localStream = newStream;
  showLocalTile(localStream);
  localStream.getVideoTracks()[0].addEventListener('ended', stopSharing);

  // Pra quem já está assistindo, isso troca a trilha no lugar (replaceTrack,
  // sem renegociação nem corte de sinal); quem não está assistindo continua
  // sem receber nada, como antes.
  peerConnections.forEach((entry) => syncTracksForPeer(entry));

  oldStream.getTracks().forEach((t) => t.stop());
}

// Abre o seletor de tela/janela e devolve o stream escolhido (ou null se
// cancelado) — usado tanto pra começar a compartilhar quanto pra trocar.
async function pickShareStream() {
  if (window.desktop?.isElectron) {
    return startSharingElectron();
  }
  try {
    return await navigator.mediaDevices.getDisplayMedia(CAPTURE_CONSTRAINTS);
  } catch {
    return null; // usuário cancelou o seletor
  }
}

// No Electron, o seletor de fontes é o nosso próprio (electron/picker.html) —
// o main process avisa qual PID foi escolhido (se for uma janela específica)
// e, nesse caso, a gente pede só o vídeo aqui e monta o áudio isolado daquele
// processo à parte (ver startIsolatedAppAudio). Se for "tela inteira" (sem
// PID único), o main já devolve o som do sistema junto com o vídeo.
async function startSharingElectron() {
  stopIsolatedAppAudio(); // encerra a captura de áudio isolada anterior, se houver

  let resolvedPid = null;
  window.desktop.onAudioSource((pid) => {
    resolvedPid = pid;
  });

  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({ video: CAPTURE_CONSTRAINTS.video, audio: true });
  } catch {
    return null;
  }

  if (resolvedPid) {
    const track = startIsolatedAppAudio(resolvedPid);
    stream.addTrack(track);
    usingIsolatedAppAudio = true;
  }

  return stream;
}

// --- Áudio isolado por app (só dentro do Electron) ---
// Remonta os pedaços de PCM cru (16-bit, estéreo, 48kHz) que vêm do processo
// principal numa MediaStreamTrack de verdade, enfileirando cada pedaço pra
// tocar logo depois do anterior — sem precisar de AudioWorklet.
let appAudioContext = null;

function startIsolatedAppAudio(pid) {
  appAudioContext = new AudioContext({ sampleRate: 48000 });
  const destination = appAudioContext.createMediaStreamDestination();
  let nextChunkTime = appAudioContext.currentTime;

  window.desktop.onAudioChunk((chunk) => {
    const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    const frameCount = Math.floor(bytes.length / 4); // 16-bit * 2 canais = 4 bytes/frame
    if (frameCount === 0 || !appAudioContext) return;

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const audioBuffer = appAudioContext.createBuffer(2, frameCount, 48000);
    const left = audioBuffer.getChannelData(0);
    const right = audioBuffer.getChannelData(1);
    for (let i = 0; i < frameCount; i++) {
      left[i] = view.getInt16(i * 4, true) / 32768;
      right[i] = view.getInt16(i * 4 + 2, true) / 32768;
    }

    const source = appAudioContext.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(destination);
    const startAt = Math.max(nextChunkTime, appAudioContext.currentTime);
    source.start(startAt);
    nextChunkTime = startAt + audioBuffer.duration;
  });

  window.desktop.startAppAudioCapture(pid);

  return destination.stream.getAudioTracks()[0];
}

function stopIsolatedAppAudio() {
  if (!usingIsolatedAppAudio) return;
  usingIsolatedAppAudio = false;
  window.desktop.stopAppAudioCapture();
  if (appAudioContext) {
    appAudioContext.close();
    appAudioContext = null;
  }
}

function stopSharing() {
  if (!sharing) return;
  sharing = false;
  shareBtn.textContent = 'Compartilhar Tela';
  switchShareBtn.hidden = true;
  removeLocalTile();
  stopIsolatedAppAudio();

  const tracksToRemove = localStream.getTracks();
  localStream = null; // antes do sync: assim syncTracksForPeer sabe que não há mais nada a enviar
  peerConnections.forEach((entry) => syncTracksForPeer(entry));

  tracksToRemove.forEach((t) => t.stop());
  sendWS({ type: 'sharing', sharing: false });
}

// --- Estado geral da tela (vazio vs grade de tiles) ---

function updateStageVisibility() {
  const hasTiles = gridEl.querySelectorAll('.tile').length > 0;
  stageEl.classList.toggle('active', hasTiles);
  gridEl.classList.toggle('active', hasTiles);
  relayoutGrid();
}

// Organiza as transmissões em até 2 linhas, sempre do mesmo tamanho: 1 tela
// ocupa tudo; a partir de 2, metade em cima e metade embaixo (a linha de
// cima leva o excedente ímpar) — 2 -> 1+1, 3 -> 2+1, 4 -> 2+2, 5 -> 3+2, etc.
// Com uma tela em foco (spotlightTileId), foge desse esquema: ela sozinha
// ocupa a linha de cima (quase tudo), as demais viram miniaturas na de baixo.
function relayoutGrid() {
  const topRow = document.getElementById('grid-row-top');
  const bottomRow = document.getElementById('grid-row-bottom');
  const tiles = Array.from(gridEl.querySelectorAll('.tile'));
  const n = tiles.length;

  const mainTile = n > 1 ? tiles.find((t) => t.id === spotlightTileId) : null;
  gridEl.classList.toggle('spotlight', !!mainTile);
  exitSpotlightBtn.hidden = !mainTile;

  if (mainTile) {
    const others = tiles.filter((t) => t !== mainTile);
    topRow.appendChild(mainTile);
    others.forEach((t) => bottomRow.appendChild(t));
    gridEl.style.setProperty('--cols', 1);
    return;
  }

  const topCount = n <= 1 ? n : Math.ceil(n / 2);
  tiles.slice(0, topCount).forEach((t) => topRow.appendChild(t));
  tiles.slice(topCount).forEach((t) => bottomRow.appendChild(t));

  gridEl.style.setProperty('--cols', Math.max(topCount, 1));
}

// --- Tiles de vídeo ---

function tileId(peerId) {
  return `tile-${peerId}`;
}

function showLocalTile(stream) {
  let tile = document.getElementById('tile-local');
  if (!tile) {
    tile = document.createElement('div');
    tile.className = 'tile';
    tile.id = 'tile-local';
    tile.innerHTML = `<div class="video-wrap"><video autoplay muted playsinline></video><div class="viewers-overlay"></div></div><div class="tile-label"></div>`;
    gridEl.prepend(tile);
    tile.querySelector('video').addEventListener('click', () => toggleSpotlight(tile.id));
  }
  tile.querySelector('.tile-label').textContent = `${myName} (compartilhando)`;
  tile.querySelector('video').srcObject = stream;
  updateViewersOverlay(tile, myViewerNames);
  updateStageVisibility();
}

// Texto do overlay "quem está vendo" (canto superior esquerdo do tile, só
// aparece com o mouse em cima daquela tela específica — ver :hover no CSS).
function viewersOverlayText(names) {
  if (!names || names.length === 0) return 'Ninguém assistindo';
  return `Assistindo:\n${names.join('\n')}`;
}

function updateViewersOverlay(tile, names) {
  const el = tile.querySelector('.viewers-overlay');
  if (el) el.textContent = viewersOverlayText(names);
}

function removeLocalTile() {
  if (spotlightTileId === 'tile-local') spotlightTileId = null;
  const tile = document.getElementById('tile-local');
  if (tile) tile.remove();
  updateStageVisibility();
}

// Ícones dos controles que ficam por cima do vídeo (tipo YouTube: só ícone,
// sem texto). volume-2/volume-x, maximize e x, do conjunto Feather Icons.
const ICON_VOLUME_ON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="15" height="15"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14M15.54 8.46a5 5 0 0 1 0 7.07"/></svg>';
const ICON_VOLUME_OFF = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="15" height="15"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>';
const ICON_EXPAND = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="15" height="15"><path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"/></svg>';
const ICON_CLOSE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="14" height="14"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>';
// Indicador de "compartilhando" na lista de participantes — mesmo ícone de
// monitor que já usávamos no cabeçalho antes de trocar pelo logo.
const ICON_SHARING = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="14" height="14"><rect x="2" y="4" width="20" height="13" rx="2"/><path d="M8 20h8M12 17v3"/></svg>';

function showRemoteTile(peerId, name, stream) {
  let tile = document.getElementById(tileId(peerId));
  if (!tile) {
    tile = document.createElement('div');
    tile.className = 'tile';
    tile.id = tileId(peerId);
    tile.innerHTML = `
      <div class="video-wrap">
        <video autoplay playsinline></video>
        <div class="viewers-overlay"></div>
        <button class="icon-btn close-tile" title="Fechar">${ICON_CLOSE}</button>
        <div class="video-overlay">
          <button class="icon-btn mute" title="Ativar/desativar som">${ICON_VOLUME_OFF}</button>
          <input type="range" class="volume-slider" min="0" max="1" step="0.05" value="1" title="Volume" />
          <button class="icon-btn fullscreen" title="Tela cheia">${ICON_EXPAND}</button>
        </div>
      </div>
      <div class="tile-label"></div>
      <div class="tile-status"></div>
    `;
    gridEl.appendChild(tile);

    const fsBtn = tile.querySelector('.fullscreen');
    const video = tile.querySelector('video');
    fsBtn.onclick = () => {
      const request = video.requestFullscreen || video.webkitRequestFullscreen;
      if (request) request.call(video);
    };
    video.ondblclick = () => fsBtn.click();
    video.addEventListener('click', () => toggleSpotlight(tile.id));

    tile.querySelector('.close-tile').onclick = () => {
      const entry = peerConnections.get(peerId);
      if (entry) entry.watching = false;
      sendWS({ type: 'signal', target: peerId, data: { watchControl: { watching: false } } });
      removeTile(peerId);
      renderParticipants();
    };

    // Só roda a configuração inicial (autoplay, binds dos controles) uma vez
    // por tile. Mutar/desmutar o áudio adiciona/remove a trilha de áudio do
    // lado de quem compartilha (ver syncSenderTrack), o que dispara um novo
    // evento "track" aqui — se refizéssemos o play() a cada vez, dava o
    // pequeno "refresh" na tela de quem assiste toda vez que alguém desmuta.
    video.srcObject = stream;
    startPlayback(tile, video, peerId);
  }

  tile.querySelector('.tile-label').textContent = name;
  const video = tile.querySelector('video');
  if (video.srcObject !== stream) video.srcObject = stream;
  updateViewersOverlay(tile, viewersByPeer.get(peerId));
  updateStageVisibility();
}

function startPlayback(tile, video, peerId) {
  const muteBtn = tile.querySelector('.mute');
  const volumeSlider = tile.querySelector('.volume-slider');
  const statusDiv = tile.querySelector('.tile-status');

  function updateMuteBtn() {
    muteBtn.innerHTML = video.muted ? ICON_VOLUME_OFF : ICON_VOLUME_ON;
    muteBtn.title = video.muted ? 'Ativar som' : 'Desativar som';
    muteBtn.classList.toggle('attention', video.muted);
  }

  // Avisa quem está compartilhando se devemos receber áudio ou não — assim
  // quem mutou (ou não consegue ouvir por bloqueio do navegador) para de
  // consumir banda com um áudio que ninguém vai escutar.
  function sendMuteState(muted) {
    sendWS({ type: 'signal', target: peerId, data: { muteControl: { muted } } });
  }

  // Mute e volume ficam atrelados, como em qualquer player de vídeo: mutar
  // zera a barra, e arrastar a barra pra cima de novo desmuta sozinho.
  // lastVolume guarda o nível de antes de mutar pra restaurar ao desmutar.
  let lastVolume = Number(volumeSlider.value) || 1;

  muteBtn.onclick = () => {
    video.muted = !video.muted;
    if (video.muted) {
      volumeSlider.value = 0;
    } else {
      video.volume = lastVolume;
      volumeSlider.value = lastVolume;
    }
    updateMuteBtn();
    sendMuteState(video.muted);
    if (!video.muted) statusDiv.textContent = '';
  };

  // Volume só afeta quem está assistindo — não interfere em mais ninguém.
  volumeSlider.oninput = () => {
    const value = Number(volumeSlider.value);
    video.volume = value;
    if (value > 0) lastVolume = value;

    const shouldMute = value === 0;
    if (shouldMute === video.muted) return;
    video.muted = shouldMute;
    updateMuteBtn();
    sendMuteState(shouldMute);
    if (!shouldMute) statusDiv.textContent = '';
  };

  video.muted = false;
  video.play().then(() => { updateMuteBtn(); sendMuteState(false); }).catch(() => {
    video.muted = true;
    video.play().then(() => {
      updateMuteBtn();
      sendMuteState(true);
      statusDiv.textContent = '🔇 O navegador bloqueou o som automático — clique em "Ativar som".';
    }).catch(() => {
      statusDiv.textContent = 'Clique no vídeo para iniciar.';
      video.addEventListener('click', () => video.play().then(() => { updateMuteBtn(); sendMuteState(false); }), { once: true });
    });
  });
}

function removeTile(peerId) {
  const id = tileId(peerId);
  if (spotlightTileId === id) spotlightTileId = null;
  const tile = document.getElementById(id);
  if (tile) tile.remove();
  updateStageVisibility();
}

// --- Lista de participantes ---

function renderParticipants() {
  const others = Array.from(peerConnections.entries());
  participantsCountEl.textContent = `${others.length + 1} conectado(s)`;
  participantsEmptyEl.style.display = others.length === 0 ? 'block' : 'none';

  const selfRow = `<li><span class="dot"></span><span class="name" title="${escapeHtml(myName)} (você)">${escapeHtml(myName)} (você)</span>${sharing ? `<span class="tag-icon" title="Compartilhando tela">${ICON_SHARING}</span>` : ''}</li>`;

  const otherRows = others.map(([peerId, entry]) => {
    let extra = '';
    if (entry.sharing) {
      extra = entry.watching
        ? `<span class="tag-icon" title="Compartilhando tela">${ICON_SHARING}</span><button class="watch-btn stop" data-peer="${peerId}" data-action="stop">Parar</button>`
        : `<button class="watch-btn" data-peer="${peerId}" data-action="watch">▶ Assistir</button>`;
    }
    return `<li><span class="dot"></span><span class="name" title="${escapeHtml(entry.name)}">${escapeHtml(entry.name)}</span>${extra}</li>`;
  });

  participantsListEl.innerHTML = [selfRow, ...otherRows].join('');

  participantsListEl.querySelectorAll('.watch-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const entry = peerConnections.get(btn.dataset.peer);
      if (!entry) return;
      if (btn.dataset.action === 'watch') {
        entry.watching = true;
        sendWS({ type: 'signal', target: btn.dataset.peer, data: { watchControl: { watching: true } } });
        if (entry.stream) showRemoteTile(btn.dataset.peer, entry.name, entry.stream);
      } else {
        entry.watching = false;
        sendWS({ type: 'signal', target: btn.dataset.peer, data: { watchControl: { watching: false } } });
        removeTile(btn.dataset.peer);
      }
      renderParticipants();
    });
  });
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

connectWebSocket();
