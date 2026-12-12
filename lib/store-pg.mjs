// Postgres store for Mandi Price Intelligence (Netlify Database).
// Every query parameterised. `query(text, params)` resolves to { rows }.
const num = (v) => (v === null || v === undefined ? null : Number(v));
const dateStr = (v) => (v === null || v === undefined ? null : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
const tsStr = (v) => (v instanceof Date ? v.toISOString() : String(v));

export function createPgStore(query) {
  return {
    async listLocations() {
      const { rows } = await query('SELECT name, province, kind FROM locations ORDER BY province, name');
      return rows;
    },
    async getLocation(name) {
      if (!name) return null;
      const { rows } = await query('SELECT name, province, kind FROM locations WHERE LOWER(name) = LOWER($1)', [String(name)]);
      return rows[0] || null;
    },
    async locationSummary() {
      const { rows } = await query(`SELECT l.name, MAX(s.date) AS last_date FROM locations l
        LEFT JOIN snapshots s ON s.location = l.name GROUP BY l.name`);
      return rows.map((r) => ({ name: r.name, last_date: dateStr(r.last_date) }));
    },
    async listItems() {
      const { rows } = await query('SELECT name_en, name_ur, unit, category FROM items ORDER BY name_en');
      return rows;
    },
    async ensureItem(i) {
      await query(`INSERT INTO items (name_en, name_ur, unit, category) VALUES ($1,$2,$3,$4)
        ON CONFLICT (name_en) DO UPDATE SET
          name_ur = CASE WHEN EXCLUDED.name_ur <> '' THEN EXCLUDED.name_ur ELSE items.name_ur END`,
        [i.name_en, i.name_ur || '', i.unit || 'kg', i.category || 'vegetables']);
    },
    async latestDate(location) {
      const { rows } = location
        ? await query('SELECT MAX(date) AS d FROM snapshots WHERE location = $1', [location])
        : await query('SELECT MAX(date) AS d FROM snapshots');
      return dateStr(rows[0] && rows[0].d);
    },
    async snapshotsFor(location, date) {
      const { rows } = await query(`SELECT s.item, i.name_ur, i.unit, i.category, s.variant, s.place,
          s.wholesale, s.retail_bazaar, s.retail_mandi, s.retail_auction, s.source
        FROM snapshots s JOIN items i ON i.name_en = s.item
        WHERE s.location = $1 AND s.date = $2 ORDER BY s.item, s.variant`, [location, date]);
      return rows.map((r) => ({ ...r, wholesale: num(r.wholesale), retail_bazaar: num(r.retail_bazaar), retail_mandi: num(r.retail_mandi), retail_auction: num(r.retail_auction) }));
    },
    async prevWholesale(location, item, variant, beforeDate) {
      const { rows } = await query(`SELECT wholesale FROM snapshots WHERE location=$1 AND item=$2
        AND variant=$3 AND date < $4 AND wholesale IS NOT NULL ORDER BY date DESC LIMIT 1`,
        [location, item, variant, beforeDate]);
      return rows.length ? num(rows[0].wholesale) : null;
    },
    async history(item, location) {
      const { rows } = await query(`SELECT s.date, s.wholesale, s.retail_bazaar, s.source, i.unit
        FROM snapshots s JOIN items i ON i.name_en = s.item
        WHERE LOWER(s.item) = LOWER($1) AND s.location = $2 ORDER BY s.date`, [item, location]);
      return rows.map((r) => ({ ...r, date: dateStr(r.date), wholesale: num(r.wholesale), retail_bazaar: num(r.retail_bazaar) }));
    },
    async latestItemDate(item) {
      const { rows } = await query('SELECT MAX(date) AS d FROM snapshots WHERE LOWER(item)=LOWER($1) AND wholesale IS NOT NULL', [item]);
      return dateStr(rows[0] && rows[0].d);
    },
    async cheapestRows(item, date) {
      const { rows } = await query(`SELECT s.location, s.wholesale, i.unit FROM snapshots s
        JOIN items i ON i.name_en = s.item
        WHERE LOWER(s.item)=LOWER($1) AND s.date=$2 AND s.wholesale IS NOT NULL ORDER BY s.wholesale ASC`, [item, date]);
      return rows.map((r) => ({ ...r, wholesale: num(r.wholesale) }));
    },
    async latestRetail(item, location) {
      const { rows } = location
        ? await query(`SELECT location, date, retail_bazaar FROM snapshots WHERE LOWER(item)=LOWER($1)
            AND location=$2 AND retail_bazaar IS NOT NULL ORDER BY date DESC LIMIT 1`, [item, location])
        : await query(`SELECT location, date, retail_bazaar FROM snapshots WHERE LOWER(item)=LOWER($1)
            AND retail_bazaar IS NOT NULL ORDER BY date DESC LIMIT 1`, [item]);
      return rows.length ? { ...rows[0], date: dateStr(rows[0].date), retail_bazaar: num(rows[0].retail_bazaar) } : null;
    },
    async upsertSnapshots(rowsIn) {
      // Chunked multi-row upsert: AMIS refresh writes hundreds of rows inside
      // one function invocation. NULL columns never wipe an existing value
      // (COALESCE), so a wholesale approval cannot erase a retail rate.
      let written = 0;
      for (let i = 0; i < rowsIn.length; i += 100) {
        const chunk = rowsIn.slice(i, i + 100);
        const params = [];
        const tuples = chunk.map((r) => {
          const base = params.length;
          params.push(r.location, r.item, r.variant || '', r.place || '', r.date,
            r.wholesale ?? null, r.retail_bazaar ?? null, r.retail_mandi ?? null, r.retail_auction ?? null, r.source);
          return `($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6},$${base + 7},$${base + 8},$${base + 9},$${base + 10})`;
        });
        await query(`INSERT INTO snapshots (location, item, variant, place, date, wholesale, retail_bazaar, retail_mandi, retail_auction, source)
          VALUES ${tuples.join(',')}
          ON CONFLICT (location, item, variant, date, source) DO UPDATE SET
            place = EXCLUDED.place,
            wholesale = COALESCE(EXCLUDED.wholesale, snapshots.wholesale),
            retail_bazaar = COALESCE(EXCLUDED.retail_bazaar, snapshots.retail_bazaar),
            retail_mandi = COALESCE(EXCLUDED.retail_mandi, snapshots.retail_mandi),
            retail_auction = COALESCE(EXCLUDED.retail_auction, snapshots.retail_auction)`, params);
        written += chunk.length;
      }
      return written;
    },
    async recentSnapshots(limit) {
      const { rows } = await query(`SELECT date, location AS city, item, variant, wholesale, retail_bazaar, source
        FROM snapshots ORDER BY date DESC, id DESC LIMIT $1`, [limit]);
      return rows.map((r) => ({ ...r, date: dateStr(r.date), wholesale: num(r.wholesale), retail_bazaar: num(r.retail_bazaar) }));
    },
    async findPendingReview(r) {
      const { rows } = await query(`SELECT id FROM review_queue WHERE item=$1 AND district=$2 AND price=$3
        AND source=$4 AND date=$5 AND kind=$6 AND variant=$7 AND place=$8 AND status='pending' LIMIT 1`,
        [r.item, r.district, r.price, r.source, r.date, r.kind, r.variant || '', r.place || '']);
      return rows[0] ? { id: Number(rows[0].id) } : null;
    },
    async insertReview(r) {
      const { rows } = await query(`INSERT INTO review_queue (item, district, price, unit, kind, variant, place, source, date, proposed_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
        [r.item, r.district, r.price, r.unit, r.kind, r.variant || '', r.place || '', r.source, r.date, r.proposed_by]);
      return Number(rows[0].id);
    },
    async listReview(status, district) {
      const { rows } = district
        ? await query('SELECT * FROM review_queue WHERE status=$1 AND district=$2 ORDER BY id', [status, district])
        : await query('SELECT * FROM review_queue WHERE status=$1 ORDER BY id', [status]);
      return rows.map((r) => ({ ...r, id: Number(r.id), price: num(r.price), date: dateStr(r.date), created_at: tsStr(r.created_at), decided_at: r.decided_at ? tsStr(r.decided_at) : null }));
    },
    async getReview(id) {
      const { rows } = await query('SELECT * FROM review_queue WHERE id=$1', [id]);
      return rows.length ? { ...rows[0], id: Number(rows[0].id), price: num(rows[0].price), date: dateStr(rows[0].date) } : null;
    },
    async decideReview(id, status, by) {
      await query('UPDATE review_queue SET status=$1, decided_by=$2, decided_at=now() WHERE id=$3 AND status=\'pending\'', [status, by, id]);
    },
    async getOfficer(username) {
      const { rows } = await query('SELECT * FROM officers WHERE username=$1', [String(username).toLowerCase()]);
      if (!rows.length) return null;
      const r = rows[0];
      return { ...r, assigned_places: Array.isArray(r.assigned_places) ? r.assigned_places : JSON.parse(r.assigned_places || '[]') };
    },
    async insertOfficer(o) {
      await query(`INSERT INTO officers (username, password_hash, district, role, officer_name, designation, issuing_authority, status, assigned_places)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)`,
        [o.username, o.password_hash, o.district, o.role, o.officer_name, o.designation, o.issuing_authority, o.status, JSON.stringify(o.assigned_places || [])]);
    },
    async listOfficers(status) {
      const { rows } = status
        ? await query('SELECT username, district, role, officer_name, designation, status, assigned_places, created_at FROM officers WHERE status=$1 ORDER BY created_at', [status])
        : await query('SELECT username, district, role, officer_name, designation, status, assigned_places, created_at FROM officers ORDER BY created_at');
      return rows.map((r) => ({ ...r, assigned_places: Array.isArray(r.assigned_places) ? r.assigned_places : JSON.parse(r.assigned_places || '[]'), created_at: tsStr(r.created_at) }));
    },
    async setOfficerStatus(username, status) {
      await query('UPDATE officers SET status=$1 WHERE username=$2', [status, username]);
    },
    async officialHead(district) {
      const { rows } = await query(`SELECT username, designation, district FROM officers
        WHERE district=$1 AND role='head' AND status='active'
        AND username IN (SELECT username FROM officer_documents) LIMIT 1`, [district]);
      return rows[0] || null;
    },
    async insertDocument(d) {
      await query(`INSERT INTO officer_documents (username, doc_type, doc_number_masked, doc_number_hash, doc_number_last4, issuing_authority, issue_date, expiry_date)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [d.username, d.doc_type, d.doc_number_masked, d.doc_number_hash, d.doc_number_last4, d.issuing_authority, d.issue_date, d.expiry_date || null]);
    },
    async listDocuments(username) {
      const { rows } = await query(`SELECT id, doc_type, doc_number_masked, doc_number_last4, issuing_authority, issue_date, expiry_date, scan_key, scan_mime
        FROM officer_documents WHERE username=$1 ORDER BY id`, [username]);
      return rows.map((r) => ({ ...r, id: Number(r.id), scan_path: r.scan_key || null, issue_date: dateStr(r.issue_date), expiry_date: r.expiry_date ? dateStr(r.expiry_date) : '' }));
    },
    async createSession(tokenHash, username, expiresAt) {
      await query('INSERT INTO officer_sessions (token_hash, username, expires_at) VALUES ($1,$2,$3)', [tokenHash, username, expiresAt]);
    },
    async getSession(tokenHash) {
      const { rows } = await query('SELECT username, expires_at FROM officer_sessions WHERE token_hash=$1', [tokenHash]);
      return rows.length ? { username: rows[0].username, expires_at: Number(rows[0].expires_at) } : null;
    },
    async deleteSession(tokenHash) { await query('DELETE FROM officer_sessions WHERE token_hash=$1', [tokenHash]); },
    async deleteOfficerSessions(username) { await query('DELETE FROM officer_sessions WHERE username=$1', [username]); },
    async deleteOtherSessions(username, keepHash) { await query('DELETE FROM officer_sessions WHERE username=$1 AND token_hash<>$2', [username, keepHash]); },
    async audit(a) {
      await query('INSERT INTO audit_log (username, district, designation, action, detail) VALUES ($1,$2,$3,$4,$5)',
        [a.username, a.district || '', a.designation || '', a.action, a.detail || '']);
    },
    async listAudit(limit) {
      const { rows } = await query('SELECT username, district, designation, action, detail, created_at FROM audit_log ORDER BY id DESC LIMIT $1', [limit]);
      return rows.map((r) => ({ ...r, created_at: tsStr(r.created_at) }));
    },
    async metaGet(k) {
      const { rows } = await query('SELECT v FROM meta WHERE k=$1', [k]);
      return rows.length ? rows[0].v : null;
    },
    async metaSet(k, v) {
      await query('INSERT INTO meta (k, v) VALUES ($1,$2) ON CONFLICT (k) DO UPDATE SET v=EXCLUDED.v', [k, String(v)]);
    },
    async throttleCount(kind, hash, sinceMs) {
      const { rows } = await query('SELECT COUNT(*)::int AS c FROM throttle_events WHERE kind=$1 AND ip_hash=$2 AND created_at>$3', [kind, hash, sinceMs]);
      return rows[0].c;
    },
    async throttleGlobalCount(kind, sinceMs) {
      const { rows } = await query('SELECT COUNT(*)::int AS c FROM throttle_events WHERE kind=$1 AND created_at>$2', [kind, sinceMs]);
      return rows[0].c;
    },
    async throttleRecord(kind, hash, nowMs) {
      await query('INSERT INTO throttle_events (kind, ip_hash, created_at) VALUES ($1,$2,$3)', [kind, hash, nowMs]);
    },

    async updateOfficerPassword(username, passwordHash) {
      await query('UPDATE officers SET password_hash=$1 WHERE username=$2', [passwordHash, username]);
    },
    async deleteOfficer(username) {
      await query('DELETE FROM officer_documents WHERE username=$1', [username]);
      await query('DELETE FROM officer_sessions WHERE username=$1', [username]);
      await query('DELETE FROM officers WHERE username=$1', [username]);
    },
    async setAssignedPlaces(username, places) {
      await query('UPDATE officers SET assigned_places=$1::jsonb WHERE username=$2', [JSON.stringify(places || []), username]);
    },
    async addLocation(name, province) {
      await query("INSERT INTO locations (name, province, kind) VALUES ($1,$2,'district') ON CONFLICT (name) DO NOTHING", [name, province]);
    },
    async myRates(district, limit = 60) {
      const { rows } = await query(`SELECT s.date, s.item, s.variant, s.place, s.wholesale, s.retail_bazaar, s.source, i.unit
        FROM snapshots s JOIN items i ON i.name_en = s.item
        WHERE s.location = $1 ORDER BY s.date DESC, s.id DESC LIMIT $2`, [district, limit]);
      return rows.map((r) => ({ ...r, date: dateStr(r.date), wholesale: num(r.wholesale), retail_bazaar: num(r.retail_bazaar) }));
    },
    async deleteSnapshot(district, item, date) {
      const r = await query('DELETE FROM snapshots WHERE location=$1 AND LOWER(item)=LOWER($2) AND date=$3', [district, item, date]);
      return r.rowCount || 0;
    },
    async getDocument(id) {
      const { rows } = await query(`SELECT d.id, d.username, d.doc_type, d.doc_number_masked, d.scan_key, d.scan_mime, o.district
        FROM officer_documents d JOIN officers o ON o.username = d.username WHERE d.id = $1`, [id]);
      return rows.length ? { ...rows[0], id: Number(rows[0].id), scan_path: rows[0].scan_key || null } : null;
    },
    async attachScan(username, docNumberMasked, key, mime) {
      const r = await query(`UPDATE officer_documents SET scan_key=$1, scan_mime=$2
        WHERE username=$3 AND doc_number_masked=$4 AND (scan_key IS NULL OR scan_key='')`,
        [key, mime, username, docNumberMasked]);
      return (r.rowCount || 0) > 0;
    },
    async insertPhoto(ph) {
      const { rows } = await query(`INSERT INTO rate_photos (district, place, date, source_label, file_key, mime, status, uploaded_by)
        VALUES ($1,$2,$3,$4,$5,$6,'pending',$7) RETURNING id`,
        [ph.district, ph.place, ph.date, ph.source_label, ph.file_key, ph.mime, ph.uploaded_by]);
      return Number(rows[0].id);
    },
    async supersedePhotos(district, place, date, status, exceptId) {
      await query(`UPDATE rate_photos SET status='superseded'
        WHERE district=$1 AND place=$2 AND date=$3 AND status=$4 AND id<>$5`,
        [district, place, date, status, exceptId || 0]);
    },
    async listPhotos(district, status) {
      const { rows } = district
        ? await query('SELECT * FROM rate_photos WHERE district=$1 AND status=$2 ORDER BY date DESC, id DESC', [district, status])
        : await query('SELECT * FROM rate_photos WHERE status=$1 ORDER BY date DESC, id DESC', [status]);
      return rows.map((r) => ({ ...r, id: Number(r.id), date: dateStr(r.date), created_at: tsStr(r.created_at) }));
    },
    async getPhoto(id) {
      const { rows } = await query('SELECT * FROM rate_photos WHERE id=$1', [id]);
      return rows.length ? { ...rows[0], id: Number(rows[0].id), date: dateStr(rows[0].date) } : null;
    },
    async decidePhoto(id, status, by) {
      await query("UPDATE rate_photos SET status=$1, decided_by=$2, decided_at=now() WHERE id=$3 AND status='pending'", [status, by, id]);
    },
    async throttlePrune(beforeMs) { await query('DELETE FROM throttle_events WHERE created_at<=$1', [beforeMs]); },
  };
}
