/**
 * Zadania – serwer (Cloudflare Worker)
 *
 * 1. Logowanie Google na stałe: wymienia jednorazowy kod na refresh token (tajny klucz klienta jest
 *    tylko tutaj), a potem wydaje aplikacji świeże tokeny bez okienek logowania.
 * 2. Powiadomienia push: przechowuje subskrypcje urządzeń i harmonogram przypomnień, a co minutę
 *    (Cron Trigger) wysyła powiadomienia o zadaniach, którym właśnie mija czas przypomnienia.
 *
 * Wymagane w Cloudflare:
 *  - baza D1 podpięta pod nazwą  DB
 *  - sekret                       GOOGLE_CLIENT_SECRET
 *  - Cron Trigger                 * * * * *
 */

const CONFIG = {
  clientId: '842853255553-pocp3184gghftlifk37u9gahcnjf92f6.apps.googleusercontent.com',
  allowedEmails: ['filmowybb@gmail.com'],
  allowedOrigins: ['https://filmowybb-create.github.io', 'http://localhost:8765'],
  contact: 'mailto:filmowybb@gmail.com',
  appUrl: 'https://filmowybb-create.github.io/ToDo/',
};

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, refresh TEXT NOT NULL, email TEXT, created INTEGER, used INTEGER)`,
  `CREATE TABLE IF NOT EXISTS subs (endpoint TEXT PRIMARY KEY, json TEXT NOT NULL, label TEXT, created INTEGER)`,
  `CREATE TABLE IF NOT EXISTS reminders (k TEXT PRIMARY KEY, at INTEGER NOT NULL, title TEXT, body TEXT, item TEXT, sent INTEGER DEFAULT 0, ver TEXT)`,
  `CREATE INDEX IF NOT EXISTS reminders_at ON reminders(sent, at)`,
  `CREATE TABLE IF NOT EXISTS queue (id INTEGER PRIMARY KEY AUTOINCREMENT, endpoint TEXT, title TEXT, body TEXT, item TEXT, tag TEXT, created INTEGER)`,
  `CREATE TABLE IF NOT EXISTS config (k TEXT PRIMARY KEY, v TEXT)`,
];

let schemaReady = false;
async function ensureSchema(env) {
  if (schemaReady) return;
  await env.DB.batch(SCHEMA.map(s => env.DB.prepare(s)));
  schemaReady = true;
}

/* ---------------- Narzędzia ---------------- */
const enc = new TextEncoder();
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64uJson = obj => b64u(enc.encode(JSON.stringify(obj)));
const randomId = (n = 24) => b64u(crypto.getRandomValues(new Uint8Array(n)));

function cors(req) {
  const o = req.headers.get('Origin') || '';
  return {
    'Access-Control-Allow-Origin': CONFIG.allowedOrigins.includes(o) ? o : CONFIG.allowedOrigins[0],
    'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}
const json = (req, data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...cors(req) } });
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

async function readJson(req) {
  try { return await req.json(); } catch (_) { throw new HttpError(400, 'Nieprawidłowe dane'); }
}

async function session(env, id) {
  if (!id || typeof id !== 'string') throw new HttpError(401, 'Brak sesji');
  const s = await env.DB.prepare('SELECT * FROM sessions WHERE id = ?').bind(id).first();
  if (!s) throw new HttpError(401, 'Sesja wygasła');
  return s;
}

/* ---------------- Google OAuth ---------------- */
async function googleToken(env, params) {
  const r = await fetch(env.GOOGLE_TOKEN_URL || 'https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: CONFIG.clientId, client_secret: env.GOOGLE_CLIENT_SECRET, ...params }),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new HttpError(r.status === 400 ? 401 : 502, data.error_description || data.error || 'Błąd Google'); e.google = data.error; throw e; }
  return data;
}
function emailFromIdToken(idToken) {
  try {
    const p = idToken.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(decodeURIComponent(escape(atob(p)))).email || '';
  } catch (_) { return ''; }
}

async function authCode(req, env) {
  const { code } = await readJson(req);
  if (!code) throw new HttpError(400, 'Brak kodu');
  if (!env.GOOGLE_CLIENT_SECRET) throw new HttpError(500, 'Serwer nie ma ustawionego sekretu GOOGLE_CLIENT_SECRET');
  const t = await googleToken(env, { code, grant_type: 'authorization_code', redirect_uri: 'postmessage' });
  const email = (emailFromIdToken(t.id_token || '') || '').toLowerCase();
  if (!CONFIG.allowedEmails.includes(email)) throw new HttpError(403, `Konto ${email || '(nieznane)'} nie ma dostępu do tego serwera`);
  if (!t.refresh_token) return json(req, { error: 'no_refresh', access_token: t.access_token }, 409);
  const id = randomId();
  await env.DB.prepare('INSERT INTO sessions (id, refresh, email, created, used) VALUES (?, ?, ?, ?, ?)').bind(id, t.refresh_token, email, Date.now(), Date.now()).run();
  return json(req, { session: id, access_token: t.access_token, expires_in: t.expires_in, email });
}

async function authRefresh(req, env) {
  const { session: sid } = await readJson(req);
  const s = await session(env, sid);
  try {
    const t = await googleToken(env, { refresh_token: s.refresh, grant_type: 'refresh_token' });
    await env.DB.prepare('UPDATE sessions SET used = ?' + (t.refresh_token ? ', refresh = ?' : '') + ' WHERE id = ?')
      .bind(...(t.refresh_token ? [Date.now(), t.refresh_token, sid] : [Date.now(), sid])).run();
    return json(req, { access_token: t.access_token, expires_in: t.expires_in, email: s.email });
  } catch (e) {
    if (e.google === 'invalid_grant') { await env.DB.prepare('DELETE FROM sessions WHERE id = ?').bind(sid).run(); throw new HttpError(401, 'Dostęp Google wygasł lub został cofnięty – zaloguj się ponownie'); }
    throw e;
  }
}

async function authLogout(req, env) {
  const { session: sid } = await readJson(req);
  if (sid) await env.DB.prepare('DELETE FROM sessions WHERE id = ?').bind(sid).run();
  return json(req, { ok: true });
}

/* ---------------- Web Push (VAPID, bez treści – treść pobiera service worker) ---------------- */
async function vapidKeys(env) {
  const row = await env.DB.prepare("SELECT v FROM config WHERE k = 'vapid'").first();
  if (row) {
    const { priv, pub } = JSON.parse(row.v);
    return { pub, key: await crypto.subtle.importKey('jwk', priv, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']) };
  }
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const priv = await crypto.subtle.exportKey('jwk', kp.privateKey);
  const pub = b64u(await crypto.subtle.exportKey('raw', kp.publicKey));
  await env.DB.prepare("INSERT OR IGNORE INTO config (k, v) VALUES ('vapid', ?)").bind(JSON.stringify({ priv, pub })).run();
  return vapidKeys(env); // przy wyścigu zwraca klucz zapisany jako pierwszy
}

async function vapidAuth(env, endpoint) {
  const { pub, key } = await vapidKeys(env);
  const aud = new URL(endpoint).origin;
  const unsigned = `${b64uJson({ typ: 'JWT', alg: 'ES256' })}.${b64uJson({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: CONFIG.contact })}`;
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(unsigned));
  return `vapid t=${unsigned}.${b64u(sig)}, k=${pub}`;
}

async function getCfg(env, k, def) { const r = await env.DB.prepare('SELECT v FROM config WHERE k = ?').bind(k).first(); try { return r ? JSON.parse(r.v) : def; } catch (_) { return def; } }
const setCfg = (env, k, v) => env.DB.prepare('INSERT INTO config (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').bind(k, JSON.stringify(v));
/** Dziennik ostatnich wysyłek – widoczny w /health, pomaga znaleźć przyczynę problemów. */
async function logPush(env, entry) {
  const log = await getCfg(env, 'pushlog', []);
  log.unshift({ t: Date.now(), ...entry });
  await setCfg(env, 'pushlog', log.slice(0, 15)).run();
}

/** Wysyła pusty push (sygnał). Zwraca false, jeśli subskrypcja jest już nieważna. */
async function sendPush(env, endpoint, why) {
  const r = await fetch(endpoint, {
    method: 'POST',
    headers: { Authorization: await vapidAuth(env, endpoint), TTL: '7200', Urgency: 'high', 'Content-Length': '0' },
  });
  const text = r.ok ? '' : (await r.text().catch(() => '')).slice(0, 160);
  await logPush(env, { why, status: r.status, host: new URL(endpoint).host, dev: endpoint.slice(-8), ...(text ? { err: text } : {}) }).catch(() => { });
  if (r.status === 404 || r.status === 410) return false;
  if (!r.ok) console.warn('Push', r.status, text);
  return true;
}

async function dropSub(env, endpoint) {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM subs WHERE endpoint = ?').bind(endpoint),
    env.DB.prepare('DELETE FROM queue WHERE endpoint = ?').bind(endpoint),
  ]);
}

/** Dodaje powiadomienia do kolejek urządzeń i wysyła sygnały push. */
async function deliver(env, messages, why = 'reminder') {
  const { results: subs } = await env.DB.prepare('SELECT endpoint FROM subs').all();
  if (!subs.length || !messages.length) return 0;
  const now = Date.now();
  const stmts = [];
  for (const s of subs) for (const m of messages)
    stmts.push(env.DB.prepare('INSERT INTO queue (endpoint, title, body, item, tag, created) VALUES (?, ?, ?, ?, ?, ?)').bind(s.endpoint, m.title, m.body || '', m.item || '', m.tag || '', now));
  await env.DB.batch(stmts);
  let sent = 0;
  for (const s of subs) {
    try { if (await sendPush(env, s.endpoint, why)) sent++; else await dropSub(env, s.endpoint); }
    catch (e) { console.warn('Push nie wysłany', e); }
  }
  return sent;
}

async function pushKey(req, env) {
  const { pub } = await vapidKeys(env);
  return json(req, { key: pub });
}
async function pushSubscribe(req, env) {
  const { session: sid, subscription, label } = await readJson(req);
  await session(env, sid);
  if (!subscription || !subscription.endpoint || !(env.ALLOW_HTTP_PUSH ? /^https?:\/\// : /^https:\/\//).test(subscription.endpoint)) throw new HttpError(400, 'Nieprawidłowa subskrypcja');
  await env.DB.prepare('INSERT INTO subs (endpoint, json, label, created) VALUES (?, ?, ?, ?) ON CONFLICT(endpoint) DO UPDATE SET json = excluded.json, label = excluded.label')
    .bind(subscription.endpoint, JSON.stringify(subscription), String(label || '').slice(0, 80), Date.now()).run();
  return json(req, { ok: true });
}
async function pushUnsubscribe(req, env) {
  const { endpoint } = await readJson(req);
  if (endpoint) await dropSub(env, endpoint);
  return json(req, { ok: true });
}
async function pushTest(req, env) {
  const { session: sid } = await readJson(req);
  await session(env, sid);
  const n = await deliver(env, [{ title: 'Zadania – test', body: 'Powiadomienia działają 🎉', tag: 'test-' + Date.now() }], 'test');
  return json(req, { devices: n });
}
/** Czy to urządzenie jest zapisane do powiadomień. */
async function pushStatus(req, env) {
  const { endpoint } = await readJson(req);
  const row = endpoint ? await env.DB.prepare('SELECT label, created FROM subs WHERE endpoint = ?').bind(endpoint).first() : null;
  return json(req, { registered: !!row });
}
/** Service worker pobiera tu treść powiadomień dla swojego urządzenia (adres subskrypcji jest tajny). */
async function pushPending(req, env) {
  const { endpoint } = await readJson(req);
  if (!endpoint) throw new HttpError(400, 'Brak adresu');
  const { results } = await env.DB.prepare('SELECT id, title, body, item, tag FROM queue WHERE endpoint = ? ORDER BY id').bind(endpoint).all();
  if (results.length) await env.DB.prepare(`DELETE FROM queue WHERE endpoint = ? AND id <= ?`).bind(endpoint, results[results.length - 1].id).run();
  return json(req, { messages: results });
}

/* ---------------- Harmonogram przypomnień ---------------- */
async function putReminders(req, env) {
  const { session: sid, reminders } = await readJson(req);
  await session(env, sid);
  if (!Array.isArray(reminders) || reminders.length > 2000) throw new HttpError(400, 'Nieprawidłowa lista');
  const ver = randomId(8), now = Date.now();
  const stmts = [];
  for (const r of reminders) {
    if (!r || typeof r.k !== 'string' || !Number.isFinite(r.at)) continue;
    if (r.at < now - 3600e3 || r.at > now + 400 * 86400e3) continue;
    stmts.push(env.DB.prepare(`INSERT INTO reminders (k, at, title, body, item, sent, ver) VALUES (?, ?, ?, ?, ?, 0, ?)
      ON CONFLICT(k) DO UPDATE SET at = excluded.at, title = excluded.title, body = excluded.body, item = excluded.item, ver = excluded.ver`)
      .bind(r.k.slice(0, 100), Math.round(r.at), String(r.title || '').slice(0, 200), String(r.body || '').slice(0, 300), String(r.item || '').slice(0, 60), ver));
  }
  // przypomnienia, których nie ma już w aplikacji (usunięte, ukończone, zmienione), znikają
  stmts.push(env.DB.prepare('DELETE FROM reminders WHERE ver IS NOT ? AND sent = 0').bind(ver));
  for (let i = 0; i < stmts.length; i += 90) await env.DB.batch(stmts.slice(i, i + 90));
  return json(req, { ok: true, count: stmts.length - 1 });
}

/** Wywoływane co minutę: wysyła przypomnienia, których czas właśnie minął. */
async function tick(env) {
  await ensureSchema(env);
  const now = Date.now();
  const { results } = await env.DB.prepare('SELECT * FROM reminders WHERE sent = 0 AND at <= ? AND at > ? ORDER BY at').bind(now, now - 30 * 60e3).all();
  const subs = await env.DB.prepare('SELECT COUNT(*) AS n FROM subs').first();
  let sent = 0;
  // bez zapisanych urządzeń nie oznaczamy przypomnień jako wysłanych – poczekają (do 30 min), aż telefon się zapisze
  if (results.length && subs.n) {
    await env.DB.batch(results.map(r => env.DB.prepare('UPDATE reminders SET sent = 1 WHERE k = ?').bind(r.k)));
    sent = await deliver(env, results.map(r => ({ title: r.title, body: r.body, item: r.item, tag: r.k })));
  }
  await setCfg(env, 'tick', { t: now, due: results.length, devices: subs.n, sent }).run();
  // sprzątanie raz na godzinę
  if (new Date(now).getUTCMinutes() === 0) {
    await env.DB.batch([
      env.DB.prepare('DELETE FROM reminders WHERE at < ?').bind(now - 3 * 86400e3),
      env.DB.prepare('DELETE FROM queue WHERE created < ?').bind(now - 2 * 86400e3),
      env.DB.prepare('DELETE FROM sessions WHERE used < ?').bind(now - 200 * 86400e3),
    ]);
  }
  return results.length;
}

/* ---------------- Router ---------------- */
const ROUTES = {
  'POST /auth/code': authCode,
  'POST /auth/refresh': authRefresh,
  'POST /auth/logout': authLogout,
  'GET /push/key': pushKey,
  'POST /push/subscribe': pushSubscribe,
  'POST /push/unsubscribe': pushUnsubscribe,
  'POST /push/test': pushTest,
  'POST /push/pending': pushPending,
  'POST /push/status': pushStatus,
  'PUT /reminders': putReminders,
};

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(req) });
    const url = new URL(req.url);
    if (url.pathname === '/' || url.pathname === '/health') {
      try { await ensureSchema(env); } catch (e) { return json(req, { ok: false, error: 'Baza D1 nie jest podpięta jako DB: ' + e.message }, 500); }
      const subs = await env.DB.prepare('SELECT COUNT(*) AS n FROM subs').first();
      const rem = await env.DB.prepare('SELECT COUNT(*) AS n, MIN(at) AS next FROM reminders WHERE sent = 0 AND at > ?').bind(Date.now() - 30 * 60e3).first();
      const sentRecent = await env.DB.prepare('SELECT COUNT(*) AS n FROM reminders WHERE sent = 1').first();
      const tick = await getCfg(env, 'tick', null);
      const iso = t => t ? new Date(t).toISOString() : null;
      return json(req, {
        ok: true, app: 'Zadania', version: 2, secret: !!env.GOOGLE_CLIENT_SECRET, devices: subs.n,
        pendingReminders: rem.n, nextReminder: iso(rem.next), sentReminders: sentRecent.n,
        lastCron: tick ? iso(tick.t) : null, cronOk: !!(tick && Date.now() - tick.t < 3 * 60e3),
        pushLog: (await getCfg(env, 'pushlog', [])).map(e => ({ ...e, t: iso(e.t) })),
      });
    }
    const handler = ROUTES[`${req.method} ${url.pathname}`];
    if (!handler) return json(req, { error: 'Nie ma takiej ścieżki' }, 404);
    try {
      await ensureSchema(env);
      return await handler(req, env);
    } catch (e) {
      if (!(e instanceof HttpError)) console.error(e);
      return json(req, { error: e.message || 'Błąd serwera' }, e.status || 500);
    }
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(tick(env));
  },
};
