// ASM / GSM surveillance lists: { SYMBOL: 'ASM (long term)' | 'ASM (short term)' | 'ASM' | 'GSM' }.
//
// Tried in order:
//   1. NSE      the official lists (often blocked for cloud servers)
//   2. BSE      the same exchange scheme, published by BSE (matched to your stocks by name)
//   3. Upload   CSV files you downloaded from NSE and uploaded in Settings (used while 1 and 2 fail)

import { makeMatcher } from './resultsCalendar.js';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

/** Label from any text that names the list: "Long Term ASM", "GSM Stage II", "ST-ASM"… */
export function labelFor(text) {
  const t = String(text || '');
  if (/gsm|graded/i.test(t)) return 'GSM';
  if (/long|\bLT\b|lt[-_ ]?asm/i.test(t)) return 'ASM (long term)';
  if (/short|\bST\b|st[-_ ]?asm/i.test(t)) return 'ASM (short term)';
  return 'ASM';
}

/** Minimal CSV reader that copes with quotes and BOMs. */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let q = false;
  const s = String(text || '').replace(/^﻿/, '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === '"' && s[i + 1] === '"') (cell += '"'), i++;
      else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ',') row.push(cell.trim()), (cell = '');
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(cell.trim());
      if (row.some((x) => x)) rows.push(row);
      row = [];
      cell = '';
    } else cell += c;
  }
  row.push(cell.trim());
  if (row.some((x) => x)) rows.push(row);
  return rows;
}

/**
 * NSE's ASM/GSM download (CSV). The list type comes from the file name, a title line or a "Stage/Type" column.
 * Returns [{ symbol, name, label }].
 */
export function parseSurveillanceCsv(text, fileName = '') {
  const rows = parseCsv(text);
  const hi = rows.findIndex((r) => r.some((c) => /^symbol$/i.test(c)));
  if (hi < 0) throw new Error(`${fileName || 'file'}: no "Symbol" column — is this NSE's ASM or GSM download?`);
  const head = rows[hi].map((c) => c.toLowerCase());
  const col = (re) => head.findIndex((c) => re.test(c));
  const iSym = col(/^symbol$/);
  const iName = col(/security|company|name/);
  const iKind = col(/stage|type|framework|list/);
  const title = rows.slice(0, hi).flat().join(' ') + ' ' + fileName;
  const out = [];
  for (const r of rows.slice(hi + 1)) {
    const symbol = (r[iSym] || '').toUpperCase();
    if (!symbol || /^symbol$/i.test(symbol)) continue;
    out.push({ symbol, name: iName >= 0 ? r[iName] : '', label: labelFor(`${iKind >= 0 ? r[iKind] : ''} ${title}`) });
  }
  if (!out.length) throw new Error(`${fileName || 'file'}: no stocks found`);
  return out;
}

const collectRows = (json, out = []) => {
  if (Array.isArray(json)) json.forEach((x) => collectRows(x, out));
  else if (json && typeof json === 'object') {
    if (typeof json.symbol === 'string') out.push(json);
    else Object.values(json).forEach((x) => collectRows(x, out));
  }
  return out;
};

async function nseList(nse) {
  const out = {};
  let ok = 0;
  try {
    const asm = await nse('/api/reportASM');
    for (const [k, v] of Object.entries(asm || {})) for (const r of collectRows(v)) out[r.symbol] = labelFor(k);
    ok++;
  } catch {}
  try {
    for (const r of collectRows(await nse('/api/reportGSM'))) out[r.symbol] = 'GSM';
    ok++;
  } catch {}
  if (!ok) throw new Error('NSE blocked the request');
  return out;
}

// BSE publishes its surveillance lists through the same API host as its other market data.
const BSE_URLS = [
  ['https://api.bseindia.com/BseIndiaAPI/api/GetASMData/w?type=LT', 'ASM (long term)'],
  ['https://api.bseindia.com/BseIndiaAPI/api/GetASMData/w?type=ST', 'ASM (short term)'],
  ['https://api.bseindia.com/BseIndiaAPI/api/GetGSMData/w', 'GSM'],
];

async function bseList(stocks) {
  const match = makeMatcher(stocks);
  const out = {};
  let ok = 0;
  for (const [url, label] of BSE_URLS) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json', Referer: 'https://www.bseindia.com/', Origin: 'https://www.bseindia.com' }, signal: AbortSignal.timeout(20000) });
      if (!res.ok) continue;
      const json = JSON.parse(await res.text());
      ok++;
      // rows have a scrip id/name; extractRows needs a date, so read companies directly
      const walk = (j) => {
        if (Array.isArray(j)) j.forEach(walk);
        else if (j && typeof j === 'object') {
          const sym = j.scrip_id || j.SCRIP_ID || j.short_name || j.ScripId || j.symbol;
          const name = j.scrip_name || j.SCRIP_NAME || j.Long_Name || j.LONG_NAME || j.company || j.CompanyName;
          const hit = (sym || name) && match({ symbol: sym, name });
          if (hit) out[hit] = label;
          else Object.values(j).forEach((v) => v && typeof v === 'object' && walk(v));
        }
      };
      walk(json);
    } catch {}
  }
  if (!ok) throw new Error('BSE did not answer');
  if (!Object.keys(out).length) throw new Error('BSE answered but none of its stocks matched yours');
  return out;
}

/** Your uploaded list, mapped to your stocks. */
export function uploadedList(saved) {
  const out = {};
  for (const r of saved?.rows || []) out[r.symbol] = r.label;
  return out;
}

/**
 * Best available list. Returns { list, source: 'NSE'|'BSE'|'upload', note? } or throws when nothing is available.
 * `saved` = { rows, at } from your last upload (kv 'surveillanceUpload').
 */
export async function fetchSurveillanceList({ nse, stocks, saved, sources = { NSE: () => nseList(nse), BSE: () => bseList(stocks) } }) {
  const errors = [];
  for (const [source, fn] of Object.entries(sources)) {
    try {
      return { list: await fn(), source };
    } catch (e) {
      errors.push(`${source}: ${e.message}`);
    }
  }
  if (saved?.rows?.length) return { list: uploadedList(saved), source: 'upload', at: saved.at, note: errors.join(' · ') };
  throw new Error(`${errors.join(' · ')} — upload the lists in Settings to use this filter`);
}
