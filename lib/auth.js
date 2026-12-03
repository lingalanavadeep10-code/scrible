// Shared auth for scrible: Google ID-token check + stateless signed cookies/tokens.
// Used by the Vercel functions in /api and by server.js (local all-in-one mode + race server).
const crypto = require('crypto');

const env = k => (process.env[k] || '').trim();
const fileId = (() => { try { return require('fs').readFileSync(require('path').join(__dirname, '..', 'google-client-id.txt'), 'utf8').trim(); } catch { return ''; } })();
const CLIENT_ID = () => env('GOOGLE_CLIENT_ID') || fileId;
// Must be the SAME value on Vercel and on the race server. Locally a random one is made per run.
let localSecret = null;
const SECRET = () => env('SESSION_SECRET') || (localSecret ||= crypto.randomBytes(32).toString('hex'));
const SESSION_S = 7 * 24 * 3600;

const b64 = s => Buffer.from(s).toString('base64url');
function sign(payload, ttlSec) {
  const body = b64(JSON.stringify({ ...payload, exp: Math.floor(Date.now() / 1000) + ttlSec }));
  const mac = crypto.createHmac('sha256', SECRET()).update(body).digest('base64url');
  return body + '.' + mac;
}
function verify(token, typ) {
  if (typeof token !== 'string' || !token.includes('.')) return null;
  const [body, mac] = token.split('.');
  const good = crypto.createHmac('sha256', SECRET()).update(body).digest('base64url');
  if (mac.length !== good.length || !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(good))) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString());
    if (p.typ !== typ || p.exp * 1000 < Date.now()) return null;
    return { id: p.id, name: p.name, email: p.email, picture: p.picture };
  } catch { return null; }
}

const clean = (s, n) => String(s || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, n);
function cookie(req, name) {
  const m = (req.headers.cookie || '').split(/;\s*/).find(c => c.startsWith(name + '='));
  return m ? decodeURIComponent(m.slice(name.length + 1)) : '';
}
const userFrom = req => verify(cookie(req, 'scrible_sid'), 'session');

// Google signs the ID token; its tokeninfo endpoint checks the signature for us (fine for a prototype).
async function verifyGoogle(idToken) {
  const r = await fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(idToken));
  if (!r.ok) throw new Error('invalid token');
  const c = await r.json();
  if (c.aud !== CLIENT_ID()) throw new Error('token is for a different app');
  if (!['accounts.google.com', 'https://accounts.google.com'].includes(c.iss)) throw new Error('bad issuer');
  if (+c.exp * 1000 < Date.now()) throw new Error('token expired');
  return { id: 'g' + c.sub, name: clean(c.name || c.given_name || (c.email || '').split('@')[0], 40) || 'player',
    email: c.email || '', picture: /^https:\/\//.test(c.picture || '') ? c.picture : '' };
}

function json(res, code, obj, headers = {}) {
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
  res.end(JSON.stringify(obj));
}
async function body(req) {
  if (req.body !== undefined) return typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
  return new Promise((ok, bad) => {
    let b = ''; req.on('data', d => { b += d; if (b.length > 16384) { bad(new Error('too big')); req.destroy(); } });
    req.on('end', () => { try { ok(JSON.parse(b || '{}')); } catch (e) { bad(e); } });
  });
}
const secure = req => (req.headers['x-forwarded-proto'] === 'https' || !!process.env.VERCEL) ? '; Secure' : '';

// One handler for every /api route, so Vercel and server.js behave the same.
async function api(req, res, route) {
  try {
    if (route === 'config') return json(res, 200, {
      googleClientId: CLIENT_ID() || null, raceServer: env('RACE_SERVER_URL') || null,
      // 'http' = rooms via /api/room polling (Vercel), 'ws' = WebSocket server.js
      rooms: env('ROOMS') || (process.env.VERCEL ? 'http' : 'ws'),
      roomStorage: (env('KV_REST_API_URL') || env('UPSTASH_REDIS_REST_URL')) ? 'redis' : 'memory' });
    if (route === 'me') return json(res, 200, { user: userFrom(req) });
    if (route === 'race-token') {
      const u = userFrom(req);
      return json(res, 200, { token: u ? sign({ ...u, typ: 'race' }, 300) : null });
    }
    if (route === 'login') {
      if (req.method !== 'POST') return json(res, 405, { error: 'POST only' });
      if (!CLIENT_ID()) return json(res, 503, { error: 'Google sign-in is not configured on this server' });
      try {
        const { credential } = await body(req);
        const user = await verifyGoogle(String(credential || ''));
        const sid = sign({ ...user, typ: 'session' }, SESSION_S);
        return json(res, 200, { user }, { 'set-cookie': `scrible_sid=${sid}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_S}${secure(req)}` });
      } catch (e) { return json(res, 401, { error: e.message || 'sign-in failed' }); }
    }
    if (route === 'logout') {
      return json(res, 200, { ok: true }, { 'set-cookie': `scrible_sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure(req)}` });
    }
    json(res, 404, { error: 'not found' });
  } catch { json(res, 500, { error: 'server error' }); }
}

module.exports = { api, verify, userFrom, clean, CLIENT_ID };
