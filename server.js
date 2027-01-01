/*
 * Veil Tag backend
 * -----------------
 * - Admin web panel (/admin) protected by a password that is only stored as a scrypt hash
 *   in the ADMIN_PASSWORD_HASH environment variable (never in this source code).
 * - Entitlement / anti-cheat check for the Unity game client (/api/check):
 *     * rooted device -> permanent ban (reason: cheating)
 *     * unknown keystore (signing cert SHA-256 not uploaded in admin panel) -> permanent ban
 *     * old version -> "update your game" response
 * - Moderator allowlist (player IDs added in the admin panel get a signed mod token)
 * - Moderator actions: ban players, send server announcements (current server or all servers)
 * - Announcements feed + YouTube music resolver for the Stump music player
 *
 * Storage: PostgreSQL (DATABASE_URL) -> GitHub JSON store (GITHUB_TOKEN) -> in-memory fallback.
 */

require('dotenv').config();
const express = require('express');
const crypto = require('crypto');
const path = require('path');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');

const app = express();
app.use(express.json({ limit: '2mb' }));
app.set('trust proxy', 1);

const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret-change-me';
const ADMIN_PASSWORD_HASH = process.env.ADMIN_PASSWORD_HASH || '';
const DISCORD_INVITE = process.env.DISCORD_INVITE || 'discord.gg/PraCB7RQxH';
const BAN_MESSAGE_CHEATING =
  'You have been banned for cheating.\nIf you think this was false, join the discord: ' + DISCORD_INVITE;

// ---------------------------------------------------------------------------
// storage layer (Postgres or in-memory fallback)
// ---------------------------------------------------------------------------

function createMemoryStore() {
  const data = { builds: [], bans: [], mods: [], announcements: [], nextId: 1 };
  const id = () => data.nextId++;
  return {
    kind: 'memory',
    async init() {},
    async listBuilds() {
      return data.builds.slice().sort((a, b) => b.version_code - a.version_code);
    },
    async addBuild(b) {
      const row = Object.assign({ id: id(), active: true, created_at: new Date().toISOString() }, b);
      data.builds.push(row);
      return row;
    },
    async deleteBuild(buildId) {
      data.builds = data.builds.filter((b) => String(b.id) !== String(buildId));
    },
    async listBans() {
      return data.bans.slice().sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    },
    async addBan(ban) {
      if (ban.player_id && data.bans.some((b) => b.player_id === ban.player_id && !b.expires_at)) return;
      const row = Object.assign(
        { id: id(), permanent: true, created_at: new Date().toISOString(), expires_at: null },
        ban
      );
      data.bans.push(row);
      return row;
    },
    async deleteBan(banId) {
      data.bans = data.bans.filter((b) => String(b.id) !== String(banId));
    },
    async findActiveBan(keys) {
      const now = Date.now();
      return (
        data.bans.find((b) => {
          if (b.expires_at && new Date(b.expires_at).getTime() < now) return false;
          return (
            (b.player_id && keys.playerId && String(b.player_id).toLowerCase() === keys.playerId) ||
            (b.ovur_id && keys.ovurId && String(b.ovur_id).toLowerCase() === keys.ovurId) ||
            (b.device_id && keys.deviceId && b.device_id === keys.deviceId) ||
            (b.keystore_sha256 && keys.keystoreSha256 && b.keystore_sha256 === keys.keystoreSha256)
          );
        }) || null
      );
    },
    async listMods() {
      return data.mods.slice();
    },
    async addMod(playerId, note) {
      if (data.mods.some((m) => m.player_id === playerId)) return;
      data.mods.push({ id: id(), player_id: playerId, note: note || '', added_at: new Date().toISOString() });
    },
    async removeMod(playerId) {
      data.mods = data.mods.filter((m) => m.player_id !== playerId);
    },
    async isMod(ids) {
      const list = Array.isArray(ids) ? ids : [ids];
      return data.mods.some((m) => list.indexOf(String(m.player_id).toLowerCase()) !== -1);
    },
    async listAnnouncements(server) {
      const now = Date.now();
      return data.announcements
        .filter(
          (a) =>
            new Date(a.expires_at).getTime() > now &&
            (a.target_server === '*' || a.target_server === server)
        )
        .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    },
    async listAllAnnouncements() {
      return data.announcements.slice();
    },
    async addAnnouncement(a) {
      const row = Object.assign({ id: id(), target_server: '*', created_at: new Date().toISOString() }, a);
      data.announcements.push(row);
      return row;
    },
    async deleteAnnouncement(annId) {
      data.announcements = data.announcements.filter((a) => String(a.id) !== String(annId));
    },
  };
}

// GitHub-backed JSON store: persists the same data as the memory store in a file inside the
// repo (on a separate branch so writes never trigger production deployments). No database needed.
function createGithubStore(opts) {
  const token = opts.token;
  const repo = opts.repo || 'swap764/veiltag-backend';
  const branch = opts.branch || 'data';
  const filePath = 'data/store.json';
  const api = 'https://api.github.com';
  let data = { builds: [], bans: [], mods: [], announcements: [], nextId: 1 };
  let sha = null;
  let loadedAt = 0;
  let loading = null;
  const id = () => data.nextId++;

  function normalize() {
    ['builds', 'bans', 'mods', 'announcements'].forEach((k) => {
      if (!Array.isArray(data[k])) data[k] = [];
    });
    let max = 0;
    ['builds', 'bans', 'mods', 'announcements'].forEach((k) => {
      data[k].forEach((row) => {
        const n = Number(row && row.id);
        if (Number.isFinite(n) && n > max) max = n;
      });
    });
    if (!Number.isFinite(Number(data.nextId)) || Number(data.nextId) <= max) data.nextId = max + 1;
  }

  async function gh(method, url, body) {
    const r = await fetch(api + url, {
      method,
      headers: {
        Authorization: 'Bearer ' + token,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'veiltag-backend',
        'Content-Type': 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch (e) {
      json = null;
    }
    return { status: r.status, json, text };
  }

  async function ensureBranch() {
    const r = await gh('GET', `/repos/${repo}/git/ref/heads/${branch}`);
    if (r.status === 200) return;
    const main = await gh('GET', `/repos/${repo}/git/ref/heads/main`);
    const shaMain = main.json && main.json.object && main.json.object.sha;
    if (!shaMain) return;
    await gh('POST', `/repos/${repo}/git/refs`, { ref: 'refs/heads/' + branch, sha: shaMain });
  }

  async function load(force) {
    if (!force && loadedAt && Date.now() - loadedAt < 2000) return;
    if (loading) {
      try {
        await loading;
      } catch (e) {}
      if (!force) return;
    }
    loading = (async () => {
      const r = await gh('GET', `/repos/${repo}/contents/${filePath}?ref=${branch}`);
      if (r.status === 200 && r.json && r.json.content) {
        try {
          const parsed = JSON.parse(Buffer.from(r.json.content, 'base64').toString('utf8'));
          data = Object.assign({ builds: [], bans: [], mods: [], announcements: [], nextId: 1 }, parsed);
          sha = r.json.sha;
        } catch (e) {
          console.error('GitHub store parse error:', e.message);
        }
      } else if (r.status === 404) {
        sha = null;
      } else {
        console.error('GitHub store load failed:', r.status, (r.text || '').slice(0, 160));
      }
      normalize();
      loadedAt = Date.now();
    })();
    try {
      await loading;
    } finally {
      loading = null;
    }
  }

  async function save() {
    normalize();
    const content = Buffer.from(JSON.stringify(data, null, 2), 'utf8').toString('base64');
    for (let attempt = 0; attempt < 3; attempt++) {
      const body = { message: 'store: update ' + new Date().toISOString(), content, branch };
      if (sha) body.sha = sha;
      const r = await gh('PUT', `/repos/${repo}/contents/${filePath}`, body);
      if (r.status === 200 || r.status === 201) {
        if (r.json && r.json.content && r.json.content.sha) sha = r.json.content.sha;
        return;
      }
      if (r.status === 409 || r.status === 422) {
        await load(true);
        continue;
      }
      throw new Error('GitHub store save failed: ' + r.status + ' ' + (r.text || '').slice(0, 200));
    }
  }

  async function mutate(fn) {
    await load(true);
    const res = fn();
    await save();
    return res;
  }

  return {
    kind: 'github',
    async init() {
      await ensureBranch();
      await load(true);
    },
    async listBuilds() {
      await load(false);
      return data.builds.slice().sort((a, b) => b.version_code - a.version_code);
    },
    async addBuild(b) {
      return mutate(() => {
        const row = Object.assign({ id: id(), active: true, created_at: new Date().toISOString() }, b);
        data.builds.push(row);
        return row;
      });
    },
    async deleteBuild(buildId) {
      return mutate(() => {
        data.builds = data.builds.filter((b) => String(b.id) !== String(buildId));
      });
    },
    async listBans() {
      await load(false);
      return data.bans.slice().sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    },
    async addBan(ban) {
      return mutate(() => {
        if (ban.player_id && data.bans.some((b) => b.player_id === ban.player_id && !b.expires_at)) return;
        if (ban.ovur_id && data.bans.some((b) => b.ovur_id === ban.ovur_id && !b.expires_at)) return;
        const row = Object.assign(
          { id: id(), permanent: true, created_at: new Date().toISOString(), expires_at: null },
          ban
        );
        data.bans.push(row);
        return row;
      });
    },
    async deleteBan(banId) {
      return mutate(() => {
        data.bans = data.bans.filter((b) => String(b.id) !== String(banId));
      });
    },
    async findActiveBan(keys) {
      await load(false);
      const now = Date.now();
      return (
        data.bans.find((b) => {
          if (b.expires_at && new Date(b.expires_at).getTime() < now) return false;
          return (
            (b.player_id && keys.playerId && String(b.player_id).toLowerCase() === keys.playerId) ||
            (b.ovur_id && keys.ovurId && String(b.ovur_id).toLowerCase() === keys.ovurId) ||
            (b.device_id && keys.deviceId && b.device_id === keys.deviceId) ||
            (b.keystore_sha256 && keys.keystoreSha256 && b.keystore_sha256 === keys.keystoreSha256)
          );
        }) || null
      );
    },
    async listMods() {
      await load(false);
      return data.mods.slice();
    },
    async addMod(playerId, note) {
      return mutate(() => {
        const existing = data.mods.find((m) => m.player_id === playerId);
        if (existing) {
          existing.note = note || '';
          return;
        }
        data.mods.push({ id: id(), player_id: playerId, note: note || '', added_at: new Date().toISOString() });
      });
    },
    async removeMod(playerId) {
      return mutate(() => {
        data.mods = data.mods.filter((m) => m.player_id !== playerId);
      });
    },
    async isMod(ids) {
      await load(false);
      const list = (Array.isArray(ids) ? ids : [ids]).filter(Boolean).map((x) => String(x).toLowerCase());
      if (!list.length) return false;
      return data.mods.some((m) => list.indexOf(String(m.player_id).toLowerCase()) !== -1);
    },
    async listAnnouncements(server) {
      await load(false);
      const now = Date.now();
      return data.announcements
        .filter(
          (a) => new Date(a.expires_at).getTime() > now && (a.target_server === '*' || a.target_server === server)
        )
        .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    },
    async listAllAnnouncements() {
      await load(false);
      return data.announcements.slice();
    },
    async addAnnouncement(a) {
      return mutate(() => {
        const row = Object.assign({ id: id(), target_server: '*', created_at: new Date().toISOString() }, a);
        data.announcements.push(row);
        return row;
      });
    },
    async deleteAnnouncement(annId) {
      return mutate(() => {
        data.announcements = data.announcements.filter((a) => String(a.id) !== String(annId));
      });
    },
  };
}

function createPgStore(pool) {
  return {
    kind: 'postgres',
    async init() {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS builds (
          id SERIAL PRIMARY KEY,
          version_code INTEGER NOT NULL,
          version_name TEXT NOT NULL,
          keystore_sha256 TEXT NOT NULL,
          apk_sha256 TEXT,
          download_url TEXT,
          min_version_code INTEGER NOT NULL DEFAULT 1,
          active BOOLEAN NOT NULL DEFAULT TRUE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE IF NOT EXISTS bans (
          id SERIAL PRIMARY KEY,
          player_id TEXT,
          ovur_id TEXT,
          username TEXT,
          device_id TEXT,
          keystore_sha256 TEXT,
          reason TEXT NOT NULL,
          permanent BOOLEAN NOT NULL DEFAULT TRUE,
          banned_by TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          expires_at TIMESTAMPTZ
        );
        ALTER TABLE bans ADD COLUMN IF NOT EXISTS ovur_id TEXT;
        CREATE TABLE IF NOT EXISTS mods (
          id SERIAL PRIMARY KEY,
          player_id TEXT NOT NULL UNIQUE,
          note TEXT,
          added_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE IF NOT EXISTS announcements (
          id SERIAL PRIMARY KEY,
          message TEXT NOT NULL,
          target_server TEXT NOT NULL DEFAULT '*',
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          expires_at TIMESTAMPTZ NOT NULL
        );
      `);
    },
    async listBuilds() {
      const r = await pool.query('SELECT * FROM builds ORDER BY version_code DESC');
      return r.rows;
    },
    async addBuild(b) {
      const r = await pool.query(
        `INSERT INTO builds (version_code, version_name, keystore_sha256, apk_sha256, download_url, min_version_code, active)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [
          b.version_code,
          b.version_name,
          b.keystore_sha256,
          b.apk_sha256 || null,
          b.download_url || null,
          b.min_version_code || 1,
          b.active !== false,
        ]
      );
      return r.rows[0];
    },
    async deleteBuild(buildId) {
      await pool.query('DELETE FROM builds WHERE id = $1', [buildId]);
    },
    async listBans() {
      const r = await pool.query('SELECT * FROM bans ORDER BY created_at DESC');
      return r.rows;
    },
    async addBan(ban) {
      const r = await pool.query(
        `INSERT INTO bans (player_id, ovur_id, username, device_id, keystore_sha256, reason, permanent, banned_by, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
        [
          ban.player_id || null,
          ban.ovur_id || null,
          ban.username || null,
          ban.device_id || null,
          ban.keystore_sha256 || null,
          ban.reason || 'cheating',
          ban.permanent !== false,
          ban.banned_by || null,
          ban.expires_at || null,
        ]
      );
      return r.rows[0];
    },
    async deleteBan(banId) {
      await pool.query('DELETE FROM bans WHERE id = $1', [banId]);
    },
    async findActiveBan(keys) {
      const r = await pool.query(
        `SELECT * FROM bans
         WHERE (expires_at IS NULL OR expires_at > NOW())
           AND (
             ($1::text IS NOT NULL AND player_id = $1)
             OR ($2::text IS NOT NULL AND ovur_id = $2)
             OR ($3::text IS NOT NULL AND device_id = $3)
             OR ($4::text IS NOT NULL AND keystore_sha256 = $4)
           )
         LIMIT 1`,
        [keys.playerId || null, keys.ovurId || null, keys.deviceId || null, keys.keystoreSha256 || null]
      );
      return r.rows[0] || null;
    },
    async listMods() {
      const r = await pool.query('SELECT * FROM mods ORDER BY added_at DESC');
      return r.rows;
    },
    async addMod(playerId, note) {
      await pool.query(
        'INSERT INTO mods (player_id, note) VALUES ($1,$2) ON CONFLICT (player_id) DO UPDATE SET note = EXCLUDED.note',
        [playerId, note || '']
      );
    },
    async removeMod(playerId) {
      await pool.query('DELETE FROM mods WHERE player_id = $1', [playerId]);
    },
    async isMod(ids) {
      const list = (Array.isArray(ids) ? ids : [ids]).filter(Boolean);
      if (!list.length) return false;
      const r = await pool.query('SELECT 1 FROM mods WHERE player_id = ANY($1::text[]) LIMIT 1', [list]);
      return r.rowCount > 0;
    },
    async listAnnouncements(server) {
      const r = await pool.query(
        `SELECT * FROM announcements
         WHERE expires_at > NOW() AND (target_server = '*' OR target_server = $1)
         ORDER BY created_at DESC LIMIT 5`,
        [server || '']
      );
      return r.rows;
    },
    async listAllAnnouncements() {
      const r = await pool.query('SELECT * FROM announcements ORDER BY created_at DESC LIMIT 50');
      return r.rows;
    },
    async addAnnouncement(a) {
      const r = await pool.query(
        'INSERT INTO announcements (message, target_server, expires_at) VALUES ($1,$2,$3) RETURNING *',
        [a.message, a.target_server || '*', a.expires_at]
      );
      return r.rows[0];
    },
    async deleteAnnouncement(annId) {
      await pool.query('DELETE FROM announcements WHERE id = $1', [annId]);
    },
  };
}

const pool = process.env.DATABASE_URL
  ? new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.PGSSL === 'false' ? false : { rejectUnauthorized: false },
      max: 3,
      idleTimeoutMillis: 10000,
      connectionTimeoutMillis: 8000,
    })
  : null;
if (pool) {
  pool.on('error', (e) => console.error('PG pool error:', e.message));
}
const store = pool
  ? createPgStore(pool)
  : process.env.GITHUB_TOKEN
  ? createGithubStore({
      token: process.env.GITHUB_TOKEN,
      repo: process.env.GITHUB_STORE_REPO || 'swap764/veiltag-backend',
      branch: process.env.GITHUB_STORE_BRANCH || 'data',
    })
  : createMemoryStore();

// make sure tables exist before the first query (serverless cold starts)
let initPromise = null;
function ensureInit() {
  if (!initPromise) {
    initPromise = Promise.resolve()
      .then(() => store.init())
      .catch((e) => {
        console.error('DB init failed:', e.message);
        initPromise = null;
      });
  }
  return initPromise;
}
app.use((req, res, next) => {
  ensureInit().then(() => next());
});

// ---------------------------------------------------------------------------
// auth helpers
// ---------------------------------------------------------------------------

function verifyAdminPassword(password) {
  if (!ADMIN_PASSWORD_HASH || typeof password !== 'string') return false;
  const parts = ADMIN_PASSWORD_HASH.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const salt = Buffer.from(parts[1], 'hex');
  const expected = Buffer.from(parts[2], 'hex');
  const actual = crypto.scryptSync(password, salt, expected.length);
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function signToken(payload, expiresIn) {
  return jwt.sign(payload, JWT_SECRET, { expiresIn });
}

function readBearer(req) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Bearer ')) return null;
  try {
    return jwt.verify(h.slice(7), JWT_SECRET);
  } catch (e) {
    return null;
  }
}

function requireAdmin(req, res, next) {
  const tok = readBearer(req);
  if (!tok || tok.role !== 'admin') return res.status(401).json({ ok: false, error: 'unauthorized' });
  next();
}

function requireMod(req, res, next) {
  const tok = readBearer(req);
  if (!tok || tok.role !== 'mod') return res.status(401).json({ ok: false, error: 'unauthorized' });
  req.mod = tok;
  next();
}

// ---------------------------------------------------------------------------
// admin panel + auth
// ---------------------------------------------------------------------------

app.get('/admin', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});
app.use('/admin-assets', express.static(path.join(__dirname, 'public')));

app.post('/api/admin/login', (req, res) => {
  const password = req.body && req.body.password;
  if (!verifyAdminPassword(password)) {
    return res.status(401).json({ ok: false, error: 'Wrong password' });
  }
  const token = signToken({ role: 'admin' }, '12h');
  res.json({ ok: true, token });
});

// server-side Ovur Cloud client API relay (used for tooling/tests from a different egress IP)
app.post('/api/admin/ovur-proxy', requireAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    const p = String(b.path || '');
    const allowed = [
      '/api/client/challenge',
      '/api/client/register',
      '/api/client/login',
      '/api/client/ping',
      '/api/client/connection',
      '/api/client/sdk',
      '/api/client/motd',
    ];
    if (allowed.indexOf(p) === -1) return res.status(400).json({ ok: false, error: 'path not allowed' });
    const method = String(b.method || 'POST').toUpperCase() === 'GET' ? 'GET' : 'POST';
    const url =
      'https://ovur.cloud' + p + (p.indexOf('?') >= 0 ? '&' : '?') + 'app_id=' + encodeURIComponent(String(b.appId || process.env.OVUR_APP_ID || 'tf5bgm44jbgnnh40'));
    const headers = { 'Content-Type': 'application/json' };
    if (b.playerToken) headers['Authorization'] = 'Bearer ' + b.playerToken;
    const r = await fetch(url, {
      method,
      headers,
      body: method === 'POST' ? JSON.stringify(b.payload || {}) : undefined,
    });
    const text = await r.text();
    res.status(r.status).type('application/json').send(text);
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ---------------------------------------------------------------------------
// game: entitlement / anti-cheat check
// ---------------------------------------------------------------------------

app.post('/api/check', async (req, res) => {
  try {
    const b = req.body || {};
    const keys = {
      playerId: String(b.playerId || '').trim().toLowerCase(),
      ovurId: String(b.ovurId || '').trim().toLowerCase(),
      deviceId: String(b.deviceId || ''),
      keystoreSha256: String(b.keystoreSha256 || '').toLowerCase(),
    };
    const username = String(b.username || 'unknown');
    const server = String(b.server || '');

    // already banned?
    const existingBan = await store.findActiveBan(keys);
    if (existingBan) {
      return res.json({
        ok: false,
        banned: true,
        reason: existingBan.reason || 'cheating',
        message: BAN_MESSAGE_CHEATING,
        discord: DISCORD_INVITE,
      });
    }

    // rooted / jailbroken headset or client tampering -> permanent ban for cheating
    if (b.rooted === true || b.tampered === true) {
      await store.addBan({
        player_id: keys.playerId || null,
        ovur_id: keys.ovurId || null,
        username,
        device_id: keys.deviceId || null,
        reason: b.tampered === true ? 'cheating (client tampered)' : 'cheating (rooted device)',
        permanent: true,
        banned_by: 'anti-cheat',
      });
      return res.json({
        ok: false,
        banned: true,
        reason: 'cheating',
        message: BAN_MESSAGE_CHEATING,
        discord: DISCORD_INVITE,
      });
    }

    const builds = await store.listBuilds();
    const versionCode = Number(b.versionCode || 0);

    if (builds.length > 0) {
      // entitlement: the app's signing certificate (keystore) SHA-256 must be an uploaded build
      const knownKeystore = builds.some(
        (x) => String(x.keystore_sha256 || '').toLowerCase() === keys.keystoreSha256 && keys.keystoreSha256
      );
      if (!knownKeystore) {
        await store.addBan({
          player_id: keys.playerId || null,
          ovur_id: keys.ovurId || null,
          username,
          device_id: keys.deviceId || null,
          keystore_sha256: keys.keystoreSha256 || null,
          reason: 'cheating (failed entitlement check)',
          permanent: true,
          banned_by: 'anti-cheat',
        });
        return res.json({
          ok: false,
          banned: true,
          reason: 'cheating',
          message: BAN_MESSAGE_CHEATING,
          discord: DISCORD_INVITE,
        });
      }

      const minVersion = Math.max(...builds.map((x) => Number(x.min_version_code || x.version_code || 0)));
      const latest = builds[0];
      if (versionCode < minVersion) {
        return res.json({
          ok: false,
          outdated: true,
          minVersionCode: minVersion,
          latestVersion: latest ? latest.version_name : '',
          message:
            'You are on an old version of the game. Please update your game to version ' +
            (latest ? latest.version_name : minVersion) +
            '.',
        });
      }
    }

    // moderator access? match by Ovur Cloud player ID or legacy player ID
    const modIds = [keys.ovurId, keys.playerId].filter(Boolean);
    const isMod = await store.isMod(modIds);
    const modToken = isMod
      ? signToken({ role: 'mod', playerId: keys.ovurId || keys.playerId, ovurId: keys.ovurId || null }, '12h')
      : null;
    const announcements = await store.listAnnouncements(server);

    res.json({
      ok: true,
      isMod,
      modToken,
      announcements: announcements.map((a) => ({
        message: a.message,
        targetServer: a.target_server,
        createdAt: a.created_at,
        expiresAt: a.expires_at,
      })),
    });
  } catch (e) {
    console.error('check error', e);
    res.status(500).json({ ok: false, error: 'server_error' });
  }
});

// ---------------------------------------------------------------------------
// announcements (game client)
// ---------------------------------------------------------------------------

app.get('/api/announcements', async (req, res) => {
  try {
    const server = String(req.query.server || '');
    const list = await store.listAnnouncements(server);
    res.json(list.map((a) => ({ message: a.message, targetServer: a.target_server, expiresAt: a.expires_at })));
  } catch (e) {
    res.status(500).json([]);
  }
});

// ---------------------------------------------------------------------------
// moderators
// ---------------------------------------------------------------------------

app.get('/api/mod/status', async (req, res) => {
  try {
    const playerId = String(req.query.playerId || '').trim().toLowerCase();
    const ovurId = String(req.query.ovurId || '').trim().toLowerCase();
    const ids = [ovurId, playerId].filter(Boolean);
    const isMod = await store.isMod(ids);
    res.json({
      isMod,
      modToken: isMod ? signToken({ role: 'mod', playerId: ovurId || playerId }, '12h') : null,
    });
  } catch (e) {
    res.status(500).json({ isMod: false });
  }
});

app.post('/api/mod/ban', requireMod, async (req, res) => {
  try {
    const b = req.body || {};
    await store.addBan({
      player_id: String(b.playerId || '').trim().toLowerCase() || null,
      ovur_id: String(b.ovurId || '').trim().toLowerCase() || null,
      username: b.username || null,
      device_id: b.deviceId || null,
      reason: String(b.reason || 'cheating'),
      permanent: b.permanent !== false,
      banned_by: 'mod:' + (req.mod.playerId || 'unknown'),
    });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: 'server_error' });
  }
});

app.post('/api/mod/announce', requireMod, async (req, res) => {
  try {
    const b = req.body || {};
    const message = String(b.message || '').trim();
    if (!message) return res.status(400).json({ ok: false, error: 'empty message' });
    const minutes = Math.max(1, Math.min(240, Number(b.minutes || 15)));
    await store.addAnnouncement({
      message,
      target_server: String(b.targetServer || '*'),
      expires_at: new Date(Date.now() + minutes * 60000).toISOString(),
    });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: 'server_error' });
  }
});

// ---------------------------------------------------------------------------
// admin API (admin token required)
// ---------------------------------------------------------------------------

app.get('/api/admin/builds', requireAdmin, async (req, res) => {
  res.json(await store.listBuilds());
});

app.post('/api/admin/builds', requireAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    if (!b.version_code || !b.version_name || !b.keystore_sha256) {
      return res.status(400).json({ ok: false, error: 'version_code, version_name and keystore_sha256 are required' });
    }
    const row = await store.addBuild({
      version_code: Number(b.version_code),
      version_name: String(b.version_name),
      keystore_sha256: String(b.keystore_sha256).toLowerCase().trim(),
      apk_sha256: b.apk_sha256 ? String(b.apk_sha256).toLowerCase().trim() : null,
      download_url: b.download_url || null,
      min_version_code: Number(b.min_version_code || b.version_code),
      active: b.active !== false,
    });
    res.json({ ok: true, build: row });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.delete('/api/admin/builds/:id', requireAdmin, async (req, res) => {
  await store.deleteBuild(req.params.id);
  res.json({ ok: true });
});

app.get('/api/admin/bans', requireAdmin, async (req, res) => {
  res.json(await store.listBans());
});

app.post('/api/admin/bans', requireAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    if (!b.player_id && !b.device_id && !b.keystore_sha256) {
      return res.status(400).json({ ok: false, error: 'give a player_id, device_id or keystore_sha256' });
    }
    await store.addBan({
      player_id: b.player_id || null,
      username: b.username || null,
      device_id: b.device_id || null,
      keystore_sha256: b.keystore_sha256 ? String(b.keystore_sha256).toLowerCase() : null,
      reason: b.reason || 'cheating',
      permanent: b.permanent !== false,
      banned_by: 'admin',
    });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.delete('/api/admin/bans/:id', requireAdmin, async (req, res) => {
  await store.deleteBan(req.params.id);
  res.json({ ok: true });
});

app.get('/api/admin/mods', requireAdmin, async (req, res) => {
  res.json(await store.listMods());
});

app.post('/api/admin/mods', requireAdmin, async (req, res) => {
  // Ovur Cloud player IDs are 32-char lowercase alphanumeric strings (legacy ids also accepted)
  const playerId = String((req.body || {}).player_id || '').trim().toLowerCase();
  if (!playerId) return res.status(400).json({ ok: false, error: 'player_id required' });
  if (!/^[a-z0-9_-]{6,64}$/.test(playerId)) {
    return res.status(400).json({ ok: false, error: 'invalid player ID format' });
  }
  await store.addMod(playerId, (req.body || {}).note || '');
  res.json({ ok: true });
});

app.delete('/api/admin/mods/:playerId', requireAdmin, async (req, res) => {
  await store.removeMod(String(req.params.playerId || '').trim().toLowerCase());
  res.json({ ok: true });
});

app.get('/api/admin/announcements', requireAdmin, async (req, res) => {
  res.json(await store.listAllAnnouncements());
});

app.post('/api/admin/announcements', requireAdmin, async (req, res) => {
  const b = req.body || {};
  const message = String(b.message || '').trim();
  if (!message) return res.status(400).json({ ok: false, error: 'message required' });
  const minutes = Math.max(1, Math.min(1440, Number(b.minutes || 15)));
  const row = await store.addAnnouncement({
    message,
    target_server: String(b.target_server || '*'),
    expires_at: new Date(Date.now() + minutes * 60000).toISOString(),
  });
  res.json({ ok: true, announcement: row });
});

app.delete('/api/admin/announcements/:id', requireAdmin, async (req, res) => {
  await store.deleteAnnouncement(req.params.id);
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// YouTube music resolver (used by the Stump music player)
// ---------------------------------------------------------------------------

app.get('/api/music/resolve', async (req, res) => {
  const url = String(req.query.url || '');
  if (!url) return res.status(400).json({ error: 'url required' });
  try {
    const ytdl = require('ytdl-core');
    if (!ytdl.validateURL(url)) return res.status(400).json({ error: 'not a valid youtube url' });
    const info = await ytdl.getInfo(url);
    const format = ytdl.chooseFormat(info.formats, { quality: 'highestaudio', filter: 'audioonly' });
    res.json({ streamUrl: format.url, title: info.videoDetails.title });
  } catch (e) {
    res.status(502).json({ error: 'could not resolve url: ' + e.message });
  }
});

app.get('/', (req, res) => {
  res.json({ name: 'Veil Tag backend', ok: true, adminPanel: '/admin', storage: store.kind });
});

if (require.main === module) {
  ensureInit().then(() => {
    app.listen(PORT, () => {
      console.log('Veil Tag backend listening on port ' + PORT + ' (' + store.kind + ' storage)');
    });
  });
}

// exported for serverless hosts (Vercel / Netlify functions)
module.exports = app;
