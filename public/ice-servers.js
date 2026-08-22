// STUN por si só só funciona quando o NAT de ambos os lados é "cone".
// Redes móveis/CGNAT (comuns no Brasil) costumam ser NAT simétrico e exigem
// um relay (TURN) para a conexão P2P se estabelecer. O servidor abaixo é um
// TURN público de teste (openrelay.metered.ca) — funciona, mas tem limite de
// uso. Para uso contínuo com os amigos, troque por um TURN próprio (coturn).
const ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  {
    urls: 'turn:openrelay.metered.ca:80',
    username: 'openrelayproject',
    credential: 'openrelayproject',
  },
  {
    urls: 'turn:openrelay.metered.ca:443',
    username: 'openrelayproject',
    credential: 'openrelayproject',
  },
  {
    urls: 'turn:openrelay.metered.ca:443?transport=tcp',
    username: 'openrelayproject',
    credential: 'openrelayproject',
  },
];
