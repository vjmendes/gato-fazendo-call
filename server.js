const express = require('express');
const http = require('http');
const https = require('https');
const { WebSocketServer } = require('ws');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const os = require('os');
const selfsigned = require('selfsigned');

const app = express();

app.use(express.static(path.join(__dirname, 'public')));
app.get('/favicon.ico', (req, res) => res.status(204).end());

// --- Servidores ICE (STUN/TURN) ---
// Só STUN resolve quando o NAT dos dois lados permite conexão direta. Em
// redes móveis/CGNAT (comuns no Brasil) é preciso um relay TURN — sem ele a
// conexão nunca fecha e quem assiste vê só a tela preta. As credenciais do
// TURN ficam aqui no servidor (variáveis de ambiente), nunca no código do
// cliente. Opções, em ordem de prioridade:
//   1. Cloudflare TURN (gratuito até 1 TB/mês): CLOUDFLARE_TURN_KEY_ID e
//      CLOUDFLARE_TURN_API_TOKEN — gera credenciais temporárias.
//   2. Qualquer TURN (ex: coturn próprio): TURN_URLS (separadas por vírgula),
//      TURN_USERNAME e TURN_CREDENTIAL.
//   3. Sem nada configurado: só STUN (funciona pra boa parte, não pra todos).
const STUN_ONLY = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];
const ICE_TTL_SECONDS = 24 * 60 * 60;
let cachedIce = null; // { iceServers, expiresAt }

async function fetchCloudflareIceServers() {
  const res = await fetch(
    `https://rtc.live.cloudflare.com/v1/turn/keys/${process.env.CLOUDFLARE_TURN_KEY_ID}/credentials/generate-ice-servers`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.CLOUDFLARE_TURN_API_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ ttl: ICE_TTL_SECONDS }),
    }
  );
  if (!res.ok) throw new Error(`Cloudflare TURN respondeu ${res.status}`);
  const body = await res.json();
  const servers = Array.isArray(body.iceServers) ? body.iceServers : [body.iceServers];
  // Navegadores recusam a porta 53; a própria Cloudflare recomenda filtrar.
  return servers
    .map((s) => ({ ...s, urls: [].concat(s.urls).filter((u) => !/:53(\?|$)/.test(u)) }))
    .filter((s) => s.urls.length);
}

async function getIceServers() {
  if (cachedIce && cachedIce.expiresAt > Date.now()) return cachedIce.iceServers;

  let iceServers = STUN_ONLY;
  let ttlMs = 60 * 60 * 1000;
  if (process.env.CLOUDFLARE_TURN_KEY_ID && process.env.CLOUDFLARE_TURN_API_TOKEN) {
    try {
      iceServers = await fetchCloudflareIceServers();
      ttlMs = (ICE_TTL_SECONDS / 2) * 1000; // renova bem antes de expirar
    } catch (err) {
      console.error('Falha ao gerar credenciais TURN da Cloudflare:', err.message);
      ttlMs = 60 * 1000; // tenta de novo logo
    }
  } else if (process.env.TURN_URLS) {
    iceServers = [
      ...STUN_ONLY,
      {
        urls: process.env.TURN_URLS.split(',').map((u) => u.trim()).filter(Boolean),
        username: process.env.TURN_USERNAME,
        credential: process.env.TURN_CREDENTIAL,
      },
    ];
  }

  cachedIce = { iceServers, expiresAt: Date.now() + ttlMs };
  return iceServers;
}

app.get('/ice-servers', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ iceServers: await getIceServers() });
});

// --- Cloudflare Realtime SFU ---
// Sem SFU (mesh), quem compartilha codifica e envia a tela uma vez POR
// espectador. Com o SFU, envia uma vez só (com simulcast: 3 resoluções) pro
// servidor de mídia da Cloudflare, que repassa a cada espectador a camada que
// ele pedir. O token da aplicação fica aqui; o cliente só fala com estes
// endpoints, que repassam as chamadas pra API da Cloudflare. Sem as env vars,
// /sfu-config diz que está desligado e o cliente segue no mesh de sempre.
//   CLOUDFLARE_REALTIME_APP_ID e CLOUDFLARE_REALTIME_APP_TOKEN (Realtime → SFU)
// CLOUDFLARE_REALTIME_API_BASE só existe pra testes locais (SFU falso).
const SFU_APP_ID = process.env.CLOUDFLARE_REALTIME_APP_ID;
const SFU_TOKEN = process.env.CLOUDFLARE_REALTIME_APP_TOKEN;
const SFU_API_BASE = process.env.CLOUDFLARE_REALTIME_API_BASE || 'https://rtc.live.cloudflare.com/v1';
const sfuEnabled = () => !!(SFU_APP_ID && SFU_TOKEN);

app.get('/sfu-config', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ enabled: sfuEnabled() });
});

async function sfuProxy(req, res, method, apiPath) {
  if (!sfuEnabled()) return res.status(404).json({ errorCode: 'sfu_disabled' });
  try {
    const cfRes = await fetch(`${SFU_API_BASE}/apps/${encodeURIComponent(SFU_APP_ID)}${apiPath}`, {
      method,
      headers: { Authorization: `Bearer ${SFU_TOKEN}`, 'Content-Type': 'application/json' },
      body: method === 'GET' ? undefined : JSON.stringify(req.body || {}),
    });
    const text = await cfRes.text();
    res.status(cfRes.status).type('application/json').send(text || '{}');
  } catch (err) {
    console.error('Falha ao falar com o SFU da Cloudflare:', err.message);
    res.status(502).json({ errorCode: 'sfu_unreachable', errorDescription: err.message });
  }
}

const sfuRouter = express.Router();
sfuRouter.use(express.json({ limit: '512kb' }));
// Ids de sessão da Cloudflare são hex; recusa qualquer outra coisa antes de
// montar a URL.
sfuRouter.param('sessionId', (req, res, next, id) => {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) return res.status(400).json({ errorCode: 'bad_session_id' });
  next();
});
sfuRouter.post('/sessions/new', (req, res) => sfuProxy(req, res, 'POST', '/sessions/new'));
sfuRouter.post('/sessions/:sessionId/tracks/new', (req, res) => sfuProxy(req, res, 'POST', `/sessions/${req.params.sessionId}/tracks/new`));
sfuRouter.put('/sessions/:sessionId/tracks/update', (req, res) => sfuProxy(req, res, 'PUT', `/sessions/${req.params.sessionId}/tracks/update`));
sfuRouter.put('/sessions/:sessionId/tracks/close', (req, res) => sfuProxy(req, res, 'PUT', `/sessions/${req.params.sessionId}/tracks/close`));
sfuRouter.put('/sessions/:sessionId/renegotiate', (req, res) => sfuProxy(req, res, 'PUT', `/sessions/${req.params.sessionId}/renegotiate`));
app.use('/sfu', sfuRouter);

// O que quem compartilha anuncia pela sala quando publica no SFU: a sessão
// dele e o nome de cada trilha, pra quem assistir puxar de lá.
function sanitizeSfuInfo(sfu) {
  if (!sfu || typeof sfu !== 'object' || typeof sfu.sessionId !== 'string') return null;
  const okName = (v) => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v);
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(sfu.sessionId)) return null;
  const tracks = {};
  if (okName(sfu.tracks?.video)) tracks.video = sfu.tracks.video;
  if (okName(sfu.tracks?.audio)) tracks.audio = sfu.tracks.audio;
  if (!tracks.video) return null;
  return { sessionId: sfu.sessionId, tracks };
}

function shortId(bytes = 4) {
  return crypto.randomBytes(bytes).toString('hex');
}

function send(ws, msg) {
  if (ws && ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

function nonInternalIPv4() {
  return Object.values(os.networkInterfaces())
    .flat()
    .filter((iface) => iface && iface.family === 'IPv4' && !iface.internal);
}

// getDisplayMedia (compartilhar tela) só funciona em "contexto seguro":
// HTTPS ou localhost. Como agora qualquer pessoa conectada pode compartilhar
// (não só quem roda o servidor, que sempre acessa via localhost), o servidor
// precisa falar HTTPS pra funcionar pros amigos também. Gera um certificado
// autoassinado uma vez e reaproveita nas próximas vezes — cada amigo vê um
// aviso de "conexão não segura" ao acessar pela primeira vez e precisa clicar
// em "avançar mesmo assim" (o certificado não é de uma autoridade reconhecida,
// mas a conexão em si é criptografada normalmente).
async function ensureCertificate(certDir) {
  const keyPath = path.join(certDir, 'key.pem');
  const certPath = path.join(certDir, 'cert.pem');

  if (fs.existsSync(keyPath) && fs.existsSync(certPath)) {
    return { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) };
  }

  fs.mkdirSync(certDir, { recursive: true });

  const lanIps = nonInternalIPv4().map((iface) => iface.address);

  const altNames = [
    { type: 2, value: 'localhost' }, // DNS
    { type: 7, ip: '127.0.0.1' }, // IP
    ...lanIps.map((ip) => ({ type: 7, ip })),
  ];

  const pems = await selfsigned.generate([{ name: 'commonName', value: 'localhost' }], {
    days: 3650,
    keySize: 2048,
    extensions: [{ name: 'subjectAltName', altNames }],
  });

  fs.writeFileSync(keyPath, pems.private);
  fs.writeFileSync(certPath, pems.cert);
  return { key: pems.private, cert: pems.cert };
}

// Sala única: não existe mais "criar sala" — todo mundo que conecta entra
// automaticamente aqui, como um servidor de verdade. Qualquer peer pode
// começar a compartilhar a tela a qualquer momento.
const peers = new Map(); // peerId -> { ws, name, sharing, sfu }

function handleConnection(ws) {
  ws.id = shortId();
  ws.isAlive = true;
  ws.on('pong', () => {
    ws.isAlive = true;
  });

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    if (msg.type === 'join') {
      const name = String(msg.name || 'Convidado').slice(0, 40);
      ws.name = name;

      // Manda pro recém-chegado a lista de quem já está na sala (incluindo
      // quem já está compartilhando, pra ele já ver o botão "Assistir").
      const existing = Array.from(peers.entries()).map(([id, p]) => ({ id, name: p.name, sharing: p.sharing, sfu: p.sfu }));
      send(ws, { type: 'peers', selfId: ws.id, peers: existing });

      // Avisa quem já estava na sala sobre o novo peer.
      peers.forEach((p) => send(p.ws, { type: 'peer-joined', id: ws.id, name, sharing: false }));

      peers.set(ws.id, { ws, name, sharing: false, sfu: null });
      return;
    }

    if (msg.type === 'rename') {
      if (!peers.has(ws.id)) return;
      const name = String(msg.name || 'Convidado').slice(0, 40);
      ws.name = name;
      peers.get(ws.id).name = name;
      peers.forEach((p) => send(p.ws, { type: 'peer-renamed', id: ws.id, name }));
      return;
    }

    if (msg.type === 'signal') {
      const target = peers.get(msg.target);
      if (target) send(target.ws, { type: 'signal', from: ws.id, data: msg.data });
      return;
    }

    // Avisa a sala inteira quando alguém começa/para de compartilhar — o
    // vídeo em si só é enviado depois, sob demanda, pra quem clicar em
    // "Assistir" (ver watchControl no lado do cliente).
    if (msg.type === 'sharing') {
      if (!peers.has(ws.id)) return;
      // Com o SFU, vem junto a sessão/trilhas publicadas (ver sanitizeSfuInfo).
      // Pode chegar de novo com sharing ainda true quando as trilhas mudam
      // (ex: trocou de janela e agora tem áudio).
      const sharing = !!msg.sharing;
      const sfu = sharing ? sanitizeSfuInfo(msg.sfu) : null;
      Object.assign(peers.get(ws.id), { sharing, sfu });
      peers.forEach((p) => send(p.ws, { type: 'peer-sharing', id: ws.id, sharing, sfu }));
      return;
    }

    // Quem compartilha manda a lista atualizada de quem está assistindo a
    // transmissão dele — repassada pra sala inteira pra alimentar o overlay
    // "quem está vendo" (no tile local de quem compartilha e nos tiles de
    // quem estiver assistindo).
    if (msg.type === 'viewers') {
      if (!peers.has(ws.id)) return;
      const watchers = Array.isArray(msg.watchers) ? msg.watchers.slice(0, 50).map((n) => String(n).slice(0, 40)) : [];
      peers.forEach((p) => send(p.ws, { type: 'peer-viewers', id: ws.id, watchers }));
      return;
    }
  });

  ws.on('close', () => {
    if (!peers.has(ws.id)) return;
    peers.delete(ws.id);
    peers.forEach((p) => send(p.ws, { type: 'peer-left', id: ws.id }));
  });
}

// Atrás de um proxy que já termina HTTPS de verdade (ex: Render), gerar
// certificado autoassinado é desnecessário e o navegador do amigo já
// confiaria sem aviso nenhum. NO_TLS=1 pula isso e serve HTTP puro pro
// proxy repassar; sem essa env var o comportamento é o de sempre
// (certificado autoassinado, usado por quem hospeda localmente).
async function startServer({ port = process.env.PORT || 3000, certDir = path.join(__dirname, 'certs') } = {}) {
  const server = process.env.NO_TLS === '1'
    ? http.createServer(app)
    : https.createServer(await ensureCertificate(certDir), app);
  const wss = new WebSocketServer({ server });

  wss.on('connection', handleConnection);

  // Limpa conexões mortas (ex: alguém que fechou o PC sem fechar a aba
  // direito) que, sem isso, ficariam "fantasmas" na lista de participantes.
  const HEARTBEAT_MS = 30_000;
  const heartbeat = setInterval(() => {
    wss.clients.forEach((ws) => {
      if (ws.isAlive === false) {
        ws.terminate();
        return;
      }
      ws.isAlive = false;
      ws.ping();
    });
  }, HEARTBEAT_MS);
  heartbeat.unref();

  await new Promise((resolve) => server.listen(port, resolve));

  return { server, wss, port };
}

if (require.main === module) {
  const noTls = process.env.NO_TLS === '1';
  startServer()
    .then(({ port }) => {
      console.log(`Servidor rodando em ${noTls ? 'http' : 'https'}://localhost:${port}`);
      if (noTls) {
        console.log('NO_TLS=1: sem certificado próprio, TLS fica a cargo do proxy na frente (ex: Render).');
      } else {
        console.log('Para amigos fora da sua rede local, configure port forwarding no roteador para esta porta (ou use o Radmin VPN).');
        console.log('Como o certificado é autoassinado, cada pessoa vai ver um aviso de segurança na primeira vez — é esperado, basta continuar.');
      }
    })
    .catch((err) => {
      console.error('Falha ao iniciar o servidor:', err);
      process.exit(1);
    });
}

module.exports = { startServer };
