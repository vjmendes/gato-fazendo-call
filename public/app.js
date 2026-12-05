// --- Qualidade da transmissão ---
// Resolução/fps são um TETO: telas menores que o preset não são ampliadas.
// O bitrate é o máximo por espectador (cada um tem sua própria conexão).
const QUALITY_PRESETS = {
  '720p30': { label: '720p 30fps', width: 1280, height: 720, fps: 30, bitrate: 2_500_000 },
  '1080p30': { label: '1080p 30fps', width: 1920, height: 1080, fps: 30, bitrate: 4_500_000 },
  '1080p60': { label: '1080p 60fps', width: 1920, height: 1080, fps: 60, bitrate: 8_000_000 },
  '1440p60': { label: '1440p 60fps', width: 2560, height: 1440, fps: 60, bitrate: 12_000_000 },
  source: { label: 'Original 60fps', width: null, height: null, fps: 60, bitrate: 15_000_000 },
};
// "motion" (jogos/vídeo): sob falta de banda/CPU, reduz a resolução e mantém
// a fluidez. "detail" (texto/código): mantém a nitidez e reduz os fps.
const QUALITY_MODES = {
  motion: { label: 'Fluidez (jogos/vídeo)', contentHint: 'motion', degradation: 'maintain-framerate' },
  detail: { label: 'Nitidez (texto)', contentHint: 'detail', degradation: 'maintain-resolution' },
};
// Quem assiste uma tela em miniatura (modo em foco) recebe uma versão leve.
const THUMBNAIL_ENCODING = { scaleResolutionDownBy: 3, maxFramerate: 15, maxBitrate: 600_000 };

let qualityPresetKey = QUALITY_PRESETS[localStorage.getItem('qualityPreset')] ? localStorage.getItem('qualityPreset') : '1080p60';
let qualityModeKey = QUALITY_MODES[localStorage.getItem('qualityMode')] ? localStorage.getItem('qualityMode') : 'motion';
const currentPreset = () => QUALITY_PRESETS[qualityPresetKey];
const currentMode = () => QUALITY_MODES[qualityModeKey];

function videoConstraints(preset = currentPreset()) {
  const c = { frameRate: { ideal: preset.fps, max: preset.fps } };
  if (preset.width) {
    c.width = { max: preset.width };
    c.height = { max: preset.height };
  }
  return c;
}

const AUDIO_CAPTURE_CONSTRAINTS = {
  echoCancellation: false,
  noiseSuppression: false,
  autoGainControl: false,
};

// Codec de vídeo preferido: o primeiro que tiver codificação por hardware
// (placa de vídeo) neste PC. VP9 por software em 1080p60 é muito pesado pra
// CPU, e com várias pessoas assistindo são várias codificações ao mesmo
// tempo — sem hardware, cai pro VP8, que é bem mais leve.
let preferredVideoCodec = 'video/VP8';
const codecDetection = (async () => {
  if (!navigator.mediaCapabilities?.encodingInfo) return;
  for (const contentType of ['video/VP9', 'video/H264']) {
    try {
      const info = await navigator.mediaCapabilities.encodingInfo({
        type: 'webrtc',
        video: { contentType, width: 1920, height: 1080, bitrate: 8_000_000, framerate: 60 },
      });
      if (info.supported && info.powerEfficient) {
        preferredVideoCodec = contentType;
        break;
      }
    } catch {
      // tipo não reconhecido por esse navegador — tenta o próximo
    }
  }
  console.log('Codec de vídeo preferido:', preferredVideoCodec);
})();

// Uma única identidade de stream pra todas as trilhas que enviamos: assim,
// do lado de quem assiste, vídeo e áudio (e trilhas de compartilhamentos
// futuros) sempre chegam no MESMO MediaStream, mesmo se a trilha de áudio
// for adicionada depois.
const SEND_STREAM = new MediaStream();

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

// STUN/TURN vêm do servidor (GET /ice-servers), que guarda as credenciais
// do TURN e as renova — ver getIceServers() em server.js. Se a busca falhar,
// segue só com STUN.
let iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
async function loadIceServers() {
  try {
    const res = await fetch('/ice-servers', { cache: 'no-store' });
    const body = await res.json();
    if (Array.isArray(body.iceServers) && body.iceServers.length) iceServers = body.iceServers;
  } catch (err) {
    console.warn('Não deu pra buscar os servidores ICE, seguindo só com STUN', err);
  }
  const hasTurn = iceServers.some((s) => [].concat(s.urls).some((u) => /^turns?:/.test(u)));
  console.log(hasTurn ? 'TURN disponível' : 'Sem TURN: quem estiver atrás de NAT restritivo pode não conseguir conectar');
}

// Recarrega os servidores ICE a cada (re)conexão: as credenciais do TURN
// são temporárias e uma aba pode ficar aberta por muito tempo.
async function start() {
  await loadIceServers();
  connectWebSocket();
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
    setTimeout(start, 2000);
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
        // entry.stream continua: se a pessoa voltar a compartilhar, as trilhas
        // novas chegam nesse mesmo stream (ver o evento 'track').
        entry.watching = false;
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

// Aplica no encoder da conexão com ESSE peer: bitrate/fps do preset (ou a
// versão leve, se ele estiver vendo a gente em miniatura) e o que sacrificar
// quando faltar banda/CPU. As chamadas são enfileiradas por peer porque
// setParameters falha se duas rodarem em cima do mesmo getParameters.
// --- Divisão entre vários espectadores ---
// Cada espectador tem sua própria conexão, com sua própria codificação e seu
// próprio envio: 5 pessoas assistindo em 1080p60 = 5 codificações e até
// 5 × 8 Mbps de upload, e as conexões disputam o mesmo upload sem saber umas
// das outras. Por isso, conforme o número de espectadores cresce, cada um
// recebe uma fatia menor: o bitrate é dividido por um orçamento total, e a
// partir de certo número os fps e a resolução também caem (o que alivia a
// CPU/placa de vídeo, que é o gargalo mais comum). Miniaturas já são leves
// e não entram na conta.
const UPLOAD_BUDGET_BPS = 20_000_000;
const MIN_VIEWER_BITRATE = 1_500_000;
const VIEWER_STEPS = [ // a partir de N espectadores em tamanho normal
  { viewers: 3, maxFps: 30, maxHeight: Infinity },
  { viewers: 5, maxFps: 30, maxHeight: 720 },
  { viewers: 8, maxFps: 24, maxHeight: 540 },
];

function fullViewerCount() {
  let n = 0;
  peerConnections.forEach((e) => { if (e.remoteWatching && !e.remoteSmall) n++; });
  return n;
}

function perViewerEncoding() {
  const preset = currentPreset();
  const n = Math.max(1, fullViewerCount());
  const step = [...VIEWER_STEPS].reverse().find((s) => n >= s.viewers);
  const trackHeight = localStream?.getVideoTracks()[0]?.getSettings().height || preset.height || 1080;
  const maxHeight = step ? step.maxHeight : Infinity;
  return {
    viewers: n,
    maxBitrate: Math.min(preset.bitrate, Math.max(MIN_VIEWER_BITRATE, Math.floor(UPLOAD_BUDGET_BPS / n))),
    maxFramerate: Math.min(preset.fps, step ? step.maxFps : Infinity),
    scaleResolutionDownBy: Math.max(1, trackHeight / maxHeight),
  };
}

// Recalcula a fatia de todo mundo — chamado quando alguém começa/para de
// assistir ou muda entre miniatura e tamanho normal.
function rebalanceSenders() {
  peerConnections.forEach((entry) => applySenderParams(entry));
}

function applySenderParams(entry) {
  entry.paramsChain = (entry.paramsChain || Promise.resolve()).then(async () => {
    const sender = entry.videoSender;
    if (!sender || !sender.track) return;
    const params = sender.getParameters();
    if (!params.encodings || params.encodings.length === 0) return; // ainda não negociado; reaplica depois
    const enc = params.encodings[0];
    if (entry.remoteSmall) {
      Object.assign(enc, THUMBNAIL_ENCODING);
    } else {
      const { maxBitrate, maxFramerate, scaleResolutionDownBy } = perViewerEncoding();
      Object.assign(enc, { maxBitrate, maxFramerate, scaleResolutionDownBy });
    }
    params.degradationPreference = currentMode().degradation;
    try {
      await sender.setParameters(params);
    } catch (err) {
      console.warn('setParameters falhou', err);
    }
  });
  return entry.paramsChain;
}

// Coloca o codec preferido (ver codecDetection) no topo da negociação. Só
// aplica se o navegador suportar; nunca quebra o compartilhamento.
function preferVideoCodec(transceiver) {
  try {
    if (!transceiver?.setCodecPreferences) return;
    const caps = RTCRtpReceiver.getCapabilities('video');
    if (!caps) return;
    const isPreferred = (c) => c.mimeType.toLowerCase() === preferredVideoCodec.toLowerCase();
    const preferred = caps.codecs.filter(isPreferred);
    if (!preferred.length) return;
    transceiver.setCodecPreferences([...preferred, ...caps.codecs.filter((c) => !isPreferred(c))]);
  } catch {
    // sem suporte a setCodecPreferences — segue com o codec padrão
  }
}

// Só manda vídeo/áudio pra quem realmente pediu pra assistir (economiza
// upload de quem está compartilhando quando nem todo mundo está vendo), e só
// manda áudio se a pessoa não tiver mutado a transmissão do nosso lado dela.
// O sender de cada tipo é criado uma vez só; depois disso, ligar/desligar o
// envio é só replaceTrack (track ou null) — sem renegociação, sem acumular
// m-lines no SDP a cada clique em Assistir/mutar.
function syncSenderTrack(entry, kind, desiredTrack) {
  const key = kind === 'video' ? 'videoSender' : 'audioSender';
  const sender = entry[key];
  if (!sender) {
    if (!desiredTrack) return;
    entry[key] = entry.pc.addTrack(desiredTrack, SEND_STREAM);
    if (kind === 'video') {
      preferVideoCodec(entry.pc.getTransceivers().find((t) => t.sender === entry[key]));
      applySenderParams(entry);
    }
    return;
  }
  if (sender.track === desiredTrack) return;
  sender.replaceTrack(desiredTrack)
    .then(() => { if (kind === 'video' && desiredTrack) applySenderParams(entry); })
    .catch((err) => console.warn('replaceTrack falhou', err));
}

function syncTracksForPeer(entry) {
  const wantVideo = !!localStream && entry.remoteWatching;
  const wantAudio = wantVideo && !entry.remoteMuted;
  syncSenderTrack(entry, 'video', wantVideo ? localStream.getVideoTracks()[0] : null);
  syncSenderTrack(entry, 'audio', wantAudio ? localStream.getAudioTracks()[0] || null : null);
}

// Pede pro outro lado mandar o áudio em estéreo e com bitrate de música: sem
// isso o Opus vai mono ~32 kbps, ruim pra som de jogo/música. stereo=1 no
// SDP que RECEBEMOS diz ao nosso encoder que o outro lado quer estéreo.
function withOpusStereo(description) {
  const match = description.sdp && description.sdp.match(/a=rtpmap:(\d+) opus\/48000\/2/i);
  if (!match) return description;
  const pt = match[1];
  const sdp = description.sdp.replace(new RegExp(`a=fmtp:${pt} ([^\\r\\n]*)`, 'g'), (line, params) =>
    /stereo=1/.test(params) ? line : `a=fmtp:${pt} ${params};stereo=1;sprop-stereo=1;maxaveragebitrate=128000`
  );
  return { type: description.type, sdp };
}

// Manda pra sala a lista atual de quem está assistindo A MINHA transmissão —
// alimenta o overlay "quem está vendo" no meu tile local e nos tiles de quem
// estiver assistindo (pra eles verem quem mais está vendo junto).
function broadcastViewerList() {
  if (!localStream) return;
  rebalanceSenders(); // mudou quem assiste: redivide o orçamento de envio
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
  const pc = new RTCPeerConnection({ iceServers });
  const entry = {
    pc, polite, name, sharing: false, watching: false, stream: null,
    makingOffer: false, ignoreOffer: false,
    videoSender: null, audioSender: null, // criados na 1ª vez que esse peer pede pra assistir
    remoteWatching: false, // true quando ESSE peer pediu pra assistir a NOSSA transmissão
    remoteMuted: false, // true quando ESSE peer mutou a NOSSA transmissão do lado dele
    remoteSmall: false, // true quando ESSE peer está vendo a NOSSA transmissão em miniatura
    sentSmall: false, // o que avisamos a ESSE peer sobre ver a transmissão DELE em miniatura
  };
  peerConnections.set(peerId, entry);

  pc.addEventListener('negotiationneeded', async () => {
    try {
      entry.makingOffer = true;
      await pc.setLocalDescription();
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
  // Como o outro lado nunca remove as trilhas (só troca por null quando para
  // de enviar), o stream recebido é o mesmo do início ao fim da conexão —
  // inclusive entre um compartilhamento e outro da mesma pessoa.
  pc.addEventListener('track', (e) => {
    entry.stream = e.streams[0] || entry.stream || new MediaStream([e.track]);
    if (entry.watching) showRemoteTile(peerId, entry.name, entry.stream);
  });

  // Queda de rede (troca de Wi-Fi, oscilação): tenta reestabelecer o caminho
  // da conexão em vez de deixar a transmissão morta.
  // Tenta poucas vezes: se nem com restart conecta, é a rede (sem TURN que
  // alcance os dois lados) e insistir não muda nada.
  pc.addEventListener('iceconnectionstatechange', () => {
    if (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') entry.iceRestarts = 0;
    if (pc.iceConnectionState === 'failed' && (entry.iceRestarts || 0) < 3) {
      entry.iceRestarts = (entry.iceRestarts || 0) + 1;
      console.warn(`ICE falhou com ${entry.name}, reiniciando (tentativa ${entry.iceRestarts})`);
      pc.restartIce();
    }
  });

  pc.addEventListener('connectionstatechange', () => {
    console.log(`peer ${entry.name} connectionState:`, pc.connectionState);
    updateConnectionOverlay(peerId);
    if (pc.connectionState === 'closed') {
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
      if (!entry.remoteWatching) entry.remoteSmall = false;
      syncTracksForPeer(entry);
      broadcastViewerList();
      return;
    }
    if (data.muteControl) {
      entry.remoteMuted = !!data.muteControl.muted;
      syncTracksForPeer(entry);
      return;
    }
    if (data.viewControl) {
      entry.remoteSmall = !!data.viewControl.small;
      rebalanceSenders();
      return;
    }
    if (data.description) {
      const isOffer = data.description.type === 'offer';
      const collision = isOffer && (entry.makingOffer || pc.signalingState !== 'stable');
      entry.ignoreOffer = !entry.polite && collision;
      if (entry.ignoreOffer) return;

      await pc.setRemoteDescription(withOpusStereo(data.description));
      if (isOffer) {
        await pc.setLocalDescription();
        sendWS({ type: 'signal', target: peerId, data: { description: pc.localDescription } });
      }
      applySenderParams(entry);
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
  let stream;
  if (window.desktop?.isElectron) {
    stream = await startSharingElectron();
  } else {
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: videoConstraints(),
        audio: AUDIO_CAPTURE_CONSTRAINTS,
        systemAudio: 'include',
      });
    } catch {
      return null; // usuário cancelou o seletor
    }
  }
  if (stream) {
    const videoTrack = stream.getVideoTracks()[0];
    if (videoTrack) videoTrack.contentHint = currentMode().contentHint;
  }
  return stream;
}

// Troca de qualidade/modo no meio da transmissão: ajusta a captura no lugar
// (sem abrir o seletor de novo) e o encoder de cada conexão.
async function applyQualityToCurrentShare() {
  if (!localStream) return;
  const videoTrack = localStream.getVideoTracks()[0];
  if (videoTrack) {
    videoTrack.contentHint = currentMode().contentHint;
    try {
      await videoTrack.applyConstraints(videoConstraints());
    } catch (err) {
      console.warn('applyConstraints falhou', err);
    }
  }
  peerConnections.forEach((entry) => applySenderParams(entry));
}

const qualityPresetSelect = document.getElementById('quality-preset');
const qualityModeSelect = document.getElementById('quality-mode');
qualityPresetSelect.innerHTML = Object.entries(QUALITY_PRESETS)
  .map(([key, p]) => `<option value="${key}">${p.label}</option>`).join('');
qualityModeSelect.innerHTML = Object.entries(QUALITY_MODES)
  .map(([key, m]) => `<option value="${key}">${m.label}</option>`).join('');
qualityPresetSelect.value = qualityPresetKey;
qualityModeSelect.value = qualityModeKey;
qualityPresetSelect.addEventListener('change', () => {
  qualityPresetKey = qualityPresetSelect.value;
  localStorage.setItem('qualityPreset', qualityPresetKey);
  applyQualityToCurrentShare();
});
qualityModeSelect.addEventListener('change', () => {
  qualityModeKey = qualityModeSelect.value;
  localStorage.setItem('qualityMode', qualityModeKey);
  applyQualityToCurrentShare();
});

// No Electron, o seletor de fontes é o nosso próprio (electron/picker.html) —
// o main process avisa qual PID foi escolhido (se for uma janela específica)
// e, nesse caso, a gente pede só o vídeo aqui e monta o áudio isolado daquele
// processo à parte (ver startIsolatedAppAudio). Se for "tela inteira" (sem
// PID único), o main já devolve o som do sistema junto com o vídeo.
async function startSharingElectron() {
  let resolvedPid = null;
  window.desktop.onAudioSource((pid) => {
    resolvedPid = pid;
  });

  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({ video: videoConstraints(), audio: true });
  } catch {
    return null; // cancelado: mantém a captura de áudio isolada atual (se for um "Alterar")
  }

  // Só agora que uma fonte nova foi escolhida encerra a captura de áudio
  // isolada anterior, se houver.
  stopIsolatedAppAudio();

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
  } else {
    const topCount = n <= 1 ? n : Math.ceil(n / 2);
    tiles.slice(0, topCount).forEach((t) => topRow.appendChild(t));
    tiles.slice(topCount).forEach((t) => bottomRow.appendChild(t));
    gridEl.style.setProperty('--cols', Math.max(topCount, 1));
  }

  sendViewHints(mainTile);
}

// Avisa cada pessoa que compartilha se estamos vendo a tela dela em
// miniatura — aí ela manda pra gente uma versão leve (THUMBNAIL_ENCODING)
// em vez do 1080p60 inteiro, economizando o upload/CPU dela e a nossa banda.
function sendViewHints(mainTile) {
  peerConnections.forEach((entry, peerId) => {
    const tile = document.getElementById(tileId(peerId));
    const small = !!(mainTile && tile && tile !== mainTile);
    if (entry.sentSmall === small) return;
    entry.sentSmall = small;
    sendWS({ type: 'signal', target: peerId, data: { viewControl: { small } } });
  });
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
    tile.innerHTML = `<div class="video-wrap"><video autoplay muted playsinline></video><div class="viewers-overlay"></div><div class="stats-overlay"></div></div><div class="tile-label"></div>`;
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
        <div class="stats-overlay"></div>
        <div class="conn-overlay"></div>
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
    // Some o "Aguardando vídeo..." assim que o primeiro quadro chega.
    video.addEventListener('loadeddata', () => updateConnectionOverlay(peerId));
    video.addEventListener('resize', () => updateConnectionOverlay(peerId));
    // Nem sempre a conexão chega a virar "failed" (ex: nenhum caminho de
    // rede encontrado): depois de um tempo sem conectar, avisa do mesmo jeito.
    tile.dataset.openedAt = Date.now();
    setTimeout(() => updateConnectionOverlay(peerId), CONNECT_TIMEOUT_MS + 100);
  }

  tile.querySelector('.tile-label').textContent = name;
  const video = tile.querySelector('video');
  if (video.srcObject !== stream) video.srcObject = stream;
  updateViewersOverlay(tile, viewersByPeer.get(peerId));
  updateConnectionOverlay(peerId);
  updateStageVisibility();
}

// Mensagem no meio de uma tela remota enquanto o vídeo não aparece — em vez
// de uma tela preta muda, diz se está conectando, se a conexão falhou
// (geralmente rede que exige TURN) ou se só falta o primeiro quadro chegar.
const CONNECT_TIMEOUT_MS = 20_000;
function updateConnectionOverlay(peerId) {
  const tile = document.getElementById(tileId(peerId));
  const entry = peerConnections.get(peerId);
  if (!tile || !entry) return;
  const overlay = tile.querySelector('.conn-overlay');
  const video = tile.querySelector('video');
  const state = entry.pc.connectionState;
  const timedOut = (state === 'new' || state === 'connecting') && Date.now() - Number(tile.dataset.openedAt) > CONNECT_TIMEOUT_MS;
  let text = '';
  if (state === 'failed' || timedOut) {
    text = 'Não foi possível conectar com essa pessoa.\nA rede de um dos dois está bloqueando a conexão direta (precisa de servidor TURN).';
  } else if (state === 'new' || state === 'connecting') {
    text = 'Conectando...';
  } else if (state === 'disconnected') {
    text = 'Conexão instável, reconectando...';
  } else if (!video.videoWidth) {
    text = 'Aguardando vídeo...';
  }
  overlay.textContent = text;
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

// --- Estatísticas (botão de gráfico no topo) ---
// Mostra em cada tela o que está acontecendo de verdade com a transmissão:
// resolução/fps efetivos, bitrate, codec (e se é por hardware), se a conexão
// passa por um relay TURN e, do lado de quem compartilha, o que está
// limitando a qualidade (CPU ou banda) — o principal dado pra diagnosticar lag.
const toggleStatsBtn = document.getElementById('toggle-stats');
let statsTimer = null;
const prevBytes = new Map(); // id da estatística rtp -> { bytes, timestamp }

toggleStatsBtn.addEventListener('click', () => {
  const on = document.body.classList.toggle('show-stats');
  toggleStatsBtn.classList.toggle('active', on);
  toggleStatsBtn.title = on ? 'Ocultar estatísticas das transmissões' : 'Mostrar estatísticas das transmissões';
  clearInterval(statsTimer);
  statsTimer = null;
  prevBytes.clear();
  if (on) {
    updateStats();
    statsTimer = setInterval(updateStats, 1000);
  }
});

function bitrateMbps(id, bytes, timestamp) {
  const prev = prevBytes.get(id);
  prevBytes.set(id, { bytes, timestamp });
  if (!prev || timestamp <= prev.timestamp) return null;
  return ((bytes - prev.bytes) * 8) / (timestamp - prev.timestamp) / 1000;
}

function connectionInfo(report, rtp) {
  const transport = report.get(rtp.transportId);
  let pair = transport && report.get(transport.selectedCandidatePairId);
  if (!pair) {
    report.forEach((s) => {
      if (!pair && s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') pair = s;
    });
  }
  if (!pair) return '?';
  const local = report.get(pair.localCandidateId);
  const remote = report.get(pair.remoteCandidateId);
  const relay = local?.candidateType === 'relay' || remote?.candidateType === 'relay';
  const rtt = pair.currentRoundTripTime != null ? ` · RTT ${Math.round(pair.currentRoundTripTime * 1000)}ms` : '';
  return `${relay ? 'via TURN (relay)' : 'direto'}${rtt}`;
}

function codecInfo(report, rtp, implementation, powerEfficient) {
  const codec = report.get(rtp.codecId)?.mimeType?.replace(/^video\//i, '') || '?';
  const hw = powerEfficient === true ? 'HW' : powerEfficient === false ? 'SW' : implementation;
  return hw ? `${codec} (${hw})` : codec;
}

function videoLine(rtp, mbps) {
  const size = rtp.frameWidth ? `${rtp.frameWidth}×${rtp.frameHeight}` : '—';
  const fps = rtp.framesPerSecond != null ? `${Math.round(rtp.framesPerSecond)}fps` : '—fps';
  const rate = mbps != null ? `${mbps.toFixed(1)} Mbps` : '— Mbps';
  return `${size} · ${fps} · ${rate}`;
}

const LIMITATION_LABELS = { none: 'nenhum', cpu: 'CPU', bandwidth: 'banda', other: 'outro' };

async function outboundStatsText() {
  const lines = [];
  for (const entry of peerConnections.values()) {
    if (!entry.remoteWatching || !entry.videoSender?.track) continue;
    try {
      const report = await entry.videoSender.getStats();
      report.forEach((s) => {
        if (s.type !== 'outbound-rtp' || s.kind !== 'video') return;
        const mbps = bitrateMbps(s.id + entry.name, s.bytesSent, s.timestamp);
        const limit = LIMITATION_LABELS[s.qualityLimitationReason] || s.qualityLimitationReason || '?';
        lines.push(
          `→ ${entry.name}${entry.remoteSmall ? ' (miniatura)' : ''}`,
          `  ${videoLine(s, mbps)} · ${codecInfo(report, s, s.encoderImplementation, s.powerEfficientEncoder)}`,
          `  ${connectionInfo(report, s)} · gargalo: ${limit}`
        );
      });
    } catch {
      // conexão fechando — ignora
    }
  }
  if (!lines.length) return 'Ninguém recebendo vídeo agora';
  const share = perViewerEncoding();
  const height = Math.round((localStream?.getVideoTracks()[0]?.getSettings().height || 0) / share.scaleResolutionDownBy);
  lines.unshift(`${share.viewers} assistindo → cada um até ${(share.maxBitrate / 1e6).toFixed(1)} Mbps · ${share.maxFramerate}fps${height ? ` · ${height}p` : ''}`);
  return lines.join('\n');
}

async function inboundStatsText(entry) {
  const track = entry.stream?.getVideoTracks()[0];
  const receiver = track && entry.pc.getReceivers().find((r) => r.track === track);
  if (!receiver) return '';
  try {
    const report = await receiver.getStats();
    let text = '';
    report.forEach((s) => {
      if (s.type !== 'inbound-rtp' || s.kind !== 'video') return;
      const mbps = bitrateMbps(s.id + entry.name, s.bytesReceived, s.timestamp);
      const lost = s.packetsLost || 0;
      const lossPct = s.packetsReceived ? ((lost / (lost + s.packetsReceived)) * 100).toFixed(1) : '0.0';
      text = [
        `${videoLine(s, mbps)} · ${codecInfo(report, s, s.decoderImplementation, s.powerEfficientDecoder)}`,
        `${connectionInfo(report, s)} · perda ${lossPct}% · travadas ${s.freezeCount ?? 0}`,
      ].join('\n');
    });
    return text;
  } catch {
    return '';
  }
}

async function updateStats() {
  const localTile = document.getElementById('tile-local');
  if (localTile) localTile.querySelector('.stats-overlay').textContent = await outboundStatsText();

  for (const [peerId, entry] of peerConnections) {
    const tile = document.getElementById(tileId(peerId));
    if (tile) tile.querySelector('.stats-overlay').textContent = await inboundStatsText(entry);
  }
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

start();
