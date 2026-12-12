// Vercel + Neon Postgres wiring. DATABASE_URL set in Vercel env (Neon pooled URL).
// The schema is ensured (CREATE TABLE IF NOT EXISTS + locations/items seed,
// zero rates) on first use per cold start, so a fresh Neon database works
// without anyone running scripts/migrate.mjs by hand. That manual step was
// the live 500: every DB-backed endpoint hit missing tables
// ("relation locations does not exist") while /health (no DB) stayed 200.
import pg from 'pg';
import { createPgStore } from './store-pg.mjs';
import { LOCATIONS, ITEMS } from './roster.mjs';

export function connectionString(env = process.env) {
  // Neon/Vercel integrations have used several names; accept them all.
  return env.DATABASE_URL || env.POSTGRES_URL || env.POSTGRES_PRISMA_URL
    || env.NEON_DATABASE_URL || '';
}

const TABLES = [
  ['locations', `CREATE TABLE locations (
     name TEXT PRIMARY KEY, province TEXT NOT NULL,
     kind TEXT NOT NULL CHECK (kind IN ('district','retail-city')))`],
  ['items', `CREATE TABLE items (
     name_en TEXT PRIMARY KEY, name_ur TEXT NOT NULL DEFAULT '',
     unit TEXT NOT NULL DEFAULT 'kg', category TEXT NOT NULL DEFAULT 'vegetables')`],
  ['snapshots', `CREATE TABLE snapshots (
     id SERIAL PRIMARY KEY,
     location TEXT NOT NULL REFERENCES locations(name),
     item TEXT NOT NULL REFERENCES items(name_en),
     variant TEXT NOT NULL DEFAULT '', place TEXT NOT NULL DEFAULT '',
     date DATE NOT NULL,
     wholesale DOUBLE PRECISION, retail_bazaar DOUBLE PRECISION,
     retail_mandi DOUBLE PRECISION, retail_auction DOUBLE PRECISION,
     source TEXT NOT NULL,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     UNIQUE (location, item, variant, date, source))`],
  `CREATE INDEX IF NOT EXISTS idx_snapshots_loc_date ON snapshots (location, date)`,
  `CREATE INDEX IF NOT EXISTS idx_snapshots_item_date ON snapshots (item, date)`,
  ['review_queue', `CREATE TABLE review_queue (
     id SERIAL PRIMARY KEY,
     item TEXT NOT NULL, district TEXT NOT NULL, price DOUBLE PRECISION NOT NULL,
     unit TEXT NOT NULL DEFAULT 'kg', kind TEXT NOT NULL DEFAULT 'retail',
     variant TEXT NOT NULL DEFAULT '', place TEXT NOT NULL DEFAULT '',
     source TEXT NOT NULL, date DATE NOT NULL, proposed_by TEXT NOT NULL,
     status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
     created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     decided_by TEXT, decided_at TIMESTAMPTZ)`],
  ['officers', `CREATE TABLE officers (
     username TEXT PRIMARY KEY, password_hash TEXT NOT NULL,
     district TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'head' CHECK (role IN ('head','manager')),
     officer_name TEXT NOT NULL DEFAULT '', designation TEXT NOT NULL DEFAULT '',
     issuing_authority TEXT NOT NULL DEFAULT '',
     status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','active','suspended','rejected')),
     assigned_places JSONB NOT NULL DEFAULT '[]'::jsonb,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now())`],
  ['officer_documents', `CREATE TABLE officer_documents (
     id SERIAL PRIMARY KEY, username TEXT NOT NULL REFERENCES officers(username),
     doc_type TEXT NOT NULL, doc_number_masked TEXT NOT NULL,
     doc_number_hash TEXT NOT NULL DEFAULT '', doc_number_last4 TEXT NOT NULL DEFAULT '',
     issuing_authority TEXT NOT NULL DEFAULT '',
     issue_date DATE NOT NULL, expiry_date DATE,
     scan_key TEXT, scan_mime TEXT,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now())`],
  ['officer_sessions', `CREATE TABLE officer_sessions (
     token_hash TEXT PRIMARY KEY, username TEXT NOT NULL, expires_at BIGINT NOT NULL)`],
  ['audit_log', `CREATE TABLE audit_log (
     id SERIAL PRIMARY KEY, username TEXT NOT NULL, district TEXT NOT NULL DEFAULT '',
     designation TEXT NOT NULL DEFAULT '', action TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '',
     created_at TIMESTAMPTZ NOT NULL DEFAULT now())`],
  ['meta', `CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)`],
  ['throttle_events', `CREATE TABLE throttle_events (
     id SERIAL PRIMARY KEY, kind TEXT NOT NULL, ip_hash TEXT NOT NULL, created_at BIGINT NOT NULL)`],
  `CREATE INDEX IF NOT EXISTS idx_throttle ON throttle_events (kind, ip_hash, created_at)`,
  ['rate_photos', `CREATE TABLE rate_photos (
     id SERIAL PRIMARY KEY, district TEXT NOT NULL, place TEXT NOT NULL,
     date DATE NOT NULL, source_label TEXT NOT NULL DEFAULT '',
     file_key TEXT NOT NULL, mime TEXT NOT NULL DEFAULT 'image/jpeg',
     status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','superseded')),
     uploaded_by TEXT NOT NULL DEFAULT '', decided_by TEXT, decided_at TIMESTAMPTZ,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now())`],
  ['uploads_blob', `CREATE TABLE uploads_blob (
     key TEXT PRIMARY KEY, mime TEXT, kind TEXT, data BYTEA NOT NULL,
     created_at TIMESTAMPTZ DEFAULT now())`],
];

// Idempotent: safe on an empty DB, on the migrated DB, and on every cold
// start. Seed is locations + items ONLY — zero rates, nothing invented.
export async function ensureSchema(query) {
  // Create only missing tables (checked via information_schema; the caller
  // holds an advisory lock on real Postgres, so this cannot race).
  const { rows } = await query(
    "SELECT table_name FROM information_schema.tables WHERE table_schema='public'");
  const existing = new Set(rows.map((r) => r.table_name));
  for (const entry of TABLES) {
    if (Array.isArray(entry)) { if (!existing.has(entry[0])) await query(entry[1]); }
    else await query(entry); // CREATE INDEX IF NOT EXISTS
  }

  // Pre-existing databases (created before document scans) gain the scan
  // columns; checked via information_schema so this stays idempotent.
  const { rows: cols } = await query(
    "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='officer_documents'");
  const have = new Set(cols.map((r) => r.column_name));
  if (!have.has('scan_key')) await query('ALTER TABLE officer_documents ADD COLUMN scan_key TEXT');
  if (!have.has('scan_mime')) await query('ALTER TABLE officer_documents ADD COLUMN scan_mime TEXT');
  const locParams = [];
  const locTuples = LOCATIONS.map((l) => {
    const b = locParams.length;
    locParams.push(l.name, l.province, l.kind);
    return `($${b + 1},$${b + 2},$${b + 3})`;
  });
  await query(`INSERT INTO locations (name, province, kind) VALUES ${locTuples.join(',')}
    ON CONFLICT (name) DO NOTHING`, locParams);
  const itemParams = [];
  const itemTuples = ITEMS.map((i) => {
    const b = itemParams.length;
    itemParams.push(i.name_en, i.name_ur || '', i.unit || 'kg', i.category || 'vegetables');
    return `($${b + 1},$${b + 2},$${b + 3},$${b + 4})`;
  });
  await query(`INSERT INTO items (name_en, name_ur, unit, category) VALUES ${itemTuples.join(',')}
    ON CONFLICT (name_en) DO NOTHING`, itemParams);
}

let pool = null, store = null, ready = null;
function getPool() {
  if (!pool) {
    const url = connectionString();
    if (!url) throw new Error('DATABASE_URL not set');
    pool = new pg.Pool({
      connectionString: url, max: 3,
      connectionTimeoutMillis: 10000, idleTimeoutMillis: 30000,
      ssl: url.includes('sslmode=disable') ? false : { rejectUnauthorized: false },
    });
    pool.on('error', (e) => console.error('pg pool error', e.code || e.message));
  }
  return pool;
}

// Run ensureSchema once per instance, under an advisory lock so concurrent
// cold starts on other instances cannot race the DDL. A failure clears the
// cached promise so the next request retries instead of staying poisoned.
function ensureOnce() {
  if (!ready) {
    ready = (async () => {
      const client = await getPool().connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock(741852963)');
        await ensureSchema((t, p) => client.query(t, p));
        await client.query('COMMIT');
      } catch (e) {
        try { await client.query('ROLLBACK'); } catch { /* already closed */ }
        throw e;
      } finally {
        client.release();
      }
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}

async function query(text, params) {
  await ensureOnce();
  return getPool().query(text, params);
}

export function getStore() {
  if (!store) store = createPgStore(query);
  return store;
}

// Upload bytes in Postgres (replaces Netlify Blobs; same set/get interface).
export async function getBlobStore() {
  await ensureOnce();
  return {
    async set(key, bytes, opts = {}) {
      await query(`INSERT INTO uploads_blob(key,mime,kind,data) VALUES($1,$2,$3,$4)
        ON CONFLICT(key) DO UPDATE SET mime=EXCLUDED.mime,kind=EXCLUDED.kind,data=EXCLUDED.data`,
        [key, opts.metadata?.mime || null, opts.metadata?.kind || null, Buffer.from(bytes)]);
    },
    async get(key) {
      const r = await query('SELECT data FROM uploads_blob WHERE key=$1', [key]);
      if (!r.rows.length) return null;
      const d = r.rows[0].data;
      return d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength);
    },
    async delete(key) { await query('DELETE FROM uploads_blob WHERE key=$1', [key]); },
  };
}
