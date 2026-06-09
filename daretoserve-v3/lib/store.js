// lib/store.js
// ─────────────────────────────────────────────────────────────
// DATA LAYER (Railway / PostgreSQL)
//
// Same Store interface the app used on Netlify — only the insides
// changed (Netlify Blobs → Postgres). One table `kv(key text primary
// key, value jsonb)` keeps the key/value shape identical, so the rest
// of the app is untouched. (A future "proper" schema can replace this
// file without touching app code.)
// ─────────────────────────────────────────────────────────────

const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.PGSSL === 'disable' ? false : { rejectUnauthorized: false }
});

async function init() {
  await pool.query('CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value JSONB NOT NULL)');
}

async function get(key) {
  const r = await pool.query('SELECT value FROM kv WHERE key=$1', [key]);
  return r.rows.length ? r.rows[0].value : null;
}
async function set(key, value) {
  await pool.query(
    'INSERT INTO kv(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=$2',
    [key, value]
  );
  return value;
}
async function del(key) { await pool.query('DELETE FROM kv WHERE key=$1', [key]); }
async function list(prefix) {
  const r = await pool.query('SELECT value FROM kv WHERE key LIKE $1', [prefix + '%']);
  return r.rows.map((x) => x.value);
}

const Store = {
  init,
  getCampaign: () => get('campaign:current'),
  setCampaign: (cfg) => set('campaign:current', cfg),

  getDistrict: (id) => get('district:' + id),
  listDistricts: () => list('district:'),
  setDistrict: (d) => set('district:' + d.id, d),

  getBranch: (id) => get('branch:' + id),
  listBranches: () => list('branch:'),
  listBranchesByDistrict: async (districtId) =>
    (await list('branch:')).filter((b) => b.districtId === districtId),
  setBranch: (b) => set('branch:' + b.id, b),

  listOfficersByBranch: async (branchId) =>
    (await list('officer:')).filter((o) => o.branchId === branchId),
  setOfficer: (o) => set('officer:' + o.id, o),
  delOfficer: (id) => del('officer:' + id),

  getEntry: (branchId, date) => get('entry:' + branchId + ':' + date),
  setEntry: (e) => set('entry:' + e.branchId + ':' + e.date, e),
  listEntriesByBranch: async (branchId) => list('entry:' + branchId + ':'),
  listAllEntries: () => list('entry:'),

  getAuth: () => get('auth:config'),
  setAuth: (a) => set('auth:config', a),

  _get: get, _set: set, _del: del, _list: list
};

module.exports = { Store };
