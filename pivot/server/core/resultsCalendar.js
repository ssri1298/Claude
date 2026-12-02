// Upcoming quarterly-results dates from several public websites, so one blocked site doesn't
// leave the calendar empty. NSE in particular often refuses requests from cloud servers (AWS).
//
//   BSE           api.bseindia.com "forthcoming results" list (JSON)
//   Moneycontrol  results-calendar page (data embedded in the page as JSON)
//   NSE           event calendar + board meetings (JSON, needs browser cookies)
//
// All sources are tried at the same time; their dates are merged (earliest upcoming date per stock).
// BSE and Moneycontrol name companies their own way, so rows are matched to your stocks by
// symbol first, then by company name.

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const MON = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
const pad = (n) => String(n).padStart(2, '0');

/** Many date styles → 'YYYY-MM-DD' (or null): 2026-12-03, 2026-12-03T00:00:00, 03 Dec 2026, 03-Dec-2026, 03/12/2026, Dec 3, 2026. */
export function parseAnyDate(v) {
  if (v == null) return null;
  if (typeof v === 'number') return v > 1e11 ? new Date(v).toISOString().slice(0, 10) : null;
  const s = String(v).trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/^(\d{1,2})[\s\-/]([A-Za-z]{3,4})[a-z]*[\s\-/,]+(\d{4})/);
  if (m && MON[m[2].toLowerCase()]) return `${m[3]}-${pad(MON[m[2].toLowerCase()])}-${pad(m[1])}`;
  m = s.match(/^([A-Za-z]{3,4})[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})/);
  if (m && MON[m[1].toLowerCase()]) return `${m[3]}-${pad(MON[m[1].toLowerCase()])}-${pad(m[2])}`;
  m = s.match(/^(\d{1,2})[/.](\d{1,2})[/.](\d{4})/); // Indian style: day first
  if (m && +m[2] <= 12) return `${m[3]}-${pad(m[2])}-${pad(m[1])}`;
  return null;
}

/** Company name → comparable key: "Tata Consultancy Services Ltd." → "tata consultancy services". */
export function nameKey(n) {
  return String(n || '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\b(limited|ltd|the|co|company|corporation|corp|inc|plc)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Builds a matcher from your stock list: row { symbol?, name? } → NSE symbol or null. */
export function makeMatcher(stocks) {
  const bySym = new Map();
  const byName = new Map();
  for (const s of stocks) {
    bySym.set(String(s.symbol).toUpperCase(), s.symbol);
    const k = nameKey(s.name);
    if (k) byName.set(k, byName.has(k) ? null : s.symbol); // null = ambiguous
  }
  const names = [...byName.entries()].filter(([, v]) => v);
  return ({ symbol, name }) => {
    const sym = String(symbol || '').toUpperCase().trim();
    if (sym && bySym.has(sym)) return bySym.get(sym);
    const k = nameKey(name);
    if (!k) return null;
    if (byName.get(k)) return byName.get(k);
    // "Reliance Industries" vs "Reliance Industries Ltd (RIL)": one name starts with the other, only if unique
    if (k.length >= 8) {
      const hits = names.filter(([n]) => n.startsWith(k + ' ') || k.startsWith(n + ' '));
      if (hits.length === 1) return hits[0][1];
    }
    return null;
  };
}

const pick = (o, re) => {
  for (const [k, v] of Object.entries(o)) if (re.test(k) && v != null && v !== '' && typeof v !== 'object') return v;
  return null;
};
const SYM_KEY = /^(symbol|bm_?symbol|nse_?symbol|nsesymbol|nse_?code|short_?name|scrip_?id|scripid|ticker|nseid)$/i;
const NAME_KEY = /^(long_?name|company_?name|companyname|company|comp_?name|stock_?name|stockname|name|sc_?name|scrip_?name|longname|shortname|slname)$/i;
const DATE_KEY = /(meeting_?date|result_?date|resultdate|board_?meeting|bm_?date|event_?date|^date$|^dt$|announce|declar|earning_?date|exp_?date)/i;
const PURPOSE_KEY = /(purpose|desc|agenda|subject|event|remarks|type)/i;

/**
 * Walk any JSON and pull out { symbol, name, date } rows: objects that carry a company and a date.
 * If an object has a purpose/description field, it must mention results.
 */
export function extractRows(json, out = []) {
  if (Array.isArray(json)) json.forEach((x) => extractRows(x, out));
  else if (json && typeof json === 'object') {
    const date = parseAnyDate(pick(json, DATE_KEY));
    const symbol = pick(json, SYM_KEY);
    const name = pick(json, NAME_KEY);
    const purpose = pick(json, PURPOSE_KEY);
    if (date && (symbol || name) && (purpose == null || /result|financial|earning/i.test(String(purpose)))) out.push({ symbol, name, date });
    for (const v of Object.values(json)) if (v && typeof v === 'object') extractRows(v, out);
  }
  return out;
}

/** JSON blobs embedded in an HTML page (__NEXT_DATA__, application/json scripts, window.x = {...}). */
export function embeddedJson(html) {
  const blobs = [];
  for (const m of html.matchAll(/<script[^>]*type="application\/(?:ld\+)?json"[^>]*>([\s\S]*?)<\/script>/g)) blobs.push(m[1]);
  for (const m of html.matchAll(/<script[^>]*id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/g)) blobs.push(m[1]);
  for (const m of html.matchAll(/=\s*(\{[\s\S]{200,}?\})\s*;?\s*<\/script>/g)) blobs.push(m[1]);
  const out = [];
  for (const b of new Set(blobs)) {
    try {
      out.push(JSON.parse(b));
    } catch {}
  }
  return out;
}

async function getJson(url, headers = {}) {
  const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json, text/plain, */*', 'Accept-Language': 'en-IN,en;q=0.9', ...headers }, signal: AbortSignal.timeout(25000) });
  if (!res.ok) throw new Error(`answered ${res.status}`);
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('sent a web page instead of data (probably blocked)');
  }
}

async function getHtml(url, headers = {}) {
  const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml', 'Accept-Language': 'en-IN,en;q=0.9', ...headers }, signal: AbortSignal.timeout(25000) });
  if (!res.ok) throw new Error(`answered ${res.status}`);
  return res.text();
}

const BSE_HEADERS = { Referer: 'https://www.bseindia.com/', Origin: 'https://www.bseindia.com' };

export const SOURCES = {
  async BSE() {
    const rows = extractRows(await getJson('https://api.bseindia.com/BseIndiaAPI/api/Corpforthresults/w', BSE_HEADERS));
    if (!rows.length) throw new Error('list was empty');
    return rows;
  },
  async Moneycontrol() {
    const rows = [];
    let lastErr = null;
    try {
      const html = await getHtml('https://www.moneycontrol.com/markets/earnings/results-calendar/');
      for (const j of embeddedJson(html)) extractRows(j, rows);
    } catch (e) {
      lastErr = e;
    }
    if (!rows.length) {
      try {
        extractRows(await getJson('https://api.moneycontrol.com/mcapi/v1/earnings/get-earnings-data?indexId=All&page=1&type=UP&sort=date&subType=yoy&category=all&seq=asc', { Referer: 'https://www.moneycontrol.com/' }), rows);
      } catch (e) {
        lastErr = e;
      }
    }
    if (!rows.length) throw lastErr || new Error('no results dates found on the page');
    return rows;
  },
  async NSE() {
    const page = 'https://www.nseindia.com/companies-listing/corporate-filings-event-calendar';
    const cookies = [];
    for (const u of ['https://www.nseindia.com/', page]) {
      const r = await fetch(u, { headers: { 'User-Agent': UA, Accept: 'text/html', 'Accept-Language': 'en-IN,en;q=0.9' }, signal: AbortSignal.timeout(20000) });
      if (!r.ok) throw new Error(`answered ${r.status} (NSE often blocks cloud servers)`);
      cookies.push(...(r.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]));
    }
    const h = { Referer: page, Cookie: cookies.join('; ') };
    const rows = [];
    for (const path of ['/api/event-calendar', '/api/corporate-board-meetings?index=equities']) {
      try {
        extractRows(await getJson('https://www.nseindia.com' + path, h), rows);
      } catch {}
    }
    if (!rows.length) throw new Error('no data (NSE often blocks cloud servers)');
    return rows;
  },
};

/**
 * Try every source; merge. Returns { results: { SYMBOL: date }, used: [{ source, count }], failed: [{ source, error }] }.
 * Throws only if every source failed.
 */
export async function fetchResultsCalendar({ stocks, today, sources = SOURCES }) {
  const match = makeMatcher(stocks);
  const results = {};
  const used = [];
  const failed = [];
  const runs = await Promise.allSettled(Object.entries(sources).map(async ([source, fn]) => [source, await fn()]));
  runs.forEach((r, i) => {
    const source = Object.keys(sources)[i];
    if (r.status === 'rejected') return failed.push({ source, error: r.reason?.message || String(r.reason) });
    let count = 0;
    for (const row of r.value[1]) {
      if (!row.date || row.date < today) continue;
      const sym = match(row);
      if (!sym) continue;
      count++;
      if (!results[sym] || row.date < results[sym]) results[sym] = row.date;
    }
    if (count) used.push({ source, count });
    else failed.push({ source, error: 'none of its companies matched your stocks' });
  });
  if (!used.length) throw new Error(failed.map((f) => `${f.source} ${f.error}`).join('; ') || 'no sources');
  return { results, used, failed };
}
