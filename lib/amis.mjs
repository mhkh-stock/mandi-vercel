// AMIS "Daily Wholesale Price Commodity Change" parser — ported unchanged in
// behaviour from mandi-price-intelligence/lib/amis.js. Rows with '-' or
// non-numeric prices are skipped, never invented. The Sunday "Service is not
// available" notice sits above a table that still holds the last published
// day, so `notice` tells the caller to stamp rows with the previous day.
export function parseAmisHtml(html) {
  const text = String(html || '');
  const notice = /Service is not available/i.test(text);
  const tableMatch = text.match(/<table[^>]*id="ctl00_cphPage_GridView1"[^>]*>([\s\S]*?)<\/table>/i);
  const scope = tableMatch ? tableMatch[1] : text;
  const rows = [];
  const trRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  let m;
  const decode = (s) => String(s || '').replace(/&nbsp;/gi, ' ').replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
  const num = (s) => {
    const t = String(s || '').replace(/,/g, '').trim();
    if (!t || t === '-' || t === '—') return null;
    const n = Number(t);
    return Number.isFinite(n) ? n : null;
  };
  while ((m = trRe.exec(scope)) !== null) {
    const cells = [];
    const tdRe = /<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi;
    let c;
    while ((c = tdRe.exec(m[1])) !== null) cells.push(decode(c[1].replace(/<[^>]+>/g, '')).trim());
    if (cells.length < 4) continue;
    if (cells[0].toLowerCase() === 'cityname') continue;
    const today = num(cells[2]);
    const yesterday = num(cells[3]);
    if (today === null || yesterday === null) continue;
    rows.push({ city: cells[0], crop: cells[1], today, yesterday });
  }
  return { unavailable: !tableMatch || rows.length === 0, notice, rows };
}

// Map one AMIS crop name onto the item catalogue (exact, parenthetical
// variant, "X/Y" split, first-word). Anything else is a new item.
export function mapCrop(crop, itemNames) {
  const raw = String(crop || '').trim();
  if (itemNames.includes(raw)) return { item: raw, variant: '', isNew: false };
  const paren = raw.match(/\(([^)]*)\)/);
  const noParen = raw.replace(/\s*\([^)]*\)/g, '').trim();
  if (itemNames.includes(noParen)) {
    return { item: noParen, variant: paren ? paren[1].trim() : '', isNew: false };
  }
  const slash = noParen.split('/');
  if (slash.length > 1) {
    const after = slash[slash.length - 1].trim();
    if (itemNames.includes(after)) {
      return { item: after, variant: slash.slice(0, -1).join('/').trim(), isNew: false };
    }
  }
  const first = noParen.split(/\s+/)[0];
  if (first && itemNames.includes(first)) {
    return { item: first, variant: noParen.slice(first.length).trim(), isNew: false };
  }
  return { item: noParen || raw, variant: '', isNew: true };
}
