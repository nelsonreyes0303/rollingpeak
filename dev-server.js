/* Local development server — never deployed, never used by the website.
 *
 * The site needs PHP to run api.php, and a plain file server gives you the app in "this browser only"
 * mode: no shared open play, no scheduled list, no roster import. This stands in for api.php using
 * nothing but Node, so everything works on your machine exactly as it does on the website.
 *
 *   node dev-server.js            then open http://localhost:8770
 *   node dev-server.js 3000       to use a different port
 *
 * It reads the real admin PIN hash straight out of api.php, so you log in with the same PIN as the live
 * site. It stores data in the same data/*.json files the host uses, and those are all git-ignored, so
 * nothing you do here can reach the website.
 *
 * To test two admin devices at once, open http://localhost:8770 in one tab and http://127.0.0.1:8770 in
 * another: different origins mean separate logins and separate browser storage, same server.
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const DATA = path.join(ROOT, 'data');
const PORT = Number(process.argv[2]) || 8770;

const F = {
  openplays: path.join(DATA, 'openplays.json'),
  upcoming: path.join(DATA, 'upcoming.json'),
  seed: path.join(DATA, 'upcoming.seed.json'),
  live: path.join(DATA, 'live.json'),
  checkin: path.join(DATA, '.checkin'),
  qrkey: path.join(DATA, '.qrkey'),
};
const cleanId = s => String(s || '').replace(/[^A-Za-z0-9_-]/g, '');            // same rule as api.php
const auditFile = id => path.join(DATA, 'audit', cleanId(id) + '.jsonl');       // one log per open play, like api.php

/* ---- the admin PIN ----
 * By default it is the one the website uses, read straight out of api.php so the two never drift.
 * Set DEV_PIN to use a throwaway PIN instead, handy if you would rather not type the club's real one:
 *   DEV_PIN=test1234 node dev-server.js            (macOS / Linux)
 *   set DEV_PIN=test1234 && node dev-server.js     (Windows cmd)
 *   $env:DEV_PIN="test1234"; node dev-server.js    (PowerShell)
 */
const crypto = require('crypto');
function adminKeyFixed() {
  const override = (process.env.DEV_PIN || '').trim();
  if (override) return crypto.createHash('sha256').update(override).digest('hex');
  try {
    const php = fs.readFileSync(path.join(ROOT, 'api.php'), 'utf8');
    const m = php.match(/ADMIN_KEY_FIXED\s*=\s*'([a-f0-9]*)'/i);
    return m ? m[1].toLowerCase() : '';
  } catch (_) { return ''; }
}
const ADMIN_KEY = adminKeyFixed();
const PIN_SOURCE = (process.env.DEV_PIN || '').trim() ? 'DEV_PIN=' + process.env.DEV_PIN.trim()
                 : ADMIN_KEY ? 'the same one the website uses'
                 : 'any 8+ characters (no PIN set in api.php)';

/* ---- tiny json helpers ---- */
const readJson = (file, fallback) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return fallback; }
};
const writeJson = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + '.tmp', JSON.stringify(value, null, file === F.upcoming ? 2 : 0));
  fs.renameSync(file + '.tmp', file);
};
/* Mirrors cleanEvents() in api.php: drop malformed entries, trim, and give every event an id — the seed
   file ships without one, and the app matches events by id. */
function cleanEvents(list) {
  const out = [];
  for (const e of Array.isArray(list) ? list : []) {
    if (!e || typeof e !== 'object') continue;
    const start = String(e.start || '');
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(start)) continue;
    let rsvp = String(e.rsvp || '').trim();
    if (rsvp && !/^https?:\/\//i.test(rsvp)) rsvp = '';
    out.push({
      id: String(e.id || '').replace(/[^A-Za-z0-9_-]/g, '') || ('up_' + crypto.randomBytes(4).toString('hex')),
      title: String(e.title || '').trim().slice(0, 120),
      start,
      venue: String(e.venue || '').trim().slice(0, 120),
      rsvp: rsvp.slice(0, 300),
    });
    if (out.length >= 60) break;
  }
  out.sort((a, b) => a.start.localeCompare(b.start));
  return out;
}
function readUpcoming() {
  if (!fs.existsSync(F.upcoming) && fs.existsSync(F.seed)) {
    writeJson(F.upcoming, cleanEvents(readJson(F.seed, [])));      // seed has no ids; give it some
  }
  return cleanEvents(readJson(F.upcoming, []));
}
function readLive() {
  const j = readJson(F.live, null);
  return j && typeof j === 'object' ? { version: j.version | 0, updatedAt: j.updatedAt | 0, state: j.state ?? null }
                                    : { version: 0, updatedAt: 0, state: null };
}

/* ---- self check-in, the same rules as api.php (see the notes there) ---- */
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const CI_LEVELS = ['beginner', 'novice', 'lowint', 'highint', 'advanced'];
const ciNo = (reason, error) => ({ ok: false, reason, error });
const ciLiveSession = () => { const st = readLive().state; return st && st.session && st.session.active && st.session.id ? st : null; };
const ciNewCode = not => { let c; do { c = String(crypto.randomInt(1000, 10000)); } while (c === not); return c; };
const ciSave = b => writeJson(F.checkin, b);
function ciKey(fresh) {
  let k = ''; if (!fresh) try { k = fs.readFileSync(F.qrkey, 'utf8').trim(); } catch (_) {}
  if (!/^[a-f0-9]{12}$/.test(k)) { k = crypto.randomBytes(6).toString('hex'); fs.writeFileSync(F.qrkey, k); }
  return k;
}
function ciLoad(sid) {
  let b = readJson(F.checkin, null);
  if (b && b.sid === sid) return b;
  b = { sid, code: ciNewCode(), big: 'none', items: [], phones: {}, bad: {}, lead: null };
  ciSave(b); return b;
}
function ciCheckCode(b, code, ip) {
  const k = sha(b.sid + '|' + ip).slice(0, 16), now = Math.floor(Date.now() / 1000);
  for (const x of Object.keys(b.bad)) if (now - b.bad[x][1] > 300) delete b.bad[x];
  const n = b.bad[k] ? b.bad[k][0] : 0;
  if (n >= 30) return ciNo('wait', 'Too many wrong codes. Wait a few minutes, or ask the organizer to check you in.');
  if (code && (code === b.code || code === ciKey())) return null;
  b.bad[k] = [n + 1, b.bad[k] ? b.bad[k][1] : now]; ciSave(b);
  return ciNo('code', 'That code does not work. Scan the QR code at the venue again, or ask the organizer for tonight\'s code.');
}
function ciPrune(st) {
  const b = readJson(F.checkin, null), done = st.ciDone;
  if (!done || !b || b.sid !== String(st.session && st.session.id) || !b.items.length) return;
  const keep = b.items.filter(i => { const d = done[i.id]; if (!d) return true; if (i.type === 'new' && d.pid) b.phones[d.pid] = i.tok; return false; });
  if (keep.length !== b.items.length) { b.items = keep; ciSave(b); }
}
function ciSend(body, ip) {
  if (!/^[a-f0-9]{32}$/.test(body.token || '')) return { ok: false, error: 'Bad token' };
  const tok = sha(body.token), type = body.type, pid = cleanId(body.player), level = body.level || '';
  if (!['in', 'new', 'bench', 'back', 'out', 'game', 'nogame'].includes(type)) return { ok: false, error: 'Bad request type' };
  if ((type === 'in' || type === 'new') && !CI_LEVELS.includes(level)) return { ok: false, error: 'Pick a category' };
  const name = type === 'new' ? String(body.name || '').replace(/[\s\p{C}<>]+/gu, ' ').trim() : '';
  if (type === 'new' && (!name || [...name].length > 40)) return { ok: false, error: 'Type your name (up to 40 characters)' };
  const others = type === 'game' ? [...new Set(String(body.with || '').split(',').map(cleanId).filter(Boolean))] : [];
  if (type === 'game' && (others.length !== 3 || others.includes(pid))) return { ok: false, error: 'Pick 3 other players' };
  const st = ciLiveSession(); if (!st) return ciNo('closed', 'No open play is running right now.');
  const b = ciLoad(String(st.session.id)), mine = !!pid && b.phones[pid] === tok;
  if (!mine) { const no = ciCheckCode(b, body.code || '', ip); if (no) return no; }
  if (type === 'new') {
    if (Object.values(st.players).some(p => String(p.name).trim().toLowerCase() === name.toLowerCase())) return ciNo('exists', 'That name is already on the list. Find it and tap it.');
  } else {
    if (!pid || !st.players[pid]) return ciNo('gone', 'That player is not on the list any more.');
    if (b.phones[pid] && !mine) return ciNo('taken', 'Another phone already checked in with this name. Ask the organizer to reset it.');
    if (!mine && type !== 'in') return ciNo('gone', 'This phone is no longer linked to that player.');
    if (others.some(w => !st.players[w])) return ciNo('with', 'One of those players is not on the list any more. Pick again.');
    b.phones[pid] = tok;
  }
  b.items = b.items.filter(i => !(i.tok === tok && i.type === (type === 'nogame' ? 'game' : type)));
  if (type === 'nogame') { ciSave(b); return { ok: true, id: '', sid: b.sid }; }
  if (b.items.length >= 200) return ciNo('full', 'Too many requests are waiting. Ask the organizer to check you in.');
  const id = 'r' + crypto.randomBytes(6).toString('hex');
  b.items.push({ id, type, pid: type === 'new' ? '' : pid, name, level, at: Date.now(), tok, ...(others.length ? { with: others } : {}) });
  ciSave(b);
  return { ok: true, id, sid: b.sid };
}
function ciAdmin(body, op) {
  if (op === 'key') ciKey(true);
  const st = ciLiveSession(); if (!st) return { ...ciNo('closed', 'No open play is running right now.'), key: ciKey() };
  const b = ciLoad(String(st.session.id)), was = JSON.stringify(b), dev = cleanId(body.dev).slice(0, 40);
  if (op === 'code') b.code = ciNewCode(b.code);
  if (op === 'big' && ['none', 'auto', 'on', 'off'].includes(body.value)) b.big = body.value;
  if (op === 'reset') delete b.phones[cleanId(body.value)];
  const now = Math.floor(Date.now() / 1000), l = b.lead, lead = !!dev && (!l || l.dev === dev || now - l.at > 8);
  if (lead && (!l || l.dev !== dev || now - l.at >= 3)) b.lead = { dev, at: now };
  if (JSON.stringify(b) !== was) ciSave(b);
  return { ok: true, sid: b.sid, code: b.code, key: ciKey(), big: b.big, items: b.items.map(({ tok, ...i }) => i), phones: Object.keys(b.phones), lead };
}

/* ---- multipart form parsing, enough for what the app sends ---- */
function parseForm(buf, contentType) {
  const out = {};
  const m = /boundary=(?:"([^"]+)"|([^;]+))/.exec(contentType || '');
  if (!m) return out;
  const parts = buf.toString('binary').split('--' + (m[1] || m[2]));
  for (const part of parts) {
    const hit = /name="([^"]+)"\r\n\r\n([\s\S]*)\r\n$/.exec(part);
    if (hit) out[hit[1]] = Buffer.from(hit[2], 'binary').toString('utf8');
  }
  return out;
}

/* ---- an event's own details, the same way api.php reads them ---- */
const RSVP_HOSTS = ['reclub.co'];
function rsvpHostAllowed(url) {
  let host = '';
  try { host = new URL(url).hostname.toLowerCase(); } catch (_) { return false; }
  return RSVP_HOSTS.some(ok => host === ok || host.endsWith('.' + ok));
}
const decodeEntities = s => String(s)
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
  .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&nbsp;/g, ' ')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const MONTHS = ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];
const DAYS = ['sun','mon','tue','wed','thu','fri','sat'];
function rsvpYearFor(mon, day, weekday) {
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const want = DAYS.indexOf(weekday.slice(0, 3).toLowerCase());
  let best = null;
  for (const off of [-1, 0, 1]) {
    const y = today.getFullYear() + off;
    const d = new Date(y, mon - 1, day);
    if (d.getMonth() !== mon - 1 || d.getDate() !== day) continue;
    if (want >= 0 && d.getDay() !== want) continue;
    if (d < new Date(today.getTime() - 14 * 864e5)) continue;
    if (!best || d < best) best = d;
  }
  return (best || today).getFullYear();
}
function parseRsvpEvent(html) {
  const out = { title: '', start: '', venue: '' };
  const t = /<title>([^<]*)<\/title>/i.exec(html);
  if (t) out.title = decodeEntities(t[1]).trim().replace(/^\s*Reclub\s+/i, '').trim();
  const rows = [...html.matchAll(/<p class="text-sm font-semibold"[^>]*>([^<]{1,120})<\/p>/gi)].map(m => decodeEntities(m[1]).trim());
  for (let i = 0; i < rows.length; i++) {
    const d = /^(\w{3,9}),\s*(\w{3,9})\s+(\d{1,2})\s*@\s*(\d{1,2}):(\d{2})\s*(AM|PM)$/i.exec(rows[i]);
    if (!d) continue;
    const mon = MONTHS.indexOf(d[2].slice(0, 3).toLowerCase()) + 1;
    if (!mon) continue;
    let hour = Number(d[4]) % 12; if (/pm/i.test(d[6])) hour += 12;
    const year = rsvpYearFor(mon, Number(d[3]), d[1]);
    const p2 = n => String(n).padStart(2, '0');
    out.start = year + '-' + p2(mon) + '-' + p2(Number(d[3])) + 'T' + p2(hour) + ':' + p2(Number(d[5]));
    if (rows[i + 1]) out.venue = rows[i + 1].slice(0, 120);
    break;
  }
  return out;
}
/* ---- the confirmed players on an RSVP page, the same way api.php reads them ---- */
function parseRsvpNames(html) {
  const lower = html.toLowerCase();
  const start = lower.indexOf('confirmed');
  if (start < 0) return { names: [], guests: 0 };
  const end = lower.indexOf('waitlisted', start);
  const block = end < 0 ? html.slice(start) : html.slice(start, end);
  const re = new RegExp('<p class="[^"]*truncate[^"]*"[^>]*>([^<]{1,60})<\\/p>', 'gi');
  let guests = 0;
  const names = [...block.matchAll(re)]
    .map(x => x[1].replace(/\s+/g, ' ').trim())
    .filter(n => n && !/^\+\d+$/.test(n) && n.length <= 40)
    // "Ken +1" is one player who brought a guest, not a player called "Ken +1"
    .map(n => { const t = /^(.*?)\s*\+(\d+)$/.exec(n); if (t && t[1].trim()) { guests += Number(t[2]); return t[1].trim(); } return n; });
  for (const g of block.matchAll(/>\+(\d+)</g)) guests += Number(g[1]);
  // Not every confirmed player has a name on the page, so report the heading's total too.
  const c = /Confirmed[^0-9]{0,40}(\d+)/i.exec(block);
  return { names, guests, total: c ? Number(c[1]) : 0 };
}

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
};

const send = (res, code, body, type) => {
  res.writeHead(code, { 'Content-Type': type || 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
};
const json = (res, code, obj) => send(res, code, JSON.stringify(obj));

async function handleApi(req, res, url, body) {
  const action = url.searchParams.get('action') || body.action || '';
  const key = (req.headers['x-admin-key'] || body.key || '').toLowerCase();
  const isAdmin = ADMIN_KEY ? key === ADMIN_KEY : key.length >= 8;
  const needAdmin = () => { json(res, 401, { ok: false, error: 'Admin PIN required' }); return false; };

  switch (action) {
    case 'status':
      return json(res, 200, { server: true, pin: true });
    case 'login':
      return json(res, 200, isAdmin ? { ok: true } : { ok: false, reason: 'wrong' });
    case 'claim':
      return json(res, 409, { ok: false, error: 'An admin PIN already exists' });

    case 'upcoming':
      return json(res, 200, { events: readUpcoming() });
    case 'saveUpcoming': {
      if (!isAdmin) return needAdmin();
      let events; try { events = JSON.parse(body.events); } catch (_) { return json(res, 400, { ok: false, error: 'Bad events payload' }); }
      if (!Array.isArray(events)) return json(res, 400, { ok: false, error: 'Bad events payload' });
      const cleaned = cleanEvents(events);
      writeJson(F.upcoming, cleaned);
      return json(res, 200, { ok: true, events: cleaned });
    }

    case 'live': {
      const live = readLive();
      const v = url.searchParams.get('v');
      if (v !== null && Number(v) === live.version) return json(res, 200, { version: live.version, same: true });
      return json(res, 200, live);
    }
    case 'saveLive': {
      if (!isAdmin) return needAdmin();
      let st; try { st = JSON.parse(body.state); } catch (_) { return json(res, 400, { ok: false, error: 'Bad live payload' }); }
      if (!st || !st.players || !st.queue || !st.courts) return json(res, 400, { ok: false, error: 'Bad live payload' });
      const cur = readLive();
      const base = Number(body.base);
      if (base !== cur.version) return json(res, 409, { ok: false, conflict: true, ...cur });
      const live = { version: cur.version + 1, updatedAt: Date.now(), state: st };
      writeJson(F.live, live);
      ciPrune(st);
      return json(res, 200, { ok: true, version: live.version, updatedAt: live.updatedAt });
    }

    case 'publish': {
      if (!isAdmin) return needAdmin();
      let s; try { s = JSON.parse(body.session); } catch (_) { return json(res, 400, { ok: false, error: 'Bad session payload' }); }
      const list = readJson(F.openplays, []);
      s.photos = [];
      const i = list.findIndex(x => String(x.id) === String(s.id));
      if (i >= 0) list[i] = s; else list.push(s);
      list.sort((a, b) => (b.endedAt || 0) - (a.endedAt || 0));
      writeJson(F.openplays, list);
      return json(res, 200, { ok: true, photos: [] });
    }
    case 'delete': {
      if (!isAdmin) return needAdmin();
      const all = readJson(F.openplays, []);
      if (all.some(x => String(x.id) === String(body.id) && x.locked)) return json(res, 409, { ok: false, error: 'This open play is locked — unlock it first' });
      writeJson(F.openplays, all.filter(x => String(x.id) !== String(body.id)));
      try { fs.unlinkSync(auditFile(body.id)); } catch (_) {}
      return json(res, 200, { ok: true });
    }
    case 'auditAdd': {
      if (!isAdmin) return needAdmin();
      const id = cleanId(body.id); if (!id || id === 'live') return json(res, 400, { ok: false, error: 'Bad session id' });
      let list; try { list = JSON.parse(body.entries || ''); } catch (_) { list = null; }
      if (!Array.isArray(list) || String(body.entries).length > 512 * 1024) return json(res, 400, { ok: false, error: 'Bad audit payload' });
      fs.mkdirSync(path.dirname(auditFile(id)), { recursive: true });
      fs.appendFileSync(auditFile(id), list.filter(e => e && typeof e === 'object').map(e => JSON.stringify(e) + '\n').join(''));
      return json(res, 200, { ok: true });
    }
    case 'auditGet': {
      if (!isAdmin) return needAdmin();
      const id = cleanId(body.id); if (!id) return json(res, 400, { ok: false, error: 'Bad session id' });
      let lines = []; try { lines = fs.readFileSync(auditFile(id), 'utf8').split('\n').filter(Boolean); } catch (_) {}
      const entries = lines.map(l => { try { return JSON.parse(l); } catch (_) { return null; } }).filter(Boolean).sort((a, b) => (a.t || 0) - (b.t || 0));
      return json(res, 200, { ok: true, entries });
    }
    case 'upload': case 'deletePhoto':
      // Photos are stored on the host; locally we just report an empty album so the page still works.
      return json(res, 200, { ok: true, photos: [] });

    case 'rsvpLookup': {
      if (!isAdmin) return needAdmin();
      const url = String(body.url || '').trim();
      if (!/^https:\/\//i.test(url)) return json(res, 400, { ok: false, error: 'Paste the full https link' });
      if (!rsvpHostAllowed(url)) return json(res, 400, { ok: false, error: 'Only ' + RSVP_HOSTS.join(', ') + ' links can be read' });
      try {
        const r = await fetch(url, { headers: { 'User-Agent': 'RollingPeak/1.0 (+roster import, local dev)' } });
        if (!r.ok) return json(res, 502, { ok: false, error: 'Could not reach that page' });
        const html = await r.text();
        return json(res, 200, { ok: true, ...parseRsvpEvent(html), ...parseRsvpNames(html) });
      } catch (e) { return json(res, 502, { ok: false, error: 'Could not reach that page' }); }
    }

    case 'rsvp': {
      if (!isAdmin) return needAdmin();
      const ev = readUpcoming().find(e => String(e.id) === String(body.id));
      if (!ev) return json(res, 404, { ok: false, error: 'That open play is not on the schedule' });
      if (!ev.rsvp) return json(res, 400, { ok: false, error: 'That open play has no RSVP link' });
      try {
        const r = await fetch(ev.rsvp, { headers: { 'User-Agent': 'RollingPeak/1.0 (+roster import, local dev)' } });
        if (!r.ok) return json(res, 502, { ok: false, error: 'Could not reach the RSVP page' });
        return json(res, 200, { ok: true, ...parseRsvpNames(await r.text()) });
      } catch (e) {
        return json(res, 502, { ok: false, error: 'Could not reach the RSVP page' });
      }
    }

    case 'ciCode': {
      const st = ciLiveSession(); if (!st) return json(res, 200, ciNo('closed', 'No open play is running right now.'));
      const b = ciLoad(String(st.session.id));
      return json(res, 200, ciCheckCode(b, body.code || '', req.socket.remoteAddress) || { ok: true, sid: b.sid });
    }
    case 'ciSend':
      return json(res, 200, ciSend(body, req.socket.remoteAddress));
    case 'ciLeave': {
      const st = ciLiveSession(); if (!st) return json(res, 200, { ok: true });
      const b = ciLoad(String(st.session.id)), tok = sha(body.token || ''), pid = cleanId(body.player);
      if (b.phones[pid] === tok) delete b.phones[pid];
      b.items = b.items.filter(i => i.tok !== tok); ciSave(b);
      return json(res, 200, { ok: true });
    }
    case 'ciInbox': case 'ciSet':
      if (!isAdmin) return needAdmin();
      return json(res, 200, ciAdmin(body, action === 'ciSet' ? body.op : ''));

    default:
      return json(res, 404, { ok: false, error: 'Unknown action' });
  }
}

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', async () => {
    try {
      if (url.pathname === '/api.php') {
        const body = parseForm(Buffer.concat(chunks), req.headers['content-type']);
        return await handleApi(req, res, url, body);
      }
      let p = decodeURIComponent(url.pathname);
      if (p === '/') p = '/index.html';
      const file = path.join(ROOT, p);
      if (!file.startsWith(ROOT) || path.basename(file).startsWith('.')) return send(res, 403, 'Forbidden', 'text/plain');
      fs.readFile(file, (err, data) => {
        if (err) return send(res, 404, 'Not found', 'text/plain');
        send(res, 200, data, TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream');
      });
    } catch (e) {
      json(res, 500, { ok: false, error: String(e && e.message || e) });
    }
  });
}).listen(PORT, () => {
  console.log('Rolling Peak — local dev server');
  console.log('  app:     http://localhost:' + PORT);
  console.log('  2nd device: http://127.0.0.1:' + PORT + '   (separate login, same server)');
  console.log('  admin PIN: ' + PIN_SOURCE);
  console.log('  data:    data/live.json, data/upcoming.json, data/openplays.json  (all git-ignored)');
  console.log('Press Ctrl+C to stop.');
});
