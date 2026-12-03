// Race rooms over plain HTTP, for Vercel (no WebSockets there).
// Players poll POST /api/room about twice a second. State lives in Upstash Redis
// (KV_REST_API_URL/KV_REST_API_TOKEN or UPSTASH_REDIS_REST_URL/TOKEN). Without Redis it falls
// back to process memory, which only works for a single local process.
const crypto = require('crypto');
const { clean, userFrom } = require('./auth');

const COLORS = ['#00f0ff', '#ff2bd6', '#fede5d', '#00ff66', '#ff8a3d', '#b693ff', '#ff3b6b', '#7cc4ff'];
const TTL = 2 * 3600, COUNTDOWN_MS = 3500, MAX_PLAYERS = 8, GONE_MS = 20000;

/* ---------------- storage: Redis REST or memory ---------------- */
const mem = new Map();
const memStore = {
  kind: 'memory',
  async pipe(cmds) {
    return cmds.map(([op, key, ...a]) => {
      const h = mem.get(key);
      switch (op) {
        case 'HSET': { const m = h || new Map(); for (let i = 0; i < a.length; i += 2) m.set(a[i], a[i + 1]); mem.set(key, m); return 1; }
        case 'HGETALL': return h ? [...h].flat() : [];
        case 'HDEL': if (h) a.forEach(f => h.delete(f)); return 1;
        case 'DEL': mem.delete(key); return 1;
        case 'EXISTS': return mem.has(key) ? 1 : 0;
        default: return null;  // EXPIRE: rooms die with the process
      }
    });
  },
};
function store() {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const tok = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !tok) return memStore;
  return {
    kind: 'redis',
    async pipe(cmds) {
      const r = await fetch(url.replace(/\/+$/, '') + '/pipeline', {
        method: 'POST', headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: JSON.stringify(cmds),
      });
      if (!r.ok) throw new Error('storage error ' + r.status);
      return (await r.json()).map(x => { if (x.error) throw new Error(x.error); return x.result; });
    },
  };
}
const K = code => ({ meta: `scrible:r:${code}:meta`, pl: `scrible:r:${code}:pl` });
const toObj = flat => { const o = {}; for (let i = 0; i < (flat || []).length; i += 2) o[flat[i]] = flat[i + 1]; return o; };

async function load(S, code) {
  const k = K(code);
  const [m, p] = await S.pipe([['HGETALL', k.meta], ['HGETALL', k.pl]]);
  const meta = toObj(m);
  if (!meta.state) return null;
  return {
    code, host: meta.host, state: meta.state, startAt: +meta.startAt || 0, endAt: +meta.endAt || 0, count: +meta.count || 0,
    words: meta.words ? JSON.parse(meta.words) : null,
    players: Object.values(toObj(p)).map(s => JSON.parse(s)).sort((a, b) => a.j - b.j),
  };
}
function saveCmds(code, room, players) {
  const k = K(code), cmds = [];
  if (room) cmds.push(['HSET', k.meta, 'host', room.host, 'state', room.state, 'startAt', String(room.startAt), 'endAt', String(room.endAt),
    'count', String(room.count || 0), 'words', room.words ? JSON.stringify(room.words) : ''], ['EXPIRE', k.meta, TTL]);
  if (players && players.length) cmds.push(['HSET', k.pl, ...players.flatMap(p => [p.id, JSON.stringify(p)])], ['EXPIRE', k.pl, TTL]);
  return cmds;
}

/* ---------------- game rules (same as server.js) ---------------- */
const reset = p => Object.assign(p, { pct: 0, wpm: 0, acc: 100, finished: false, place: 0, time: 0, dnf: false, errors: 0, score: 0 });
function endRace(room) {
  room.state = 'done';
  for (const p of room.players) { if (!p.finished) { p.finished = true; p.dnf = true; } p.ready = false; }
  // winner = best accuracy-weighted speed: score = wpm × (acc/100)²; ties → fewer errors → faster finish
  room.players.filter(p => !p.dnf).sort((a, b) => (b.score - a.score) || (a.errors - b.errors) || (a.time - b.time))
    .forEach((p, i) => { p.place = i + 1; });
}
// Lazy clock: move countdown → racing → done and drop players who stopped polling.
async function advance(S, room) {
  const now = Date.now(), k = K(room.code), cmds = [];
  const gone = room.players.filter(p => now - p.seen > GONE_MS);
  if (gone.length) {
    room.players = room.players.filter(p => !gone.includes(p));
    cmds.push(['HDEL', k.pl, ...gone.map(p => p.id)]);
    if (!room.players.length) { await S.pipe([['DEL', k.meta], ['DEL', k.pl]]); return null; }
    if (!room.players.some(p => p.id === room.host)) room.host = room.players[0].id;
  }
  let changed = gone.length > 0, ended = false;
  if (room.state === 'countdown' && now >= room.startAt) { room.state = 'racing'; changed = true; }
  if (room.state === 'racing' && (room.players.every(p => p.finished) || now > room.endAt)) { endRace(room); changed = ended = true; }
  if (changed) cmds.push(...saveCmds(room.code, room, ended ? room.players : null));
  if (cmds.length) await S.pipe(cmds);
  return room;
}
const pub = r => ({
  code: r.code, host: r.host, state: r.state, startAt: r.startAt, words: r.state === 'lobby' ? null : r.words,
  players: r.players.map(({ id, name, pic, google, color, ready, pct, wpm, acc, finished, place, time, dnf, errors, score }) =>
    ({ id, name, pic, google, color, ready, pct, wpm, acc, finished, place, time, dnf, errors, score })),
});
const num = (v, lo, hi) => Math.max(lo, Math.min(hi, +v || 0));

/* ---------------- HTTP handler ---------------- */
async function readBody(req) {
  if (req.body !== undefined) return typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
  return new Promise((ok, bad) => {
    let b = ''; req.on('data', d => { b += d; if (b.length > 32768) { bad(new Error('too big')); req.destroy(); } });
    req.on('end', () => { try { ok(JSON.parse(b || '{}')); } catch (e) { bad(e); } });
  });
}
function send(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}

async function handle(req, res) {
  if (req.method !== 'POST') return send(res, 405, { t: 'error', msg: 'POST only' });
  let m; try { m = await readBody(req); } catch { return send(res, 400, { t: 'error', msg: 'bad request' }); }
  const secret = String(m.secret || '');
  if (secret.length < 16) return send(res, 400, { t: 'error', msg: 'missing player key' });
  // public id is a hash of the private key, so seeing someone's id doesn't let you act as them
  const pid = 'p' + crypto.createHash('sha256').update(secret).digest('hex').slice(0, 12);
  const user = userFrom(req);
  const name = user ? user.name.slice(0, 18) : (clean(m.name, 18) || 'player');
  const S = store(), now = Date.now();
  const code = clean(m.code, 4).toUpperCase();
  const reply = async (c) => {
    let room = await load(S, c);
    if (room) room = await advance(S, room);
    if (!room || !room.players.some(p => p.id === pid)) return send(res, 200, { t: 'left', now: Date.now(), storage: S.kind });
    send(res, 200, { t: 'room', room: pub(room), you: pid, now: Date.now(), storage: S.kind });
  };
  const err = msg => send(res, 200, { t: 'error', msg, now });
  const newPlayer = (room) => {
    const used = new Set(room ? room.players.map(p => p.color) : []);
    return reset({ id: pid, j: now, seen: now, name, pic: user ? user.picture : '', google: !!user,
      color: COLORS.find(c => !used.has(c)) || COLORS[0], ready: false });
  };

  try {
    if (m.action === 'create') {
      let c, tries = 0;
      do { c = Array.from({ length: 4 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ'[crypto.randomInt(24)]).join(''); }
      while ((await S.pipe([['EXISTS', K(c).meta]]))[0] && ++tries < 10);
      const room = { code: c, host: pid, state: 'lobby', startAt: 0, endAt: 0, count: 0, words: null };
      await S.pipe(saveCmds(c, room, [newPlayer(null)]));
      return reply(c);
    }

    if (!/^[A-Z]{4}$/.test(code)) return err('no room with that code');
    let room = await load(S, code);
    if (room) room = await advance(S, room);
    if (!room) return m.action === 'join' ? err('no room with that code') : send(res, 200, { t: 'left', now });
    const me = room.players.find(p => p.id === pid);

    if (m.action === 'join') {
      if (me) { me.seen = now; me.name = name; await S.pipe(saveCmds(code, null, [me])); return reply(code); }
      if (room.players.length >= MAX_PLAYERS) return err('room is full');
      if (room.state === 'countdown' || room.state === 'racing') return err('race in progress — try again in a moment');
      await S.pipe(saveCmds(code, null, [newPlayer(room)]));
      return reply(code);
    }
    if (!me) return send(res, 200, { t: 'left', now });

    me.seen = now;
    switch (m.action) {
      case 'leave': {
        const rest = room.players.filter(p => p.id !== pid);
        if (!rest.length) await S.pipe([['DEL', K(code).meta], ['DEL', K(code).pl]]);
        else {
          if (room.host === pid) room.host = rest[0].id;
          room.players = rest;
          const all = room.state === 'racing' && rest.every(p => p.finished);
          if (all) endRace(room);
          await S.pipe([['HDEL', K(code).pl, pid], ...saveCmds(code, room, all ? rest : null)]);
        }
        return send(res, 200, { t: 'left', now });
      }
      case 'ready':
        me.ready = !me.ready; await S.pipe(saveCmds(code, null, [me])); break;
      case 'start': {
        if (room.host !== pid) return err('only the host can start');
        if (room.state === 'countdown' || room.state === 'racing') break;
        const words = Array.isArray(m.words) ? m.words.map(w => clean(w, 30)).filter(Boolean).slice(0, 200) : [];
        if (words.length < 3) return err('need some words to race');
        room.state = 'countdown'; room.words = words; room.count = 0;
        room.startAt = now + COUNTDOWN_MS;
        room.endAt = room.startAt + Math.min(300, Math.max(60, words.length * 3)) * 1000;
        room.players.forEach(reset);
        await S.pipe(saveCmds(code, room, room.players));
        break;
      }
      case 'progress':
        if (room.state === 'racing' && !me.finished) {
          me.pct = Math.max(me.pct, num(m.pct, 0, 1)); me.wpm = Math.round(num(m.wpm, 0, 400)); me.acc = num(m.acc, 0, 100);
        }
        await S.pipe(saveCmds(code, null, [me]));
        break;
      case 'finish':
        if (room.state === 'racing' && !me.finished) {
          const wpm = Math.round(num(m.wpm, 0, 400)), acc = num(m.acc, 0, 100);
          Object.assign(me, { finished: true, pct: 1, time: now - room.startAt, wpm, acc,
            errors: Math.round(num(m.errors, 0, 9999)), score: Math.round(wpm * (acc / 100) ** 2 * 10) / 10 });
        }
        await S.pipe(saveCmds(code, null, [me]));
        break;
      default: // 'state' poll: only write "seen" every few seconds to save storage calls
        if (now - (me.lastWrite || 0) > 5000) { me.lastWrite = now; await S.pipe(saveCmds(code, null, [me])); }
    }
    return reply(code);
  } catch (e) {
    return send(res, 500, { t: 'error', msg: 'room server error: ' + e.message });
  }
}

module.exports = { handle, storageKind: () => store().kind };
