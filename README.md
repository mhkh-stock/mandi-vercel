# Mandi Price Intelligence — Netlify conversion package

Static frontend (`public/`) + Netlify Functions (`/api/*`, `/health`, scheduled
AMIS refresh) + Netlify Database (managed Postgres, `@netlify/database`).
Same proven pattern as Salary/Mehngai. **Original SnapDeploy app is untouched
and stays live until Hashir decides cutover. Do NOT push this into the
`mandi-price-intelligence` repo** (SnapDeploy auto-deploy could wipe its live
DB) — deploy as its own Netlify site (or a `netlify-app/` folder in a repo
that is NOT connected to SnapDeploy, with Base directory = `netlify-app`).

## Rules baked in (phase-2 fixes included)

- **7-day rule everywhere:** rates older than 7 days (PKT) are never shown as
  current — own rates, nearest-hub fallback (labelled, never the district's
  own), movers, cheapest-city, overcharge checker. Older = honestly empty with
  the last date named as history.
- **Roster:** 168 districts (Zhob in, Lehri out) + Karachi retail city = 169
  locations; API counts districts vs locations separately.
- **Seed = locations + items only. Zero rates seeded.** Rates enter via AMIS
  refresh, master entry, or approved review proposals. Nothing invented,
  nothing re-dated (Sunday-notice AMIS rows stamp the previous day).
- **Officer CNIC protection:** full CNIC never stored — masked + HMAC hash +
  last-4 only; there is no column that can hold it. Audit log carries no CNIC.
- **Fail-closed admin:** `ADMIN_CODE` unset/<16 chars → admin 503, public site
  works. Officer registration fails closed without a doc-hash secret.
- **Blacklisted sources refused** on every entry path: daatacenter.com,
  Numbeo, kfoods (Quetta). AMIS URL is fixed to amis.pk.
- DB-backed throttling (salted HMAC IP hash only, pruned 24h), timing-safe
  code compare, HttpOnly session cookies, security headers.

## AMIS refresh design (honest replacement for the old visit-driven refresh)

1. **Scheduled function** `netlify/functions/refresh-scheduled.mjs`, cron
   `30 4 * * *` UTC = **09:30 PKT daily**, same code path as the admin button.
   Kill switch: `AMIS_AUTO_REFRESH=0`.
2. **Admin-triggered** `POST /api/admin/refresh` ("Refresh AMIS now" in
   `/admin.html`), 30-minute too-soon guard, `force:true` overrides.
3. **Manual morning routine (the same-day fix):** open `/admin.html` ~09:45
   PKT, check `/api/live` (`rates_date`, `last_refresh_error`); if stale or
   errored, tap Refresh; if AMIS itself is down, enter the day's official
   list via review proposals — never invent or re-date a rate.

Limits, plainly: Netlify cron is UTC and the exact minute is not guaranteed;
a failed scheduled run retries next day by schedule (button/routine is the
same-day path); function time limits mean a very slow AMIS response can fail
the run — last good data stays and the 7-day rule protects users meanwhile.
Scheduled invocations also draw a little compute credit (~30/month, small).

## Original frontend restored (v1.2.0, 2026-12-12)

`public/` is the ORIGINAL Mandi frontend (index, admin, district-admin,
manager, login, register, api pages + app/admin/district-admin/manager/
register/nav JS + styles), copied exactly, plus `favicon.svg` and the
`update.js` version chip/banner on every page. The staging API in
`lib/core.mjs` was extended to serve it: original `/api/meta` shape,
grounded rate chat, district-head direct rate entry + my-rates/delete,
manager appoint/places/activate/suspend/approve, pending registrations,
master district-admin create/list/activate/suspend/remove + audit,
rates-page photos (manager upload → head approve → public) and document
scans (pending-only upload, approver-only view), stored as bytes in the
Postgres `uploads_blob` table with metadata in `rate_photos` /
`officer_documents.scan_key` (schema ensured on cold start). Routing:
ONE API function (`api/[...path].mjs`) + cron only — `vercel.json`
rewrites `/api/:path*` to it with a `__path` capture (Hobby 12-function
cap; nested `api/*/` shims are `.vercelignore`d out of the deployment).

## Not ported (named, not hidden)

AMIS ViewPrices bulk refresh only: the admin button returns an honest
"not available on this deployment yet" message; the AMIS daily-changes
refresh (button + daily cron) is the working path. Everything else the
original frontend calls is implemented above.

## Environment variables (names only — Hashir sets values in Netlify, never in code/chat)

| Name | Who | Notes |
|---|---|---|
| `ADMIN_CODE` | **Hashir only** | ≥16 chars. Unset/short = admin 503 (fail-closed), site safe to deploy first. |
| `DOC_HASH_SECRET` | Hashir | ≥16 chars recommended; HMAC key for CNIC doc hashes. Falls back to `ADMIN_CODE`. **Set it before officers register; changing it later breaks CNIC dedup matching.** |
| `THROTTLE_SALT` | Optional | IP-hash salt; defaults derived from `ADMIN_CODE`. |
| `AMIS_AUTO_REFRESH` | Optional | `0` disables the scheduled refresh. |
| `AMIS_URL` | Optional | Only `amis.pk` hosts honoured; anything else ignored. |
| `NETLIFY_DB_URL` | Netlify automatically | Do not set on the site. (Only used locally by the import script, in Hashir's shell.) |

## Local test

```
npm install
npm test        # 48 checks: handler flows + real migration/store on pg-mem
npm run build   # files/syntax/roster/secret/DB-file verification
```

## Deploy (parent/Hashir — credit discipline first)

Free plan: **300 credits/month shared across ALL sites** (Salary, Mehngai,
this, Bijli…). Production deploy = 15, previews free, bandwidth 20/GB,
requests 2/10k. Never auto-deploy on push; batch; preview first.

```
cd mandi-netlify && npm install && npm test
netlify sites:create --name mandi-price-intelligence   # or netlify link
# Hashir sets ADMIN_CODE + DOC_HASH_SECRET in dashboard env vars (values never in chat)
netlify deploy --build            # preview (free): test draft URL
#   /  hub loads, honest empty states   /health  ok + admin_configured
#   /api/districts  168/169, Zhob in    /admin.html  wrong code 403 / unset 503
#   Refresh AMIS now -> /api/live rates_date = today (or honest error)
netlify deploy --build --prod     # ONE production deploy = 15 credits
```
Dashboard route: build `npm run build`, publish `public`, functions
`netlify/functions`, Node 22; if in a repo as `netlify-app/`, Base directory
= `netlify-app`. Turn OFF automatic production deploys either way.
Migrations apply on deploy (preview DB branch first; prod migration failure
blocks publishing). Never edit an applied migration.

## Credit estimate (labelled estimate, shared 300/month pool)

- **Quiet month** (~2k visits, 1 prod deploy): deploy 15 + bandwidth ~1 +
  requests ~1 + scheduled compute ~1 ≈ **~18 credits** (≈3 in a no-deploy month).
- **Busy month** (~50k visits, 2 deploys): deploys 30 + bandwidth ~20 (1 GB) +
  requests ~30 (150k) + compute ≈ **~80+ credits** — a quarter of the shared
  pool; watch the team balance before marketing pushes.

## Cutover checklist (export → import → verify → Hashir decides)

1. Original stays live; Netlify site runs in parallel (preview, then prod URL
   unannounced) until Hashir says cut over. **No push to the SnapDeploy repo.**
2. Back up the live SQLite DB + uploads first (wake container, copy DB file
   out). Work only on the copy.
3. `node scripts/export-sqlite.mjs <db-copy> export.json` (read-only; sessions
   excluded; CNICs masked in export; scan paths excluded). Keep export private.
4. `node scripts/import-postgres.mjs export.json` dry-run → check counts,
   Lehri/blacklisted skips reported. Then with `NETLIFY_DB_URL` in Hashir's
   shell only: `--apply` (idempotent, one transaction). Import into the
   **preview branch first**, verify, then production.
   - Imported officer passwords verify via the `legacy$` format; CNIC doc
     hashes only match new registrations if `DOC_HASH_SECRET` equals the
     original app's doc secret — if unknown/different, dedup vs new signups
     weakens (existing officers unaffected). Decide before import.
   - Document scans do not migrate (see Not ported). Rates/photos history in
     snapshots/review does.
5. Verify on Netlify: `/api/live` counts vs original, spot-check 3 districts'
   rates+dates, officer login (imported), review approve, AMIS refresh,
   stale district honestly empty. Record credit balance before/after.
6. **Hashir decides cutover** (announce new URL / point links). SnapDeploy
   original untouched until then; keep it as rollback for at least a week.
7. Delete the export file after verified import. Rollback = republish previous
   Netlify deploy / keep using SnapDeploy URL; migrations forward-only.

## Unproven until first preview deploy

Real Netlify Database provisioning, scheduled-function firing on this plan,
AMIS reachability from Netlify functions, function routing, credit burn.
Local tests prove handler logic, SQL, migration, seed, refresh parsing.

## Updates

This app checks for updates automatically: `public/update.js` compares its
`APP_VERSION` against `public/version.json` on load and every 30 minutes,
and shows an "Update now" banner when a newer version is live. A small
version chip in the bottom-right corner also lets users check manually.

On every push, bump the version in all three places so they stay in sync:

1. `public/version.json` — `version` (and `buildDate` / `notes`)
2. `public/update.js` — `APP_VERSION`
3. `package.json` — `version`

Pushing to GitHub (`main`) auto-deploys on Vercel; once the deploy is live,
users on the old version get the update banner and can update in one tap.
