// PREPARED, NOT RUN against live. Export the ORIGINAL app's SQLite DB to JSON
// for the Netlify import. Run only on a COPY/backup of the live DB, never by
// pointing this at a running container's only copy.
//   node scripts/export-sqlite.mjs <path-to-mandi.sqlite-copy> <out.json>
// Safety: read-only open; sessions excluded; officer CNIC document numbers are
// masked in the export (full CNIC never leaves the old DB); scan paths excluded
// (scans do not migrate — see README limits). The export still contains
// password hashes + officer details: keep it private, delete after import.
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const [dbPath, outPath] = process.argv.slice(2);
if (!dbPath || !outPath) { console.error('usage: node scripts/export-sqlite.mjs <db-copy> <out.json>'); process.exit(1); }
const db = new DatabaseSync(dbPath, { readOnly: true });
const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name));
const all = (t) => (tables.has(t) ? db.prepare(`SELECT * FROM ${t}`).all() : []);
const mask = (v) => { const d = String(v || '').replace(/\D/g, ''); return d.length >= 4 ? '*********' + d.slice(-4) : '*********'; };

const cities = Object.fromEntries(all('cities').map((c) => [c.id, c]));
const items = Object.fromEntries(all('items').map((i) => [i.id, i]));
const data = {
  exported_at: new Date().toISOString(), app: 'mandi-price-intelligence',
  locations: all('cities').map((c) => ({ name: c.name, province: c.province || '', kind: c.name === 'Karachi' ? 'retail-city' : 'district' })),
  items: all('items').map((i) => ({ name_en: i.name_en, name_ur: i.name_ur || '', unit: i.unit || 'kg', category: i.category || 'vegetables' })),
  snapshots: all('snapshots').map((s) => ({
    location: cities[s.city_id]?.name, item: items[s.item_id]?.name_en, variant: s.variant || '',
    place: s.place || '', date: s.date, wholesale: s.wholesale, retail_bazaar: s.retail_bazaar,
    retail_mandi: s.retail_mandi, retail_auction: s.retail_auction, source: s.source,
  })).filter((s) => s.location && s.item),
  review_queue: all('review_queue'),
  officers: all('district_admins').map((o) => ({
    username: String(o.username).toLowerCase(),
    // Original: scrypt(password, saltHexString). Exported as legacy$salt$hash;
    // core verifyPassword handles both legacy and new scrypt$ formats.
    password_hash: o.password_hash && o.salt ? `legacy$${o.salt}$${o.password_hash}` : o.password_hash,
    district: o.district, role: o.role || 'head', officer_name: o.officer_name || '',
    designation: o.designation || '', issuing_authority: o.issuing_authority || '',
    status: o.status || (o.active ? 'active' : 'pending'),
    assigned_places: (() => { try { return JSON.parse(o.assigned_places || '[]'); } catch { return []; } })(),
  })),
  officer_documents: all('account_documents').map((d) => ({
    username: String(d.username).toLowerCase(), doc_type: d.doc_type,
    doc_number_masked: d.doc_type === 'CNIC' ? mask(d.doc_number) : d.doc_number,
    doc_number_hash: d.doc_number_hash || '',
    doc_number_last4: d.doc_number_last4 || (d.doc_type === 'CNIC' ? String(d.doc_number).replace(/\D/g, '').slice(-4) : ''),
    issuing_authority: d.issuing_authority || '', issue_date: d.issue_date, expiry_date: d.expiry_date || null,
  })),
  meta: Object.fromEntries(all('meta').map((m) => [m.k, m.v])),
};
fs.writeFileSync(outPath, JSON.stringify(data, null, 1));
console.log('exported', Object.fromEntries(Object.entries(data).filter(([, v]) => Array.isArray(v)).map(([k, v]) => [k, v.length])), '->', outPath);
console.log('WARNING: contains password hashes. Keep private; delete after verified import.');
