// Build-time verification: files exist, JS parses, roster counts exact,
// no secrets and NO database file anywhere in the tree. Runs as npm run build.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { LOCATIONS } from '../lib/roster.mjs';
const DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const required = ["public/index.html", "public/app.js", "public/admin.html", "public/admin.js", "public/styles.css", "public/favicon.svg", "lib/core.mjs", "lib/store-pg.mjs", "lib/db.mjs", "lib/amis.mjs", "lib/roster.mjs", "netlify/functions/api.mjs", "netlify/functions/health.mjs", "netlify/functions/refresh-scheduled.mjs", "netlify.toml", "package.json"];
let failed = false;
for (const f of required) if (!fs.existsSync(path.join(DIR, f))) { console.error('MISSING ' + f); failed = true; }
const migrations = fs.readdirSync(path.join(DIR, 'netlify/database/migrations')).filter((f) => f.endsWith('.sql'));
if (!migrations.length) { console.error('MISSING database migration'); failed = true; }
for (const f of required.filter((x) => /\.(mjs|js)$/.test(x))) {
  try { execFileSync(process.execPath, ['--check', path.join(DIR, f)]); }
  catch { console.error('SYNTAX ERROR ' + f); failed = true; }
}
if (LOCATIONS.length !== 169 || LOCATIONS.filter(l=>l.kind==='district').length !== 168 || !LOCATIONS.some(l=>l.name==='Zhob') || LOCATIONS.some(l=>l.name==='Lehri')) { console.error('ROSTER WRONG: need 168 districts incl Zhob, no Lehri, +Karachi=169'); failed=true; }
const skip = new Set(['node_modules', '.netlify']);
function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (skip.has(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full);
    else {
      if (/\.sqlite(-wal|-shm)?$/.test(e.name)) { console.error('DATABASE FILE IN TREE: ' + path.relative(DIR, full)); failed = true; }
      if (/\.(mjs|js|json|toml|html|md|sql)$/.test(e.name) && e.name !== 'package-lock.json') {
        const text = fs.readFileSync(full, 'utf8');
        if (/(ADMIN_CODE|CNIC_SECRET|DOC_HASH_SECRET)\s*=\s*['"][^'"]+['"]/.test(text) && !full.endsWith('test.mjs')) {
          console.error('POSSIBLE SECRET in ' + path.relative(DIR, full)); failed = true;
        }
        if (/postgres(ql)?:\/\/[^\s'"]+:[^\s'"]+@/.test(text)) {
          console.error('POSSIBLE SECRET (DB connection string) in ' + path.relative(DIR, full)); failed = true;
        }
      }
    }
  }
}
walk(DIR);
const pkg = JSON.parse(fs.readFileSync(path.join(DIR, 'package.json'), 'utf8'));
if (!pkg.dependencies || !pkg.dependencies['@netlify/database']) {
  console.error('@netlify/database dependency missing — database will NOT be provisioned'); failed = true;
}
if (failed) process.exit(1);
console.log('verify: OK (' + migrations.length + ' migration(s), roster exact, no secrets, no DB file)');
