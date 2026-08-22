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
const peers = new Map(); // peerId -> { ws, name, sharing }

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
      const existing = Array.from(peers.entries()).map(([id, p]) => ({ id, name: p.name, sharing: p.sharing }));
      send(ws, { type: 'peers', selfId: ws.id, peers: existing });

      // Avisa quem já estava na sala sobre o novo peer.
      peers.forEach((p) => send(p.ws, { type: 'peer-joined', id: ws.id, name, sharing: false }));

      peers.set(ws.id, { ws, name, sharing: false });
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
      const sharing = !!msg.sharing;
      peers.get(ws.id).sharing = sharing;
      peers.forEach((p) => send(p.ws, { type: 'peer-sharing', id: ws.id, sharing }));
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
