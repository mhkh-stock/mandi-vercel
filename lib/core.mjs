// Mandi Price Intelligence — Netlify Functions core.
// Pure handler factory: store + env (+ clock + fetcher for tests) injected.
// Deployed function wires the Postgres store (lib/store-pg.mjs).
//
// Rules baked in (phase-2 fixes included, never regress):
//  - 7-DAY RULE everywhere: a rate older than 7 days (PKT) is never shown as
//    current — own rates, nearest-hub fallback, movers, cheapest, overcharge
//    checker. Older data is honestly empty with the last date named as history.
//  - Roster: 168 districts (Zhob in, Lehri out) + Karachi retail city = 169
//    locations. Counts always say districts vs locations separately.
//  - Officer CNIC documents: full number NEVER stored — masked display +
//    HMAC hash + last-4 only (DOC_HASH_SECRET, else ADMIN_CODE; if neither is
//    configured, officer registration fails closed with 503).
//  - Master admin fails CLOSED when ADMIN_CODE unset/<16 chars (503, public
//    site keeps working). No default code. Timing-safe compare, DB throttling
//    (salted HMAC IP hash only, pruned 24h).
//  - Blacklisted sources stay blacklisted: daatacenter.com, Numbeo, kfoods
//    (Quetta) are refused as a rate source on every entry path.
//  - No rate is ever invented or re-dated. Seed has zero rates.
import crypto from 'node:crypto';
import { parseAmisHtml, mapCrop } from './amis.mjs';

export const RATES_MAX_AGE_DAYS = 7;
export const FLAG_THRESHOLD = 40;
export const AMIS_URL = 'http://www.amis.pk/daily%20market%20changes.aspx';
export const BLACKLISTED_SOURCES = ['daatacenter', 'numbeo', 'kfoods'];
export const DOC_TYPES = ['Appointment Letter', 'Posting-Transfer Order', 'Service Card',
  'Market Committee Authorisation', 'CNIC', 'Other'];
const PROVINCE_HUBS = {
  Punjab: 'Lahore', 'Khyber Pakhtunkhwa': 'Peshawar', Sindh: 'Karachi',
  Balochistan: 'Quetta', 'Islamabad Capital Territory': 'Islamabad',
  'Gilgit-Baltistan': 'Gilgit', 'Azad Jammu and Kashmir': 'Muzaffarabad',
};
const MAX_BODY = 200000;
const SESSION_TTL_MS = 24 * 3600 * 1000;

export function pktToday(nowMs = Date.now()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(nowMs));
}
export function dayBefore(iso) {
  const d = new Date(iso + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}
export function daysOld(iso, nowMs = Date.now()) {
  if (!iso) return null;
  const a = Date.parse(pktToday(nowMs) + 'T12:00:00Z');
  const b = Date.parse(String(iso).slice(0, 10) + 'T12:00:00Z');
  return Math.round((a - b) / 86400000);
}
export function isCurrentDate(iso, nowMs = Date.now()) {
  const age = daysOld(iso, nowMs);
  return age !== null && age >= 0 && age <= RATES_MAX_AGE_DAYS;
}
export function isBlacklistedSource(source) {
  const s = String(source || '').toLowerCase();
  return BLACKLISTED_SOURCES.some((b) => s.includes(b));
}
const cnicDigits = (v) => String(v || '').replace(/\D/g, '');
export const maskCnic = (v) => { const d = cnicDigits(v); return d.length >= 4 ? '*********' + d.slice(-4) : '*********'; };
const unitUrdu = (u) => (u === 'dozen' ? 'درجن' : 'کلو');
const perUnit = (v, unit) => (v === null || v === undefined ? null : unit === 'dozen' ? Number(v) : Number(v) / 100);
const round2 = (n) => Math.round(n * 100) / 100;
const clean = (v, max) => String(v || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);

export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  return 'scrypt$' + salt.toString('hex') + '$' + crypto.scryptSync(password, salt, 64).toString('hex');
}
export function verifyPassword(password, stored) {
  try {
    const [kind, saltHex, hashHex] = String(stored).split('$');
    const hash = Buffer.from(hashHex, 'hex');
    // 'legacy' = imported original-app officers: salt was a hex STRING fed to
    // scrypt as text. New accounts use 'scrypt' (salt bytes). Both verify.
    const test = kind === 'legacy'
      ? crypto.scryptSync(String(password), saltHex, 64)
      : kind === 'scrypt' ? crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), 64) : null;
    if (!test) return false;
    return hash.length === test.length && crypto.timingSafeEqual(hash, test);
  } catch { return false; }
}

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store',
};
function json(status, obj, extra) {
  return new Response(JSON.stringify(obj), {
    status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...SECURITY_HEADERS, ...(extra || {}) },
  });
}

// AMIS refresh — shared by the scheduled function and the admin endpoint.
// Failure keeps last good data and records the reason in meta; rows are
// stamped with their real date (previous day on a Sunday-notice page).
export async function runAmisRefresh({ store, env = {}, fetchFn, nowMs = Date.now() }) {
  const url = env.AMIS_URL && /^https?:\/\/([^/]+\.)?amis\.pk\//i.test(env.AMIS_URL) ? env.AMIS_URL : AMIS_URL;
  await store.metaSet('last_refresh_attempt', String(nowMs));
  let html;
  try {
    const res = fetchFn ? await fetchFn(url) : await fetch(url, { signal: AbortSignal.timeout(20000) });
    html = typeof res === 'string' ? res : await res.text();
  } catch (e) {
    await store.metaSet('last_refresh_error', 'fetch-failed');
    return { ok: false, reason: 'fetch-failed', detail: String(e && e.message || e) };
  }
  const parsed = parseAmisHtml(html);
  if (parsed.unavailable || !parsed.rows.length) {
    await store.metaSet('last_refresh_error', 'amis-unavailable');
    return { ok: false, reason: 'amis-unavailable' };
  }
  const date = parsed.notice ? dayBefore(pktToday(nowMs)) : pktToday(nowMs);
  const prevDate = dayBefore(date);
  const locations = await store.listLocations();
  const byLower = new Map(locations.map((l) => [l.name.toLowerCase(), l.name]));
  const itemNames = (await store.listItems()).map((i) => i.name_en);
  const rows = []; const unmatched = new Set(); let skipped = 0;
  for (const row of parsed.rows) {
    const city = byLower.get(String(row.city).trim().toLowerCase());
    if (!city) { skipped++; continue; }
    const mapped = mapCrop(row.crop, itemNames);
    if (mapped.isNew) {
      unmatched.add(mapped.item);
      await store.ensureItem({ name_en: mapped.item, name_ur: '', unit: /banana/i.test(mapped.item) ? 'dozen' : 'kg', category: 'vegetables' });
      itemNames.push(mapped.item);
    }
    rows.push({ location: city, item: mapped.item, variant: mapped.variant, place: '', date, wholesale: row.today, retail_bazaar: null, retail_mandi: null, retail_auction: null, source: 'amis' });
    rows.push({ location: city, item: mapped.item, variant: mapped.variant, place: '', date: prevDate, wholesale: row.yesterday, retail_bazaar: null, retail_mandi: null, retail_auction: null, source: 'amis' });
  }
  const written = await store.upsertSnapshots(rows);
  await store.metaSet('last_refresh', String(nowMs));
  await store.metaSet('last_refresh_error', '');
  return { ok: true, date, notice: !!parsed.notice, written, skipped, unmatched_crops: [...unmatched].sort() };
}

export function createHandler({ store, env = {}, now = () => Date.now(), fetchFn }) {
  const adminCode = env.ADMIN_CODE || '';
  const adminConfigured = adminCode.length >= 16;
  const docSecret = env.DOC_HASH_SECRET || adminCode || '';

  const clientIp = (req) => (req.headers.get('x-nf-client-connection-ip') || (req.headers.get('x-forwarded-for') || 'unknown').split(',')[0]).trim();
  const ipHash = (req) => crypto.createHmac('sha256', env.THROTTLE_SALT || adminCode || 'unconfigured').update(clientIp(req)).digest('hex');
  function adminOk(code) {
    if (!adminConfigured || typeof code !== 'string' || !code) return false;
    return crypto.timingSafeEqual(crypto.createHash('sha256').update(code).digest(),
      crypto.createHash('sha256').update(adminCode).digest());
  }
  async function throttleGate(req, kind, limit, windowMs, label) {
    const hash = ipHash(req);
    if (await store.throttleCount(kind, hash, now() - windowMs) >= limit) {
      return json(429, { error: label }, { 'Retry-After': String(Math.ceil(windowMs / 1000)) });
    }
    return null;
  }
  async function adminGate(req, code) {
    if (!adminConfigured) return json(503, { error: 'admin is not configured on this deployment (ADMIN_CODE unset or too short)' });
    const stop = await throttleGate(req, 'admin_fail', 10, 15 * 60 * 1000, 'too many failed admin attempts — try again in 15 minutes');
    if (stop) return stop;
    if (await store.throttleGlobalCount('admin_fail', now() - 15 * 60 * 1000) >= 100) {
      return json(429, { error: 'too many failed admin attempts — try again in 15 minutes' }, { 'Retry-After': '900' });
    }
    if (!adminOk(code)) {
      await store.throttleRecord('admin_fail', ipHash(req), now());
      await store.throttlePrune(now() - 24 * 3600 * 1000);
      return json(403, { error: 'bad admin code' });
    }
    return null;
  }
  const bearer = (req) => {
    const a = req.headers.get('authorization') || '';
    return a.startsWith('Bearer ') ? a.slice(7).trim() : '';
  };
  async function readJson(req) {
    const text = await req.text();
    if (text.length > MAX_BODY) return { error: json(413, { error: 'request body too large' }) };
    if (!text) return { body: {} };
    try { return { body: JSON.parse(text) }; } catch { return { error: json(400, { error: 'body must be JSON' }) }; }
  }
  async function officerFromReq(req) {
    const cookie = req.headers.get('cookie') || '';
    const m = cookie.match(/(?:^|;\s*)mandi_session=([^;]+)/);
    const token = m ? decodeURIComponent(m[1]) : bearer(req);
    if (!token) return null;
    const hash = crypto.createHash('sha256').update(token).digest('hex');
    const sess = await store.getSession(hash);
    if (!sess || sess.expires_at <= now()) return null;
    const officer = await store.getOfficer(sess.username);
    return officer && officer.status === 'active' ? officer : null;
  }
  const docHash = (type, number) => crypto.createHmac('sha256', docSecret)
    .update(type + ':' + (type === 'CNIC' ? cnicDigits(number) : String(number).trim())).digest('hex');
  const docRef = (d) => (d.doc_type === 'CNIC' ? 'CNIC #' + maskCnic(d.doc_number_masked || d.doc_number) : d.doc_type + ' #' + (d.doc_number_masked || d.doc_number));

  async function rowsFor(city, date) {
    const rows = await store.snapshotsFor(city, date);
    const out = [];
    for (const r of rows) {
      const prev = await store.prevWholesale(city, r.item, r.variant, date);
      const cur = perUnit(r.wholesale, r.unit);
      const prv = prev === null ? null : perUnit(prev, r.unit);
      const change = cur !== null && prv !== null && prv !== 0 ? ((cur - prv) / prv) * 100 : null;
      out.push({
        item: r.item, ur: r.name_ur, unit: r.unit, unit_ur: unitUrdu(r.unit), category: r.category,
        variant: r.variant, place: r.place || '',
        wholesale_per_unit: cur === null ? null : round2(cur),
        retail_bazaar: r.retail_bazaar === null ? null : Number(r.retail_bazaar),
        retail_mandi: r.retail_mandi === null ? null : Number(r.retail_mandi),
        retail_auction: r.retail_auction === null ? null : Number(r.retail_auction),
        source: r.source,
        prev_wholesale_per_unit: prv === null ? null : round2(prv),
        change_pct: change === null ? null : round2(change),
        flag: change !== null && Math.abs(change) >= FLAG_THRESHOLD ? 'verify' : null,
      });
    }
    return out;
  }
  async function todayRows(city, category) {
    const loc = await store.getLocation(city);
    const date = await store.latestDate(city);
    const sortRows = (rows) => [...rows].sort((a, b) =>
      (a.ur || a.item).localeCompare(b.ur || b.item, 'ur') ||
      ((a.wholesale_per_unit ?? a.retail_bazaar ?? Infinity) - (b.wholesale_per_unit ?? b.retail_bazaar ?? Infinity)));
    const apply = (rows) => sortRows(category ? rows.filter((r) => r.category === category) : rows);
    if (date && isCurrentDate(date, now())) {
      return { city, date, rows: apply(await rowsFor(city, date)), nearest_rates_from: null, nearest_rates_date: null, stale: false, last_own_date: date, age_days: daysOld(date, now()) };
    }
    const hub = loc ? PROVINCE_HUBS[loc.province] : null;
    if (hub && hub !== city) {
      const hubDate = await store.latestDate(hub);
      if (hubDate && isCurrentDate(hubDate, now())) {
        const rows = apply(await rowsFor(hub, hubDate));
        if (rows.length) return { city, date: hubDate, rows, nearest_rates_from: hub, nearest_rates_date: hubDate, stale: !!date, last_own_date: date || null, age_days: date ? daysOld(date, now()) : null, note: `Nearest rates from ${hub} (${hubDate}) — not ${city}'s own rates.` };
      }
    }
    return { city, date: null, rows: [], nearest_rates_from: null, nearest_rates_date: null, stale: !!date, last_own_date: date || null, age_days: date ? daysOld(date, now()) : null, note: date ? `Last rates for ${city} were ${date}, more than ${RATES_MAX_AGE_DAYS} days old — too old to show as current.` : `No rates on file for ${city} yet.` };
  }
  function validRateDate(s) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s || ''))) return false;
    const d = new Date(s + 'T12:00:00Z');
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s && s <= pktToday(now());
  }
  function validateDocuments(docs) {
    if (!Array.isArray(docs) || !docs.length) return { error: 'at least one appointment document is required' };
    if (docs.length > 5) return { error: 'at most 5 documents per account' };
    const out = [];
    for (const d of docs) {
      const docType = clean(d && d.doc_type, 60);
      const docNumber = clean(d && d.doc_number, 100);
      const authority = clean(d && d.issuing_authority, 150);
      const issue = clean(d && d.issue_date, 10);
      const expiry = clean(d && d.expiry_date, 10);
      if (!DOC_TYPES.includes(docType)) return { error: 'doc_type must be one of: ' + DOC_TYPES.join(', ') };
      if (!docNumber || !authority) return { error: 'doc_number and issuing_authority required for every document' };
      if (!validRateDate(issue)) return { error: 'issue_date must be a valid YYYY-MM-DD date, not in the future' };
      if (expiry && (!/^\d{4}-\d{2}-\d{2}$/.test(expiry) || expiry < issue)) return { error: 'expiry_date must be YYYY-MM-DD on/after issue_date' };
      if (docType === 'CNIC' && cnicDigits(docNumber).length !== 13) return { error: 'a CNIC document number must be 13 digits' };
      out.push({ doc_type: docType, doc_number: docNumber, issuing_authority: authority, issue_date: issue, expiry_date: expiry });
    }
    return { docs: out };
  }

  return async function handler(req) {
    try {
      const url = new URL(req.url);
      const p = url.pathname;
      const method = req.method;

      if (p === '/health' && method === 'GET') {
        return json(200, { ok: true, service: 'mandi-price-intelligence', admin_configured: adminConfigured, db_configured: !!(env.DATABASE_URL || env.POSTGRES_URL || env.POSTGRES_PRISMA_URL || env.NEON_DATABASE_URL), rates_max_age_days: RATES_MAX_AGE_DAYS });
      }
      if (p === '/api/meta' && method === 'GET') {
        const locations = await store.listLocations();
        return json(200, {
          districts: locations.filter((l) => l.kind === 'district').length,
          locations: locations.length,
          items: (await store.listItems()).map((i) => i.name_en),
          rates_max_age_days: RATES_MAX_AGE_DAYS,
          notice: 'Every rate carries its source and date. Rates older than 7 days are never shown as current. Nearest-hub rates are labelled and are never the district\'s own.',
        });
      }
      if ((p === '/api/provinces' || p === '/api/districts') && method === 'GET') {
        const locations = await store.listLocations();
        const summary = await store.locationSummary();
        const byName = new Map(summary.map((s) => [s.name, s]));
        const provinces = [];
        for (const l of locations) {
          let g = provinces.find((x) => x.name === l.province);
          if (!g) { g = { name: l.province, districts: [] }; provinces.push(g); }
          const s = byName.get(l.name) || {};
          g.districts.push({ name: l.name, kind: l.kind, has_rates: !!s.last_date, has_current_rates: isCurrentDate(s.last_date, now()), last_date: s.last_date || null });
        }
        return json(200, {
          districts: locations.filter((l) => l.kind === 'district').length,
          locations: locations.length, provinces,
        });
      }
      if (p === '/api/live' && method === 'GET') {
        const locations = await store.listLocations();
        const summary = await store.locationSummary();
        const latest = await store.latestDate(null);
        const lastOk = await store.metaGet('last_refresh');
        return json(200, {
          rates_date: latest, latest_date: latest,
          rates_stale: !isCurrentDate(latest, now()), rates_max_age_days: RATES_MAX_AGE_DAYS,
          districts: locations.filter((l) => l.kind === 'district').length,
          locations: locations.length,
          locations_with_rates: summary.filter((s) => s.last_date).length,
          locations_with_current_rates: summary.filter((s) => isCurrentDate(s.last_date, now())).length,
          last_refresh_at: lastOk ? new Date(Number(lastOk)).toISOString() : null,
          last_refresh_error: (await store.metaGet('last_refresh_error')) || null,
          source: 'AMIS Pakistan (amis.pk)',
        });
      }
      if (p === '/api/today' && method === 'GET') {
        const city = clean(url.searchParams.get('city'), 80);
        const category = clean(url.searchParams.get('category'), 30);
        if (!city) return json(400, { error: 'city required' });
        if (category && !['vegetables', 'fruits', 'other'].includes(category)) return json(400, { error: 'unknown category' });
        const loc = await store.getLocation(city);
        if (!loc) return json(404, { error: 'unknown district/location' });
        return json(200, await todayRows(loc.name, category || null));
      }
      if (p === '/api/movers' && method === 'GET') {
        const city = clean(url.searchParams.get('city'), 80);
        const loc = city && await store.getLocation(city);
        if (!loc) return json(404, { error: 'unknown district/location' });
        const t = await todayRows(loc.name, null);
        const withChange = t.rows.filter((r) => r.change_pct !== null);
        return json(200, {
          city: loc.name, date: t.date, stale: t.stale, last_own_date: t.last_own_date,
          nearest_rates_from: t.nearest_rates_from, nearest_rates_date: t.nearest_rates_date,
          rises: [...withChange].sort((a, b) => b.change_pct - a.change_pct).slice(0, 5),
          falls: [...withChange].sort((a, b) => a.change_pct - b.change_pct).slice(0, 5),
        });
      }
      if (p === '/api/history' && method === 'GET') {
        const item = clean(url.searchParams.get('item'), 80);
        const city = clean(url.searchParams.get('city'), 80);
        const loc = city && await store.getLocation(city);
        if (!item || !loc) return json(400, { error: 'item and a known city required' });
        const rows = await store.history(item, loc.name);
        return json(200, { item, city: loc.name, rows: rows.map((r) => ({ date: r.date, wholesale_per_unit: r.wholesale === null ? null : round2(perUnit(r.wholesale, r.unit)), retail_bazaar: r.retail_bazaar === null ? null : Number(r.retail_bazaar), source: r.source })) });
      }
      if (p === '/api/cheapest' && method === 'GET') {
        const item = clean(url.searchParams.get('item'), 80);
        if (!item) return json(400, { error: 'item required' });
        const date = await store.latestItemDate(item);
        if (!date) return json(200, { item, date: null, rows: [], stale: false, last_date: null });
        if (!isCurrentDate(date, now())) return json(200, { item, date: null, rows: [], stale: true, last_date: date, age_days: daysOld(date, now()), note: 'Latest rate is more than 7 days old — no current cheapest-city ranking.' });
        const rows = await store.cheapestRows(item, date);
        return json(200, { item, date, stale: false, last_date: date, rows: rows.map((r) => ({ city: r.location, per_unit: round2(perUnit(r.wholesale, r.unit)), unit: r.unit })) });
      }
      if (p === '/api/check' && method === 'POST') {
        const { body, error } = await readJson(req); if (error) return error;
        const item = clean(body.item, 80);
        const paid = Number(body.price_paid);
        if (!item || !Number.isFinite(paid) || paid < 0) return json(400, { error: 'item and a valid price_paid required' });
        const city = clean(body.city, 80) || 'Karachi';
        let row = await store.latestRetail(item, city);
        let staleRow = null;
        if (row && !isCurrentDate(row.date, now())) { staleRow = row; row = null; }
        if (!row) {
          const other = await store.latestRetail(item, null);
          if (other && isCurrentDate(other.date, now())) row = other;
          else if (other && !staleRow) staleRow = other;
        }
        const itemRow = (await store.listItems()).find((i) => i.name_en.toLowerCase() === item.toLowerCase());
        const unit = itemRow ? itemRow.unit : 'kg';
        if (!row) {
          return json(200, { item, verdict: 'no-official-rate', unit, unit_ur: unitUrdu(unit), stale: !!staleRow, stale_date: staleRow ? staleRow.date : null, stale_city: staleRow ? staleRow.location : null, note: staleRow ? `The last official retail rate on file (${staleRow.location}, ${staleRow.date}) is more than 7 days old — too old for a verdict today.` : 'No official retail rate on file for this item yet.' });
        }
        const official = Number(row.retail_bazaar);
        const pct = ((paid - official) / official) * 100;
        return json(200, { item, city: row.location, date: row.date, unit, unit_ur: unitUrdu(unit), official_bazaar_rate: official, price_paid: paid, difference: round2(paid - official), difference_pct: round2(pct), verdict: pct > 10 ? 'overcharged' : pct > 0 ? 'slightly-above' : 'fair' });
      }

      // ---- officer registration / login ----
      if (p === '/api/register/officer' && method === 'POST') {
        const stop = await throttleGate(req, 'register', 5, 3600 * 1000, 'too many registrations from this connection — try again in an hour');
        if (stop) return stop;
        if (!docSecret) return json(503, { error: 'officer registration is not configured (DOC_HASH_SECRET/ADMIN_CODE unset) — CNIC protection cannot run, so registration fails closed' });
        const { body, error } = await readJson(req); if (error) return error;
        const username = clean(body.username, 40).toLowerCase();
        const password = String(body.password || '');
        const role = body.role === 'manager' ? 'manager' : 'head';
        const loc = await store.getLocation(clean(body.district, 80));
        if (!/^[a-z0-9_.-]{3,40}$/.test(username)) return json(400, { error: 'username must be 3-40 chars: letters, digits, _ . -' });
        if (password.length < 8) return json(400, { error: 'password must be at least 8 characters' });
        if (!loc || loc.kind !== 'district') return json(400, { error: 'district must be one of the 168 districts' });
        if (!clean(body.officer_name, 100) || !clean(body.designation, 100)) return json(400, { error: 'officer_name and designation required' });
        const v = validateDocuments(body.documents);
        if (v.error) return json(400, { error: v.error });
        if (await store.getOfficer(username)) return json(409, { error: 'username already exists' });
        await store.insertOfficer({
          username, password_hash: hashPassword(password), district: loc.name, role,
          officer_name: clean(body.officer_name, 100), designation: clean(body.designation, 100),
          issuing_authority: v.docs[0].issuing_authority, status: 'pending',
          assigned_places: Array.isArray(body.assigned_places) ? body.assigned_places.map((x) => clean(x, 100)).filter(Boolean).slice(0, 20) : [],
        });
        for (const d of v.docs) {
          await store.insertDocument({
            username, doc_type: d.doc_type,
            doc_number_masked: d.doc_type === 'CNIC' ? maskCnic(d.doc_number) : d.doc_number,
            doc_number_hash: docHash(d.doc_type, d.doc_number),
            doc_number_last4: d.doc_type === 'CNIC' ? cnicDigits(d.doc_number).slice(-4) : '',
            issuing_authority: d.issuing_authority, issue_date: d.issue_date, expiry_date: d.expiry_date,
          });
        }
        await store.throttleRecord('register', ipHash(req), now());
        return json(200, { ok: true, status: 'pending', note: 'Registration is PENDING. The master checks your appointment documents and approves the account; you cannot log in until then. Full CNIC numbers are never stored.' });
      }
      if (p === '/api/officer/login' && method === 'POST') {
        const stop = await throttleGate(req, 'login_fail', 10, 15 * 60 * 1000, 'too many failed logins — try again in 15 minutes');
        if (stop) return stop;
        const { body, error } = await readJson(req); if (error) return error;
        const officer = await store.getOfficer(clean(body.username, 40).toLowerCase());
        if (!officer || !verifyPassword(String(body.password || ''), officer.password_hash)) {
          await store.throttleRecord('login_fail', ipHash(req), now());
          return json(401, { error: 'invalid username or password' });
        }
        if (officer.status !== 'active') return json(403, { error: 'account is ' + officer.status + ' — master approval required before login' });
        const token = crypto.randomBytes(32).toString('hex');
        await store.createSession(crypto.createHash('sha256').update(token).digest('hex'), officer.username, now() + SESSION_TTL_MS);
        return json(200, { ok: true, username: officer.username, district: officer.district, role: officer.role },
          { 'Set-Cookie': `mandi_session=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_MS / 1000}` });
      }
      if (p === '/api/officer/logout' && method === 'POST') {
        const officer = await officerFromReq(req);
        if (officer) {
          const m = (req.headers.get('cookie') || '').match(/mandi_session=([^;]+)/);
          if (m) await store.deleteSession(crypto.createHash('sha256').update(decodeURIComponent(m[1])).digest('hex'));
        }
        return json(200, { ok: true }, { 'Set-Cookie': 'mandi_session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0' });
      }
      if (p === '/api/officer/me' && method === 'GET') {
        const officer = await officerFromReq(req);
        if (!officer) return json(200, { logged_in: false });
        return json(200, { logged_in: true, username: officer.username, district: officer.district, role: officer.role, assigned_places: officer.assigned_places || [] });
      }

      // ---- review queue ----
      if (p === '/api/review/propose' && method === 'POST') {
        const { body, error } = await readJson(req); if (error) return error;
        let proposedBy = null; let officer = null;
        if (adminConfigured && adminOk(body.code)) proposedBy = 'master';
        else {
          officer = await officerFromReq(req);
          if (!officer) return json(401, { error: 'master code or officer login required' });
          proposedBy = (officer.role === 'manager' ? 'manager:' : 'district-admin:') + officer.username;
        }
        const item = clean(body.item, 80);
        const loc = await store.getLocation(clean(body.district, 80));
        const price = Number(body.price);
        const unit = body.unit === 'dozen' ? 'dozen' : 'kg';
        const kind = body.kind === 'wholesale' ? 'wholesale' : 'retail';
        const source = clean(body.source, 150);
        const place = clean(body.place, 100);
        if (officer && loc && loc.name !== officer.district) return json(403, { error: 'officers can only propose rates for their own district' });
        if (officer && officer.role === 'manager') {
          const places = officer.assigned_places || [];
          if (!place || !places.some((x) => x.toLowerCase() === place.toLowerCase())) {
            return json(403, { error: 'managers must name one of their assigned places: ' + (places.join(', ') || '(none assigned yet)') });
          }
        }
        if (!(await store.listItems()).some((i) => i.name_en === item)) return json(400, { error: 'unknown item — ask the master to add it first' });
        if (!loc) return json(400, { error: 'unknown district/location' });
        if (!Number.isFinite(price) || price <= 0) return json(400, { error: 'price must be a number above 0' });
        if (!source) return json(400, { error: 'source name required' });
        if (isBlacklistedSource(source)) return json(400, { error: 'that source is blacklisted and can never be used for rates' });
        if (!validRateDate(body.date)) return json(400, { error: 'date must be YYYY-MM-DD and not in the future' });
        const r = { item, district: loc.name, price, unit, kind, variant: clean(body.variant, 80), place, source, date: body.date, proposed_by: proposedBy };
        const dup = await store.findPendingReview(r);
        if (dup) return json(200, { ok: true, id: dup.id, duplicate: true });
        const id = await store.insertReview(r);
        if (officer) await store.audit({ username: officer.username, district: officer.district, designation: officer.designation, action: 'review-proposed', detail: `${item} ${price}/${unit} (${kind}), ${body.date}, source: ${source}, queue #${id}` });
        return json(200, { ok: true, id, duplicate: false, status: 'pending' });
      }
      if (p === '/api/review/queue' && method === 'GET') {
        if (url.searchParams.has('code')) return json(403, { error: 'admin code must not be passed in the URL — use the Authorization header' });
        const status = url.searchParams.get('status') || 'pending';
        if (!['pending', 'approved', 'rejected'].includes(status)) return json(400, { error: 'bad status' });
        if (adminConfigured && adminOk(bearer(req))) return json(200, { rows: await store.listReview(status, null) });
        const officer = await officerFromReq(req);
        if (!officer) {
          if (!adminConfigured) return json(503, { error: 'admin is not configured on this deployment (ADMIN_CODE unset or too short)' });
          return json(401, { error: 'master code or officer login required' });
        }
        let rows = await store.listReview(status, officer.district);
        if (officer.role === 'manager') {
          const places = (officer.assigned_places || []).map((x) => x.toLowerCase());
          rows = rows.filter((r) => r.proposed_by === 'manager:' + officer.username ||
            (!String(r.proposed_by).startsWith('manager:') && places.includes(String(r.place || '').toLowerCase())));
        }
        return json(200, { rows });
      }
      if (p === '/api/review/decide' && method === 'POST') {
        const { body, error } = await readJson(req); if (error) return error;
        let decidedBy = null; let officer = null;
        if (adminConfigured && adminOk(body.code)) decidedBy = 'master';
        else {
          officer = await officerFromReq(req);
          if (!officer) {
            if (!adminConfigured) return json(503, { error: 'admin is not configured on this deployment (ADMIN_CODE unset or too short)' });
            return json(401, { error: 'master code or officer login required' });
          }
          if (officer.role === 'manager') return json(403, { error: 'managers cannot approve or reject proposals — only the district head or the master can' });
          decidedBy = 'district-admin:' + officer.username;
        }
        const id = Number(body.id);
        if (!Number.isInteger(id) || !['approve', 'reject'].includes(body.decision)) return json(400, { error: 'id and decision (approve/reject) required' });
        const row = await store.getReview(id);
        if (!row) return json(404, { error: 'queue entry not found' });
        if (row.status !== 'pending') return json(409, { error: 'already decided: ' + row.status });
        if (officer && row.district !== officer.district) return json(403, { error: 'district heads can only decide their own district' });
        if (body.decision === 'approve') {
          // Human wholesale proposals are per unit (Rs/kg); stored wholesale is
          // Rs/100kg for kg items — multiply, exactly as the original.
          const stored = row.kind === 'wholesale' && row.unit === 'kg' ? Number(row.price) * 100 : Number(row.price);
          await store.upsertSnapshots([{
            location: row.district, item: row.item, variant: row.variant || '', place: row.place || '',
            date: row.date, source: row.source,
            wholesale: row.kind === 'wholesale' ? stored : null,
            retail_bazaar: row.kind === 'wholesale' ? null : Number(row.price),
            retail_mandi: null, retail_auction: null,
          }]);
          await store.decideReview(id, 'approved', decidedBy);
        } else {
          await store.decideReview(id, 'rejected', decidedBy);
        }
        if (officer) await store.audit({ username: officer.username, district: officer.district, designation: officer.designation, action: 'review-decided', detail: `${body.decision}d queue #${id} (${row.item} ${row.price}/${row.unit}, ${row.district})` });
        return json(200, { ok: true, id, decision: body.decision === 'approve' ? 'approved' : 'rejected' });
      }

      // ---- master admin ----
      if (p.startsWith('/api/admin/')) {
        const isGet = method === 'GET';
        let body = {};
        if (!isGet) { const r = await readJson(req); if (r.error) return r.error; body = r.body; }
        if (url.searchParams.has('code')) return json(403, { error: 'admin code must not be passed in the URL — use the Authorization header' });
        const stop = await adminGate(req, isGet ? bearer(req) : (body.code || bearer(req)));
        if (stop) return stop;

        if (p === '/api/admin/refresh' && method === 'POST') {
          const last = Number(await store.metaGet('last_refresh') || 0);
          if (last && now() - last < 30 * 60 * 1000 && body.force !== true) {
            return json(200, { ok: false, reason: 'too-soon', retry_after_seconds: Math.ceil((30 * 60 * 1000 - (now() - last)) / 1000) });
          }
          return json(200, await runAmisRefresh({ store, env, fetchFn, nowMs: now() }));
        }
        if (p === '/api/admin/snapshot' && method === 'POST') {
          const loc = await store.getLocation(clean(body.city, 80));
          const item = clean(body.item, 80);
          if (!loc || !item || !validRateDate(body.date)) return json(400, { error: 'known city, item and a valid non-future date required' });
          const source = clean(body.source, 150) || 'admin-entry';
          if (isBlacklistedSource(source)) return json(400, { error: 'that source is blacklisted and can never be used for rates' });
          const official = await store.officialHead(loc.name);
          if (official) return json(403, { error: `district is officially managed by its ${official.designation} — the master cannot enter rates directly for ${loc.name}; use the review queue` });
          const vals = {};
          for (const k of ['wholesale', 'retail_bazaar', 'retail_mandi', 'retail_auction']) {
            if (body[k] === undefined || body[k] === null || body[k] === '') vals[k] = null;
            else if (!Number.isFinite(Number(body[k])) || Number(body[k]) < 0) return json(400, { error: k + ' must be a number of 0 or more' });
            else vals[k] = Number(body[k]);
          }
          await store.ensureItem({ name_en: item, name_ur: clean(body.name_ur, 60), unit: body.unit === 'dozen' ? 'dozen' : 'kg', category: ['vegetables', 'fruits', 'other'].includes(body.category) ? body.category : 'vegetables' });
          await store.upsertSnapshots([{ location: loc.name, item, variant: clean(body.variant, 80), place: clean(body.place, 100), date: body.date, source, ...vals }]);
          return json(200, { ok: true });
        }
        if (p === '/api/admin/item' && method === 'POST') {
          const item = clean(body.name_en, 80);
          if (!item) return json(400, { error: 'name_en required' });
          await store.ensureItem({ name_en: item, name_ur: clean(body.name_ur, 60), unit: body.unit === 'dozen' ? 'dozen' : 'kg', category: ['vegetables', 'fruits', 'other'].includes(body.category) ? body.category : 'vegetables' });
          return json(200, { ok: true });
        }
        if (p === '/api/admin/officers' && method === 'GET') {
          const status = url.searchParams.get('status') || '';
          if (status && !['pending', 'active', 'suspended', 'rejected'].includes(status)) return json(400, { error: 'bad status' });
          const officers = await store.listOfficers(status || null);
          const rows = [];
          for (const o of officers) {
            const docs = await store.listDocuments(o.username);
            rows.push({
              username: o.username, district: o.district, role: o.role, officer_name: o.officer_name,
              designation: o.designation, status: o.status, assigned_places: o.assigned_places || [],
              documents: docs.map((d) => ({ doc_type: d.doc_type, doc_number: d.doc_type === 'CNIC' ? maskCnic(d.doc_number_masked) : d.doc_number_masked, doc_number_last4: d.doc_number_last4 || '', issuing_authority: d.issuing_authority, issue_date: d.issue_date, expiry_date: d.expiry_date, ref: docRef(d) })),
            });
          }
          return json(200, { rows });
        }
        if (p === '/api/admin/officer/decide' && method === 'POST') {
          const username = clean(body.username, 40).toLowerCase();
          if (!['active', 'suspended', 'rejected', 'pending'].includes(body.status)) return json(400, { error: 'status must be active, suspended, rejected or pending' });
          const officer = await store.getOfficer(username);
          if (!officer) return json(404, { error: 'officer not found' });
          await store.setOfficerStatus(username, body.status);
          if (body.status !== 'active') await store.deleteOfficerSessions(username);
          await store.audit({ username: 'master', district: officer.district, designation: '', action: 'officer-' + body.status, detail: username });
          return json(200, { ok: true, username, status: body.status });
        }
        if (p === '/api/admin/audit' && method === 'GET') return json(200, { rows: await store.listAudit(100) });
        if (p === '/api/admin/recent' && method === 'GET') return json(200, { rows: await store.recentSnapshots(60) });
        return json(404, { error: 'not found' });
      }
      return json(404, { error: 'not found' });
    } catch (e) {
      console.error(e);
      // Error code only (e.g. pg 42P01, ENOTFOUND) — never the message,
      // which can carry host/credential details.
      return json(500, { error: 'server error', code: (e && e.code) || null });
    }
  };
}
