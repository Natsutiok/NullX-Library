// Servidor de Chat Global para Yin UI — compatible con el cliente (API tipo Firebase RTDB + /api/heartbeat).
// Sin dependencias. Node 18+.  Variables: PORT, DATA_FILE
const http = require('node:http');
const fs = require('node:fs');
const PORT = process.env.PORT || 3000;
const DATA_FILE = process.env.DATA_FILE || './data.json';
const MAX_TEXT = 500, MAX_BODY = 16 * 1024, KEEP_MSGS = 500;
const ROOT_OK = new Set(['chat', 'typing', 'inbox', 'presence']);
const ID_RE = /^[A-Za-z0-9_\-]{1,64}$/;

let db = {};
try { db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch { db = {}; }
let dirty = false;
setInterval(() => {
  if (!dirty) return; dirty = false;
  try { fs.writeFileSync(DATA_FILE + '.tmp', JSON.stringify(db)); fs.renameSync(DATA_FILE + '.tmp', DATA_FILE); } catch (e) { console.error('save', e.message); }
}, 5000);

// ---- utilidades de árbol ----
const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
function getAt(p) { let n = db; for (const k of p) { if (!isObj(n) || !(k in n)) return undefined; n = n[k]; } return n; }
function setAt(p, v) {
  if (!p.length) { db = isObj(v) ? v : {}; return; }
  let n = db; const chain = [];
  for (let i = 0; i < p.length - 1; i++) { chain.push([n, p[i]]); if (!isObj(n[p[i]])) { if (v === null) return; n[p[i]] = {}; } n = n[p[i]]; }
  const last = p[p.length - 1];
  if (v === null) { delete n[last]; for (let i = chain.length - 1; i >= 0; i--) { const [par, k] = chain[i]; if (isObj(par[k]) && !Object.keys(par[k]).length) delete par[k]; else break; } }
  else n[last] = v;
  dirty = true;
}
function resolve(v, existing) {
  if (isObj(v)) {
    if ('.sv' in v) { const s = v['.sv']; if (s === 'timestamp') return Date.now(); if (isObj(s) && typeof s.increment === 'number') return (Number(existing) || 0) + s.increment; return null; }
    const o = {}; for (const k of Object.keys(v)) { const r = resolve(v[k], isObj(existing) ? existing[k] : undefined); if (r !== null && r !== undefined) o[k] = r; } return o;
  }
  return v;
}
let ctr = 0;
const pushId = () => Date.now().toString(36).padStart(9, '0') + (ctr = (ctr + 1) % 46656).toString(36).padStart(3, '0') + Math.random().toString(36).slice(2, 6).padEnd(4, '0');

// ---- límites ----
const buckets = new Map();
function allow(ip, kind, limit, perMs = 60000) {
  const k = ip + '|' + kind, now = Date.now(); let b = buckets.get(k);
  if (!b || now - b.t > perMs) b = { t: now, n: 0 }; b.n++; buckets.set(k, b); return b.n <= limit;
}
setInterval(() => { const now = Date.now(); for (const [k, b] of buckets) if (now - b.t > 120000) buckets.delete(k); }, 60000);
setInterval(() => { // limpiar presencia vieja y typing viejo
  const now = Date.now(), pr = db.presence || {};
  for (const u of Object.keys(pr)) if (!pr[u] || now - (pr[u].t || 0) > 5 * 60000) { delete pr[u]; dirty = true; }
  const ty = db.typing || {};
  for (const r of Object.keys(ty)) { for (const u of Object.keys(ty[r])) if (now - (ty[r][u].t || 0) > 15000) { delete ty[r][u]; dirty = true; } if (!Object.keys(ty[r]).length) delete ty[r]; }
}, 30000);

// ---- validación de rutas permitidas ----
function pathOk(method, p) {
  if (!p.length || !ROOT_OK.has(p[0]) || !p.every(s => ID_RE.test(s) || (p[p.length - 2] === 'reacts' && s.length <= 32))) return false;
  const [a, room, c, key, d, emoji] = p;
  if (a === 'presence') return p.length <= 2;
  if (a === 'typing') return p.length === 2 || p.length === 3;
  if (a === 'inbox') return p.length === 2 || p.length === 3;
  if (a === 'chat') {
    if (p.length === 2) return false;
    if (c === 'pin') return p.length === 3;
    if (c === 'messages') return p.length === 3 || p.length === 4 || (p.length === 6 && d === 'reacts');
  }
  return false;
}

function send(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
  res.end(body === undefined ? 'null' : JSON.stringify(body));
}

http.createServer((req, res) => {
  if (req.method === 'OPTIONS') return send(res, 204);
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const u = new URL(req.url, 'http://x');
  const path = u.pathname;

  if (path === '/' || path === '/health') return send(res, 200, { ok: true, service: 'yin-chat' });
  // compat con el "Railway" del cliente: solo presencia/contador
  if (path === '/api/chat/messages' && req.method === 'GET') return send(res, 200, { messages: [], onlineCount: 0 });
  if (path === '/api/heartbeat' && req.method === 'POST') { req.resume(); return send(res, 200, { ok: true }); }

  if (!path.endsWith('.json')) return send(res, 404, { error: 'not found' });
  if (!allow(ip, 'all', 1500)) return send(res, 429, { error: 'rate' });
  let p;
  try { p = path.slice(1, -5).split('/').filter(Boolean).map(decodeURIComponent); } catch { return send(res, 400, { error: 'bad path' }); }
  const m = req.method;
  if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(m) || !pathOk(m, p)) return send(res, 403, { error: 'forbidden' });
  const isMsgWrite = m !== 'GET' && p[0] === 'chat' && p[2] === 'messages';

  if (m === 'GET') {
    let v = getAt(p);
    const lim = parseInt(u.searchParams.get('limitToLast'), 10);
    if (isObj(v) && lim > 0 && (u.searchParams.get('orderBy') || '').replace(/"/g, '') === '$key') {
      const ks = Object.keys(v).sort().slice(-Math.min(lim, 100)); const o = {}; for (const k of ks) o[k] = v[k]; v = o;
    }
    return send(res, 200, v === undefined ? null : v);
  }
  if (isMsgWrite && m === 'POST' && !allow(ip, 'msg', 40)) return send(res, 429, { error: 'rate' });
  if (m !== 'DELETE' && !allow(ip, 'write', 400)) return send(res, 429, { error: 'rate' });

  let size = 0; const chunks = [];
  req.on('data', c => { size += c.length; if (size > MAX_BODY) { send(res, 413, { error: 'big' }); req.destroy(); } else chunks.push(c); });
  req.on('end', () => {
    if (res.writableEnded) return;
    let body = null;
    if (m !== 'DELETE') { try { body = JSON.parse(Buffer.concat(chunks).toString() || 'null'); } catch { return send(res, 400, { error: 'json' }); } }
    const clip = o => { if (isObj(o) && typeof o.text === 'string') o.text = o.text.slice(0, MAX_TEXT); return o; };
    if (m === 'DELETE') { setAt(p, null); return send(res, 200, null); }
    if (m === 'POST') {
      if (!isObj(body)) return send(res, 400, { error: 'obj' });
      const key = pushId(); setAt([...p, key], resolve(clip(body)));
      const msgs = getAt(p); if (p[2] === 'messages' && isObj(msgs)) { const ks = Object.keys(msgs).sort(); for (const k of ks.slice(0, Math.max(0, ks.length - KEEP_MSGS))) delete msgs[k]; }
      return send(res, 200, { name: key });
    }
    if (m === 'PUT') { const v = resolve(clip(body), getAt(p)); setAt(p, v === undefined ? null : v); return send(res, 200, v === undefined ? null : v); }
    if (m === 'PATCH') {
      if (!isObj(body)) return send(res, 400, { error: 'obj' });
      const cur = getAt(p); if (cur === undefined) return send(res, 404, { error: 'none' }); // no crear mensajes editando
      const r = resolve(clip(body), cur); for (const k of Object.keys(r)) { if (!ID_RE.test(k)) continue; setAt([...p, k], r[k]); }
      return send(res, 200, r);
    }
  });
}).listen(PORT, () => console.log('yin-chat en :' + PORT));
