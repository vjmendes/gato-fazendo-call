// --- Qualidade da transmissão ---
// Resolução/fps são um TETO: telas menores que o preset não são ampliadas.
// O bitrate é o máximo por espectador no mesh (cada um tem sua própria
// conexão); no SFU, é o da camada cheia do simulcast (ver simulcastEncodings).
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
  await Promise.all([loadIceServers(), loadSfuConfig()]);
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
    resetSfuSub(false);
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
      entry.sfu = p.sfu || null;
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
      const wasSharing = entry.sharing;
      entry.sharing = msg.sharing;
      if (msg.sharing && !wasSharing) playShareAlertSound();
      if (!msg.sharing) {
        // entry.stream continua: se a pessoa voltar a compartilhar, as trilhas
        // novas chegam nesse mesmo stream (ver o evento 'track').
        entry.watching = false;
        entry.sfu = null;
        sfuUnwatch(entry);
        removeTile(msg.id);
      } else {
        // Já estava marcado como "assistindo" de antes (ex: a pessoa parou e
        // religou o compartilhamento, ou trocou de janela e as trilhas no SFU
        // mudaram) — retoma sozinho, pelo SFU ou pelo mesh.
        onPeerSfuAnnouncement(msg.id, entry, msg.sfu);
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
    if (entry) {
      entry.pc.close();
      sfuUnwatch(entry);
    }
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
function preferVideoCodec(transceiver, codec = preferredVideoCodec) {
  try {
    if (!transceiver?.setCodecPreferences) return;
    const caps = RTCRtpReceiver.getCapabilities('video');
    if (!caps) return;
    const isPreferred = (c) => c.mimeType.toLowerCase() === codec.toLowerCase();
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
  // Publicando no SFU: ninguém recebe nada direto de nós.
  const wantVideo = !!localStream && entry.remoteWatching && !sfuPub;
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
    if (entry.watching && !entry.sfu) showRemoteTile(peerId, entry.name, entry.stream);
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

// --- SFU (Cloudflare Realtime) ---
// No mesh, quem compartilha codifica e envia a tela uma vez POR espectador.
// Com o SFU ligado no servidor (GET /sfu-config), envia uma vez só, em
// simulcast (3 resoluções: f = cheia, h = metade, q = um quarto), pra uma
// sessão no SFU da Cloudflare; cada espectador puxa de lá a camada que quer
// (miniatura = q) por uma única conexão própria com o SFU, que serve pra
// todas as telas que ele estiver assistindo. As chamadas à API passam pelo
// nosso servidor (/sfu/...), que guarda o token.
// O sinal pelo WebSocket continua o mesmo: "Assistir" ainda avisa quem
// compartilha (watchControl), só pra alimentar a lista de quem está vendo.
// Se o SFU estiver desligado, ou a publicação falhar, tudo segue no mesh.
let sfuEnabled = false;
async function loadSfuConfig() {
  try {
    const res = await fetch('/sfu-config', { cache: 'no-store' });
    sfuEnabled = !!(await res.json()).enabled;
  } catch {
    sfuEnabled = false;
  }
  console.log(sfuEnabled ? 'SFU ligado: compartilhamentos vão pelo SFU da Cloudflare' : 'SFU desligado: compartilhamentos em mesh');
}

const SFU_SIMULCAST = { priorityOrdering: 'asciibetical', ridNotAvailable: 'asciibetical' };
const SFU_ICE_GATHER_TIMEOUT_MS = 3000;

async function sfuApi(method, path, body) {
  const res = await fetch(`/sfu${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.errorCode) {
    throw new Error(`SFU ${method} ${path}: ${json.errorCode || res.status} ${json.errorDescription || ''}`.trim());
  }
  return json;
}

// Uma operação por vez em cada sessão (a API recusa mudanças simultâneas).
function serialQueue() {
  let tail = Promise.resolve();
  return (task) => {
    const run = tail.then(task);
    tail = run.catch(() => {});
    return run;
  };
}

// O SFU não usa trickle ICE: o SDP enviado já precisa levar os candidatos.
function waitIceGathering(pc) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      pc.removeEventListener('icegatheringstatechange', check);
      clearTimeout(timer);
      resolve();
    };
    const check = () => { if (pc.iceGatheringState === 'complete') done(); };
    const timer = setTimeout(done, SFU_ICE_GATHER_TIMEOUT_MS);
    pc.addEventListener('icegatheringstatechange', check);
  });
}

function sfuTrackName(kind) {
  return `${kind}-${Math.random().toString(36).slice(2, 10)}`;
}

// --- Publicação (quem compartilha) ---
let sfuPub = null; // { pc, sessionId, queue, video: { transceiver, trackName }, audio }

// Camadas do simulcast. A cheia segue o preset; as outras são versões leves
// pra quem tem pouca banda (h) e pra miniaturas (q).
function simulcastEncodings(preset = currentPreset()) {
  return [
    { rid: 'f', scaleResolutionDownBy: 1, maxBitrate: preset.bitrate, maxFramerate: preset.fps },
    { rid: 'h', scaleResolutionDownBy: 2, maxBitrate: Math.round(preset.bitrate * 0.3), maxFramerate: Math.min(30, preset.fps) },
    { rid: 'q', scaleResolutionDownBy: 4, maxBitrate: 300_000, maxFramerate: 15 },
  ];
}

function sfuAnnouncement() {
  if (!sfuPub?.video) return null;
  const tracks = { video: sfuPub.video.trackName };
  if (sfuPub.audio) tracks.audio = sfuPub.audio.trackName;
  return { sessionId: sfuPub.sessionId, tracks };
}

function announceSharing() {
  sendWS({ type: 'sharing', sharing: true, sfu: sfuAnnouncement() });
}

async function sfuStartPublishing(stream) {
  const pc = new RTCPeerConnection({ iceServers, bundlePolicy: 'max-bundle' });
  let pub;
  try {
    const { sessionId } = await sfuApi('POST', '/sessions/new');
    pub = { pc, sessionId, queue: serialQueue(), video: null, audio: null };
    await sfuSyncPublishedTracks(pub, stream);
  } catch (err) {
    pc.close();
    throw err;
  }
  pc.addEventListener('connectionstatechange', () => {
    console.log('SFU (envio) connectionState:', pc.connectionState);
    // Perdeu a conexão com o SFU no meio da transmissão: volta pro mesh pra
    // quem estiver assistindo não ficar com a tela congelada.
    if (pc.connectionState === 'failed' && sfuPub === pub) {
      console.warn('Conexão com o SFU falhou; voltando pro mesh');
      sfuStopPublishing();
      if (sharing) {
        peerConnections.forEach((entry) => syncTracksForPeer(entry));
        announceSharing();
      }
    }
  });
  return pub;
}

// Deixa as trilhas publicadas iguais às do stream atual: troca no lugar
// (replaceTrack) o que já existe, publica o que é novo e fecha o que sumiu
// (ex: a nova janela não tem áudio).
function sfuSyncPublishedTracks(pub, stream) {
  return pub.queue(async () => {
    const { pc } = pub;
    const added = [];
    const removed = [];
    for (const kind of ['video', 'audio']) {
      const track = stream?.getTracks().find((t) => t.kind === kind) || null;
      const current = pub[kind];
      if (current && track) {
        if (current.transceiver.sender.track !== track) await current.transceiver.sender.replaceTrack(track);
      } else if (current && !track) {
        removed.push(current);
        pub[kind] = null;
      } else if (!current && track) {
        const transceiver = pc.addTransceiver(track, {
          direction: 'sendonly',
          streams: [SEND_STREAM],
          ...(kind === 'video' ? { sendEncodings: simulcastEncodings() } : {}),
        });
        // Simulcast no SFU: VP8 é o caminho garantido (é o da documentação).
        if (kind === 'video') preferVideoCodec(transceiver, 'video/VP8');
        pub[kind] = { transceiver, trackName: sfuTrackName(kind) };
        added.push(pub[kind]);
      }
    }

    if (removed.length) {
      removed.forEach((t) => t.transceiver.stop());
      await pc.setLocalDescription(await pc.createOffer());
      const res = await sfuApi('PUT', `/sessions/${pub.sessionId}/tracks/close`, {
        tracks: removed.map((t) => ({ mid: t.transceiver.mid })),
        sessionDescription: { type: 'offer', sdp: pc.localDescription.sdp },
        force: false,
      });
      if (res.sessionDescription) await pc.setRemoteDescription(withOpusStereo(res.sessionDescription));
    }

    if (added.length) {
      await pc.setLocalDescription(await pc.createOffer());
      await waitIceGathering(pc);
      const res = await sfuApi('POST', `/sessions/${pub.sessionId}/tracks/new`, {
        sessionDescription: { type: 'offer', sdp: pc.localDescription.sdp },
        tracks: added.map((t) => ({ location: 'local', mid: t.transceiver.mid, trackName: t.trackName })),
      });
      const failed = (res.tracks || []).find((t) => t.errorCode);
      if (failed) throw new Error(`SFU recusou a trilha ${failed.trackName}: ${failed.errorCode} ${failed.errorDescription || ''}`);
      // stereo=1 no SDP do SFU faz o nosso encoder Opus mandar estéreo.
      await pc.setRemoteDescription(withOpusStereo(res.sessionDescription));
    }

    if (pub.video) await sfuApplyPublisherParams(pub);
  });
}

async function sfuApplyPublisherParams(pub = sfuPub) {
  const sender = pub?.video?.transceiver.sender;
  if (!sender) return;
  const params = sender.getParameters();
  if (!params.encodings?.length) return;
  const wanted = simulcastEncodings();
  params.encodings.forEach((enc) => {
    const w = wanted.find((e) => e.rid === enc.rid);
    if (w) Object.assign(enc, { scaleResolutionDownBy: w.scaleResolutionDownBy, maxBitrate: w.maxBitrate, maxFramerate: w.maxFramerate });
  });
  params.degradationPreference = currentMode().degradation;
  try {
    await sender.setParameters(params);
  } catch (err) {
    console.warn('setParameters (SFU) falhou', err);
  }
}

function sfuStopPublishing() {
  const pub = sfuPub;
  sfuPub = null;
  if (!pub) return;
  // Fecha as trilhas no SFU na hora (sem renegociar — a conexão vai fechar
  // mesmo); quem assiste também é avisado pelo WebSocket.
  const mids = [pub.video, pub.audio].filter(Boolean).map((t) => ({ mid: t.transceiver.mid }));
  if (mids.length) sfuApi('PUT', `/sessions/${pub.sessionId}/tracks/close`, { tracks: mids, force: true }).catch(() => {});
  pub.pc.close();
}

// --- Recepção (quem assiste) ---
// Uma sessão/conexão com o SFU por aba, compartilhada por todas as telas
// assistidas. entry.sfu = o que quem compartilha anunciou; entry.sfuPulled =
// o que já puxamos dele ({ video: { mid, trackName, sessionId }, audio }).
let sfuSub = null; // { pc, sessionId, midToPeer: Map(mid -> { peerId, kind }) }
const sfuSubQueue = serialQueue();
let sfuSubResets = 0;

async function ensureSfuSub() {
  if (sfuSub) return sfuSub;
  const { sessionId } = await sfuApi('POST', '/sessions/new');
  const pc = new RTCPeerConnection({ iceServers, bundlePolicy: 'max-bundle' });
  const sub = { pc, sessionId, midToPeer: new Map() };
  sfuSub = sub;

  pc.addEventListener('track', (e) => {
    const target = sub.midToPeer.get(e.transceiver.mid);
    const entry = target && peerConnections.get(target.peerId);
    if (!entry) return;
    if (!entry.sfuStream) entry.sfuStream = new MediaStream();
    entry.sfuStream.getTracks().filter((t) => t.kind === e.track.kind).forEach((t) => entry.sfuStream.removeTrack(t));
    entry.sfuStream.addTrack(e.track);
    if (entry.watching) showRemoteTile(target.peerId, entry.name, entry.sfuStream);
  });

  pc.addEventListener('connectionstatechange', () => {
    console.log('SFU (recepção) connectionState:', pc.connectionState);
    if (pc.connectionState === 'connected') sfuSubResets = 0;
    peerConnections.forEach((entry, peerId) => { if (entry.sfu) updateConnectionOverlay(peerId); });
    if (pc.connectionState === 'failed' && sfuSub === sub) resetSfuSub(true);
  });
  return sub;
}

// Descarta a sessão de recepção (falhou, ou o WebSocket caiu) e, se pedido,
// puxa de novo tudo o que estava sendo assistido, numa sessão nova.
function resetSfuSub(repull) {
  if (sfuSub) sfuSub.pc.close();
  sfuSub = null;
  peerConnections.forEach((entry) => { entry.sfuPulled = null; });
  if (!repull || sfuSubResets >= 3) return;
  sfuSubResets++;
  setTimeout(() => {
    peerConnections.forEach((entry, peerId) => { if (entry.watching && entry.sfu) sfuWatch(peerId); });
  }, 2000);
}

// Responde a uma oferta do SFU (ao puxar trilhas ou trocar de camada).
async function sfuAnswer(sub, offer) {
  await sub.pc.setRemoteDescription(withOpusStereo(offer));
  await sub.pc.setLocalDescription(withOpusStereo(await sub.pc.createAnswer()));
  await waitIceGathering(sub.pc);
  await sfuApi('PUT', `/sessions/${sub.sessionId}/renegotiate`, {
    sessionDescription: { type: 'answer', sdp: sub.pc.localDescription.sdp },
  });
}

async function sfuCloseMids(sub, mids) {
  if (!mids.length) return;
  const { pc } = sub;
  // Fechando tudo o que ainda estava aberto: uma oferta sem nenhuma m-line
  // ativa é recusada pelo navegador (max-bundle sem grupo BUNDLE). Nesse caso
  // descarta a sessão inteira; o próximo "Assistir" abre outra.
  const stillOpen = pc.getTransceivers().filter((t) => t.direction !== 'stopped' && t.currentDirection !== 'stopped' && !mids.includes(t.mid));
  if (!stillOpen.length) {
    sfuApi('PUT', `/sessions/${sub.sessionId}/tracks/close`, { tracks: mids.map((mid) => ({ mid })), force: true }).catch(() => {});
    if (sfuSub === sub) sfuSub = null;
    pc.close();
    return;
  }
  pc.getTransceivers().filter((t) => mids.includes(t.mid)).forEach((t) => t.stop());
  await pc.setLocalDescription(await pc.createOffer());
  const res = await sfuApi('PUT', `/sessions/${sub.sessionId}/tracks/close`, {
    tracks: mids.map((mid) => ({ mid })),
    sessionDescription: { type: 'offer', sdp: pc.localDescription.sdp },
    force: false,
  });
  // Mesmo se alguma trilha já não existia mais (quem compartilha saiu), a
  // resposta traz a answer que fecha a negociação.
  if (res.sessionDescription) await pc.setRemoteDescription(res.sessionDescription);
  mids.forEach((mid) => sub.midToPeer.delete(mid));
}

function sfuLayerFor(entry) {
  return entry.sentSmall ? 'q' : 'f';
}

// Puxa (ou atualiza, se as trilhas anunciadas mudaram) a transmissão desse
// peer. Chamado ao clicar em Assistir e quando ele reanuncia as trilhas.
function sfuWatch(peerId) {
  return sfuSubQueue(async () => {
    const entry = peerConnections.get(peerId);
    if (!entry || !entry.watching || !entry.sfu) return;
    const sub = await ensureSfuSub();
    const pulled = entry.sfuPulled || (entry.sfuPulled = {});

    const stale = [];
    const wanted = [];
    for (const kind of ['video', 'audio']) {
      const trackName = entry.sfu.tracks[kind];
      const cur = pulled[kind];
      const same = cur && cur.trackName === trackName && cur.sessionId === entry.sfu.sessionId;
      if (cur && !same) {
        stale.push(cur.mid);
        pulled[kind] = null;
        entry.sfuStream?.getTracks().filter((t) => t.kind === kind).forEach((t) => entry.sfuStream.removeTrack(t));
      }
      if (trackName && !same) wanted.push({ kind, trackName });
    }
    await sfuCloseMids(sub, stale);
    if (!wanted.length) return;

    const layer = sfuLayerFor(entry);
    const res = await sfuApi('POST', `/sessions/${sub.sessionId}/tracks/new`, {
      tracks: wanted.map((w) => ({
        location: 'remote',
        sessionId: entry.sfu.sessionId,
        trackName: w.trackName,
        ...(w.kind === 'video' ? { simulcast: { preferredRid: layer, ...SFU_SIMULCAST } } : {}),
      })),
    });
    for (const w of wanted) {
      const t = (res.tracks || []).find((x) => x.trackName === w.trackName);
      if (!t || t.errorCode || !t.mid) {
        console.warn(`SFU não entregou a trilha ${w.trackName} de ${entry.name}`, t);
        continue;
      }
      pulled[w.kind] = { mid: t.mid, trackName: w.trackName, sessionId: entry.sfu.sessionId };
      if (w.kind === 'video') pulled.layer = layer;
      sub.midToPeer.set(t.mid, { peerId, kind: w.kind });
    }
    if (res.requiresImmediateRenegotiation) await sfuAnswer(sub, res.sessionDescription);
    // Mudou de miniatura/tela cheia enquanto a trilha era puxada?
    if (pulled.video && pulled.layer !== sfuLayerFor(entry)) await sfuSetLayerNow(sub, entry);
  }).catch((err) => {
    console.error('Falha ao assistir pelo SFU', err);
    resetSfuSub(true);
  });
}

function sfuUnwatch(entry) {
  const pulled = entry.sfuPulled;
  entry.sfuPulled = null;
  entry.sfuStream = null;
  if (!pulled) return;
  const mids = [pulled.video, pulled.audio].filter(Boolean).map((p) => p.mid);
  sfuSubQueue(async () => {
    if (!sfuSub) return;
    await sfuCloseMids(sfuSub, mids.filter((mid) => sfuSub.midToPeer.has(mid)));
  }).catch((err) => {
    console.warn('Falha ao parar de assistir pelo SFU', err);
    resetSfuSub(true);
  });
}

async function sfuSetLayerNow(sub, entry) {
  const video = entry.sfuPulled?.video;
  if (!video) return;
  const layer = sfuLayerFor(entry);
  const res = await sfuApi('PUT', `/sessions/${sub.sessionId}/tracks/update`, {
    tracks: [{
      location: 'remote',
      sessionId: video.sessionId,
      trackName: video.trackName,
      mid: video.mid,
      simulcast: { preferredRid: layer, ...SFU_SIMULCAST },
    }],
  });
  entry.sfuPulled.layer = layer;
  if (res.requiresImmediateRenegotiation) await sfuAnswer(sub, res.sessionDescription);
}

// Miniatura <-> tamanho normal: pede outra camada do simulcast ao SFU (quem
// compartilha nem fica sabendo; continua enviando as 3 camadas).
function sfuSetLayer(entry) {
  sfuSubQueue(async () => {
    if (!sfuSub || !entry.sfuPulled?.video || entry.sfuPulled.layer === sfuLayerFor(entry)) return;
    await sfuSetLayerNow(sfuSub, entry);
  }).catch((err) => console.warn('Falha ao trocar a camada do simulcast', err));
}

// Liga/desliga o "Assistir" de um peer, por SFU ou mesh conforme o que ele
// anunciou. O watchControl vai sempre: no mesh é o pedido de envio; no SFU
// só alimenta a lista "quem está vendo" de quem compartilha.
function setWatching(peerId, watching) {
  const entry = peerConnections.get(peerId);
  if (!entry) return;
  entry.watching = watching;
  sendWS({ type: 'signal', target: peerId, data: { watchControl: { watching } } });
  if (watching) {
    if (entry.sfu) {
      entry.sfuStream = new MediaStream();
      showRemoteTile(peerId, entry.name, entry.sfuStream);
      sfuWatch(peerId);
    } else if (entry.stream) {
      showRemoteTile(peerId, entry.name, entry.stream);
    }
  } else {
    sfuUnwatch(entry);
    removeTile(peerId);
  }
}

// Quem compartilha (re)anunciou a transmissão. Se estávamos assistindo,
// segue assistindo pelo caminho novo (SFU com outras trilhas, ou mesh).
function onPeerSfuAnnouncement(peerId, entry, sfu) {
  const wasSfu = !!entry.sfu;
  entry.sfu = sfu || null;
  if (!entry.watching) return;
  if (entry.sfu) {
    if (!wasSfu) {
      entry.sfuStream = new MediaStream();
      showRemoteTile(peerId, entry.name, entry.sfuStream);
    }
    sfuWatch(peerId);
  } else {
    if (wasSfu) {
      sfuUnwatch(entry);
      removeTile(peerId);
    }
    // mesh: repete o pedido pra quem compartilha mandar o vídeo direto
    sendWS({ type: 'signal', target: peerId, data: { watchControl: { watching: true } } });
    if (entry.stream) showRemoteTile(peerId, entry.name, entry.stream);
  }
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
let shareGeneration = 0; // muda a cada início/fim de compartilhamento

async function startSharing() {
  const stream = await pickShareStream();
  if (!stream) return; // cancelado no seletor

  localStream = stream;
  sharing = true;
  const gen = ++shareGeneration;
  myViewerNames = [];
  shareBtn.textContent = 'Parar de compartilhar';
  switchShareBtn.hidden = false;
  showLocalTile(localStream);
  localStream.getVideoTracks()[0].addEventListener('ended', stopSharing);

  // Com o SFU: publica uma vez só lá antes de anunciar (o anúncio leva a
  // sessão e as trilhas). Se falhar, segue no mesh.
  if (sfuEnabled) {
    try {
      const pub = await sfuStartPublishing(stream);
      sfuPub = pub;
      if (gen !== shareGeneration) { // parou de compartilhar enquanto publicava
        sfuStopPublishing();
        return;
      }
      // trocou de fonte enquanto publicava
      if (localStream !== stream) await sfuSyncPublishedTracks(pub, localStream);
    } catch (err) {
      console.error('Falha ao publicar no SFU; seguindo em mesh', err);
      sfuStopPublishing();
    }
  }

  peerConnections.forEach((entry) => syncTracksForPeer(entry));
  announceSharing();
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
  if (sfuPub) {
    // No SFU: troca as trilhas no lugar; se apareceu/sumiu o áudio, as
    // trilhas publicadas mudam e quem assiste precisa saber.
    const before = JSON.stringify(sfuAnnouncement());
    try {
      await sfuSyncPublishedTracks(sfuPub, newStream);
    } catch (err) {
      console.error('Falha ao trocar as trilhas no SFU; voltando pro mesh', err);
      sfuStopPublishing();
    }
    if (JSON.stringify(sfuAnnouncement()) !== before) announceSharing();
  }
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
  if (sfuPub) sfuPub.queue(() => sfuApplyPublisherParams()).catch(() => {});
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

  shareGeneration++;
  sfuStopPublishing();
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
    // SFU: a gente mesmo pede a camada leve do simulcast; mesh: pede pra
    // quem compartilha reduzir o envio pra gente.
    if (entry.sfu) sfuSetLayer(entry);
    else sendWS({ type: 'signal', target: peerId, data: { viewControl: { small } } });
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
      setWatching(peerId, false);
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
  // Assistindo pelo SFU, o que importa é a nossa conexão com o SFU.
  const state = entry.sfu ? (sfuSub?.pc.connectionState || 'new') : entry.pc.connectionState;
  const timedOut = (state === 'new' || state === 'connecting') && Date.now() - Number(tile.dataset.openedAt) > CONNECT_TIMEOUT_MS;
  let text = '';
  if (state === 'failed' || timedOut) {
    text = entry.sfu
      ? 'Não foi possível conectar ao servidor de mídia (SFU).\nSua rede pode estar bloqueando a conexão.'
      : 'Não foi possível conectar com essa pessoa.\nA rede de um dos dois está bloqueando a conexão direta (precisa de servidor TURN).';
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
      if (!peerConnections.has(btn.dataset.peer)) return;
      setWatching(btn.dataset.peer, btn.dataset.action === 'watch');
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
const prevLoss = new Map(); // id da estatística rtp -> { lost, received }

toggleStatsBtn.addEventListener('click', () => {
  const on = document.body.classList.toggle('show-stats');
  toggleStatsBtn.classList.toggle('active', on);
  toggleStatsBtn.title = on ? 'Ocultar estatísticas das transmissões' : 'Mostrar estatísticas das transmissões';
  clearInterval(statsTimer);
  statsTimer = null;
  prevBytes.clear();
  prevLoss.clear();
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

// Perda no último intervalo (desde a leitura anterior), que é o que diz se a
// rede está perdendo pacotes AGORA. O acumulado desde o início da transmissão
// guarda para sempre qualquer rajada do começo (enquanto a conexão ainda
// está acertando a banda) e fica alto mesmo com a imagem perfeita.
function lossText(id, rtp) {
  const lost = Math.max(0, rtp.packetsLost || 0);
  const received = rtp.packetsReceived || 0;
  const pct = (l, r) => (l + r > 0 ? ((l / (l + r)) * 100).toFixed(1) : '0.0');
  const prev = prevLoss.get(id);
  prevLoss.set(id, { lost, received });
  const total = pct(lost, received);
  if (!prev) return `perda — (total ${total}%)`;
  return `perda ${pct(Math.max(0, lost - prev.lost), Math.max(0, received - prev.received))}% (total ${total}%)`;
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

// Publicando no SFU: um único envio (com as camadas do simulcast), não
// importa quantos assistam.
async function sfuOutboundStatsText() {
  const sender = sfuPub.video?.transceiver.sender;
  const viewers = Array.from(peerConnections.values()).filter((e) => e.remoteWatching).length;
  const lines = [`Envio único pro SFU · ${viewers} assistindo`];
  if (!sender) return lines[0];
  try {
    const report = await sender.getStats();
    const layers = [];
    let first = null;
    report.forEach((s) => {
      if (s.type === 'outbound-rtp' && s.kind === 'video') layers.push(s);
    });
    layers.sort((a, b) => String(a.rid).localeCompare(String(b.rid)));
    for (const s of layers) {
      first = first || s;
      const mbps = bitrateMbps(s.id, s.bytesSent, s.timestamp);
      const off = s.active === false ? ' (pausada)' : '';
      lines.push(`  [${s.rid ?? '-'}] ${videoLine(s, mbps)}${off}`);
    }
    if (first) {
      const limit = LIMITATION_LABELS[first.qualityLimitationReason] || first.qualityLimitationReason || '?';
      lines.push(`  ${codecInfo(report, first, first.encoderImplementation, first.powerEfficientEncoder)} · ${connectionInfo(report, first)} · gargalo: ${limit}`);
    }
  } catch {
    // conexão fechando — ignora
  }
  return lines.join('\n');
}

async function outboundStatsText() {
  if (sfuPub) return sfuOutboundStatsText();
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
  const viaSfu = !!(entry.sfu && sfuSub);
  const track = (viaSfu ? entry.sfuStream : entry.stream)?.getVideoTracks()[0];
  const receiver = track && (viaSfu ? sfuSub.pc : entry.pc).getReceivers().find((r) => r.track === track);
  if (!receiver) return '';
  try {
    const report = await receiver.getStats();
    let text = '';
    report.forEach((s) => {
      if (s.type !== 'inbound-rtp' || s.kind !== 'video') return;
      const mbps = bitrateMbps(s.id + entry.name, s.bytesReceived, s.timestamp);
      text = [
        `${videoLine(s, mbps)} · ${codecInfo(report, s, s.decoderImplementation, s.powerEfficientDecoder)}`,
        `${viaSfu ? `via SFU (camada ${entry.sfuPulled?.layer || '?'}) · ` : ''}${connectionInfo(report, s)} · ${lossText(s.id + entry.name, s)} · travadas ${s.freezeCount ?? 0}`,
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
