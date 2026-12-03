// scrible race server — prototype, zero dependencies (Node 18+)
// Serves index.html and runs multiplayer race rooms over a WebSocket at /ws.
//   node server.js            → http://localhost:8787
//   PORT=9000 node server.js
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = +process.env.PORT || 8787;
const MAX_PLAYERS = 8;
const COUNTDOWN_MS = 3500;
const COLORS = ['#00f0ff', '#ff2bd6', '#fede5d', '#00ff66', '#ff8a3d', '#b693ff', '#ff3b6b', '#7cc4ff'];

/* ---------------- auth (shared with the Vercel functions) ---------------- */
const auth = require('./lib/auth');
const { clean } = auth;

/* ---------------- static files ---------------- */
const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  if (url === '/api/room') return void require('./lib/rooms').handle(req, res);
  if (url.startsWith('/api/')) return void auth.api(req, res, url.slice(5));
  if (url === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ ok: true, rooms: rooms.size })); }
  if (url !== '/' && url !== '/index.html') { res.writeHead(404); return res.end('not found'); }
  fs.readFile(path.join(__dirname, 'public', 'index.html'), (err, data) => {
    if (err) { res.writeHead(500); return res.end('index.html missing'); }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(data);
  });
});

/* ---------------- minimal WebSocket (RFC 6455) ---------------- */
server.on('upgrade', (req, sock) => {
  const key = req.headers['sec-websocket-key'];
  if (req.url.split('?')[0] !== '/ws' || !key) return sock.destroy();
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  sock.setNoDelay(true);
  // signed-in players: session cookie (same site) or a short-lived race token from the Vercel site
  const token = new URL(req.url, 'http://x').searchParams.get('token');
  new Client(sock, auth.userFrom(req) || (token && auth.verify(token, 'race')) || null);
});

let nextId = 1;
class Client {
  constructor(sock, user) {
    this.sock = sock; this.buf = Buffer.alloc(0); this.id = 'p' + (nextId++); this.room = null;
    this.user = user; this.name = user ? user.name.slice(0, 18) : 'player';
    this.alive = true;
    sock.on('data', d => this.onData(d));
    sock.on('close', () => this.onClose());
    sock.on('error', () => {});
    this.send({ t: 'hello', id: this.id, now: Date.now() });
  }
  onData(d) {
    this.buf = Buffer.concat([this.buf, d]);
    for (;;) {
      if (this.buf.length < 2) return;
      const op = this.buf[0] & 15, masked = this.buf[1] & 128;
      let len = this.buf[1] & 127, off = 2;
      if (len === 126) { if (this.buf.length < 4) return; len = this.buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (this.buf.length < 10) return; len = Number(this.buf.readBigUInt64BE(2)); off = 10; }
      if (len > 64 * 1024) return this.sock.destroy();
      const maskAt = off; if (masked) off += 4;
      if (this.buf.length < off + len) return;
      let payload = Buffer.from(this.buf.subarray(off, off + len));
      if (masked) for (let i = 0; i < payload.length; i++) payload[i] ^= this.buf[maskAt + (i & 3)];
      this.buf = this.buf.subarray(off + len);
      if (op === 8) { this.frame(8, Buffer.alloc(0)); return this.sock.end(); }
      if (op === 9) { this.frame(10, payload); continue; }
      if (op === 10) { this.alive = true; continue; }
      if (op === 1) { try { handle(this, JSON.parse(payload.toString())); } catch (e) { this.send({ t: 'error', msg: 'bad message' }); } }
    }
  }
  frame(op, data) {
    if (this.sock.destroyed) return;
    const len = data.length; let h;
    if (len < 126) h = Buffer.from([128 | op, len]);
    else if (len < 65536) { h = Buffer.alloc(4); h[0] = 128 | op; h[1] = 126; h.writeUInt16BE(len, 2); }
    else { h = Buffer.alloc(10); h[0] = 128 | op; h[1] = 127; h.writeBigUInt64BE(BigInt(len), 2); }
    this.sock.write(Buffer.concat([h, data]));
  }
  send(obj) { this.frame(1, Buffer.from(JSON.stringify(obj))); }
  onClose() { leave(this); }
}

/* ---------------- rooms & races ---------------- */
const rooms = new Map();
function newCode() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; let c;
  do c = Array.from({ length: 4 }, () => A[crypto.randomInt(A.length)]).join(''); while (rooms.has(c));
  return c;
}
function publicRoom(r) {
  return {
    code: r.code, host: r.host, state: r.state, startAt: r.startAt, words: r.state === 'lobby' ? null : r.words,
    players: [...r.players.values()].map(p => ({ id: p.id, name: p.name, pic: p.pic, google: p.google, color: p.color, ready: p.ready, pct: p.pct, wpm: p.wpm, acc: p.acc, finished: p.finished, place: p.place, time: p.time, dnf: p.dnf, errors: p.errors, score: p.score })),
  };
}
function broadcast(r) { const msg = { t: 'room', room: publicRoom(r), now: Date.now() }; for (const p of r.players.values()) p.client.send(msg); }
function resetPlayer(p) { Object.assign(p, { pct: 0, wpm: 0, acc: 100, finished: false, place: 0, time: 0, dnf: false, errors: 0, score: 0 }); }
function join(c, r) {
  if (r.players.size >= MAX_PLAYERS) return c.send({ t: 'error', msg: 'room is full' });
  if (r.state === 'countdown' || r.state === 'racing') return c.send({ t: 'error', msg: 'race in progress — try again in a moment' });
  leave(c);
  const used = new Set([...r.players.values()].map(p => p.color));
  const p = { id: c.id, client: c, name: c.name, pic: c.user ? c.user.picture : '', google: !!c.user, color: COLORS.find(x => !used.has(x)) || COLORS[0], ready: false };
  resetPlayer(p);
  r.players.set(c.id, p); c.room = r;
  if (!r.host) r.host = c.id;
  broadcast(r);
}
function leave(c) {
  const r = c.room; if (!r) return;
  r.players.delete(c.id); c.room = null;
  if (!r.players.size) { clearTimeout(r.timer); rooms.delete(r.code); return; }
  if (r.host === c.id) r.host = r.players.keys().next().value;
  checkDone(r);
  broadcast(r);
}
function checkDone(r) {
  if (r.state !== 'racing' && r.state !== 'countdown') return;
  const ps = [...r.players.values()];
  if (ps.length && ps.every(p => p.finished)) endRace(r);
}
function endRace(r) {
  clearTimeout(r.timer);
  r.state = 'done';
  for (const p of r.players.values()) if (!p.finished) { p.finished = true; p.dnf = true; }
  // winner = best accuracy-weighted speed: score = wpm × (acc/100)²
  // ties → fewer errors → faster finish
  [...r.players.values()].filter(p => !p.dnf)
    .sort((a, b) => (b.score - a.score) || (a.errors - b.errors) || (a.time - b.time))
    .forEach((p, i) => { p.place = i + 1; });
  for (const p of r.players.values()) p.ready = false;
}

function handle(c, m) {
  const r = c.room;
  switch (m.t) {
    case 'name':
      if (c.user) return;
      c.name = clean(m.name, 18) || 'player';
      if (r) { r.players.get(c.id).name = c.name; broadcast(r); }
      break;
    case 'create': {
      if (m.name && !c.user) c.name = clean(m.name, 18) || c.name;
      const room = { code: newCode(), host: null, state: 'lobby', players: new Map(), words: null, startAt: 0, finishCount: 0, timer: null };
      rooms.set(room.code, room);
      join(c, room);
      break;
    }
    case 'join': {
      if (m.name && !c.user) c.name = clean(m.name, 18) || c.name;
      const room = rooms.get(clean(m.code, 4).toUpperCase());
      if (!room) return c.send({ t: 'error', msg: 'no room with that code' });
      if (room === r) return broadcast(room);
      join(c, room);
      break;
    }
    case 'leave': leave(c); c.send({ t: 'left' }); break;
    case 'ready':
      if (!r) return;
      r.players.get(c.id).ready = !r.players.get(c.id).ready; broadcast(r);
      break;
    case 'start': {
      if (!r || r.host !== c.id) return c.send({ t: 'error', msg: 'only the host can start' });
      if (r.state === 'countdown' || r.state === 'racing') return;
      const words = Array.isArray(m.words) ? m.words.map(w => clean(w, 30)).filter(Boolean).slice(0, 200) : [];
      if (words.length < 3) return c.send({ t: 'error', msg: 'need some words to race' });
      r.words = words; r.state = 'countdown'; r.finishCount = 0; r.startAt = Date.now() + COUNTDOWN_MS;
      for (const p of r.players.values()) resetPlayer(p);
      clearTimeout(r.timer);
      r.timer = setTimeout(() => {
        r.state = 'racing'; broadcast(r);
        const limit = Math.min(300, Math.max(60, words.length * 3)) * 1000;   // generous cap
        r.timer = setTimeout(() => { endRace(r); broadcast(r); }, limit);
      }, COUNTDOWN_MS);
      broadcast(r);
      break;
    }
    case 'progress': {
      if (!r || r.state !== 'racing') return;
      const p = r.players.get(c.id); if (p.finished) return;
      p.pct = Math.max(p.pct, Math.min(1, +m.pct || 0));
      p.wpm = Math.max(0, Math.min(400, Math.round(+m.wpm || 0)));
      p.acc = Math.max(0, Math.min(100, +m.acc || 0));
      broadcast(r);
      break;
    }
    case 'finish': {
      if (!r || r.state !== 'racing') return;
      const p = r.players.get(c.id); if (p.finished) return;
      const wpm = Math.max(0, Math.min(400, Math.round(+m.wpm || 0))), acc = Math.max(0, Math.min(100, +m.acc || 0));
      Object.assign(p, { finished: true, pct: 1, time: Date.now() - r.startAt, wpm, acc,
        errors: Math.max(0, Math.min(9999, Math.round(+m.errors || 0))), score: Math.round(wpm * (acc / 100) ** 2 * 10) / 10 });
      checkDone(r);
      broadcast(r);
      break;
    }
    case 'ping': c.send({ t: 'pong', now: Date.now(), id: m.id }); break;
  }
}

/* drop dead sockets */
setInterval(() => {
  for (const r of rooms.values()) for (const p of r.players.values()) {
    if (!p.client.alive) { p.client.sock.destroy(); continue; }
    p.client.alive = false; p.client.frame(9, Buffer.alloc(0));
  }
}, 20000);

server.listen(PORT, () => {
  const nets = require('os').networkInterfaces();
  const lan = Object.values(nets).flat().find(n => n && n.family === 'IPv4' && !n.internal);
  console.log(`scrible race server running`);
  console.log(auth.CLIENT_ID() ? `  google sign-in: on` : `  google sign-in: OFF (add your Client ID to google-client-id.txt)`);
  console.log(`  this computer:  http://localhost:${PORT}`);
  if (lan) console.log(`  same wi-fi:     http://${lan.address}:${PORT}`);
});
