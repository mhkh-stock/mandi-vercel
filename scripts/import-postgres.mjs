// PREPARED, NOT RUN. Import an export-sqlite.mjs JSON into Netlify Postgres.
//   NETLIFY_DB_URL=<from Netlify DB settings, set in YOUR shell only> \
//     node scripts/import-postgres.mjs <export.json>           # dry-run counts
//     node scripts/import-postgres.mjs <export.json> --apply   # actually write
// Idempotent upserts; safe to re-run. Lehri rows are REPORTED and skipped,
// never relabelled as Zhob. Blacklisted-source snapshots are skipped+reported.
import fs from 'node:fs';

const [file, flag] = process.argv.slice(2);
if (!file) { console.error('usage: node scripts/import-postgres.mjs <export.json> [--apply]'); process.exit(1); }
const data = JSON.parse(fs.readFileSync(file, 'utf8'));
const BLACKLIST = ['daatacenter', 'numbeo', 'kfoods'];
const skipLoc = (n) => n === 'Lehri';
const report = { lehri_skipped: 0, blacklisted_skipped: 0 };
const snapshots = (data.snapshots || []).filter((s) => {
  if (skipLoc(s.location)) { report.lehri_skipped++; return false; }
  if (BLACKLIST.some((b) => String(s.source).toLowerCase().includes(b))) { report.blacklisted_skipped++; return false; }
  return true;
});
console.log('dry-run counts:', {
  locations: (data.locations || []).filter((l) => !skipLoc(l.name)).length,
  items: (data.items || []).length, snapshots: snapshots.length,
  review_queue: (data.review_queue || []).length, officers: (data.officers || []).length,
  officer_documents: (data.officer_documents || []).length, ...report,
});
if (flag !== '--apply') { console.log('DRY RUN only — re-run with --apply to write.'); process.exit(0); }
if (!process.env.NETLIFY_DB_URL) { console.error('NETLIFY_DB_URL env var required (set it in your shell; never commit it)'); process.exit(1); }
const { default: pg } = await import('pg');
const client = new pg.Client({ connectionString: process.env.NETLIFY_DB_URL, ssl: { rejectUnauthorized: false } });
await client.connect();
try {
  await client.query('BEGIN');
  for (const l of data.locations || []) {
    if (skipLoc(l.name)) continue;
    await client.query(`INSERT INTO locations (name, province, kind) VALUES ($1,$2,$3)
      ON CONFLICT (name) DO UPDATE SET province=EXCLUDED.province, kind=EXCLUDED.kind`, [l.name, l.province, l.kind]);
  }
  for (const i of data.items || []) {
    await client.query(`INSERT INTO items (name_en, name_ur, unit, category) VALUES ($1,$2,$3,$4)
      ON CONFLICT (name_en) DO UPDATE SET name_ur=EXCLUDED.name_ur, unit=EXCLUDED.unit, category=EXCLUDED.category`,
      [i.name_en, i.name_ur, i.unit, i.category]);
  }
  for (let i = 0; i < snapshots.length; i += 100) {
    const chunk = snapshots.slice(i, i + 100); const params = [];
    const tuples = chunk.map((s) => { const b = params.length;
      params.push(s.location, s.item, s.variant || '', s.place || '', s.date, s.wholesale, s.retail_bazaar, s.retail_mandi, s.retail_auction, s.source);
      return `($${b+1},$${b+2},$${b+3},$${b+4},$${b+5},$${b+6},$${b+7},$${b+8},$${b+9},$${b+10})`; });
    await client.query(`INSERT INTO snapshots (location,item,variant,place,date,wholesale,retail_bazaar,retail_mandi,retail_auction,source)
      VALUES ${tuples.join(',')} ON CONFLICT (location,item,variant,date,source) DO UPDATE SET
      wholesale=COALESCE(EXCLUDED.wholesale,snapshots.wholesale),
      retail_bazaar=COALESCE(EXCLUDED.retail_bazaar,snapshots.retail_bazaar),
      retail_mandi=COALESCE(EXCLUDED.retail_mandi,snapshots.retail_mandi),
      retail_auction=COALESCE(EXCLUDED.retail_auction,snapshots.retail_auction)`, params);
  }
  for (const o of data.officers || []) {
    if (skipLoc(o.district)) { report.lehri_skipped++; continue; }
    await client.query(`INSERT INTO officers (username,password_hash,district,role,officer_name,designation,issuing_authority,status,assigned_places)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb) ON CONFLICT (username) DO NOTHING`,
      [o.username, o.password_hash, o.district, o.role, o.officer_name, o.designation, o.issuing_authority, o.status, JSON.stringify(o.assigned_places || [])]);
  }
  for (const d of data.officer_documents || []) {
    await client.query(`INSERT INTO officer_documents (username,doc_type,doc_number_masked,doc_number_hash,doc_number_last4,issuing_authority,issue_date,expiry_date)
      SELECT $1,$2,$3,$4,$5,$6,$7,$8 WHERE EXISTS (SELECT 1 FROM officers WHERE username=$1)
      AND NOT EXISTS (SELECT 1 FROM officer_documents WHERE username=$1 AND doc_type=$2 AND doc_number_masked=$3)`,
      [d.username, d.doc_type, d.doc_number_masked, d.doc_number_hash, d.doc_number_last4, d.issuing_authority, d.issue_date, d.expiry_date]);
  }
  await client.query('COMMIT');
  console.log('import applied.', report);
} catch (e) { await client.query('ROLLBACK'); throw e; } finally { await client.end(); }
