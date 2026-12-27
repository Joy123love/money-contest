// Kasegi relay: keeps the GitHub key secret, checks player passwords, and only ever writes data.json.
const OWNER = 'Joy123love', REPO = 'money-contest', FILE = 'data.json', BRANCH = 'main';
const DEFAULT_PW = 'Password 1';
const ORIGINS = ['https://joy123love.github.io', 'http://localhost:8080', 'http://127.0.0.1:8080'];
const PLAYERS = ['a', 'b', 'c'];
const WALLET_PLAYERS = ["b"]; // private wallet, stored only in KV, never in the public repo
const LOGS_PLAYERS = ["b", "c"]; // knowledge catch-up between Peter (b) and Kata (c), private in KV
const SESSION_DAYS = 30, MAX_FAILS = 10, LOCK_MIN = 15;
const API = `https://api.github.com/repos/${OWNER}/${REPO}/contents/${FILE}`;

const te = new TextEncoder();
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64u = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const encB64 = s => { let x = ''; te.encode(s).forEach(c => x += String.fromCharCode(c)); return btoa(x); };
const decB64 = s => new TextDecoder().decode(Uint8Array.from(atob(s.replace(/\n/g, '')), c => c.charCodeAt(0)));

function cors(req) {
  const o = req.headers.get('Origin');
  return {
    'Access-Control-Allow-Origin': ORIGINS.includes(o) ? o : ORIGINS[0],
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Vary': 'Origin',
  };
}
const json = (req, body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...cors(req) } });

/* ---------- passwords ---------- */
async function pbkdf2(pw, salt) {
  const k = await crypto.subtle.importKey('raw', te.encode(pw), 'PBKDF2', false, ['deriveBits']);
  return b64u(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 100000 }, k, 256));
}
async function getPw(env, p) { return JSON.parse(await env.KASEGI.get('pw:' + p) || 'null'); }
async function checkPw(env, p, pw) {
  const rec = await getPw(env, p);
  if (!rec) return { ok: pw === DEFAULT_PW, v: 0, mustChange: true };
  return { ok: (await pbkdf2(pw, fromB64u(rec.salt))) === rec.hash, v: rec.v, mustChange: false };
}
async function setPw(env, p, pw, prevV) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const rec = { salt: b64u(salt), hash: await pbkdf2(pw, salt), v: (prevV || 0) + 1 };
  await env.KASEGI.put('pw:' + p, JSON.stringify(rec));
  return rec.v;
}
async function locked(env, p) {
  const f = JSON.parse(await env.KASEGI.get('fail:' + p) || 'null');
  return f && f.n >= MAX_FAILS && Date.now() - f.t < LOCK_MIN * 60000;
}
async function fail(env, p) {
  const f = JSON.parse(await env.KASEGI.get('fail:' + p) || 'null');
  const n = f && Date.now() - f.t < LOCK_MIN * 60000 ? f.n + 1 : 1;
  await env.KASEGI.put('fail:' + p, JSON.stringify({ n, t: Date.now() }), { expirationTtl: LOCK_MIN * 60 + 60 });
}

/* ---------- sessions ---------- */
async function hmac(env, msg) {
  const k = await crypto.subtle.importKey('raw', te.encode(env.SESSION_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64u(await crypto.subtle.sign('HMAC', k, te.encode(msg)));
}
async function issue(env, p, v, mustChange) {
  const body = b64u(te.encode(JSON.stringify({ p, v, mc: mustChange, exp: Date.now() + SESSION_DAYS * 864e5 })));
  return body + '.' + await hmac(env, body);
}
async function verify(env, tok) {
  if (typeof tok !== 'string' || !tok.includes('.')) return null;
  const [body, sig] = tok.split('.');
  if (sig !== await hmac(env, body)) return null;
  const s = JSON.parse(new TextDecoder().decode(fromB64u(body)));
  if (s.exp < Date.now() || !PLAYERS.includes(s.p)) return null;
  const rec = await getPw(env, s.p);
  if ((rec ? rec.v : 0) !== s.v) return null; // password changed since
  return s;
}

/* ---------- github ---------- */
const gh = (env, extra = {}) => ({ Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + String(env.GITHUB_TOKEN || '').trim(), 'User-Agent': 'kasegi-relay', ...extra });
async function readData(env) {
  const r = await fetch(API + '?ref=' + BRANCH, { headers: gh(env) });
  if (!r.ok) throw new Error('github read ' + r.status + (String(env.GITHUB_TOKEN || '').trim().length < 20 ? ' (GITHUB_TOKEN secret looks empty or too short)' : ''));
  const j = await r.json();
  return { sha: j.sha, data: JSON.parse(decB64(j.content)) };
}

/* ---------- validation + merge: a player may only change their own column ---------- */
const str = (v, n) => String(v ?? '').slice(0, n);
const num = v => Math.max(0, Math.min(1e7, Math.round((+v || 0) * 100) / 100));
const CURS = ['£', '$', '€', '¥', 'R', '₦', '₹'];
// paid by client, used for project, net = paid - cost (may be negative). Old items only had amount.
function money3(x) {
  const paid = x.paid != null ? num(x.paid) : num(x.amount), cost = num(x.cost);
  return { paid, cost, amount: Math.round((paid - cost) * 100) / 100 };
}
function merge(cur, next, p) {
  const out = { names: { a: "Proud", b: "Peter", c: "Kata", ...(cur.names || {}) }, currency: cur.currency || "$", items: Array.isArray(cur.items) ? cur.items : [], meetings: Array.isArray(cur.meetings) ? cur.meetings : [] };
  if (next.names && next.names[p]) out.names[p] = str(next.names[p], 24).trim() || out.names[p];
  if (CURS.includes(next.currency)) out.currency = next.currency;
  const foreign = new Set(out.items.filter(x => x.owner !== p).map(x => x.id));
  const mine = (Array.isArray(next.items) ? next.items : []).filter(x => x && x.owner === p && !foreign.has(x.id)).slice(0, 3000)
    .map(x => ({ id: str(x.id, 40), owner: p, name: str(x.name, 60).trim() || "Untitled", ...money3(x), desc: str(x.desc, 500), week: str(x.week, 10), ts: +x.ts || Date.now() }));
  out.items = out.items.filter(x => x.owner !== p).concat(mine);
  // meetings: append-only; a player may confirm a meeting on (about) its first-Sunday date, one per pair (the non-Peter side: "a" for Proud, "c" for Kata)
  for (const m of Array.isArray(next.meetings) ? next.meetings : []) {
    const ds = str(m && m.date, 10), pair = m && m.pair === "c" ? "c" : "a";
    if (!/^\d{4}-\d{2}-\d{2}$/.test(ds) || out.meetings.some(x => x.date === ds && (x.pair || "a") === pair)) continue;
    const [y, mo, d] = ds.split("-").map(Number), dt = new Date(Date.UTC(y, mo - 1, d));
    if (dt.getUTCDay() !== 0 || d > 7 || Math.abs(Date.now() - dt.getTime()) > 2.5 * 864e5) continue;
    out.meetings.push({ date: ds, pair, by: p, ts: Date.now(), [pair]: num(m[pair]), b: num(m.b) });
  }
  return out;
}

function cleanLogs(l) {
  l = l || {};
  const arr = (v, n) => (Array.isArray(v) ? v : []).filter(x => x && typeof x === "object").slice(0, n);
  return {
    entries: arr(l.entries, 4000).map(x => ({ id: str(x.id, 40), owner: PLAYERS.includes(x.owner) ? x.owner : "b", title: str(x.title, 80).trim() || "Untitled", desc: str(x.desc, 300), date: str(x.date, 10), ts: +x.ts || Date.now() })),
    recordings: arr(l.recordings, 500).map(x => ({ id: str(x.id, 40), owner: "b", audio: typeof x.audio === "string" ? x.audio.slice(0, 4000000) : "", date: str(x.date, 10), ts: +x.ts || Date.now() })),
    photos: arr(l.photos, 500).map(x => ({ id: str(x.id, 40), owner: "b", image: typeof x.image === "string" ? x.image.slice(0, 4000000) : "", date: str(x.date, 10), ts: +x.ts || Date.now() })),
  };
}
// a player may add/edit/delete their own entries; Peter (b) may also do so for Kata (c). Recordings and photos belong to Peter only
function mergeLogs(cur, next, p) {
  const out = cleanLogs(cur);
  const nextEntries = Array.isArray(next.entries) ? next.entries : [];
  for (const owner of p === "b" ? ["b", "c"] : [p]) {
    const foreign = new Set(out.entries.filter(x => x.owner !== owner).map(x => x.id));
    const mine = cleanLogs({ entries: nextEntries.filter(x => x && x.owner === owner && !foreign.has(x.id)) }).entries;
    out.entries = out.entries.filter(x => x.owner !== owner).concat(mine);
  }
  if (p === "b") {
    out.recordings = cleanLogs({ recordings: next.recordings }).recordings;
    out.photos = cleanLogs({ photos: next.photos }).photos;
  }
  return out;
}

function cleanWallet(w) {
  w = w || {};
  const arr = (v, n) => (Array.isArray(v) ? v : []).filter(x => x && typeof x === "object").slice(0, n);
  return {
    budgets: arr(w.budgets, 60).map(x => ({ id: str(x.id, 40), name: str(x.name, 30).trim() || "Other", limit: num(x.limit) })),
    income: arr(w.income, 2000).map(x => ({ id: str(x.id, 40), month: str(x.month, 7), source: str(x.source, 40).trim() || "Income", amount: num(x.amount) })),
    spend: arr(w.spend, 30000).map(x => ({ id: str(x.id, 40), date: str(x.date, 10), amount: num(x.amount), cat: str(x.cat, 30), note: str(x.note, 120), ts: +x.ts || Date.now() })),
  };
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors(req) });
    try {
      if (req.method === 'GET' && url.pathname === '/data') {
        const { data } = await readData(env);
        return json(req, { data });
      }
      if (req.method !== 'POST') return json(req, { error: 'Not found' }, 404);
      const body = await req.json().catch(() => ({}));

      if (url.pathname === '/login') {
        const p = body.player;
        if (!PLAYERS.includes(p)) return json(req, { error: 'Unknown player' }, 400);
        if (await locked(env, p)) return json(req, { error: `Too many tries. Wait ${LOCK_MIN} minutes.` }, 429);
        const c = await checkPw(env, p, str(body.password, 200));
        if (!c.ok) { await fail(env, p); return json(req, { error: 'Wrong password' }, 401); }
        await env.KASEGI.delete('fail:' + p);
        return json(req, { token: await issue(env, p, c.v, c.mustChange), player: p, mustChange: c.mustChange });
      }

      if (url.pathname === '/password') {
        const s = await verify(env, body.token);
        if (!s) return json(req, { error: 'Session expired. Log in again.' }, 401);
        const c = await checkPw(env, s.p, str(body.current, 200));
        if (!c.ok) { await fail(env, s.p); return json(req, { error: 'Current password is wrong' }, 401); }
        const np = str(body.next, 200);
        if (np.length < 6) return json(req, { error: 'Use at least 6 characters' }, 400);
        if (np === DEFAULT_PW) return json(req, { error: 'Pick something other than the default' }, 400);
        const v = await setPw(env, s.p, np, c.v);
        return json(req, { token: await issue(env, s.p, v, false), player: s.p, mustChange: false });
      }

      if (url.pathname === "/wallet" || url.pathname === "/wallet/save") {
        const s = await verify(env, body.token);
        if (!s) return json(req, { error: "Session expired. Log in again." }, 401);
        if (s.mc) return json(req, { error: "Change your password first" }, 403);
        if (!WALLET_PLAYERS.includes(s.p)) return json(req, { error: "No wallet for this player" }, 403);
        if (url.pathname === "/wallet") return json(req, { wallet: cleanWallet(JSON.parse(await env.KASEGI.get("wallet:" + s.p) || "null")) });
        const w = cleanWallet(body.wallet), txt = JSON.stringify(w);
        if (txt.length > 2000000) return json(req, { error: "Wallet too large" }, 413);
        await env.KASEGI.put("wallet:" + s.p, txt);
        return json(req, { wallet: w });
      }

      if (url.pathname === "/logs" || url.pathname === "/logs/save") {
        const s = await verify(env, body.token);
        if (!s) return json(req, { error: "Session expired. Log in again." }, 401);
        if (s.mc) return json(req, { error: "Change your password first" }, 403);
        if (!LOGS_PLAYERS.includes(s.p)) return json(req, { error: "No logs access for this player" }, 403);
        if (url.pathname === "/logs") return json(req, { logs: cleanLogs(JSON.parse(await env.KASEGI.get("logs") || "null")) });
        if (JSON.stringify(body.logs || {}).length > 6000000) return json(req, { error: "Too large: keep recordings under about a minute and photos reasonably sized" }, 413);
        // shortcut: no optimistic-concurrency guard on this shared KV key (unlike /save's GitHub sha check) — fine for two people editing occasionally; add a version check if double-writes start colliding
        const cur = cleanLogs(JSON.parse(await env.KASEGI.get("logs") || "null"));
        const out = mergeLogs(cur, body.logs || {}, s.p);
        await env.KASEGI.put("logs", JSON.stringify(out));
        return json(req, { logs: out });
      }

      if (url.pathname === '/save') {
        const s = await verify(env, body.token);
        if (!s) return json(req, { error: 'Session expired. Log in again.' }, 401);
        if (s.mc) return json(req, { error: 'Change your password first' }, 403);
        if (JSON.stringify(body.data || {}).length > 800000) return json(req, { error: 'Too much data' }, 413);
        for (let i = 0; i < 4; i++) {
          const { sha, data: cur } = await readData(env);
          const out = merge(cur, body.data || {}, s.p);
          const r = await fetch(API, { method: 'PUT', headers: gh(env, { 'Content-Type': 'application/json' }),
            body: JSON.stringify({ message: str(body.message, 100) || `Update by ${out.names[s.p]}`, content: encB64(JSON.stringify(out, null, 2) + '\n'), sha, branch: BRANCH }) });
          if (r.status === 409 || r.status === 422) continue;
          if (!r.ok) return json(req, { error: 'GitHub refused the save (' + r.status + ')' }, 502);
          return json(req, { data: out });
        }
        return json(req, { error: 'Busy, try again' }, 409);
      }
      return json(req, { error: 'Not found' }, 404);
    } catch (e) {
      return json(req, { error: 'Relay error: ' + e.message }, 500);
    }
  },
};
