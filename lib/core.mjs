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

export function createHandler({ store, env = {}, now = () => Date.now(), fetchFn, blobStore }) {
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
  async function officerFromToken(token) {
    if (!token) return null;
    const hash = crypto.createHash('sha256').update(token).digest('hex');
    const sess = await store.getSession(hash);
    if (!sess || sess.expires_at <= now()) return null;
    const officer = await store.getOfficer(sess.username);
    return officer && officer.status === 'active' ? officer : null;
  }
  async function officerFromReq(req) {
    const cookie = req.headers.get('cookie') || '';
    const m = cookie.match(/(?:^|;\s*)mandi_session=([^;]+)/);
    return officerFromToken(m ? decodeURIComponent(m[1]) : bearer(req));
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

  // ---- original-frontend parity helpers ----
  async function provinceGroups() {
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
    return { locations, provinces };
  }
  const masterCodeOf = (req, body) => req.headers.get('x-master-code') || bearer(req) || (body && body.code) || '';
  async function getBlobs() {
    if (!blobStore) return null;
    try { return typeof blobStore === 'function' ? await blobStore() : blobStore; } catch { return null; }
  }
  function binary(bytes, mime) {
    return new Response(bytes, { status: 200, headers: { 'Content-Type': mime || 'application/octet-stream', ...SECURITY_HEADERS } });
  }
  const officerShape = (o, docs) => ({
    username: o.username, district: o.district, role: o.role, officer_name: o.officer_name,
    designation: o.designation, status: o.status, active: o.status === 'active',
    assigned_places: o.assigned_places || [],
    documents: (docs || []).map((d) => ({
      id: d.id, doc_type: d.doc_type,
      doc_number: d.doc_type === 'CNIC' ? maskCnic(d.doc_number_masked) : d.doc_number_masked,
      doc_number_last4: d.doc_number_last4 || '', issuing_authority: d.issuing_authority,
      issue_date: d.issue_date, expiry_date: d.expiry_date, scan_path: d.scan_path || null,
      ref: docRef(d),
    })),
  });
  async function officerWithDocs(o) { return officerShape(o, await store.listDocuments(o.username)); }
  // Shared account creation: public registration (pending), master-created
  // district head (inactive=suspended until activated), head-appointed
  // manager (inactive until activated). CNIC full number never stored.
  async function createOfficerAccount({ username, password, district, role, officer_name, designation, documents, status, assigned_places }) {
    if (!docSecret) return { status: 503, error: 'officer registration is not configured (DOC_HASH_SECRET/ADMIN_CODE unset) — CNIC protection cannot run, so registration fails closed' };
    const uname = clean(username, 40).toLowerCase();
    const loc = await store.getLocation(clean(district, 80));
    if (!/^[a-z0-9_.-]{3,40}$/.test(uname)) return { status: 400, error: 'username must be 3-40 chars: letters, digits, _ . -' };
    if (String(password || '').length < 8) return { status: 400, error: 'password must be at least 8 characters' };
    if (!loc || loc.kind !== 'district') return { status: 400, error: 'district must be one of the 168 districts' };
    if (!clean(officer_name, 100) || !clean(designation, 100)) return { status: 400, error: 'officer_name and designation required' };
    const v = validateDocuments(documents);
    if (v.error) return { status: 400, error: v.error };
    if (await store.getOfficer(uname)) return { status: 409, error: 'username already exists' };
    if (role === 'head' && status !== 'pending') {
      const heads = (await store.listOfficers(null)).filter((o) => o.district === loc.name && o.role === 'head' && o.status !== 'rejected');
      if (heads.length) return { status: 409, error: `${loc.name} already has a district head (${heads[0].username}) — remove that account first` };
    }
    await store.insertOfficer({
      username: uname, password_hash: hashPassword(String(password)), district: loc.name, role,
      officer_name: clean(officer_name, 100), designation: clean(designation, 100),
      issuing_authority: v.docs[0].issuing_authority, status,
      assigned_places: Array.isArray(assigned_places) ? assigned_places.map((x) => clean(x, 100)).filter(Boolean).slice(0, 20) : [],
    });
    for (const d of v.docs) {
      await store.insertDocument({
        username: uname, doc_type: d.doc_type,
        doc_number_masked: d.doc_type === 'CNIC' ? maskCnic(d.doc_number) : d.doc_number,
        doc_number_hash: docHash(d.doc_type, d.doc_number),
        doc_number_last4: d.doc_type === 'CNIC' ? cnicDigits(d.doc_number).slice(-4) : '',
        issuing_authority: d.issuing_authority, issue_date: d.issue_date, expiry_date: d.expiry_date,
      });
    }
    return { officer: await store.getOfficer(uname), docs: v.docs };
  }
  const MAX_UPLOAD = 5 * 1024 * 1024;
  async function readUpload(req, field, allowed) {
    let form;
    try { form = await req.formData(); } catch { return { error: json(400, { error: 'multipart form required' }) }; }
    const file = form.get(field);
    if (!file || typeof file.arrayBuffer !== 'function') return { error: json(400, { error: field + ' file required' }) };
    if (file.size > MAX_UPLOAD) return { error: json(400, { error: 'file is over the 5MB limit' }) };
    const mime = String(file.type || '').toLowerCase();
    if (!allowed.includes(mime)) return { error: json(400, { error: 'file type not allowed: ' + (mime || 'unknown') }) };
    return { form, file, mime, bytes: new Uint8Array(await file.arrayBuffer()) };
  }
  const photoShape = (ph) => ({
    id: ph.id, district: ph.district, place: ph.place, date: ph.date,
    source_label: ph.source_label, status: ph.status, uploaded_by: ph.uploaded_by,
    file_url: '/api/photos/file/' + ph.id,
  });

  return async function handler(req) {
    try {
      const url = new URL(req.url);
      const p = url.pathname;
      const method = req.method;

      if (p === '/health' && method === 'GET') {
        return json(200, { ok: true, service: 'mandi-price-intelligence', admin_configured: adminConfigured, db_configured: !!(env.DATABASE_URL || env.POSTGRES_URL || env.POSTGRES_PRISMA_URL || env.NEON_DATABASE_URL), rates_max_age_days: RATES_MAX_AGE_DAYS });
      }
      if (p === '/api/meta' && method === 'GET') {
        const { locations, provinces } = await provinceGroups();
        return json(200, {
          cities: locations.map((l) => l.name),
          provinces,
          districts: locations.filter((l) => l.kind === 'district').length,
          locations: locations.length,
          items: (await store.listItems()).map((i) => ({ en: i.name_en, ur: i.name_ur, unit: i.unit, category: i.category })),
          latest_date: await store.latestDate(null),
          sources: [
            { name: 'AMIS Pakistan', note: 'daily wholesale changes from amis.pk, refreshed daily' },
            { name: 'District officers', note: 'rates entered by each district head, and manager proposals approved by the head or master — every rate labelled with its source and date' },
          ],
          flag_threshold: FLAG_THRESHOLD,
          rates_max_age_days: RATES_MAX_AGE_DAYS,
          notice: 'Every rate carries its source and date. Rates older than 7 days are never shown as current. Nearest-hub rates are labelled and are never the district\'s own.',
        });
      }
      if (p === '/api/provinces' && method === 'GET') {
        const { provinces } = await provinceGroups();
        return json(200, { provinces: provinces.map((g) => ({
          name: g.name,
          districts: g.districts.filter((d) => d.kind === 'district').length,
          locations: g.districts.length,
          with_rates: g.districts.filter((d) => d.has_rates).length,
          with_current_rates: g.districts.filter((d) => d.has_current_rates).length,
        })) });
      }
      if (p === '/api/districts' && method === 'GET') {
        const { locations, provinces } = await provinceGroups();
        const province = url.searchParams.get('province');
        if (province) {
          const g = provinces.find((x) => x.name === province);
          if (!g) return json(404, { error: 'unknown province' });
          return json(200, { province: g.name, districts: g.districts });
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
        const today = await todayRows(loc.name, category || null);
        const head = await store.officialHead(loc.name);
        return json(200, { ...today, category: category || null, official: head ? { designation: head.designation, district: loc.name } : null });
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
          rises: [...withChange].sort((a, b) => b.change_pct - a.change_pct).slice(0, Math.min(10, Math.max(1, Number(url.searchParams.get('limit')) || 5))),
          falls: [...withChange].sort((a, b) => a.change_pct - b.change_pct).slice(0, Math.min(10, Math.max(1, Number(url.searchParams.get('limit')) || 5))),
        });
      }
      if (p === '/api/history' && method === 'GET') {
        const item = clean(url.searchParams.get('item'), 80);
        const city = clean(url.searchParams.get('city'), 80);
        const loc = city && await store.getLocation(city);
        if (!item || !loc) return json(400, { error: 'item and a known city required' });
        const rows = await store.history(item, loc.name);
        const points = rows.map((r) => ({ date: r.date, wholesale_per_unit: r.wholesale === null ? null : round2(perUnit(r.wholesale, r.unit)), retail_bazaar: r.retail_bazaar === null ? null : Number(r.retail_bazaar), source: r.source }));
        return json(200, { item, city: loc.name, points, rows: points });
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
          const cDate = await store.latestItemDate(item);
          let cheapestWholesale = null;
          if (cDate && isCurrentDate(cDate, now())) {
            const cRows = await store.cheapestRows(item, cDate);
            if (cRows.length) cheapestWholesale = { city: cRows[0].location, per_unit: round2(perUnit(cRows[0].wholesale, cRows[0].unit)), unit: cRows[0].unit };
          }
          return json(200, { item, verdict: 'no-official-rate', unit, unit_ur: unitUrdu(unit), stale: !!staleRow, stale_date: staleRow ? staleRow.date : null, stale_city: staleRow ? staleRow.location : null, cheapest_wholesale: cheapestWholesale, cheapest_wholesale_date: cheapestWholesale ? cDate : null, note: staleRow ? `The last official retail rate on file (${staleRow.location}, ${staleRow.date}) is more than 7 days old — too old for a verdict today. Wholesale comparison below is not a retail verdict.` : 'No official retail rate on file for this item yet. Wholesale comparison below is not a retail verdict.' });
        }
        const official = Number(row.retail_bazaar);
        const pct = ((paid - official) / official) * 100;
        return json(200, { item, city: row.location, date: row.date, unit, unit_ur: unitUrdu(unit), official_bazaar_rate: official, price_paid: paid, difference: round2(paid - official), difference_pct: round2(pct), verdict: pct > 10 ? 'overcharged' : pct > 0 ? 'slightly-above' : 'fair' });
      }

      // ---- officer registration / login ----
      if ((p === '/api/register/officer' || p === '/api/register/head' || p === '/api/register/manager') && method === 'POST') {
        const stop = await throttleGate(req, 'register', 5, 3600 * 1000, 'too many registrations from this connection — try again in an hour');
        if (stop) return stop;
        const { body, error } = await readJson(req); if (error) return error;
        const role = p.endsWith('/manager') || body.role === 'manager' ? 'manager' : 'head';
        const r = await createOfficerAccount({
          username: body.username, password: body.password, district: body.district, role,
          officer_name: body.officer_name, designation: body.designation,
          documents: body.documents, status: 'pending', assigned_places: body.assigned_places,
        });
        if (r.error) return json(r.status, { error: r.error });
        await store.throttleRecord('register', ipHash(req), now());
        const docs = await store.listDocuments(r.officer.username);
        return json(200, {
          ok: true, status: 'pending', username: r.officer.username, district: r.officer.district, role,
          documents: docs.map((d) => ({ id: d.id, doc_type: d.doc_type, doc_number: d.doc_type === 'CNIC' ? maskCnic(d.doc_number_masked) : d.doc_number_masked })),
          note: 'Registration is PENDING. The approver checks your appointment documents and approves the account; you cannot log in until then. Full CNIC numbers are never stored.',
        });
      }
      if ((p === '/api/officer/login' || p === '/api/district-admin/login') && method === 'POST') {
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
        return json(200, { ok: true, token, username: officer.username, district: officer.district, role: officer.role, assigned_places: officer.assigned_places || [] },
          { 'Set-Cookie': `mandi_session=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_MS / 1000}` });
      }
      if ((p === '/api/officer/logout' || p === '/api/district-admin/logout') && method === 'POST') {
        const m = (req.headers.get('cookie') || '').match(/mandi_session=([^;]+)/);
        const token = m ? decodeURIComponent(m[1]) : bearer(req);
        if (token) await store.deleteSession(crypto.createHash('sha256').update(token).digest('hex'));
        return json(200, { ok: true }, { 'Set-Cookie': 'mandi_session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0' });
      }
      if (p === '/api/officer/me' && method === 'GET') {
        const officer = await officerFromReq(req);
        if (!officer) return json(200, { logged_in: false });
        return json(200, { logged_in: true, username: officer.username, district: officer.district, role: officer.role, assigned_places: officer.assigned_places || [] });
      }

      if (p === '/api/district-admin/change-password' && method === 'POST') {
        const officer = await officerFromReq(req);
        if (!officer) return json(401, { error: 'login required' });
        const { body, error } = await readJson(req); if (error) return error;
        if (!verifyPassword(String(body.old_password || ''), officer.password_hash)) return json(403, { error: 'old password is wrong' });
        if (String(body.new_password || '').length < 8) return json(400, { error: 'new password must be at least 8 characters' });
        await store.updateOfficerPassword(officer.username, hashPassword(String(body.new_password)));
        const m = (req.headers.get('cookie') || '').match(/mandi_session=([^;]+)/);
        const cur = m ? decodeURIComponent(m[1]) : bearer(req);
        const keepHash = cur ? crypto.createHash('sha256').update(cur).digest('hex') : '';
        if (store.deleteOtherSessions) await store.deleteOtherSessions(officer.username, keepHash);
        await store.audit({ username: officer.username, district: officer.district, designation: officer.designation, action: 'password-changed', detail: '' });
        return json(200, { ok: true });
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
        if (adminConfigured && adminOk(masterCodeOf(req))) return json(200, { rows: await store.listReview(status, null) });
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
        if (adminConfigured && adminOk(masterCodeOf(req, body))) decidedBy = 'master';
        else {
          officer = (await officerFromReq(req)) || (await officerFromToken(body.token));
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

      // ---- grounded rate chat (original frontend) ----
      if (p === '/api/chat' && method === 'POST') {
        const { body, error } = await readJson(req); if (error) return error;
        const raw = String(body.q || '').trim();
        if (!raw) return json(400, { error: 'q (question) required' });
        if (raw.length > 500) return json(400, { error: 'question too long' });
        const isUrdu = /[\u0600-\u06FF]/.test(raw);
        const lower = raw.toLowerCase();
        const ask = (answer) => json(200, { ok: true, found: false, answer, item: null, district: null, rate: null, unit: null, unit_ur: null, date: null, source: null, nearest_rates_from: null, fallback: false });
        const items = await store.listItems();
        const locations = await store.listLocations();
        const URDU_DISTRICTS = {
          'لاہور': 'Lahore', 'کراچی': 'Karachi', 'پشاور': 'Peshawar', 'نوشہرہ': 'Nowshera',
          'اسلام آباد': 'Islamabad', 'راولپنڈی': 'Rawalpindi', 'فیصل آباد': 'Faisalabad',
          'ملتان': 'Multan', 'گوجرانوالہ': 'Gujranwala', 'سیالکوٹ': 'Sialkot',
          'سرگودھا': 'Sargodha', 'بہاولپور': 'Bahawalpur', 'کوئٹہ': 'Quetta',
          'حیدرآباد': 'Hyderabad', 'سکھر': 'Sukkur', 'بنوں': 'Bannu',
          'مانسہرہ': 'Mansehra', 'ایبٹ آباد': 'Abbottabad', 'مردان': 'Mardan',
          'چارسدہ': 'Charsadda', 'صوابی': 'Swabi', 'کوہاٹ': 'Kohat', 'سوات': 'Swat',
          'ڈیرہ غازی خان': 'Dera Ghazi Khan', 'ڈیرہ اسماعیل خان': 'Dera Ismail Khan',
          'جہلم': 'Jhelum', 'گجرات': 'Gujrat', 'چکوال': 'Chakwal', 'جھنگ': 'Jhang',
          'اوکاڑہ': 'Okara', 'قصور': 'Kasur', 'ساہیوال': 'Sahiwal', 'رحیم یار خان': 'Rahim Yar Khan',
          'شیخوپورہ': 'Sheikhupura', 'اٹک': 'Attock', 'ہری پور': 'Haripur', 'مری': 'Murree',
          'گلگت': 'Gilgit', 'سکردو': 'Skardu', 'مظفرآباد': 'Muzaffarabad', 'میرپور': 'Mirpur',
        };
        let district = null;
        for (const [ur, en] of Object.entries(URDU_DISTRICTS)) if (raw.includes(ur)) { district = en; break; }
        if (!district) for (const l of [...locations].sort((a, b) => b.name.length - a.name.length)) {
          if (lower.includes(l.name.toLowerCase())) { district = l.name; break; }
        }
        let item = null;
        for (const it of [...items].sort((a, b) => (b.name_ur || '').length - (a.name_ur || '').length)) {
          if (it.name_ur && raw.includes(it.name_ur)) { item = it; break; }
        }
        if (!item) for (const it of [...items].sort((a, b) => b.name_en.length - a.name_en.length)) {
          if (lower.includes(it.name_en.toLowerCase())) { item = it; break; }
        }
        if (!item && !district) return ask(isUrdu ? 'Samajh nahi aaya. Kisi sabzi ya phal ka naam aur district batayein, misal: "Lahore mein tomato ka rate".' : 'I could not understand that. Please name a fruit or vegetable and a district, e.g. "tomato rate in Lahore".');
        if (!item) return ask(isUrdu
          ? `Woh cheez meri list mein nahi hai. ${district} mein main in cheezon ka rate bata sakta hoon: ${items.map((i) => i.name_en).join(', ')}.`
          : `I don't track that item yet. In ${district} I can answer for: ${items.map((i) => i.name_en).join(', ')}.`);
        if (!district) return ask(isUrdu ? `${item.name_en} (${item.name_ur}) kis district mein? District ka naam batayein.` : `Which district for ${item.name_en}? Please name the district.`);
        const t = await todayRows(district, null);
        const row = t.rows.find((r) => r.item === item.name_en);
        if (!row) {
          const staleOwn = t.last_own_date && !isCurrentDate(t.last_own_date, now());
          return ask(isUrdu
            ? `${district} mein ${item.name_en} ka current rate file mein nahi hai${staleOwn ? ` (district ka aakhri rate ${t.last_own_date} ka tha, 7 din se purana)` : t.date ? ` (${t.nearest_rates_from || district} ke ${t.date} ke rates mein ${item.name_en} shaamil nahi)` : ''}. Main rate guess nahi karta.`
            : `No current rate on file for ${item.name_en} in ${district}${staleOwn ? ` (the district's last rates were ${t.last_own_date}, more than 7 days old)` : t.date ? ` (the ${t.date} rates on file for ${t.nearest_rates_from || district} do not include ${item.name_en})` : ''}. I never guess a price.`);
        }
        const perEn = row.unit === 'dozen' ? 'per dozen' : 'per kg';
        const parts = [];
        if (row.wholesale_per_unit !== null) parts.push(isUrdu ? `thok (wholesale) Rs ${row.wholesale_per_unit} fi ${unitUrdu(row.unit)}` : `wholesale Rs ${row.wholesale_per_unit} ${perEn}`);
        if (row.retail_bazaar !== null) parts.push(isUrdu ? `bazaar retail Rs ${row.retail_bazaar} fi ${unitUrdu(row.unit)}` : `retail Rs ${row.retail_bazaar} ${perEn}`);
        const fallback = !!t.nearest_rates_from;
        const answer = fallback
          ? (isUrdu
            ? `${district} mein ${item.name_en} (${item.name_ur}) ka apna rate abhi nahi hai. Nazdeek tareen ${t.nearest_rates_from} ka rate: ${parts.join(' — ')} — tareekh ${t.date}, source: ${row.source}. Yeh ${t.nearest_rates_from} ka rate hai, ${district} ka nahi.`
            : `No rate of its own for ${item.name_en} in ${district} yet. Nearest rates (${t.nearest_rates_from}): ${parts.join(' · ')} — dated ${t.date}, source: ${row.source}. This is ${t.nearest_rates_from}'s rate, not ${district}'s.`)
          : (isUrdu
            ? `${district} mein ${item.name_en} (${item.name_ur}): ${parts.join(' — ')} — tareekh ${t.date}, source: ${row.source}.`
            : `${item.name_en} in ${district}: ${parts.join(' · ')} — dated ${t.date}, source: ${row.source}.`);
        return json(200, {
          ok: true, found: true, answer, item: item.name_en, district,
          rate: row.retail_bazaar !== null ? row.retail_bazaar : row.wholesale_per_unit,
          unit: row.unit, unit_ur: unitUrdu(row.unit), date: t.date, source: row.source,
          nearest_rates_from: t.nearest_rates_from, fallback,
        });
      }

      // ---- official rates-page photos (public read) ----
      if (p === '/api/district/photos' && method === 'GET') {
        const loc = await store.getLocation(clean(url.searchParams.get('district'), 80));
        if (!loc) return json(404, { error: 'unknown district/location' });
        const approved = await store.listPhotos(loc.name, 'approved');
        const latest_by_place = {};
        for (const ph of approved) if (!latest_by_place[ph.place]) latest_by_place[ph.place] = photoShape(ph);
        return json(200, { district: loc.name, latest_by_place, history: approved.slice(0, 12).map(photoShape) });
      }
      if (p.startsWith('/api/photos/file/') && method === 'GET') {
        const ph = await store.getPhoto(Number(p.slice('/api/photos/file/'.length)));
        if (!ph) return json(404, { error: 'photo not found' });
        if (ph.status !== 'approved') {
          const officer = await officerFromReq(req);
          const master = adminConfigured && adminOk(masterCodeOf(req));
          if (!master && !(officer && officer.role === 'head' && officer.district === ph.district)) {
            return json(403, { error: 'only approved photos are public' });
          }
        }
        const blobs = await getBlobs();
        const bytes = blobs && await blobs.get(ph.file_key);
        if (!bytes) return json(404, { error: 'photo file not found — it may need a re-upload' });
        return binary(bytes, ph.mime);
      }
      if (p === '/api/district-manager/photo' && method === 'POST') {
        const officer = await officerFromReq(req);
        if (!officer || officer.role !== 'manager') return json(403, { error: 'manager login required' });
        const blobs = await getBlobs();
        if (!blobs) return json(503, { error: 'photo storage is not available on this deployment yet' });
        const up = await readUpload(req, 'photo', ['image/jpeg', 'image/png', 'image/webp']);
        if (up.error) return up.error;
        const place = clean(up.form.get('place'), 100);
        const date = clean(up.form.get('date'), 10) || pktToday(now());
        const sourceLabel = clean(up.form.get('source_label'), 150) || 'Market Committee daily rate list';
        const places = officer.assigned_places || [];
        if (!place || !places.some((x) => x.toLowerCase() === place.toLowerCase())) {
          return json(403, { error: 'managers can only upload photos for their assigned places: ' + (places.join(', ') || '(none assigned yet)') });
        }
        if (!validRateDate(date)) return json(400, { error: 'date must be YYYY-MM-DD and not in the future' });
        const key = `photo/${officer.district}/${place}/${date}/${now()}-${crypto.randomBytes(6).toString('hex')}`;
        await blobs.set(key, up.bytes, { metadata: { mime: up.mime, kind: 'rate-photo' } });
        await store.supersedePhotos(officer.district, place, date, 'pending', 0);
        const id = await store.insertPhoto({ district: officer.district, place, date, source_label: sourceLabel, file_key: key, mime: up.mime, uploaded_by: officer.username });
        await store.audit({ username: officer.username, district: officer.district, designation: officer.designation, action: 'photo-uploaded', detail: `${place}, ${date}, photo #${id}` });
        return json(200, { ok: true, id, place, date, status: 'pending' });
      }
      if (p === '/api/photo/decide' && method === 'POST') {
        const { body, error } = await readJson(req); if (error) return error;
        const ph = await store.getPhoto(Number(body.id));
        if (!ph) return json(404, { error: 'photo not found' });
        if (!['approve', 'reject'].includes(body.decision)) return json(400, { error: 'decision (approve/reject) required' });
        let decidedBy = null;
        if (adminConfigured && adminOk(masterCodeOf(req, body))) decidedBy = 'master';
        else {
          const officer = await officerFromReq(req);
          if (!officer || officer.role !== 'head' || officer.district !== ph.district) {
            return json(403, { error: 'only the district head of this district (or the master) can decide this photo' });
          }
          decidedBy = 'district-admin:' + officer.username;
        }
        if (ph.status !== 'pending') return json(409, { error: 'already decided: ' + ph.status });
        if (body.decision === 'approve') await store.supersedePhotos(ph.district, ph.place, ph.date, 'approved', ph.id);
        await store.decidePhoto(ph.id, body.decision === 'approve' ? 'approved' : 'rejected', decidedBy);
        return json(200, { ok: true, id: ph.id, decision: body.decision === 'approve' ? 'approved' : 'rejected' });
      }

      // ---- document scans ----
      if (p === '/api/register/scan' && method === 'POST') {
        const blobs = await getBlobs();
        if (!blobs) return json(503, { error: 'scan storage is not available on this deployment yet — your approver checks the paper documents meanwhile' });
        const up = await readUpload(req, 'scan', ['image/jpeg', 'image/png', 'image/webp', 'application/pdf']);
        if (up.error) return up.error;
        const username = clean(up.form.get('username'), 40).toLowerCase();
        const docNumber = clean(up.form.get('doc_number'), 100);
        const officer = await store.getOfficer(username);
        if (!officer) return json(404, { error: 'account not found' });
        if (officer.status !== 'pending') return json(403, { error: 'scans can only be added while your account is still pending' });
        const key = `scan/${username}/${now()}-${crypto.randomBytes(6).toString('hex')}`;
        const attached = await store.attachScan(username, docNumber, key, up.mime);
        if (!attached) return json(409, { error: 'no matching document without a scan — one scan per document, and it cannot be replaced by re-uploading' });
        await blobs.set(key, up.bytes, { metadata: { mime: up.mime, kind: 'doc-scan' } });
        return json(200, { ok: true });
      }
      if (p.startsWith('/api/documents/scan/') && method === 'GET') {
        const doc = await store.getDocument(Number(p.slice('/api/documents/scan/'.length)));
        if (!doc || !doc.scan_key) return json(404, { error: 'scan not found' });
        const officer = await officerFromReq(req);
        const master = adminConfigured && adminOk(masterCodeOf(req));
        const allowed = master || (officer && (officer.username === doc.username
          || (officer.role === 'head' && officer.district === doc.district)));
        if (!allowed) return json(403, { error: 'only the master, the account holder, or the head of the account\'s district can view this scan' });
        const blobs = await getBlobs();
        const bytes = blobs && await blobs.get(doc.scan_key);
        if (!bytes) return json(404, { error: 'scan file not found — it may need a re-upload' });
        return binary(bytes, doc.scan_mime);
      }

      // ---- district head (district-admin) + manager management ----
      if (p.startsWith('/api/district-admin/')) {
        const sub = p.slice('/api/district-admin/'.length);
        if (!['login', 'logout', 'change-password'].includes(sub)) {
          let body = {};
          if (method === 'POST') { const r = await readJson(req); if (r.error) return r.error; body = r.body; }
          const officer = (await officerFromReq(req)) || (await officerFromToken(body.token));
          if (!officer) return json(401, { error: 'district-admin login required' });
          const headOnly = () => officer.role !== 'head'
            ? json(403, { error: 'district head login required — managers use the Manager page' }) : null;

          if (sub === 'my-rates' && method === 'GET') {
            const rows = await store.myRates(officer.district, 60);
            return json(200, { district: officer.district, rows: rows.map((r) => ({ date: r.date, item: r.item, variant: r.variant, place: r.place, w: r.wholesale, rb: r.retail_bazaar, unit: r.unit, source: r.source })) });
          }
          if (sub === 'rate' && method === 'POST') {
            const stop = headOnly(); if (stop) return stop;
            const district = clean(body.district, 80) || officer.district;
            if (district !== officer.district) return json(403, { error: 'district heads can only add rates for their own district' });
            const item = clean(body.item, 80);
            const price = Number(body.price);
            const unit = body.unit === 'dozen' ? 'dozen' : 'kg';
            const kind = body.kind === 'wholesale' ? 'wholesale' : 'retail';
            const source = clean(body.source, 150);
            const place = clean(body.place, 100);
            if (!(await store.listItems()).some((i) => i.name_en === item)) return json(400, { error: 'unknown item — ask the master to add it first' });
            if (!Number.isFinite(price) || price <= 0) return json(400, { error: 'price must be a number above 0' });
            if (!source) return json(400, { error: 'source name required' });
            if (isBlacklistedSource(source)) return json(400, { error: 'that source is blacklisted and can never be used for rates' });
            if (!validRateDate(body.date)) return json(400, { error: 'date must be YYYY-MM-DD and not in the future' });
            const stored = kind === 'wholesale' && unit === 'kg' ? price * 100 : price;
            await store.upsertSnapshots([{
              location: officer.district, item, variant: clean(body.variant, 80), place,
              date: body.date, source,
              wholesale: kind === 'wholesale' ? stored : null,
              retail_bazaar: kind === 'wholesale' ? null : price,
              retail_mandi: null, retail_auction: null,
            }]);
            await store.audit({ username: officer.username, district: officer.district, designation: officer.designation, action: 'rate-entered', detail: `${item} ${price}/${unit} (${kind}), ${body.date}, source: ${source}` });
            return json(200, { ok: true, item, district: officer.district, date: body.date });
          }
          if (sub === 'rate/delete' && method === 'POST') {
            const stop = headOnly(); if (stop) return stop;
            const district = clean(body.district, 80) || officer.district;
            if (district !== officer.district) return json(403, { error: 'district heads can only delete rates for their own district' });
            const n = await store.deleteSnapshot(officer.district, clean(body.item, 80), clean(body.date, 10));
            if (!n) return json(404, { error: 'no such rate entry' });
            await store.audit({ username: officer.username, district: officer.district, designation: officer.designation, action: 'rate-deleted', detail: `${clean(body.item, 80)} (${clean(body.date, 10)})` });
            return json(200, { ok: true });
          }
          if (sub === 'managers' && method === 'GET') {
            const stop = headOnly(); if (stop) return stop;
            const mgrs = (await store.listOfficers(null)).filter((o) => o.role === 'manager' && o.district === officer.district && o.status !== 'pending');
            return json(200, { managers: await Promise.all(mgrs.map(officerWithDocs)) });
          }
          if (sub === 'pending-managers' && method === 'GET') {
            const stop = headOnly(); if (stop) return stop;
            const mgrs = (await store.listOfficers('pending')).filter((o) => o.role === 'manager' && o.district === officer.district);
            return json(200, { pending: await Promise.all(mgrs.map(officerWithDocs)) });
          }
          if (sub === 'manager' && method === 'POST') {
            const stop = headOnly(); if (stop) return stop;
            if (!clean(body.appointment_ref, 100)) return json(400, { error: 'appointment_ref (the written appointment order) is required' });
            const r = await createOfficerAccount({
              username: body.username, password: body.password, district: officer.district, role: 'manager',
              officer_name: body.name || body.officer_name, designation: body.designation,
              documents: body.documents, status: 'suspended', assigned_places: body.assigned_places || [],
            });
            if (r.error) return json(r.status, { error: r.error });
            await store.audit({ username: officer.username, district: officer.district, designation: officer.designation, action: 'manager-appointed', detail: `${r.officer.username}, appointment order ${clean(body.appointment_ref, 100)}` });
            return json(200, { ok: true, username: r.officer.username, district: officer.district, status: 'inactive' });
          }
          if (sub === 'manager/approve' && method === 'POST') {
            const stop = headOnly(); if (stop) return stop;
            const target = await store.getOfficer(clean(body.username, 40).toLowerCase());
            if (!target || target.role !== 'manager' || target.district !== officer.district) return json(404, { error: 'manager registration not found in your district' });
            if (target.status !== 'pending') return json(409, { error: 'already decided: ' + target.status });
            if (!['approve', 'reject'].includes(body.decision)) return json(400, { error: 'decision (approve/reject) required' });
            if (body.decision === 'approve' && !clean(body.appointment_ref, 100)) return json(400, { error: 'appointment_ref (the appointment order) is required to approve a manager' });
            await store.setOfficerStatus(target.username, body.decision === 'approve' ? 'active' : 'rejected');
            if (body.decision !== 'approve') await store.deleteOfficerSessions(target.username);
            await store.audit({ username: officer.username, district: officer.district, designation: officer.designation, action: 'manager-' + body.decision + 'd', detail: target.username + (body.appointment_ref ? `, appointment order ${clean(body.appointment_ref, 100)}` : '') });
            return json(200, { ok: true, username: target.username, decision: body.decision === 'approve' ? 'approved' : 'rejected' });
          }
          if (['manager/activate', 'manager/suspend', 'manager/places'].includes(sub) && method === 'POST') {
            const stop = headOnly(); if (stop) return stop;
            const target = await store.getOfficer(clean(body.username, 40).toLowerCase());
            if (!target || target.role !== 'manager' || target.district !== officer.district) return json(404, { error: 'manager not found in your district' });
            if (sub === 'manager/places') {
              const places = Array.isArray(body.places) ? body.places.map((x) => clean(x, 100)).filter(Boolean).slice(0, 20) : null;
              if (!places) return json(400, { error: 'places array required' });
              await store.setAssignedPlaces(target.username, places);
              await store.audit({ username: officer.username, district: officer.district, designation: officer.designation, action: 'manager-places', detail: `${target.username}: ${places.join(', ') || '(none)'}` });
              return json(200, { ok: true, username: target.username, assigned_places: places });
            }
            const status = sub === 'manager/activate' ? 'active' : 'suspended';
            await store.setOfficerStatus(target.username, status);
            if (status !== 'active') await store.deleteOfficerSessions(target.username);
            await store.audit({ username: officer.username, district: officer.district, designation: officer.designation, action: 'manager-' + status, detail: target.username });
            return json(200, { ok: true, username: target.username, status });
          }
          if (sub === 'photos' && method === 'GET') {
            const stop = headOnly(); if (stop) return stop;
            const status = url.searchParams.get('status') || 'pending';
            if (!['pending', 'approved', 'rejected', 'superseded'].includes(status)) return json(400, { error: 'bad status' });
            const photos = await store.listPhotos(officer.district, status);
            return json(200, { photos: photos.map(photoShape) });
          }
          return json(404, { error: 'not found' });
        }
      }

      // ---- master admin ----
      if (p.startsWith('/api/admin/')) {
        const isGet = method === 'GET';
        let body = {};
        if (!isGet) { const r = await readJson(req); if (r.error) return r.error; body = r.body; }
        if (url.searchParams.has('code')) return json(403, { error: 'admin code must not be passed in the URL — use the Authorization header' });
        const stop = await adminGate(req, masterCodeOf(req, body));
        if (stop) return stop;

        if (p === '/api/admin/refresh' && method === 'POST') {
          const last = Number(await store.metaGet('last_refresh') || 0);
          if (last && now() - last < 30 * 60 * 1000 && body.force !== true) {
            return json(200, { ok: false, reason: 'too-soon', retry_after_seconds: Math.ceil((30 * 60 * 1000 - (now() - last)) / 1000) });
          }
          const r = await runAmisRefresh({ store, env, fetchFn, nowMs: now() });
          return json(200, { ...r, inserted: r.written || 0, updated: 0 });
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
        if (p === '/api/admin/recent' && method === 'GET') {
          const rows = await store.recentSnapshots(60);
          return json(200, { rows: rows.map((r) => ({ ...r, w: r.wholesale, rb: r.retail_bazaar })) });
        }
        if (p === '/api/admin/refresh-viewprices' && method === 'POST') {
          // Honest gap: the AMIS ViewPrices bulk refresh is not ported to
          // this deployment yet. The daily-changes refresh above is the
          // working path; nothing here pretends otherwise.
          return json(200, { ok: false, reason: 'AMIS ViewPrices refresh is not available on this deployment yet — use "Refresh live data now" (AMIS daily changes) instead.' });
        }
        if (p === '/api/admin/city' && method === 'POST') {
          const name = clean(body.name, 80);
          const province = clean(body.province, 60);
          if (!name || !province) return json(400, { error: 'district name and province required' });
          if (await store.getLocation(name)) return json(409, { error: 'district already exists' });
          await store.addLocation(name, province);
          return json(200, { ok: true, name, province });
        }
        if (p === '/api/admin/district-admin' && method === 'POST') {
          const r = await createOfficerAccount({
            username: body.username, password: body.password, district: body.district, role: 'head',
            officer_name: body.officer_name, designation: body.designation,
            documents: body.documents, status: 'suspended',
          });
          if (r.error) return json(r.status, { error: r.error });
          await store.audit({ username: 'master', district: r.officer.district, designation: '', action: 'district-admin-created', detail: r.officer.username });
          return json(200, { ok: true, username: r.officer.username, district: r.officer.district, status: 'inactive' });
        }
        if (p === '/api/admin/district-admins' && method === 'GET') {
          const heads = (await store.listOfficers(null)).filter((o) => o.role === 'head' && o.status !== 'pending' && o.status !== 'rejected');
          return json(200, { admins: await Promise.all(heads.map(officerWithDocs)) });
        }
        if (['/api/admin/district-admin/activate', '/api/admin/district-admin/suspend', '/api/admin/district-admin/remove'].includes(p) && method === 'POST') {
          const target = await store.getOfficer(clean(body.username, 40).toLowerCase());
          if (!target || target.role !== 'head') return json(404, { error: 'district admin not found' });
          if (p.endsWith('/remove')) {
            await store.deleteOfficer(target.username);
            await store.audit({ username: 'master', district: target.district, designation: '', action: 'district-admin-removed', detail: target.username });
            return json(200, { ok: true, username: target.username, removed: true });
          }
          const status = p.endsWith('/activate') ? 'active' : 'suspended';
          if (status === 'active') {
            const other = (await store.listOfficers('active')).find((o) => o.role === 'head' && o.district === target.district && o.username !== target.username);
            if (other) return json(409, { error: `${target.district} already has an active head (${other.username}) — suspend or remove that account first` });
          }
          await store.setOfficerStatus(target.username, status);
          if (status !== 'active') await store.deleteOfficerSessions(target.username);
          await store.audit({ username: 'master', district: target.district, designation: '', action: 'district-admin-' + status, detail: target.username });
          return json(200, { ok: true, username: target.username, status });
        }
        if (p === '/api/admin/district-admin/audit' && method === 'GET') {
          const rows = await store.listAudit(100);
          const out = [];
          for (const r of rows) {
            let licence_ref = '';
            const o = r.username && r.username !== 'master' ? await store.getOfficer(r.username) : null;
            if (o) { const docs = await store.listDocuments(o.username); if (docs.length) licence_ref = docRef(docs[0]); }
            out.push({ ...r, licence_ref });
          }
          return json(200, { rows: out });
        }
        if ((p === '/api/admin/pending-heads' || p === '/api/admin/pending-managers') && method === 'GET') {
          const role = p.endsWith('pending-heads') ? 'head' : 'manager';
          let pending = (await store.listOfficers('pending')).filter((o) => o.role === role);
          if (role === 'manager') {
            // Managers of districts WITH an active head are approved by
            // their head; the master queue shows no-head districts only.
            const activeHeads = new Set((await store.listOfficers('active')).filter((o) => o.role === 'head').map((o) => o.district));
            pending = pending.filter((o) => !activeHeads.has(o.district));
          }
          return json(200, { pending: await Promise.all(pending.map(officerWithDocs)) });
        }
        if ((p === '/api/admin/head/approve' || p === '/api/admin/manager/approve') && method === 'POST') {
          const role = p.includes('/head/') ? 'head' : 'manager';
          const target = await store.getOfficer(clean(body.username, 40).toLowerCase());
          if (!target || target.role !== role) return json(404, { error: 'registration not found' });
          if (target.status !== 'pending') return json(409, { error: 'already decided: ' + target.status });
          if (!['approve', 'reject'].includes(body.decision)) return json(400, { error: 'decision (approve/reject) required' });
          if (body.decision === 'approve' && role === 'manager' && !clean(body.appointment_ref, 100)) {
            return json(400, { error: 'appointment_ref (the appointment order) is required to approve a manager' });
          }
          if (body.decision === 'approve' && role === 'head') {
            const other = (await store.listOfficers('active')).find((o) => o.role === 'head' && o.district === target.district);
            if (other) return json(409, { error: `${target.district} already has an active head (${other.username})` });
          }
          await store.setOfficerStatus(target.username, body.decision === 'approve' ? 'active' : 'rejected');
          if (body.decision !== 'approve') await store.deleteOfficerSessions(target.username);
          await store.audit({ username: 'master', district: target.district, designation: '', action: role + '-' + body.decision + 'd', detail: target.username + (body.appointment_ref ? `, appointment order ${clean(body.appointment_ref, 100)}` : '') });
          return json(200, { ok: true, username: target.username, decision: body.decision === 'approve' ? 'approved' : 'rejected' });
        }
        if (p === '/api/admin/district-manager' && method === 'POST') {
          if (!clean(body.appointment_ref, 100)) return json(400, { error: 'appointment_ref (the written appointment order) is required' });
          const r = await createOfficerAccount({
            username: body.username, password: body.password, district: body.district, role: 'manager',
            officer_name: body.name || body.officer_name, designation: body.designation,
            documents: body.documents, status: 'suspended', assigned_places: body.assigned_places || [],
          });
          if (r.error) return json(r.status, { error: r.error });
          await store.audit({ username: 'master', district: r.officer.district, designation: '', action: 'manager-appointed', detail: `${r.officer.username}, appointment order ${clean(body.appointment_ref, 100)}` });
          return json(200, { ok: true, username: r.officer.username, district: r.officer.district, status: 'inactive' });
        }
        if (p === '/api/admin/district-managers' && method === 'GET') {
          const mgrs = (await store.listOfficers(null)).filter((o) => o.role === 'manager');
          return json(200, { managers: await Promise.all(mgrs.map(officerWithDocs)) });
        }
        if (p === '/api/admin/manager/places' && method === 'POST') {
          const target = await store.getOfficer(clean(body.username, 40).toLowerCase());
          if (!target || target.role !== 'manager') return json(404, { error: 'manager not found' });
          const places = Array.isArray(body.places) ? body.places.map((x) => clean(x, 100)).filter(Boolean).slice(0, 20) : null;
          if (!places) return json(400, { error: 'places array required' });
          await store.setAssignedPlaces(target.username, places);
          return json(200, { ok: true, username: target.username, assigned_places: places });
        }
        if (p === '/api/admin/photos' && method === 'GET') {
          const status = url.searchParams.get('status') || 'pending';
          if (!['pending', 'approved', 'rejected', 'superseded'].includes(status)) return json(400, { error: 'bad status' });
          const photos = await store.listPhotos(null, status);
          return json(200, { photos: photos.map(photoShape) });
        }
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
