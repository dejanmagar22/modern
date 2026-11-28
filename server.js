/**
 * Modern Optical — customer & prescription server.
 * Zero npm dependencies: uses Node's built-in `node:sqlite` (Node 22.5+).
 * Run:  node server.js     (then open http://localhost:8080)
 * Data is stored in ./data/optical.db  (back this file up regularly).
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

/* ---------- Environment & Configuration ---------- */
try {
  if (typeof process.loadEnvFile === 'function') {
    process.loadEnvFile();
  }
} catch (_) {}

// Secrets come from the environment only (or a local, git-ignored .env file) — never from tracked files.
const SUPABASE_URL = (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
const SUPABASE_KEY = (process.env.SUPABASE_KEY || '').trim();
const USE_SUPABASE = Boolean(SUPABASE_URL && SUPABASE_KEY);

if (USE_SUPABASE) {
  console.log(`[Database] Connected to Supabase Cloud: ${SUPABASE_URL}`);
  if (SUPABASE_KEY.startsWith('sb_publishable_')) {
    console.warn('[Security] SUPABASE_KEY is a *publishable* key. The server must use a *secret* key (sb_secret_...) '
      + 'so Row Level Security can block direct public access to patient data. See DEPLOYMENT.md.');
  }
} else {
  console.log('[Database] Using Local SQLite.');
}

async function sbFetch(endpoint, options = {}) {
  const url = `${SUPABASE_URL}/rest/v1${endpoint}`;
  const headers = {
    'apikey': SUPABASE_KEY,
    'Authorization': `Bearer ${SUPABASE_KEY}`,
    'Content-Type': 'application/json',
    ...(options.headers || {})
  };
  let res;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(10000), ...options, headers });
  } catch (err) {
    console.error('[Supabase Network/Timeout Error]', err);
    throw new HttpError(502, 'Database service connection error.');
  }
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    console.error('[Supabase Error]', res.status, err);
    if (res.status === 404) throw new HttpError(404, 'Record not found.');
    throw new HttpError(502, 'Database service error.');
  }
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

const IS_PROD = process.env.NODE_ENV === 'production';
const TRUST_PROXY = process.env.TRUST_PROXY === '1' || process.env.TRUST_PROXY === 'true';
const PORT = Number(process.env.PORT) || 8080;
// In production or containers, bind to 0.0.0.0 so reverse proxies and cloud hosts can route traffic.
const HOST = process.env.HOST || (IS_PROD ? '0.0.0.0' : '127.0.0.1');
const ROOT = __dirname;
const DB_DIR = path.join(ROOT, 'data');
fs.mkdirSync(DB_DIR, { recursive: true });

/* ---------- Rate Limiting for Login ---------- */
const loginAttempts = new Map();
function getClientIp(req) {
  if (TRUST_PROXY) {
    const forwarded = req.headers['x-forwarded-for'];
    if (forwarded) {
      const parts = forwarded.split(',').map((s) => s.trim()).filter(Boolean);
      if (parts.length) return parts[parts.length - 1];
    }
  }
  return req.socket?.remoteAddress || 'unknown';
}

function checkLoginRateLimit(key, max = 10, windowMs = 5 * 60 * 1000) {
  const now = Date.now();
  const entry = loginAttempts.get(key) || { count: 0, resetAt: now + windowMs };
  if (now > entry.resetAt) {
    entry.count = 0;
    entry.resetAt = now + windowMs;
  }
  if (entry.count >= max) {
    const retryAfter = Math.ceil((entry.resetAt - now) / 1000);
    throw new HttpError(429, `Too many failed login attempts. Please retry in ${retryAfter}s.`);
  }
  loginAttempts.set(key, entry);
}

function recordFailedLogin(key, windowMs = 5 * 60 * 1000) {
  const entry = loginAttempts.get(key) || { count: 0, resetAt: Date.now() + windowMs };
  entry.count += 1;
  loginAttempts.set(key, entry);
}

function resetLoginAttempts(key) {
  loginAttempts.delete(key);
}

// Clean up expired rate-limit tracking entries periodically
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of loginAttempts) {
    if (now > v.resetAt) loginAttempts.delete(k);
  }
}, 60 * 1000).unref();

/* ---------- Idempotency & Rapid-Burst Deduplication ---------- */
// Prevents duplicate customer/prescription records from double-clicks, Enter-key repeats,
// or flaky network retries while still allowing family members to share a mobile number.
const IDEM_TTL_MS = 5 * 60 * 1000;      // 5 min cache for explicit X-Idempotency-Key
const BURST_TTL_MS = 15 * 1000;         // 15 sec fallback dedup for identical payloads without key
const IDEM_MAX_ENTRIES = 500;
const idempotencyCache = new Map();     // cacheKey -> { promise?, status?, body?, expiresAt }

function readIdempotencyKey(req) {
  const raw = req?.headers?.['x-idempotency-key'];
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (trimmed.length < 8 || trimmed.length > 128 || !/^[\x21-\x7E]+$/.test(trimmed)) return '';
  return trimmed;
}

function pruneIdempotencyCache(now = Date.now()) {
  for (const [k, v] of idempotencyCache) {
    if (!v.promise && v.expiresAt <= now) idempotencyCache.delete(k);
  }
  while (idempotencyCache.size > IDEM_MAX_ENTRIES) {
    const oldestKey = idempotencyCache.keys().next().value;
    if (!oldestKey) break;
    idempotencyCache.delete(oldestKey);
  }
}

setInterval(() => pruneIdempotencyCache(), 60 * 1000).unref();

async function runIdempotent(req, userId, scope, payloadObj, fn) {
  const now = Date.now();
  const explicitKey = readIdempotencyKey(req);
  const fpHash = crypto.createHash('sha256').update(JSON.stringify(payloadObj)).digest('hex').slice(0, 24);
  const keys = [];
  if (explicitKey) keys.push({ key: `k:${userId}:${scope}:${explicitKey}`, ttl: IDEM_TTL_MS });
  keys.push({ key: `b:${userId}:${scope}:${fpHash}`, ttl: BURST_TTL_MS });

  // Check for an in-flight promise or unexpired cached result on any matching key
  for (const { key } of keys) {
    const existing = idempotencyCache.get(key);
    if (!existing) continue;
    if (existing.promise) {
      const result = await existing.promise;
      return { ...result, replayed: true };
    }
    if (existing.expiresAt > now) {
      return { status: existing.status, body: existing.body, replayed: true };
    }
    idempotencyCache.delete(key);
  }

  pruneIdempotencyCache(now);
  const promise = Promise.resolve().then(fn);
  for (const { key, ttl } of keys) {
    idempotencyCache.set(key, { promise, expiresAt: now + ttl });
  }

  try {
    const result = await promise;
    const doneAt = Date.now();
    for (const { key, ttl } of keys) {
      idempotencyCache.set(key, { status: result.status, body: result.body, expiresAt: doneAt + ttl });
    }
    return { ...result, replayed: false };
  } catch (err) {
    // Never cache errors so the user can fix validation issues or retry transient failures
    for (const { key } of keys) {
      const cur = idempotencyCache.get(key);
      if (cur && cur.promise === promise) idempotencyCache.delete(key);
    }
    throw err;
  }
}

const db = new DatabaseSync(path.join(DB_DIR, 'optical.db'));
db.exec(`
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS customers (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    name       TEXT NOT NULL,
    age        INTEGER,
    gender     TEXT,
    mobile     TEXT NOT NULL,
    email      TEXT,
    address    TEXT,
    created_at TEXT NOT NULL DEFAULT (date('now'))
  );
  CREATE TABLE IF NOT EXISTS prescriptions (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
    visit_date  TEXT NOT NULL,
    doctor      TEXT,
    od_sph REAL, od_cyl REAL, od_axis INTEGER, od_add REAL, od_va TEXT,
    os_sph REAL, os_cyl REAL, os_axis INTEGER, os_add REAL, os_va TEXT,
    pd          REAL,
    notes       TEXT,
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_rx_customer ON prescriptions(customer_id);
  CREATE INDEX IF NOT EXISTS idx_customers_mobile ON customers(mobile);

  CREATE TABLE IF NOT EXISTS users (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    username      TEXT UNIQUE NOT NULL COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    role          TEXT NOT NULL DEFAULT 'staff',
    name          TEXT NOT NULL,
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );
  -- Sessions store only a SHA-256 hash of the cookie token, so a leaked DB file can't be replayed.
  CREATE TABLE IF NOT EXISTS auth_sessions (
    token_hash    TEXT PRIMARY KEY,
    user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at    INTEGER NOT NULL,
    expires_at    INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_auth_sessions_user ON auth_sessions(user_id);

  CREATE TABLE IF NOT EXISTS showcase_frames (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    category      TEXT NOT NULL,
    tag           TEXT NOT NULL,
    name          TEXT NOT NULL,
    details       TEXT,
    image_url     TEXT NOT NULL,
    display_order INTEGER NOT NULL DEFAULT 0,
    updated_at    TEXT NOT NULL
  );
  -- Legacy table that held plaintext session tokens.
  DROP TABLE IF EXISTS sessions;
`);

// Safe migration for existing SQLite databases
try {
  db.exec('ALTER TABLE customers ADD COLUMN gender TEXT;');
} catch (_) {
  // column already exists
}
try {
  db.exec('ALTER TABLE prescriptions ADD COLUMN od_va TEXT;');
} catch (_) {}
try {
  db.exec('ALTER TABLE prescriptions ADD COLUMN os_va TEXT;');
} catch (_) {}
try {
  const cols = db.prepare('PRAGMA table_info(showcase_frames)').all().map(c => c.name);
  if (cols.includes('slot') && !cols.includes('id')) {
    db.exec(`
      CREATE TABLE showcase_frames_v2 (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        category      TEXT NOT NULL,
        tag           TEXT NOT NULL,
        name          TEXT NOT NULL,
        details       TEXT,
        image_url     TEXT NOT NULL,
        display_order INTEGER NOT NULL DEFAULT 0,
        updated_at    TEXT NOT NULL
      );
      INSERT INTO showcase_frames_v2 (id, category, tag, name, details, image_url, display_order, updated_at)
        SELECT slot, category, tag, name, details, image_url, slot, updated_at FROM showcase_frames;
      DROP TABLE showcase_frames;
      ALTER TABLE showcase_frames_v2 RENAME TO showcase_frames;
    `);
  }
} catch (_) {}

/* ---------- authentication helpers ---------- */
function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}
function verifyPassword(password, combined) {
  if (!combined || !combined.includes(':')) return false;
  const [salt, hash] = combined.split(':');
  const expected = Buffer.from(hash, 'hex');
  const candidate = crypto.scryptSync(password, salt, 64);
  return expected.length === candidate.length && crypto.timingSafeEqual(expected, candidate);
}

function parseCookies(req) {
  const list = {};
  const rc = req.headers.cookie;
  if (rc) {
    for (const cookie of rc.split(';')) {
      const idx = cookie.indexOf('=');
      if (idx > -1) {
        list[cookie.slice(0, idx).trim()] = decodeURIComponent(cookie.slice(idx + 1).trim());
      }
    }
  }
  return list;
}

function getRequestToken(req) {
  const cookies = parseCookies(req);
  let token = cookies['mo_session'];
  if (!token && req.headers.authorization && req.headers.authorization.startsWith('Bearer ')) {
    token = req.headers.authorization.slice(7).trim();
  }
  return token || null;
}

/* ---------- helpers ---------- */
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const str = (v, max = 300) => (v == null ? '' : String(v).trim().slice(0, max));
const numOrNull = (v) => (v === '' || v == null ? null : Number(v));

function parseId(v, label = 'ID') {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, `Invalid ${label}.`);
  return n;
}

function customerCode(row) {
  if (!row) return '';
  const id = typeof row === 'object' ? (row.id ?? row.cid) : row;
  const createdAt = typeof row === 'object' ? (row.created_at || row.cust_created_at) : null;
  const year = createdAt ? String(createdAt).slice(0, 4) : new Date().getFullYear();
  return `MO-${year}-${String(id || 0).padStart(4, '0')}`;
}
function withCode(row) { return row ? { ...row, code: customerCode(row) } : row; }

function cleanCustomer(b) {
  const name = str(b.name, 120), mobile = str(b.mobile, 30);
  if (!name) throw new HttpError(400, 'Name is required.');
  if (!/^[+\d][\d\s()\-]{5,}$/.test(mobile)) throw new HttpError(400, 'A valid mobile number is required.');
  const age = numOrNull(b.age);
  if (age !== null && (!Number.isInteger(age) || age < 0 || age > 120)) throw new HttpError(400, 'Age must be 0–120.');
  let gender = str(b.gender, 10).toUpperCase();
  if (gender !== 'M' && gender !== 'F') gender = null;
  return { name, age, gender, mobile, email: str(b.email, 120), address: str(b.address, 400) };
}

function cleanPower(v, label, min, max, step) {
  const n = numOrNull(v);
  if (n === null) return null;
  if (!Number.isFinite(n) || n < min || n > max) throw new HttpError(400, `${label} must be between ${min} and ${max}.`);
  if (Math.abs(n / step - Math.round(n / step)) > 1e-9) throw new HttpError(400, `${label} must be in ${step} steps.`);
  return n;
}
function cleanAxis(v, cyl, label) {
  const n = numOrNull(v);
  if (n === null) {
    if (cyl) throw new HttpError(400, `${label} axis is required when cylinder is set.`);
    return null;
  }
  if (!Number.isInteger(n) || n < 1 || n > 180) throw new HttpError(400, `${label} axis must be a whole number 1–180.`);
  return n;
}
function cleanRx(b) {
  const date = str(b.visit_date, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new HttpError(400, 'Visit date is required.');
  const out = { visit_date: date, doctor: str(b.doctor, 120), notes: str(b.notes, 1000) };
  for (const eye of ['od', 'os']) {
    const L = eye.toUpperCase();
    out[`${eye}_sph`] = cleanPower(b[`${eye}_sph`], `${L} SPH`, -20, 20, 0.25);
    out[`${eye}_cyl`] = cleanPower(b[`${eye}_cyl`], `${L} CYL`, -10, 10, 0.25);
    out[`${eye}_axis`] = cleanAxis(b[`${eye}_axis`], out[`${eye}_cyl`], L);
    out[`${eye}_add`] = cleanPower(b[`${eye}_add`], `${L} ADD`, 0, 4, 0.25);
    out[`${eye}_va`] = str(b[`${eye}_va`], 20) || null;
  }
  out.pd = cleanPower(b.pd, 'PD', 40, 90, 0.5);
  return out;
}

/* ---------- staff accounts & sessions store ---------- */
// Accounts and sessions live next to the patient data: in Supabase when it is configured (so they
// survive restarts on hosts without a persistent disk, e.g. Render's free plan), otherwise in SQLite.
const SESSION_TTL_MS = 7 * 86400 * 1000;
const SESSION_CACHE_MS = 30 * 1000;
const USER_COLS = ['username', 'password_hash', 'role', 'name'];
const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');
const normUsername = (u) => str(u, 50).toLowerCase();
const pickUserCols = (fields) => Object.fromEntries(Object.entries(fields).filter(([k]) => USER_COLS.includes(k)));
const publicUser = (u) => ({ id: Number(u.id), username: u.username, role: u.role, name: u.name });

const sqliteAuth = {
  async countUsers() { return db.prepare('SELECT COUNT(*) AS c FROM users').get().c; },
  async countOwners() { return db.prepare("SELECT COUNT(*) AS c FROM users WHERE role = 'owner'").get().c; },
  async listUsers() { return db.prepare('SELECT id, username, role, name, created_at FROM users ORDER BY id ASC').all(); },
  async findUserByUsername(username) { return db.prepare('SELECT * FROM users WHERE username = ?').get(username) || null; },
  async findUserById(id) { return db.prepare('SELECT * FROM users WHERE id = ?').get(id) || null; },
  async createUser(u) {
    const r = db.prepare('INSERT INTO users (username, password_hash, role, name) VALUES (?, ?, ?, ?)')
      .run(u.username, u.password_hash, u.role, u.name);
    return publicUser({ id: r.lastInsertRowid, ...u });
  },
  async updateUser(id, fields) {
    const f = pickUserCols(fields);
    const keys = Object.keys(f);
    if (keys.length) db.prepare(`UPDATE users SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => f[k]), id);
  },
  async deleteUser(id) { db.prepare('DELETE FROM users WHERE id = ?').run(id); },
  async createSession(tokenHash, userId, createdAt, expiresAt) {
    db.prepare('INSERT INTO auth_sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)').run(tokenHash, userId, createdAt, expiresAt);
  },
  async findSessionUser(tokenHash, now) {
    return db.prepare(`
      SELECT u.id, u.username, u.role, u.name
      FROM auth_sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ? AND s.expires_at > ?`).get(tokenHash, now) || null;
  },
  async deleteSession(tokenHash) { db.prepare('DELETE FROM auth_sessions WHERE token_hash = ?').run(tokenHash); },
  async deleteUserSessions(userId) { db.prepare('DELETE FROM auth_sessions WHERE user_id = ?').run(userId); },
  async purgeExpiredSessions(now) { db.prepare('DELETE FROM auth_sessions WHERE expires_at <= ?').run(now); },
};

const supabaseAuth = {
  async countUsers() { return (await sbFetch('/app_users?select=id')).length; },
  async countOwners() { return (await sbFetch('/app_users?select=id&role=eq.owner')).length; },
  async listUsers() { return sbFetch('/app_users?select=id,username,role,name,created_at&order=id.asc'); },
  async findUserByUsername(username) {
    const rows = await sbFetch(`/app_users?select=*&username=eq.${encodeURIComponent(username)}`);
    return rows[0] || null;
  },
  async findUserById(id) {
    const rows = await sbFetch(`/app_users?select=*&id=eq.${Number(id)}`);
    return rows[0] || null;
  },
  async createUser(u) {
    const rows = await sbFetch('/app_users', { method: 'POST', headers: { Prefer: 'return=representation' }, body: JSON.stringify(u) });
    return publicUser(rows[0]);
  },
  async updateUser(id, fields) {
    const f = pickUserCols(fields);
    if (Object.keys(f).length) await sbFetch(`/app_users?id=eq.${Number(id)}`, { method: 'PATCH', body: JSON.stringify(f) });
  },
  async deleteUser(id) { await sbFetch(`/app_users?id=eq.${Number(id)}`, { method: 'DELETE' }); },
  async createSession(tokenHash, userId, createdAt, expiresAt) {
    await sbFetch('/app_sessions', {
      method: 'POST',
      body: JSON.stringify({ token_hash: tokenHash, user_id: userId, created_at: createdAt, expires_at: expiresAt }),
    });
  },
  async findSessionUser(tokenHash, now) {
    const rows = await sbFetch(`/app_sessions?select=app_users(id,username,role,name)&token_hash=eq.${tokenHash}&expires_at=gt.${now}`);
    return (rows[0] && rows[0].app_users) || null;
  },
  async deleteSession(tokenHash) { await sbFetch(`/app_sessions?token_hash=eq.${tokenHash}`, { method: 'DELETE' }); },
  async deleteUserSessions(userId) { await sbFetch(`/app_sessions?user_id=eq.${Number(userId)}`, { method: 'DELETE' }); },
  async purgeExpiredSessions(now) { await sbFetch(`/app_sessions?expires_at=lte.${now}`, { method: 'DELETE' }); },
};

const auth = USE_SUPABASE ? supabaseAuth : sqliteAuth;

/* ---------- homepage showcase frames store ---------- */
const DEFAULT_SHOWCASE = [
  { id: 1, category: 'sunwear', tag: 'SUNWEAR', name: 'The Alabaster Aviator', details: 'Handcrafted double-bridge titanium frame with UV400 polarized mineral lenses.', image_url: 'assets/images/product-aviator.jpg', display_order: 1 },
  { id: 2, category: 'sunwear', tag: 'SUNWEAR', name: 'Architectural Round Sunglasses', details: 'Sculpted Italian acetate silhouette with gradient anti-reflective sun protection.', image_url: 'assets/images/sunglass-round.jpg', display_order: 2 },
  { id: 3, category: 'sunwear', tag: 'SUNWEAR', name: 'Tortoise Pantos Sunglasses', details: 'Classic vintage-inspired keyhole bridge in rich Havana tortoise shell.', image_url: 'assets/images/sunglass-tortoise.jpg', display_order: 3 },
  { id: 4, category: 'optical', tag: 'POWER FRAME', name: 'Lumina Titanium Frame', details: 'Featherlight Japanese beta-titanium tailored for high-index prescription lenses.', image_url: 'assets/images/product-titanium.jpg', display_order: 4 },
  { id: 5, category: 'optical', tag: 'POWER FRAME', name: 'Crystal Acetate Optical', details: 'Minimalist transparent bio-acetate frame with integrated spring hinges.', image_url: 'assets/images/product-crystal.jpg', display_order: 5 },
  { id: 6, category: 'optical', tag: 'POWER FRAME', name: 'Matte Square Power Frame', details: 'Architectural matte finish with reinforced core wire, built for daily progressive optics.', image_url: 'assets/images/product-matte-square.jpg', display_order: 6 }
];

const sqliteShowcase = {
  async getShowcase() {
    const rows = db.prepare('SELECT id, category, tag, name, details, image_url, display_order, updated_at FROM showcase_frames ORDER BY category ASC, display_order ASC, id ASC').all();
    if (!rows.length) {
      const now = new Date().toISOString();
      for (const item of DEFAULT_SHOWCASE) {
        db.prepare('INSERT OR IGNORE INTO showcase_frames (id, category, tag, name, details, image_url, display_order, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(item.id, item.category, item.tag, item.name, item.details, item.image_url, item.display_order, now);
      }
      return DEFAULT_SHOWCASE;
    }
    return rows;
  },
  async getFrame(id) {
    return db.prepare('SELECT id, category, tag, name, details, image_url, display_order, updated_at FROM showcase_frames WHERE id = ?').get(id);
  },
  async createFrame(fields) {
    const now = new Date().toISOString();
    const info = db.prepare('INSERT INTO showcase_frames (category, tag, name, details, image_url, display_order, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(fields.category, fields.tag, fields.name, fields.details || '', fields.image_url, fields.display_order || 0, now);
    return this.getFrame(info.lastInsertRowid);
  },
  async updateFrame(id, fields) {
    const existing = await this.getFrame(id);
    if (!existing) throw new HttpError(404, 'Frame not found.');
    const now = new Date().toISOString();
    db.prepare('UPDATE showcase_frames SET category = ?, tag = ?, name = ?, details = ?, image_url = ?, display_order = ?, updated_at = ? WHERE id = ?')
      .run(fields.category || existing.category, fields.tag, fields.name, fields.details || '', fields.image_url, fields.display_order ?? existing.display_order, now, id);
    return this.getFrame(id);
  },
  async deleteFrame(id) {
    const existing = await this.getFrame(id);
    if (!existing) throw new HttpError(404, 'Frame not found.');
    db.prepare('DELETE FROM showcase_frames WHERE id = ?').run(id);
    return { ok: true, id };
  },
  async resetShowcase() {
    db.prepare('DELETE FROM showcase_frames').run();
    const now = new Date().toISOString();
    for (const item of DEFAULT_SHOWCASE) {
      db.prepare('INSERT INTO showcase_frames (id, category, tag, name, details, image_url, display_order, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(item.id, item.category, item.tag, item.name, item.details, item.image_url, item.display_order, now);
    }
    return this.getShowcase();
  }
};

const supabaseShowcase = {
  async getShowcase() {
    try {
      const rows = await sbFetch('/showcase_frames?select=id,category,tag,name,details,image_url,display_order,updated_at&order=display_order.asc,id.asc');
      if (Array.isArray(rows) && rows.length > 0) return rows;
      if (Array.isArray(rows)) {
        const now = new Date().toISOString();
        for (const item of DEFAULT_SHOWCASE) {
          await sbFetch('/showcase_frames', {
            method: 'POST',
            headers: { Prefer: 'return=representation' },
            body: JSON.stringify({ ...item, updated_at: now })
          }).catch(() => {});
        }
        const fresh = await sbFetch('/showcase_frames?select=id,category,tag,name,details,image_url,display_order,updated_at&order=display_order.asc,id.asc').catch(() => null);
        if (fresh && fresh.length) return fresh;
      }
      return sqliteShowcase.getShowcase();
    } catch (_) {
      return sqliteShowcase.getShowcase();
    }
  },
  async getFrame(id) {
    try {
      const rows = await sbFetch(`/showcase_frames?id=eq.${id}&select=id,category,tag,name,details,image_url,display_order,updated_at`);
      if (Array.isArray(rows) && rows[0]) return rows[0];
      return sqliteShowcase.getFrame(id);
    } catch (_) {
      return sqliteShowcase.getFrame(id);
    }
  },
  async createFrame(fields) {
    try {
      const now = new Date().toISOString();
      // Starter frames are seeded with explicit ids, which leaves the identity sequence behind.
      // Always pick the next free id so inserts never collide.
      const top = await sbFetch('/showcase_frames?select=id&order=id.desc&limit=1');
      const nextId = (Array.isArray(top) && top[0] ? Number(top[0].id) : 0) + 1;
      const payload = {
        id: nextId,
        category: fields.category,
        tag: fields.tag,
        name: fields.name,
        details: fields.details || '',
        image_url: fields.image_url,
        display_order: fields.display_order || 0,
        updated_at: now
      };
      const rows = await sbFetch('/showcase_frames', {
        method: 'POST',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify(payload)
      });
      const created = (rows && rows[0]) || payload;
      db.prepare('INSERT OR REPLACE INTO showcase_frames (id, category, tag, name, details, image_url, display_order, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(created.id, created.category, created.tag, created.name, created.details || '', created.image_url, created.display_order || 0, now);
      return created;
    } catch (_) {
      return sqliteShowcase.createFrame(fields);
    }
  },
  async updateFrame(id, fields) {
    try {
      const now = new Date().toISOString();
      const payload = {
        category: fields.category,
        tag: fields.tag,
        name: fields.name,
        details: fields.details || '',
        image_url: fields.image_url,
        display_order: fields.display_order || 0,
        updated_at: now
      };
      const rows = await sbFetch(`/showcase_frames?id=eq.${id}`, {
        method: 'PATCH',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify(payload)
      });
      await sqliteShowcase.updateFrame(id, fields).catch(() => {});
      return (rows && rows[0]) || { id, ...payload };
    } catch (_) {
      return sqliteShowcase.updateFrame(id, fields);
    }
  },
  async deleteFrame(id) {
    try {
      await sbFetch(`/showcase_frames?id=eq.${id}`, {
        method: 'DELETE'
      });
      await sqliteShowcase.deleteFrame(id).catch(() => {});
      return { ok: true, id };
    } catch (_) {
      return sqliteShowcase.deleteFrame(id);
    }
  },
  async resetShowcase() {
    try {
      await sbFetch('/showcase_frames?id=gt.0', { method: 'DELETE' }).catch(() => {});
      const now = new Date().toISOString();
      for (const item of DEFAULT_SHOWCASE) {
        await sbFetch('/showcase_frames', {
          method: 'POST',
          headers: { Prefer: 'return=representation' },
          body: JSON.stringify({ ...item, updated_at: now })
        }).catch(() => {});
      }
      await sqliteShowcase.resetShowcase().catch(() => {});
      return this.getShowcase();
    } catch (_) {
      return sqliteShowcase.resetShowcase();
    }
  }
};

const showcase = USE_SUPABASE ? supabaseShowcase : sqliteShowcase;

// Short-lived cache so every API call doesn't need an extra database round-trip to validate the session.
const sessionCache = new Map(); // tokenHash -> { user, until }
function clearSessionCache() { sessionCache.clear(); }

async function getSessionUser(req) {
  const token = getRequestToken(req);
  if (!token) return null;
  const tokenHash = hashToken(token);
  const now = Date.now();
  const hit = sessionCache.get(tokenHash);
  if (hit && hit.until > now) return hit.user;
  const row = await auth.findSessionUser(tokenHash, now);
  const user = row ? publicUser(row) : null;
  if (user) {
    if (sessionCache.size > 1000) sessionCache.clear();
    sessionCache.set(tokenHash, { user, until: now + SESSION_CACHE_MS });
  } else {
    sessionCache.delete(tokenHash);
  }
  return user;
}

const USERNAME_RE = /^[a-z0-9._-]{3,32}$/;

// No built-in default passwords: the first owner is created from environment variables.
async function ensureInitialOwner() {
  if ((await auth.countUsers()) > 0) return warnLegacyDefaultPasswords();
  const username = normUsername(process.env.INITIAL_OWNER_USERNAME || 'owner');
  const password = process.env.INITIAL_OWNER_PASSWORD || '';
  if (!USERNAME_RE.test(username) || password.length < 12) {
    console.warn('[Auth] No staff accounts exist yet. Set INITIAL_OWNER_PASSWORD (12+ characters) and optionally '
      + 'INITIAL_OWNER_USERNAME (3-32 chars: a-z 0-9 . _ -), then restart to create the owner account.');
    return;
  }
  await auth.createUser({ username, password_hash: hashPassword(password), role: 'owner', name: 'Store Owner' });
  console.log(`[Auth] Created initial owner account "${username}".`);
}

// Older versions seeded accounts with passwords that were printed on the login page.
async function warnLegacyDefaultPasswords() {
  for (const [username, password] of [['admin', 'modern2026'], ['staff', 'staff123']]) {
    const u = await auth.findUserByUsername(username);
    if (u && verifyPassword(password, u.password_hash)) {
      console.warn(`[Security] Account "${username}" still uses its old published default password. Change or remove it in Staff Accounts.`);
    }
  }
}

function sessionCookie(req, token, maxAgeSec) {
  const isSecure = IS_PROD || req.headers['x-forwarded-proto'] === 'https';
  return `mo_session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSec}${isSecure ? '; Secure' : ''}`;
}

/* ---------- API routes ---------- */
const RX_COLS = ['visit_date', 'doctor', 'od_sph', 'od_cyl', 'od_axis', 'od_add', 'od_va', 'os_sph', 'os_cyl', 'os_axis', 'os_add', 'os_va', 'pd', 'notes'];

function csvCell(v) {
  let s = v == null ? '' : String(v);
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

async function api(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean).slice(1); // drop "api"
  const method = req.method;

  /* --- System Health Check Route --- */
  if (parts[0] === 'health' && method === 'GET') {
    return send(res, 200, {
      status: 'ok',
      uptime: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
      database: USE_SUPABASE ? 'supabase' : 'sqlite',
      version: '1.0.0'
    });
  }

  /* --- Public Showcase Frames Route --- */
  if (parts[0] === 'showcase' && parts.length === 1 && method === 'GET') {
    const items = await showcase.getShowcase();
    return send(res, 200, items);
  }

  /* --- Public Authentication Routes --- */
  if (parts[0] === 'auth' && parts[1] === 'login' && method === 'POST') {
    const clientIp = getClientIp(req);
    checkLoginRateLimit(`ip:${clientIp}`, 15);

    const body = await readJson(req);
    const username = normUsername(body.username);
    const password = str(body.password, 100);
    if (!username || !password) throw new HttpError(400, 'Username and password are required.');

    checkLoginRateLimit(`user:${username}`, 5);

    const user = await auth.findUserByUsername(username);
    if (!user || !verifyPassword(password, user.password_hash)) {
      recordFailedLogin(`ip:${clientIp}`);
      recordFailedLogin(`user:${username}`);
      throw new HttpError(401, 'Invalid username or password.');
    }

    resetLoginAttempts(`ip:${clientIp}`);
    resetLoginAttempts(`user:${username}`);

    const token = crypto.randomBytes(32).toString('hex');
    const now = Date.now();
    await auth.createSession(hashToken(token), user.id, now, now + SESSION_TTL_MS);

    res.setHeader('Set-Cookie', sessionCookie(req, token, SESSION_TTL_MS / 1000));
    return send(res, 200, { user: publicUser(user) });
  }

  if (parts[0] === 'auth' && parts[1] === 'logout' && method === 'POST') {
    const token = getRequestToken(req);
    if (token) {
      const tokenHash = hashToken(token);
      sessionCache.delete(tokenHash);
      await auth.deleteSession(tokenHash);
    }
    res.setHeader('Set-Cookie', sessionCookie(req, '', 0));
    return send(res, 200, { ok: true });
  }

  if (parts[0] === 'auth' && parts[1] === 'me' && method === 'GET') {
    const user = await getSessionUser(req);
    if (!user) throw new HttpError(401, 'Not authenticated.');
    return send(res, 200, { user });
  }

  /* --- Protect All Remaining API Endpoints --- */
  const currentUser = await getSessionUser(req);
  if (!currentUser) {
    throw new HttpError(401, 'Unauthorized. Please sign in to staff portal.');
  }

  // Only parse JSON payload after authenticating the request
  const body = ['POST', 'PUT', 'PATCH'].includes(method) ? await readJson(req) : {};

  // GET /api/users (owner only)
  if (parts[0] === 'users' && parts.length === 1 && method === 'GET') {
    if (currentUser.role !== 'owner') throw new HttpError(403, 'Owner access required.');
    return send(res, 200, await auth.listUsers());
  }
  // POST /api/users (owner only)
  if (parts[0] === 'users' && parts.length === 1 && method === 'POST') {
    if (currentUser.role !== 'owner') throw new HttpError(403, 'Owner access required.');
    const uName = normUsername(body.username);
    const uPass = str(body.password, 100);
    const uRole = body.role === 'owner' ? 'owner' : 'staff';
    const fullName = str(body.name, 100) || uName;
    if (!uName || !uPass) throw new HttpError(400, 'Username and password required.');
    if (!USERNAME_RE.test(uName)) throw new HttpError(400, 'Username must be 3–32 characters (a-z, 0-9, ., _, -).');
    if (uPass.length < 8) throw new HttpError(400, 'Password must be at least 8 characters.');
    if (await auth.findUserByUsername(uName)) {
      throw new HttpError(400, 'Username already exists.');
    }
    const created = await auth.createUser({ username: uName, password_hash: hashPassword(uPass), role: uRole, name: fullName });
    return send(res, 201, created);
  }

  // PUT /api/users/:id (owner only - update credentials & profile)
  if (parts[0] === 'users' && parts.length === 2 && method === 'PUT') {
    if (currentUser.role !== 'owner') throw new HttpError(403, 'Owner access required.');
    const targetId = parseId(parts[1], 'user ID');

    const targetUser = await auth.findUserById(targetId);
    if (!targetUser) throw new HttpError(404, 'User not found.');

    const uName = normUsername(body.username) || targetUser.username;
    const fullName = str(body.name, 100) || targetUser.name;
    const uRole = body.role === 'owner' || body.role === 'staff' ? body.role : targetUser.role;
    const newPass = str(body.password, 100);

    if (!USERNAME_RE.test(uName)) throw new HttpError(400, 'Username must be 3–32 characters (a-z, 0-9, ., _, -).');
    if (newPass && newPass.length < 8) throw new HttpError(400, 'Password must be at least 8 characters.');

    if (targetUser.role === 'owner' && uRole !== 'owner') {
      const ownerCount = await auth.countOwners();
      if (ownerCount <= 1) throw new HttpError(400, 'Cannot change role: at least one owner account is required.');
    }

    // Check unique username if username changed
    if (uName.toLowerCase() !== targetUser.username.toLowerCase()) {
      const existing = await auth.findUserByUsername(uName);
      if (existing && Number(existing.id) !== targetId) throw new HttpError(400, 'Username already taken by another account.');
    }

    const fields = { username: uName, role: uRole, name: fullName };
    if (newPass) fields.password_hash = hashPassword(newPass);
    await auth.updateUser(targetId, fields);
    // Invalidate existing sessions for this user so they log in with the new password
    if (newPass) await auth.deleteUserSessions(targetId);
    clearSessionCache();

    return send(res, 200, { id: targetId, username: uName, role: uRole, name: fullName, passwordUpdated: Boolean(newPass) });
  }

  // DELETE /api/users/:id (owner only - remove staff account)
  if (parts[0] === 'users' && parts.length === 2 && method === 'DELETE') {
    if (currentUser.role !== 'owner') throw new HttpError(403, 'Owner access required.');
    const targetId = parseId(parts[1], 'user ID');
    if (targetId === currentUser.id) throw new HttpError(400, 'Cannot delete your own active account.');

    const targetUser = await auth.findUserById(targetId);
    if (!targetUser) throw new HttpError(404, 'User not found.');

    if (targetUser.role === 'owner') {
      const ownerCount = await auth.countOwners();
      if (ownerCount <= 1) throw new HttpError(400, 'Cannot delete the last remaining owner account.');
    }

    await auth.deleteUser(targetId);
    await auth.deleteUserSessions(targetId);
    clearSessionCache();
    return send(res, 200, { ok: true, id: targetId });
  }

  // POST /api/showcase (owner only - add new frame)
  if (parts[0] === 'showcase' && parts.length === 1 && method === 'POST') {
    if (currentUser.role !== 'owner') throw new HttpError(403, 'Owner access required.');
    const category = body.category === 'optical' ? 'optical' : 'sunwear';
    const name = str(body.name, 100).trim();
    if (!name) throw new HttpError(400, 'Frame name is required.');
    const tag = str(body.tag, 50).trim() || (category === 'optical' ? 'POWER FRAME' : 'SUNWEAR');
    const details = str(body.details, 255).trim();
    const imageUrl = typeof body.image_url === 'string' ? body.image_url.trim() : '';
    if (!imageUrl) throw new HttpError(400, 'Image is required.');
    if (imageUrl.length > 500000) throw new HttpError(400, 'Image payload too large (max 500KB).');

    const created = await showcase.createFrame({
      category,
      tag,
      name,
      details,
      image_url: imageUrl,
      display_order: Number(body.display_order) || 0
    });
    return send(res, 201, created);
  }

  // PUT /api/showcase/:id (owner only - update frame)
  if (parts[0] === 'showcase' && parts.length === 2 && method === 'PUT') {
    if (currentUser.role !== 'owner') throw new HttpError(403, 'Owner access required.');
    const id = parseId(parts[1], 'showcase ID');
    const existing = await showcase.getFrame(id);
    if (!existing) throw new HttpError(404, 'Frame not found.');

    const name = str(body.name, 100).trim();
    if (!name) throw new HttpError(400, 'Frame name is required.');
    const category = body.category === 'optical' ? 'optical' : (body.category === 'sunwear' ? 'sunwear' : (existing.category || 'sunwear'));
    const tag = str(body.tag, 50).trim() || (category === 'optical' ? 'POWER FRAME' : 'SUNWEAR');
    const details = str(body.details, 255).trim();

    // Preserve existing image if no new image was provided
    const rawImageUrl = typeof body.image_url === 'string' ? body.image_url.trim() : '';
    const imageUrl = rawImageUrl || existing.image_url;
    if (!imageUrl) throw new HttpError(400, 'Image is required.');
    if (imageUrl.length > 500000) throw new HttpError(400, 'Image payload too large (max 500KB).');

    const updated = await showcase.updateFrame(id, {
      category,
      tag,
      name,
      details,
      image_url: imageUrl,
      display_order: Number(body.display_order) || existing.display_order || 0
    });
    return send(res, 200, updated);
  }

  // DELETE /api/showcase/:id (owner only - delete frame)
  if (parts[0] === 'showcase' && parts.length === 2 && method === 'DELETE') {
    if (currentUser.role !== 'owner') throw new HttpError(403, 'Owner access required.');
    const id = parseId(parts[1], 'showcase ID');
    const result = await showcase.deleteFrame(id);
    return send(res, 200, result);
  }

  // POST /api/showcase/reset (owner only - reset to default 6 frames)
  if (parts[0] === 'showcase' && parts.length === 2 && parts[1] === 'reset' && method === 'POST') {
    if (currentUser.role !== 'owner') throw new HttpError(403, 'Owner access required.');
    const reset = await showcase.resetShowcase();
    return send(res, 200, reset);
  }

  // GET /api/customers?q=
  if (parts[0] === 'customers' && parts.length === 1 && method === 'GET') {
    if (USE_SUPABASE) {
      const q = str(url.searchParams.get('q'));
      let endpoint = '/customers?select=*,prescriptions(id,visit_date)&order=id.desc&limit=500';
      if (q) {
        const pgQuote = (s) => `"${s.replace(/[\\"]/g, (c) => '\\' + c)}"`;
        const pat = encodeURIComponent(pgQuote(`*${q}*`));
        endpoint += `&or=(name.ilike.${pat},mobile.ilike.${pat},email.ilike.${pat},address.ilike.${pat})`;
      }
      const data = await sbFetch(endpoint);
      const rows = (data || []).map((c) => {
        const rxs = c.prescriptions || [];
        const last_visit = rxs.length ? rxs.map((p) => p.visit_date).sort().reverse()[0] : null;
        return withCode({
          ...c,
          last_visit,
          rx_count: rxs.length
        });
      });
      return send(res, 200, rows);
    }
    const q = `%${str(url.searchParams.get('q'))}%`;
    const rows = db.prepare(`
      SELECT c.*, (SELECT MAX(visit_date) FROM prescriptions p WHERE p.customer_id = c.id) AS last_visit,
             (SELECT COUNT(*) FROM prescriptions p WHERE p.customer_id = c.id) AS rx_count
      FROM customers c
      WHERE c.name LIKE ?1 OR c.mobile LIKE ?1 OR c.email LIKE ?1 OR c.address LIKE ?1
      ORDER BY c.id DESC LIMIT 500`).all(q);
    return send(res, 200, rows.map(withCode));
  }
  // POST /api/customers
  if (parts[0] === 'customers' && parts.length === 1 && method === 'POST') {
    const c = cleanCustomer(body);
    const out = await runIdempotent(req, currentUser.id, 'create_customer', c, async () => {
      if (USE_SUPABASE) {
        const inserted = await sbFetch('/customers', {
          method: 'POST',
          headers: { 'Prefer': 'return=representation' },
          body: JSON.stringify(c)
        });
        return { status: 201, body: withCode(inserted[0]) };
      }
      const r = db.prepare('INSERT INTO customers (name, age, gender, mobile, email, address) VALUES (?,?,?,?,?,?)')
        .run(c.name, c.age, c.gender, c.mobile, c.email, c.address);
      return { status: 201, body: withCode(db.prepare('SELECT * FROM customers WHERE id=?').get(r.lastInsertRowid)) };
    });
    if (out.replayed) res.setHeader('X-Idempotent-Replayed', 'true');
    return send(res, out.status, out.body);
  }
  // /api/customers/:id
  if (parts[0] === 'customers' && parts.length === 2) {
    const id = parseId(parts[1], 'customer ID');
    if (USE_SUPABASE) {
      if (method === 'GET') {
        const custs = await sbFetch(`/customers?id=eq.${id}&select=*,prescriptions(*)&prescriptions.order=visit_date.desc,id.desc`);
        if (!custs || !custs.length) throw new HttpError(404, 'Customer not found.');
        const cust = custs[0];
        const rx = (cust.prescriptions || []).sort((a, b) => String(b.visit_date || '').localeCompare(String(a.visit_date || '')) || (b.id - a.id));
        return send(res, 200, { ...withCode(cust), prescriptions: rx });
      }
      if (method === 'PUT') {
        const c = cleanCustomer(body);
        const updated = await sbFetch(`/customers?id=eq.${id}`, {
          method: 'PATCH',
          headers: { 'Prefer': 'return=representation' },
          body: JSON.stringify(c)
        });
        if (!updated || !updated.length) throw new HttpError(404, 'Customer not found.');
        return send(res, 200, withCode(updated[0]));
      }
      if (method === 'DELETE') {
        if (currentUser.role !== 'owner') {
          throw new HttpError(403, 'Only the owner can delete a patient and their clinical history.');
        }
        await sbFetch(`/customers?id=eq.${id}`, { method: 'DELETE' });
        return send(res, 200, { ok: true });
      }
    }
    const cust = db.prepare('SELECT * FROM customers WHERE id=?').get(id);
    if (!cust) throw new HttpError(404, 'Customer not found.');
    if (method === 'GET') {
      const rx = db.prepare('SELECT * FROM prescriptions WHERE customer_id=? ORDER BY visit_date DESC, id DESC').all(id);
      return send(res, 200, { ...withCode(cust), prescriptions: rx });
    }
    if (method === 'PUT') {
      const c = cleanCustomer(body);
      db.prepare('UPDATE customers SET name=?, age=?, gender=?, mobile=?, email=?, address=? WHERE id=?')
        .run(c.name, c.age, c.gender, c.mobile, c.email, c.address, id);
      return send(res, 200, withCode(db.prepare('SELECT * FROM customers WHERE id=?').get(id)));
    }
    if (method === 'DELETE') {
      if (currentUser.role !== 'owner') {
        throw new HttpError(403, 'Only the owner can delete a patient and their clinical history.');
      }
      db.prepare('DELETE FROM customers WHERE id=?').run(id);
      return send(res, 200, { ok: true });
    }
  }
  // POST /api/customers/:id/prescriptions
  if (parts[0] === 'customers' && parts[2] === 'prescriptions' && method === 'POST') {
    const id = parseId(parts[1], 'customer ID');
    const rx = cleanRx(body);
    const out = await runIdempotent(req, currentUser.id, `create_rx:${id}`, rx, async () => {
      if (USE_SUPABASE) {
        const custs = await sbFetch(`/customers?id=eq.${id}&select=id`);
        if (!custs || !custs.length) throw new HttpError(404, 'Customer not found.');
        const inserted = await sbFetch('/prescriptions', {
          method: 'POST',
          headers: { 'Prefer': 'return=representation' },
          body: JSON.stringify({ customer_id: id, ...rx })
        });
        return { status: 201, body: inserted[0] };
      }
      if (!db.prepare('SELECT 1 FROM customers WHERE id=?').get(id)) throw new HttpError(404, 'Customer not found.');
      const r = db.prepare(`INSERT INTO prescriptions (customer_id, ${RX_COLS.join(',')}) VALUES (?, ${RX_COLS.map(() => '?').join(',')})`)
        .run(id, ...RX_COLS.map((k) => rx[k]));
      return { status: 201, body: db.prepare('SELECT * FROM prescriptions WHERE id=?').get(r.lastInsertRowid) };
    });
    if (out.replayed) res.setHeader('X-Idempotent-Replayed', 'true');
    return send(res, out.status, out.body);
  }
  // PUT/DELETE /api/prescriptions/:id
  if (parts[0] === 'prescriptions' && parts.length === 2) {
    const id = parseId(parts[1], 'prescription ID');
    // Past checkups are medical history: staff may only change records for 48h after creation.
    if (currentUser.role !== 'owner' && (method === 'PUT' || method === 'DELETE')) {
      let createdAt = null;
      if (USE_SUPABASE) {
        const found = await sbFetch(`/prescriptions?id=eq.${id}&select=created_at`);
        createdAt = found && found[0] ? found[0].created_at : null;
      } else {
        const row = db.prepare('SELECT created_at FROM prescriptions WHERE id=?').get(id);
        createdAt = row ? row.created_at : null;
      }
      if (createdAt) {
        const s = String(createdAt);
        const ts = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : s.replace(' ', 'T') + 'Z');
        if (!Number.isNaN(ts) && Date.now() - ts > 48 * 3600 * 1000) {
          throw new HttpError(403, 'This record is locked. Only the owner can change checkups older than 48 hours.');
        }
      }
    }
    if (USE_SUPABASE) {
      if (method === 'PUT') {
        const rx = cleanRx(body);
        const updated = await sbFetch(`/prescriptions?id=eq.${id}`, {
          method: 'PATCH',
          headers: { 'Prefer': 'return=representation' },
          body: JSON.stringify(rx)
        });
        if (!updated || !updated.length) throw new HttpError(404, 'Prescription not found.');
        return send(res, 200, updated[0]);
      }
      if (method === 'DELETE') {
        await sbFetch(`/prescriptions?id=eq.${id}`, { method: 'DELETE' });
        return send(res, 200, { ok: true });
      }
    }
    if (!db.prepare('SELECT 1 FROM prescriptions WHERE id=?').get(id)) throw new HttpError(404, 'Prescription not found.');
    if (method === 'PUT') {
      const rx = cleanRx(body);
      db.prepare(`UPDATE prescriptions SET ${RX_COLS.map((k) => `${k}=?`).join(',')} WHERE id=?`)
        .run(...RX_COLS.map((k) => rx[k]), id);
      return send(res, 200, db.prepare('SELECT * FROM prescriptions WHERE id=?').get(id));
    }
    if (method === 'DELETE') {
      db.prepare('DELETE FROM prescriptions WHERE id=?').run(id);
      return send(res, 200, { ok: true });
    }
  }
  /* --- Bulk Export Helpers (Paged Supabase Fetching) --- */
  async function fetchAllSupabaseCustomersWithRx() {
    const PAGE_SIZE = 1000;
    let offset = 0;
    let all = [];
    while (true) {
      const batch = await sbFetch(`/customers?select=*,prescriptions(*)&order=id.desc&limit=${PAGE_SIZE}&offset=${offset}`);
      if (!batch || !batch.length) break;
      all = all.concat(batch);
      if (batch.length < PAGE_SIZE) break;
      offset += PAGE_SIZE;
    }
    return all;
  }

  async function fetchAllSupabaseCustomersForCsv() {
    const PAGE_SIZE = 1000;
    let offset = 0;
    let all = [];
    while (true) {
      const batch = await sbFetch(`/customers?select=id,name,age,gender,mobile,email,address,created_at,prescriptions(*)&order=id.asc&limit=${PAGE_SIZE}&offset=${offset}`);
      if (!batch || !batch.length) break;
      all = all.concat(batch);
      if (batch.length < PAGE_SIZE) break;
      offset += PAGE_SIZE;
    }
    return all;
  }

  // GET /api/export.html (Self-contained Offline Interactive Archive - Owner only)
  if (parts[0] === 'export.html' && method === 'GET') {
    if (currentUser.role !== 'owner') {
      throw new HttpError(403, 'Owner access required for bulk ledger export.');
    }
    console.log(`[Export] Full ledger exported as archive HTML by @${currentUser.username} (${currentUser.name})`);
    let customersList = [];
    if (USE_SUPABASE) {
      const data = await fetchAllSupabaseCustomersWithRx();
      customersList = (data || []).map((c) => {
        const rxs = (c.prescriptions || []).sort((a, b) => String(b.visit_date || '').localeCompare(String(a.visit_date || '')) || (b.id - a.id));
        return { ...withCode(c), prescriptions: rxs };
      });
    } else {
      const custs = db.prepare('SELECT * FROM customers ORDER BY id DESC').all();
      const allRxs = db.prepare('SELECT * FROM prescriptions ORDER BY visit_date DESC, id DESC').all();
      const rxMap = new Map();
      for (const r of allRxs) {
        if (!rxMap.has(r.customer_id)) rxMap.set(r.customer_id, []);
        rxMap.get(r.customer_id).push(r);
      }
      customersList = custs.map((c) => ({
        ...withCode(c),
        prescriptions: rxMap.get(c.id) || []
      }));
    }

    const exportDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kathmandu' }).format(new Date());
    const totalRx = customersList.reduce((acc, c) => acc + (c.prescriptions ? c.prescriptions.length : 0), 0);
    const safeJson = JSON.stringify(customersList).replace(/</g, '\\u003c');

    const htmlArchive = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Modern Optical — Offline Clinical Archive (${exportDate})</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Inter", sans-serif; background: #FAF9F6; color: #1c1917; line-height: 1.5; -webkit-font-smoothing: antialiased; }
    header { background: #fff; border-bottom: 1px solid #e7e5e4; position: sticky; top: 0; z-index: 20; }
    .header-inner { max-width: 1380px; margin: 0 auto; padding: 0 24px; height: 64px; display: flex; align-items: center; justify-content: space-between; gap: 16px; }
    .brand { display: flex; align-items: baseline; gap: 12px; }
    .brand-title { font-size: 14px; font-weight: 600; letter-spacing: 0.14em; text-transform: uppercase; color: #0c0a09; }
    .brand-sub { font-size: 10px; font-weight: 600; letter-spacing: 0.16em; text-transform: uppercase; color: #8A6A2F; border-left: 1px solid #d6d3d1; padding-left: 12px; }
    .header-actions { display: flex; align-items: center; gap: 10px; }
    .badge { font-size: 11px; color: #57534e; background: #f5f5f4; border: 1px solid #e7e5e4; padding: 5px 12px; }
    .btn { display: inline-flex; align-items: center; justify-content: center; height: 36px; padding: 0 16px; font-size: 10px; font-weight: 600; letter-spacing: 0.12em; text-transform: uppercase; border: 1px solid #1c1917; background: #fff; color: #1c1917; cursor: pointer; text-decoration: none; transition: all 0.15s; }
    .btn:hover { background: #1c1917; color: #fff; }
    .btn-dark { background: #1c1917; color: #fff; }
    .btn-dark:hover { background: #44403c; }
    .container { max-width: 1380px; margin: 0 auto; padding: 28px 24px; }
    .top-bar { display: flex; flex-wrap: wrap; align-items: flex-end; justify-content: space-between; gap: 16px; margin-bottom: 24px; }
    .page-title { font-size: 26px; font-weight: 300; letter-spacing: -0.02em; }
    .page-sub { font-size: 13px; color: #78716c; margin-top: 2px; }
    .layout { display: grid; grid-template-columns: 400px 1fr; gap: 24px; align-items: start; }
    @media (max-width: 960px) { .layout { grid-template-columns: 1fr; } }
    .panel { background: #fff; border: 1px solid #e7e5e4; }
    .search-box { padding: 14px; border-bottom: 1px solid #e7e5e4; }
    .inp { width: 100%; border: 1px solid #d6d3d1; padding: 9px 12px; font-size: 13px; outline: none; background: #fff; color: #1c1917; }
    .inp:focus { border-color: #1c1917; }
    .meta-bar { padding: 8px 16px; font-size: 11px; color: #78716c; border-bottom: 1px solid #f5f5f4; background: #fafaf9; display: flex; justify-content: space-between; }
    .cust-list { list-style: none; max-height: 72vh; overflow-y: auto; }
    .cust-item { border-bottom: 1px solid #f5f5f4; }
    .cust-btn { width: 100%; text-align: left; padding: 13px 16px; background: transparent; border: none; cursor: pointer; display: block; transition: background 0.12s; }
    .cust-btn:hover { background: #fafaf9; }
    .cust-btn.active { background: #f5f5f4; border-left: 3px solid #8A6A2F; padding-left: 13px; }
    .cust-row1 { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; }
    .cust-name { font-size: 14px; font-weight: 500; color: #1c1917; }
    .cust-sn { color: #a8a29e; font-weight: 400; margin-right: 6px; }
    .cust-code { font-size: 10px; letter-spacing: 0.1em; color: #a8a29e; }
    .cust-row2 { font-size: 12px; color: #57534e; margin-top: 3px; }
    .cust-row3 { font-size: 11px; color: #a8a29e; margin-top: 2px; }
    .detail-head { padding: 24px; border-bottom: 1px solid #e7e5e4; display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-start; gap: 16px; }
    .detail-name { font-size: 22px; font-weight: 300; color: #0c0a09; }
    .tag { display: inline-block; font-size: 11px; font-family: monospace; font-weight: 600; background: #f5f5f4; border: 1px solid #d6d3d1; padding: 2px 8px; margin-left: 8px; vertical-align: middle; }
    .detail-meta { font-size: 13px; color: #57534e; margin-top: 6px; }
    .detail-body { padding: 24px; }
    .section-lbl { font-size: 10px; font-weight: 600; letter-spacing: 0.14em; text-transform: uppercase; color: #78716c; margin-bottom: 14px; }
    .rx-card { border: 1px solid #e7e5e4; padding: 18px; margin-bottom: 16px; background: #fff; page-break-inside: avoid; }
    .rx-card.latest { border-color: #8A6A2F; background: #FAF9F6/40; }
    .rx-top { display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 12px; flex-wrap: wrap; gap: 8px; }
    .rx-date { font-size: 14px; font-weight: 600; color: #1c1917; }
    .rx-badge { font-size: 9px; font-weight: 700; letter-spacing: 0.12em; text-transform: uppercase; color: #fff; background: #8A6A2F; padding: 2px 7px; margin-left: 8px; }
    .rx-doc { font-size: 12px; color: #57534e; }
    table.rx-tbl { width: 100%; border-collapse: collapse; font-size: 13px; text-align: center; border: 1px solid #e7e5e4; background: #fff; font-variant-numeric: tabular-nums; }
    table.rx-tbl th { background: #fafaf9; font-size: 10px; font-weight: 600; letter-spacing: 0.12em; text-transform: uppercase; color: #78716c; padding: 8px; border-bottom: 1px solid #e7e5e4; }
    table.rx-tbl td, table.rx-tbl th.eye { padding: 9px 8px; border-top: 1px solid #f5f5f4; }
    table.rx-tbl th.eye { text-align: left; padding-left: 14px; font-weight: 600; color: #1c1917; width: 64px; background: #fff; }
    .rx-foot { display: flex; flex-wrap: wrap; gap: 18px; margin-top: 10px; font-size: 12px; color: #57534e; }
    .empty-state { padding: 48px 24px; text-align: center; font-size: 13px; color: #a8a29e; }
    /* Print / All-Patients Directory Mode */
    #allDirectory { display: none; }
    body.directory-mode .layout { display: none; }
    body.directory-mode #allDirectory { display: block; }
    .dir-patient { background: #fff; border: 1px solid #e7e5e4; padding: 20px; margin-bottom: 20px; page-break-inside: avoid; }
    @media print {
      header, .search-box, .no-print { display: none !important; }
      body { background: #fff; }
      .container { padding: 0; max-width: 100%; }
      .panel, .dir-patient, .rx-card { border-color: #ccc; }
      /* When printing a single patient in interactive mode, hide the left customer list */
      body:not(.directory-mode) .layout { display: block; }
      body:not(.directory-mode) .layout > section:first-child { display: none !important; }
      body:not(.directory-mode) #detailPanel { border: none !important; }
    }
  </style>
</head>
<body>
  <header>
    <div class="header-inner">
      <div class="brand">
        <span class="brand-title">Modern Optical</span>
        <span class="brand-sub">Offline Clinical Archive</span>
      </div>
      <div class="header-actions">
        <span class="badge">Snapshot: <strong>${exportDate}</strong> · ${customersList.length} Patients · ${totalRx} Prescriptions</span>
        <button type="button" id="toggleViewBtn" class="btn">View Full Ledger</button>
        <button type="button" onclick="window.print()" class="btn btn-dark">Print</button>
      </div>
    </div>
  </header>

  <main class="container">
    <div class="top-bar no-print">
      <div>
        <h1 class="page-title">Patient &amp; Prescription Records</h1>
        <p class="page-sub">Standalone offline backup — works without internet in any browser. Search by name, phone, ID, or address.</p>
      </div>
    </div>

    <!-- Interactive Split View -->
    <div class="layout" id="splitView">
      <section class="panel">
        <div class="search-box">
          <input id="search" type="search" class="inp" placeholder="Search patient name, mobile, ID, address…">
        </div>
        <div class="meta-bar">
          <span id="listMeta"></span>
          <span>Click patient to view Rx</span>
        </div>
        <ul id="customerList" class="cust-list"></ul>
      </section>

      <section class="panel" id="detailPanel">
        <div class="empty-state">Select a patient from the list to view their complete clinical history.</div>
      </section>
    </div>

    <!-- Full Ledger View (for reading all or printing all at once) -->
    <div id="allDirectory"></div>
  </main>

  <script>
    const DATA = ${safeJson};
    const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const fmt = (n) => (n == null || n === '' ? '—' : (Number(n) > 0 ? '+' : '') + Number(n).toFixed(2));
    const fmtAxis = (n) => (n == null || n === '' ? '—' : n + '°');
    const fmtAgeSex = (age, gender) => {
      const a = (age != null && age !== '') ? age + 'y' : '';
      const g = (gender === 'M' || gender === 'F') ? gender : '';
      return (a && g) ? a + '/' + g : (a || g || '—');
    };

    let selectedId = DATA.length ? DATA[0].id : null;
    let directoryMode = false;

    function rxTableHtml(r) {
      return \`
        <table class="rx-tbl">
          <thead>
            <tr><th style="text-align:left;padding-left:14px;">Eye</th><th>SPH</th><th>CYL</th><th>AXIS</th><th>ADD</th><th>BCVA</th></tr>
          </thead>
          <tbody>
            <tr>
              <th class="eye">OD</th>
              <td>\${fmt(r.od_sph)}</td><td>\${fmt(r.od_cyl)}</td><td>\${fmtAxis(r.od_axis)}</td><td>\${r.od_add == null ? '—' : fmt(r.od_add)}</td><td><strong>\${esc(r.od_va || '—')}</strong></td>
            </tr>
            <tr>
              <th class="eye">OS</th>
              <td>\${fmt(r.os_sph)}</td><td>\${fmt(r.os_cyl)}</td><td>\${fmtAxis(r.os_axis)}</td><td>\${r.os_add == null ? '—' : fmt(r.os_add)}</td><td><strong>\${esc(r.os_va || '—')}</strong></td>
            </tr>
          </tbody>
        </table>\`;
    }

    function renderList() {
      const q = document.getElementById('search').value.trim().toLowerCase();
      const filtered = !q ? DATA : DATA.filter(c =>
        String(c.name || '').toLowerCase().includes(q) ||
        String(c.mobile || '').toLowerCase().includes(q) ||
        String(c.code || '').toLowerCase().includes(q) ||
        String(c.address || '').toLowerCase().includes(q) ||
        String(c.email || '').toLowerCase().includes(q)
      );

      document.getElementById('listMeta').textContent = \`\${filtered.length} of \${DATA.length} patients\`;
      const listEl = document.getElementById('customerList');
      if (!filtered.length) {
        listEl.innerHTML = '<li class="empty-state">No matching patients found.</li>';
        return;
      }

      listEl.innerHTML = filtered.map((c, idx) => {
        const tag = fmtAgeSex(c.age, c.gender);
        const rxs = c.prescriptions || [];
        const lastVisit = rxs.length ? rxs[0].visit_date : null;
        const active = c.id === selectedId ? 'active' : '';
        return \`
          <li class="cust-item">
            <button type="button" class="cust-btn \${active}" data-id="\${c.id}">
              <div class="cust-row1">
                <span class="cust-name"><span class="cust-sn">\${idx + 1}.</span>\${esc(c.name)}</span>
                <span class="cust-code">\${esc(c.code)}</span>
              </div>
              <div class="cust-row2">\${tag !== '—' ? '<strong>' + esc(tag) + '</strong> · ' : ''}\${esc(c.mobile)}</div>
              <div class="cust-row3">\${lastVisit ? 'Last exam ' + esc(lastVisit) : 'No exams'} · \${rxs.length} Rx</div>
            </button>
          </li>\`;
      }).join('');
    }

    function renderDetail() {
      const panel = document.getElementById('detailPanel');
      const c = DATA.find(x => x.id === selectedId);
      if (!c) {
        panel.innerHTML = '<div class="empty-state">Select a patient from the list to view their clinical records.</div>';
        return;
      }
      const tag = fmtAgeSex(c.age, c.gender);
      const rxs = c.prescriptions || [];
      panel.innerHTML = \`
        <div class="detail-head">
          <div>
            <div style="font-size:10px;letter-spacing:0.14em;text-transform:uppercase;color:#8A6A2F;font-weight:600;margin-bottom:4px;">\${esc(c.code)}</div>
            <h2 class="detail-name">\${esc(c.name)} \${tag !== '—' ? \`<span class="tag">\${esc(tag)}</span>\` : ''}</h2>
            <div class="detail-meta">
              <strong>Mobile:</strong> \${esc(c.mobile)}
              \${c.email ? ' · <strong>Email:</strong> ' + esc(c.email) : ''}
              \${c.address ? ' · <strong>Address:</strong> ' + esc(c.address) : ''}
            </div>
          </div>
          <button type="button" onclick="window.print()" class="btn btn-dark no-print">Print Patient Record</button>
        </div>
        <div class="detail-body">
          <div class="section-lbl">Prescription History (\${rxs.length})</div>
          \${rxs.length ? rxs.map((r, i) => \`
            <div class="rx-card \${i === 0 ? 'latest' : ''}">
              <div class="rx-top">
                <div>
                  <span class="rx-date">\${esc(r.visit_date)}</span>
                  \${i === 0 ? '<span class="rx-badge">Latest</span>' : ''}
                </div>
                <div class="rx-doc">\${r.doctor ? 'Optometrist / Dr: <strong>' + esc(r.doctor) + '</strong>' : ''}</div>
              </div>
              \${rxTableHtml(r)}
              <div class="rx-foot">
                <span><strong>PD:</strong> \${r.pd ? esc(r.pd) + ' mm' : '—'}</span>
                \${r.notes ? '<span><strong>Notes:</strong> ' + esc(r.notes) + '</span>' : ''}
              </div>
            </div>
          \`).join('') : '<div class="empty-state">No prescriptions recorded for this patient.</div>'}
        </div>\`;
    }

    function renderDirectory() {
      const dir = document.getElementById('allDirectory');
      dir.innerHTML = DATA.map((c, idx) => {
        const tag = fmtAgeSex(c.age, c.gender);
        const rxs = c.prescriptions || [];
        return \`
          <div class="dir-patient">
            <div style="display:flex;justify-content:space-between;align-items:baseline;border-bottom:1px solid #e7e5e4;padding-bottom:10px;margin-bottom:12px;">
              <div>
                <strong style="font-size:16px;">\${idx + 1}. \${esc(c.name)}</strong>
                \${tag !== '—' ? \`<span class="tag">\${esc(tag)}</span>\` : ''}
                <span style="font-size:12px;color:#57534e;margin-left:10px;">\${esc(c.mobile)} \${c.address ? '· ' + esc(c.address) : ''}</span>
              </div>
              <span style="font-size:11px;color:#78716c;letter-spacing:0.1em;">\${esc(c.code)}</span>
            </div>
            \${rxs.length ? rxs.map(r => \`
              <div style="margin-bottom:12px;">
                <div style="font-size:12px;font-weight:600;margin-bottom:4px;">Exam Date: \${esc(r.visit_date)} \${r.doctor ? '· Dr. ' + esc(r.doctor) : ''} \${r.pd ? '· PD: ' + esc(r.pd) + ' mm' : ''}</div>
                \${rxTableHtml(r)}
                \${r.notes ? '<div style="font-size:11px;color:#57534e;margin-top:4px;"><strong>Notes:</strong> ' + esc(r.notes) + '</div>' : ''}
              </div>
            \`).join('') : '<div style="font-size:12px;color:#a8a29e;">No prescriptions recorded.</div>'}
          </div>\`;
      }).join('');
    }

    document.getElementById('search').addEventListener('input', renderList);
    document.getElementById('customerList').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-id]');
      if (!btn) return;
      selectedId = Number(btn.dataset.id);
      renderList();
      renderDetail();
    });
    document.getElementById('toggleViewBtn').addEventListener('click', (e) => {
      directoryMode = !directoryMode;
      document.body.classList.toggle('directory-mode', directoryMode);
      e.target.textContent = directoryMode ? 'Interactive Split View' : 'View Full Ledger';
      if (directoryMode) renderDirectory();
    });

    renderList();
    renderDetail();
  </script>
</body>
</html>`;

    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Disposition': `attachment; filename="Modern-Optical-Archive-${exportDate}.html"`,
    });
    return res.end(htmlArchive);
  }

  // GET /api/export.csv and /api/export.xls (Owner only)
  if ((parts[0] === 'export.csv' || parts[0] === 'export.xls') && method === 'GET') {
    if (currentUser.role !== 'owner') {
      throw new HttpError(403, 'Owner access required for bulk ledger export.');
    }
    console.log(`[Export] Full ledger exported as ${parts[0] === 'export.xls' ? 'Excel' : 'CSV'} by @${currentUser.username} (${currentUser.name})`);
    let rows = [];
    if (USE_SUPABASE) {
      const data = await fetchAllSupabaseCustomersForCsv();
      for (const c of (data || [])) {
        const rxs = c.prescriptions && c.prescriptions.length ? c.prescriptions : [{}];
        for (const p of rxs) {
          rows.push({
            cid: c.id,
            name: c.name,
            age: c.age,
            gender: c.gender,
            mobile: c.mobile,
            email: c.email,
            address: c.address,
            created_at: c.created_at,
            ...p
          });
        }
      }
    } else {
      rows = db.prepare(`
        SELECT c.id AS cid, c.name, c.age, c.gender, c.mobile, c.email, c.address, c.created_at, p.*
        FROM customers c LEFT JOIN prescriptions p ON p.customer_id = c.id
        ORDER BY c.id, p.visit_date DESC`).all();
    }
    const head = ['Customer ID', 'Name', 'Age', 'Gender', 'Age/Sex', 'Mobile', 'Email', 'Address', ...RX_COLS];
    const ageSexOf = (r) => (r.age != null && r.age !== '') ? (r.gender ? `${r.age}y/${r.gender}` : `${r.age}y`) : (r.gender || '');

    if (parts[0] === 'export.xls') {
      // Excel-friendly workbook (HTML table): readable headers, set column widths, phone numbers and dates kept as text
      const nice = ['Customer ID', 'Name', 'Age', 'Gender', 'Age/Sex', 'Mobile', 'Email', 'Address', 'Exam Date', 'Doctor',
        'OD SPH', 'OD CYL', 'OD AXIS', 'OD ADD', 'OD BCVA', 'OS SPH', 'OS CYL', 'OS AXIS', 'OS ADD', 'OS BCVA', 'PD (mm)', 'Notes'];
      const widths = [105, 150, 45, 55, 65, 100, 190, 190, 90, 130, 65, 65, 65, 65, 65, 65, 65, 65, 65, 65, 65, 260];
      const textCols = new Set([0, 5, 8]); // ID, mobile, exam date -> text so Excel never turns them into 9.86E+09 or ####
      const xe = (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      const safe = (v) => (typeof v === 'string' && /^[=+\-@\t\r]/.test(v)) ? `'${v}` : v;
      const bodyRows = rows.map((r) => {
        const vals = [customerCode(r), r.name, r.age, r.gender, ageSexOf(r), r.mobile, r.email, r.address, ...RX_COLS.map((k) => r[k])];
        return '<tr>' + vals.map((v, i) => {
          const style = textCols.has(i) ? ' style="mso-number-format:\'\\@\'"' : '';
          return `<td${style}>${xe(safe(v))}</td>`;
        }).join('') + '</tr>';
      }).join('\n');
      const html = '<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel">'
        + '<head><meta charset="utf-8"><style>'
        + 'table{border-collapse:collapse;font-family:Calibri,Arial,sans-serif;font-size:11pt}'
        + 'th{background:#1c1917;color:#fff;font-weight:bold;text-align:left;padding:6px 8px;border:1px solid #444}'
        + 'td{padding:4px 8px;border:1px solid #d6d3d1;vertical-align:top;text-align:left}'
        + '</style></head><body><table>'
        + '<colgroup>' + widths.map((w) => `<col width="${w}">`).join('') + '</colgroup>'
        + '<tr>' + nice.map((h) => `<th>${xe(h)}</th>`).join('') + '</tr>\n'
        + bodyRows + '</table></body></html>';
      res.writeHead(200, {
        'Content-Type': 'application/vnd.ms-excel; charset=utf-8',
        'Content-Disposition': 'attachment; filename="modern-optical-customers.xls"',
      });
      return res.end('\uFEFF' + html);
    }

    const lines = [head.join(',')].concat(rows.map((r) => {
      return [customerCode(r), r.name, r.age, r.gender, ageSexOf(r), r.mobile, r.email, r.address, ...RX_COLS.map((k) => r[k])].map(csvCell).join(',');
    }));
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="modern-optical-customers.csv"',
    });
    return res.end('\uFEFF' + lines.join('\r\n'));
  }
  throw new HttpError(404, 'Unknown API route.');
}

function readJson(req, maxBytes = 2e6) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > maxBytes) {
        reject(new HttpError(413, 'Payload too large.'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      try {
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new HttpError(400, 'Invalid JSON.'));
      }
    });
  });
}
function send(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

/* ---------- static files ---------- */
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webp': 'image/webp',
};
const PUBLIC_FILES = new Set(['/index.html', '/portal.html', '/portal.js']);

function serveStatic(res, pathname) {
  if (pathname === '/') pathname = '/index.html';
  if (pathname === '/favicon.ico') pathname = '/assets/favicon-48.png';
  // Friendly shortcuts without .html: /portal, /login, /admin, /staff
  if (['/portal', '/login', '/admin', '/staff'].includes(pathname.toLowerCase())) {
    pathname = '/portal.html';
  }
  const decoded = decodeURIComponent(pathname);
  // Only expose the website files and the assets folder — never server.js or data/.
  if (!PUBLIC_FILES.has(decoded) && !decoded.startsWith('/assets/')) {
    res.writeHead(404); return res.end('Not found');
  }
  const file = path.join(ROOT, decoded);
  if (!file.startsWith(ROOT + path.sep)) { res.writeHead(403); return res.end('Forbidden'); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    const ext = path.extname(file).toLowerCase();
    const isImage = ['.jpg', '.jpeg', '.png', '.webp', '.svg', '.ico'].includes(ext);
    const isProtectedHtml = decoded === '/portal.html';
    const cacheControl = isProtectedHtml
      ? 'no-store, no-cache, must-revalidate, max-age=0'
      : (isImage ? 'public, max-age=86400, stale-while-revalidate=604800' : 'no-cache');
    const headers = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': cacheControl,
    };
    if (isProtectedHtml) {
      headers['Pragma'] = 'no-cache';
      headers['Expires'] = '0';
    }
    res.writeHead(200, headers);
    res.end(buf);
  });
}

const server = http.createServer(async (req, res) => {
  // Production security headers
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');

  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) await api(req, res, url);
    else serveStatic(res, url.pathname);
  } catch (e) {
    const status = e.status || 500;
    if (status === 500) console.error('[Server Error]', e);
    if (!res.headersSent) send(res, status, { error: status === 500 ? 'Server error.' : e.message });
  }
});

if (require.main === module) {
  server.listen(PORT, HOST, async () => {
    try {
      await ensureInitialOwner();
    } catch (e) {
      console.error('[Auth] Error initializing owner account:', e);
    }
    // Purge expired sessions once on startup and then hourly
    auth.purgeExpiredSessions(Date.now()).catch(() => {});
    setInterval(() => {
      auth.purgeExpiredSessions(Date.now()).catch(() => {});
    }, 3600 * 1000).unref();

    console.log(`\n==================================================`);
    console.log(` Modern Optical Server`);
    console.log(`--------------------------------------------------`);
    console.log(` Environment:   ${IS_PROD ? 'Production' : 'Development'}`);
    console.log(` Listening on:  http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
    console.log(` Staff portal:  http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}/portal.html`);
    console.log(` Health check:  http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}/api/health`);
    console.log(` Database:      ${USE_SUPABASE ? 'Supabase Cloud' : 'Local SQLite'}`);
    console.log(`==================================================\n`);
  });

  // Process-level safety net
  process.on('unhandledRejection', (reason) => {
    console.error('[Unhandled Rejection]', reason);
  });

  // Graceful termination for Docker, Kubernetes, Render, Railway
  function gracefulShutdown(signal) {
    console.log(`\nReceived ${signal}. Shutting down gracefully...`);
    server.close(() => {
      try { db.close(); } catch (_) {}
      console.log('Server and database connections successfully closed.');
      process.exit(0);
    });
    setTimeout(() => {
      console.error('Forced shutdown due to timeout.');
      process.exit(1);
    }, 5000).unref();
  }

  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));
}

module.exports = {
  server,
  db,
  auth,
  showcase,
  DEFAULT_SHOWCASE,
  cleanRx,
  cleanCustomer,
  cleanPower,
  cleanAxis,
  customerCode,
  csvCell,
  parseId,
  hashPassword,
  verifyPassword,
  runIdempotent
};
