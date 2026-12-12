// Mandi Netlify tests — no Netlify account needed.
// 1) Handler flows vs in-memory store. 2) Real migration + PG store on pg-mem.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHandler, runAmisRefresh, isCurrentDate, pktToday } from './lib/core.mjs';
import { createPgStore } from './lib/store-pg.mjs';
import { ensureSchema } from './lib/db.mjs';
import { LOCATIONS, ITEMS } from './lib/roster.mjs';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const CODE = 'test-admin-code-1234';
let passed = 0; const failures = [];
const check = (name, cond, extra) => { if (cond) passed++; else failures.push(name + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : '')); };
// Fixed clock: 2026-12-11 12:00 PKT.
const NOW = Date.parse('2026-12-11T07:00:00Z');
check('pktToday fixed clock', pktToday(NOW) === '2026-12-11', pktToday(NOW));
check('7 days old is current', isCurrentDate('2026-12-04', NOW));
check('8 days old is NOT current', !isCurrentDate('2026-12-03', NOW));
check('future date not current', !isCurrentDate('2026-12-12', NOW));
check('roster 169 locations / 168 districts', LOCATIONS.length === 169 && LOCATIONS.filter((l) => l.kind === 'district').length === 168);
check('Zhob in, Lehri out', LOCATIONS.some((l) => l.name === 'Zhob') && !LOCATIONS.some((l) => l.name === 'Lehri'));

function memoryStore() {
  const locations = LOCATIONS.map((l) => ({ ...l }));
  const items = ITEMS.map((i) => ({ ...i }));
  const snaps = []; const review = []; const officers = new Map(); const docs = [];
  const sessions = new Map(); const throttle = []; const meta = new Map(); const audit = [];
  let nextId = 1;
  const itemOf = (name) => items.find((i) => i.name_en === name) || { name_ur: '', unit: 'kg', category: 'vegetables' };
  return {
    _snaps: snaps, _officers: officers, _docs: docs,
    async listLocations() { return locations; },
    async getLocation(name) { return locations.find((l) => l.name.toLowerCase() === String(name || '').toLowerCase()) || null; },
    async locationSummary() { return locations.map((l) => ({ name: l.name, last_date: snaps.filter((s) => s.location === l.name).reduce((m, s) => (s.date > m ? s.date : m), '') || null })); },
    async listItems() { return items; },
    async ensureItem(i) { if (!items.some((x) => x.name_en === i.name_en)) items.push({ ...i }); },
    async latestDate(loc) { const r = snaps.filter((s) => !loc || s.location === loc); return r.length ? r.reduce((m, s) => (s.date > m ? s.date : m), '') : null; },
    async snapshotsFor(loc, date) { return snaps.filter((s) => s.location === loc && s.date === date).map((s) => ({ ...s, ...itemOf(s.item) })); },
    async prevWholesale(loc, item, variant, before) {
      const r = snaps.filter((s) => s.location === loc && s.item === item && s.variant === variant && s.date < before && s.wholesale !== null)
        .sort((a, b) => b.date.localeCompare(a.date));
      return r.length ? r[0].wholesale : null;
    },
    async history(item, loc) { return snaps.filter((s) => s.item.toLowerCase() === item.toLowerCase() && s.location === loc).map((s) => ({ ...s, unit: itemOf(s.item).unit })); },
    async latestItemDate(item) { const r = snaps.filter((s) => s.item.toLowerCase() === item.toLowerCase() && s.wholesale !== null); return r.length ? r.reduce((m, s) => (s.date > m ? s.date : m), '') : null; },
    async cheapestRows(item, date) { return snaps.filter((s) => s.item.toLowerCase() === item.toLowerCase() && s.date === date && s.wholesale !== null).sort((a, b) => a.wholesale - b.wholesale).map((s) => ({ location: s.location, wholesale: s.wholesale, unit: itemOf(s.item).unit })); },
    async latestRetail(item, loc) {
      const r = snaps.filter((s) => s.item.toLowerCase() === item.toLowerCase() && (!loc || s.location === loc) && s.retail_bazaar !== null)
        .sort((a, b) => b.date.localeCompare(a.date));
      return r[0] || null;
    },
    async upsertSnapshots(rows) {
      for (const r of rows) {
        const ex = snaps.find((s) => s.location === r.location && s.item === r.item && s.variant === r.variant && s.date === r.date && s.source === r.source);
        if (ex) { for (const k of ['wholesale', 'retail_bazaar', 'retail_mandi', 'retail_auction']) if (r[k] !== null) ex[k] = r[k]; ex.place = r.place; }
        else snaps.push({ ...r });
      }
      return rows.length;
    },
    async recentSnapshots(n) { return snaps.slice(-n); },
    async findPendingReview(r) { const x = review.find((y) => y.status === 'pending' && y.item === r.item && y.district === r.district && y.price === r.price && y.source === r.source && y.date === r.date && y.kind === r.kind && y.variant === r.variant && y.place === r.place); return x ? { id: x.id } : null; },
    async insertReview(r) { const id = nextId++; review.push({ id, ...r, status: 'pending' }); return id; },
    async listReview(status, district) { return review.filter((r) => r.status === status && (!district || r.district === district)); },
    async getReview(id) { return review.find((r) => r.id === id) || null; },
    async decideReview(id, status, by) { const r = review.find((x) => x.id === id); r.status = status; r.decided_by = by; },
    async getOfficer(u) { return officers.get(String(u).toLowerCase()) || null; },
    async insertOfficer(o) { officers.set(o.username, { ...o }); },
    async listOfficers(status) { return [...officers.values()].filter((o) => !status || o.status === status); },
    async setOfficerStatus(u, s) { officers.get(u).status = s; },
    async officialHead(district) { const o = [...officers.values()].find((x) => x.district === district && x.role === 'head' && x.status === 'active' && docs.some((d) => d.username === x.username)); return o || null; },
    async insertDocument(d) { docs.push({ ...d }); },
    async listDocuments(u) { return docs.filter((d) => d.username === u); },
    async createSession(h, u, exp) { sessions.set(h, { username: u, expires_at: exp }); },
    async getSession(h) { return sessions.get(h) || null; },
    async deleteSession(h) { sessions.delete(h); },
    async deleteOfficerSessions(u) { for (const [k, v] of sessions) if (v.username === u) sessions.delete(k); },
    async audit(a) { audit.push(a); },
    async listAudit() { return audit; },
    async metaGet(k) { return meta.get(k) ?? null; },
    async metaSet(k, v) { meta.set(k, String(v)); },
    async throttleCount(kind, hash, since) { return throttle.filter((t) => t.kind === kind && t.hash === hash && t.at > since).length; },
    async throttleGlobalCount(kind, since) { return throttle.filter((t) => t.kind === kind && t.at > since).length; },
    async throttleRecord(kind, hash, at) { throttle.push({ kind, hash, at }); },
    async throttlePrune(before) { for (let i = throttle.length - 1; i >= 0; i--) if (throttle[i].at <= before) throttle.splice(i, 1); },
  };
}
let ipN = 0;
function req(handler, method, p, body, headers, fixedIp) {
  const h = { 'x-nf-client-connection-ip': fixedIp || ('10.2.0.' + (++ipN % 250 + 1)), ...(headers || {}) };
  if (body !== undefined) h['Content-Type'] = 'application/json';
  return handler(new Request('https://example.test' + p, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined }));
}

async function handlerTests() {
  const store = memoryStore();
  const handler = createHandler({ store, env: { ADMIN_CODE: CODE, DOC_HASH_SECRET: 'test-doc-secret-123456' }, now: () => NOW });

  let d = await (await req(handler, 'GET', '/api/districts')).json();
  check('districts=168 locations=169', d.districts === 168 && d.locations === 169, d);
  const bal = d.provinces.find((p) => p.name === 'Balochistan');
  check('Zhob listed, Lehri absent', bal.districts.some((x) => x.name === 'Zhob') && !JSON.stringify(d).includes('Lehri'));

  // Seed via master snapshot: fresh Lahore, stale Quetta (20d), stale own + fresh hub.
  const snap = (city, date, wholesale, retail) => req(handler, 'POST', '/api/admin/snapshot',
    { code: CODE, city, item: 'Tomato', date, wholesale, retail_bazaar: retail, source: 'test-source' });
  check('master snapshot fresh', (await snap('Lahore', '2026-12-10', 8000, 100)).status === 200);
  await snap('Lahore', '2026-12-09', 7000, 95);
  await snap('Quetta', '2026-11-21', 9000, 120); // 20 days old
  await snap('Zhob', '2026-11-21', 9500, 130);   // stale own, hub Quetta also stale

  d = await (await req(handler, 'GET', '/api/today?city=Lahore')).json();
  check('fresh own rates shown date-labelled', d.date === '2026-12-10' && d.rows.length === 1 && d.rows[0].wholesale_per_unit === 80, d);
  check('change pct computed', d.rows[0].change_pct === 14.29, d.rows[0]);
  d = await (await req(handler, 'GET', '/api/today?city=Quetta')).json();
  check('stale own rates honestly empty (7-day gate)', d.rows.length === 0 && d.date === null && d.stale === true && d.last_own_date === '2026-11-21', d);
  d = await (await req(handler, 'GET', '/api/today?city=Zhob')).json();
  check('stale own + stale hub = empty, never relabelled', d.rows.length === 0 && d.nearest_rates_from === null, d);
  d = await (await req(handler, 'GET', '/api/today?city=Okara')).json();
  check('no own rates -> labelled nearest hub (Lahore)', d.nearest_rates_from === 'Lahore' && d.rows.length === 1, d);
  d = await (await req(handler, 'GET', '/api/cheapest?item=Tomato')).json();
  check('cheapest gated to current date', d.date === '2026-12-10' && d.rows[0].city === 'Lahore', d);
  d = await (await req(handler, 'POST', '/api/check', { item: 'Tomato', price_paid: 150, city: 'Quetta' })).json();
  check('check: stale own ignored, fresh other-city used + named', d.verdict === 'overcharged' && d.city === 'Lahore' && d.date === '2026-12-10', d);
  d = await (await req(handler, 'POST', '/api/check', { item: 'Onion', price_paid: 50, city: 'Lahore' })).json();
  check('check: no rate = no verdict', d.verdict === 'no-official-rate', d);

  // Blacklist + fail-closed + throttle.
  let r = await req(handler, 'POST', '/api/admin/snapshot', { code: CODE, city: 'Lahore', item: 'Tomato', date: '2026-12-10', wholesale: 1, source: 'daatacenter.com' });
  check('blacklisted source refused (snapshot)', r.status === 400);
  r = await req(handler, 'POST', '/api/review/propose', { code: CODE, item: 'Tomato', district: 'Lahore', price: 90, date: '2026-12-11', source: 'Numbeo' });
  check('blacklisted source refused (propose)', r.status === 400);
  const noAdmin = createHandler({ store, env: {}, now: () => NOW });
  r = await req(noAdmin, 'POST', '/api/admin/refresh', { code: 'whatever-123456789' });
  check('admin fail-closed 503 when ADMIN_CODE unset', r.status === 503);
  r = await req(noAdmin, 'GET', '/api/live');
  check('public works while admin unconfigured', r.status === 200);
  for (let i = 0; i < 10; i++) await req(handler, 'POST', '/api/admin/refresh', { code: 'wrong-code-123456' }, {}, '10.9.9.9');
  r = await req(handler, 'POST', '/api/admin/refresh', { code: CODE }, {}, '10.9.9.9');
  check('admin throttling after 10 fails', r.status === 429, r.status);

  // Review queue approve/reject incl wholesale x100 rule.
  d = await (await req(handler, 'POST', '/api/review/propose', { code: CODE, item: 'Onion', district: 'Multan', price: 60, kind: 'wholesale', date: '2026-12-11', source: 'Market Committee list' })).json();
  check('propose queued', d.ok && d.status === 'pending', d);
  const qid = d.id;
  d = await (await req(handler, 'POST', '/api/review/propose', { code: CODE, item: 'Onion', district: 'Multan', price: 60, kind: 'wholesale', date: '2026-12-11', source: 'Market Committee list' })).json();
  check('duplicate proposal deduped', d.duplicate === true && d.id === qid, d);
  d = await (await req(handler, 'POST', '/api/review/decide', { code: CODE, id: qid, decision: 'approve' })).json();
  check('approve works', d.decision === 'approved', d);
  d = await (await req(handler, 'GET', '/api/today?city=Multan')).json();
  check('approved wholesale Rs60/kg stored Rs6000/100kg shown 60', d.rows.some((x) => x.item === 'Onion' && x.wholesale_per_unit === 60), d.rows);
  r = await req(handler, 'POST', '/api/review/decide', { code: CODE, id: qid, decision: 'reject' });
  check('double-decide 409', r.status === 409);
  d = await (await req(handler, 'POST', '/api/review/propose', { code: CODE, item: 'Onion', district: 'Multan', price: 999, kind: 'retail', date: '2026-12-11', source: 'x' })).json();
  await req(handler, 'POST', '/api/review/decide', { code: CODE, id: d.id, decision: 'reject' });
  d = await (await req(handler, 'GET', '/api/today?city=Multan')).json();
  check('rejected proposal never published', !d.rows.some((x) => x.retail_bazaar === 999), d.rows);

  // Officer flow + CNIC protection.
  const CNIC = '3520212345671';
  d = await (await req(handler, 'POST', '/api/register/officer', {
    username: 'officer1', password: 'password123', district: 'Lahore', role: 'head',
    officer_name: 'Test Officer', designation: 'District Food Controller',
    documents: [{ doc_type: 'CNIC', doc_number: CNIC, issuing_authority: 'NADRA', issue_date: '2020-01-01' }],
  })).json();
  check('officer registered pending', d.ok && d.status === 'pending', d);
  check('full CNIC never stored', !JSON.stringify(store._docs).includes(CNIC) && store._docs[0].doc_number_masked === '*********5671' && store._docs[0].doc_number_hash.length === 64, store._docs);
  r = await req(handler, 'POST', '/api/officer/login', { username: 'officer1', password: 'password123' });
  check('pending officer cannot login', r.status === 403);
  d = await (await req(handler, 'GET', '/api/admin/officers?status=pending', undefined, { Authorization: 'Bearer ' + CODE })).json();
  check('admin officer list masked CNIC only', d.rows.length === 1 && !JSON.stringify(d).includes(CNIC) && d.rows[0].documents[0].doc_number_last4 === '5671', d.rows);
  await req(handler, 'POST', '/api/admin/officer/decide', { code: CODE, username: 'officer1', status: 'active' });
  r = await req(handler, 'POST', '/api/officer/login', { username: 'officer1', password: 'password123' });
  check('approved officer logs in', r.status === 200);
  const cookie = (r.headers.get('set-cookie') || '').split(';')[0];
  check('session cookie HttpOnly', (r.headers.get('set-cookie') || '').includes('HttpOnly'));
  r = await req(handler, 'POST', '/api/review/propose', { item: 'Potato', district: 'Multan', price: 50, date: '2026-12-11', source: 'list' }, { Cookie: cookie });
  check('officer cannot propose outside own district', r.status === 403);
  r = await req(handler, 'POST', '/api/admin/snapshot', { code: CODE, city: 'Lahore', item: 'Tomato', date: '2026-12-11', wholesale: 8100, source: 'admin-entry' });
  check('official district: master direct entry blocked', r.status === 403, r.status);
  const noSecret = createHandler({ store: memoryStore(), env: {}, now: () => NOW });
  r = await req(noSecret, 'POST', '/api/register/officer', { username: 'x1', password: 'password123', district: 'Lahore', officer_name: 'A', designation: 'B', documents: [{ doc_type: 'CNIC', doc_number: CNIC, issuing_authority: 'NADRA', issue_date: '2020-01-01' }] });
  check('registration fail-closed without DOC secret', r.status === 503);

  // AMIS refresh with fixture (incl Sunday notice dating + unknown city skip).
  const html = `<table id="ctl00_cphPage_GridView1">
    <tr><td>CityName</td><td>CropName</td><td>Today</td><td>Yesterday</td></tr>
    <tr><td>Lahore</td><td>Tomato</td><td>8,200</td><td>8,000</td></tr>
    <tr><td>Nowhere Town</td><td>Tomato</td><td>1</td><td>1</td></tr>
    <tr><td>Multan</td><td>Banana</td><td>300</td><td>-</td></tr></table>`;
  let res = await runAmisRefresh({ store, env: {}, fetchFn: async () => html, nowMs: NOW });
  check('amis refresh writes today+yesterday, skips unknown/invalid', res.ok && res.written === 2 && res.skipped === 1 && res.date === '2026-12-11', res);
  res = await runAmisRefresh({ store, env: {}, fetchFn: async () => 'Service is not available' + html, nowMs: NOW });
  check('sunday notice stamps previous day', res.ok && res.notice === true && res.date === '2026-12-10', res);
  res = await runAmisRefresh({ store, env: {}, fetchFn: async () => { throw new Error('down'); }, nowMs: NOW });
  check('amis failure keeps last good + records error', !res.ok && res.reason === 'fetch-failed', res);
  d = await (await req(handler, 'GET', '/api/live')).json();
  check('live reports refresh error + counts', d.last_refresh_error === 'fetch-failed' && d.districts === 168 && d.locations === 169, d);
}

async function pgTests() {
  const { newDb } = await import('pg-mem');
  const db = newDb();
  const { Pool } = db.adapters.createPg();
  const pool = new Pool();
  const sql = fs.readFileSync(path.join(DIR, 'db/migrations/20261211220000_init.sql'), 'utf8');
  await pool.query(sql);
  const store = createPgStore((t, p) => pool.query(t, p));
  const locations = await store.listLocations();
  check('pg: 169 locations seeded', locations.length === 169, locations.length);
  check('pg: Zhob present Lehri absent', locations.some((l) => l.name === 'Zhob') && !locations.some((l) => l.name === 'Lehri'));
  check('pg: zero rates seeded', (await store.latestDate(null)) === null);
  check('pg: items seeded', (await store.listItems()).length === ITEMS.length);
  await store.upsertSnapshots([{ location: 'Zhob', item: 'Tomato', variant: '', place: '', date: '2026-12-11', wholesale: 9000, retail_bazaar: null, retail_mandi: null, retail_auction: null, source: 'amis' }]);
  await store.upsertSnapshots([{ location: 'Zhob', item: 'Tomato', variant: '', place: '', date: '2026-12-11', wholesale: null, retail_bazaar: 140, retail_mandi: null, retail_auction: null, source: 'amis' }]);
  const rows = await store.snapshotsFor('Zhob', '2026-12-11');
  check('pg: upsert COALESCE preserves wholesale', rows.length === 1 && rows[0].wholesale === 9000 && rows[0].retail_bazaar === 140, rows);
  const handler = createHandler({ store, env: { ADMIN_CODE: CODE }, now: () => NOW });
  const d = await (await req(handler, 'GET', '/api/today?city=Zhob')).json();
  check('pg: handler over PG store shows Zhob rates', d.rows.length === 1 && d.rows[0].wholesale_per_unit === 90, d);
  await store.insertOfficer({ username: 'o1', password_hash: 'x', district: 'Lahore', role: 'head', officer_name: 'A', designation: 'DFC', issuing_authority: 'Gov', status: 'active', assigned_places: ['Sabzi Mandi'] });
  await store.insertDocument({ username: 'o1', doc_type: 'CNIC', doc_number_masked: '*********5671', doc_number_hash: 'h', doc_number_last4: '5671', issuing_authority: 'NADRA', issue_date: '2020-01-01', expiry_date: '' });
  const head = await store.officialHead('Lahore');
  check('pg: officialHead found, places round-trip', head && head.designation === 'DFC' && (await store.getOfficer('o1')).assigned_places[0] === 'Sabzi Mandi', head);
  await pool.end();
}

async function emptyDbTests() {
  // Regression for the live Vercel 500: a fresh Neon DB with NO migration run
  // must self-create schema + seed on first use and serve honest-empty data,
  // not 500 on missing tables.
  const { newDb } = await import('pg-mem');
  const db = newDb();
  const { Pool } = db.adapters.createPg();
  const pool = new Pool();
  const q = (t, p) => pool.query(t, p);
  await ensureSchema(q);
  await ensureSchema(q); // idempotent second cold start
  const store = createPgStore(q);
  check('empty-db: ensureSchema seeds 169 locations', (await store.listLocations()).length === 169);
  check('empty-db: ensureSchema seeds items, zero rates', (await store.listItems()).length === ITEMS.length && (await store.latestDate(null)) === null);
  const handler = createHandler({ store, env: {}, now: () => NOW });
  let r = await req(handler, 'GET', '/api/live');
  let d = await r.json();
  check('empty-db: /api/live 200 honest-empty', r.status === 200 && d.rates_date === null && d.locations === 169 && d.locations_with_current_rates === 0, d);
  r = await req(handler, 'GET', '/api/districts');
  d = await r.json();
  check('empty-db: /api/districts 200, 168 districts', r.status === 200 && d.districts === 168 && d.locations === 169 && d.provinces.length > 0, { districts: d.districts, locations: d.locations });
  r = await req(handler, 'GET', '/api/today?city=Lahore');
  d = await r.json();
  check('empty-db: /api/today 200 honest-empty rows', r.status === 200 && d.city === 'Lahore' && d.rows.length === 0 && !!d.note, d);
  r = await req(handler, 'GET', '/api/meta');
  d = await r.json();
  check('empty-db: /api/meta 200 with items', r.status === 200 && d.items.length === ITEMS.length, d.items && d.items.length);
  await pool.end();
}

await handlerTests();
await pgTests();
await emptyDbTests();
console.log(`\n${passed} passed, ${failures.length} failed`);
for (const f of failures) console.log('FAIL', f);
process.exit(failures.length ? 1 : 0);
