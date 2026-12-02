import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sma, ema, roundTick, columns } from '../server/engine/indicators.js';
import { detectVCP, trendTemplate, movingAverages, rankPercentiles } from '../server/engine/vcp.js';
import { computeStop, positionSize, managePosition, deliveryCharges, DEFAULT_RULES, capacityCheck } from '../server/engine/rules.js';
import { computeStats } from '../server/engine/stats.js';
import { volumePace, volumeFraction } from '../server/engine/market.js';
import { generateMarket } from '../server/demo/synth.js';
import { tradingDates } from '../server/demo/synth.js';
import { scoreSetup } from '../server/engine/scoring.js';
import { evaluateChecks, DEFAULT_CONFIRM } from '../server/engine/confirm.js';

test('sma / ema', () => {
  assert.deepEqual(sma([1, 2, 3, 4], 2), [null, 1.5, 2.5, 3.5]);
  const e = ema([1, 1, 1, 1, 1], 3);
  assert.equal(e[4], 1);
  assert.equal(e[1], null);
});

test('roundTick', () => {
  assert.equal(roundTick(100.03), 100.05);
  assert.equal(roundTick(100.03, 0.05, 'down'), 100);
  assert.equal(roundTick(100.01, 0.05, 'up'), 100.05);
  assert.equal(roundTick(100.05, 0.05, 'up'), 100.05);
});

/** Hand-built textbook VCP: advance, then contractions of 20% → 10% → 5% with drying volume. */
function textbookVcp() {
  const closes = [];
  const vols = [];
  let p = 100;
  for (let i = 0; i < 220; i++) {
    p *= 1.004;
    closes.push(p);
    vols.push(1_000_000);
  }
  const H = p;
  const leg = (to, n, v) => {
    const from = closes[closes.length - 1];
    for (let i = 1; i <= n; i++) {
      closes.push(from + ((to - from) * i) / n);
      vols.push(v);
    }
  };
  leg(H * 0.8, 10, 1_200_000);
  leg(H * 0.99, 10, 900_000);
  leg(H * 0.89, 7, 800_000);
  leg(H * 0.985, 7, 700_000);
  leg(H * 0.935, 5, 500_000);
  leg(H * 0.98, 5, 400_000);
  const dates = tradingDates('2026-06-30', closes.length);
  return closes.map((c, i) => ({ date: dates[i], open: c, high: c * 1.003, low: c * 0.997, close: c, volume: vols[i] }));
}

test('detectVCP finds a textbook VCP with a pivot and stop', () => {
  const c = columns(textbookVcp());
  const v = detectVCP(c);
  assert.equal(v.valid, true, v.reasons.join('; '));
  assert.equal(v.count, 3);
  const d = v.contractions.map((k) => Math.round(k.depthPct));
  assert.ok(d[0] > d[1] && d[1] > d[2], `contracting: ${d}`);
  assert.ok(v.pivot > v.stop);
  assert.ok(v.stopPct < 8);
  assert.ok(['near', 'forming'].includes(v.stage));
  assert.ok(v.lastVolRatio < 0.7, 'volume dried up');
});

test('detectVCP rejects expanding contractions', () => {
  const k = textbookVcp();
  // make the last contraction deep (a loose, failing base)
  const n = k.length;
  for (let i = n - 8; i < n; i++) {
    k[i].low *= 0.85;
    k[i].close *= 0.88;
    k[i].high *= 0.9;
  }
  const v = detectVCP(columns(k));
  assert.equal(v.valid, false);
});

test('trend template on a steady uptrend', () => {
  const k = textbookVcp();
  const c = columns(k);
  const t = trendTemplate(c, c.close.length - 1, 90, movingAverages(c));
  assert.equal(t.pass, true, JSON.stringify(t.criteria.filter((x) => !x.pass)));
});

test('rank percentiles span 1–99', () => {
  const m = rankPercentiles([1, 2, 3, 4, 5].map((s, i) => ({ key: 'k' + i, score: s })));
  assert.equal(m.get('k0'), 1);
  assert.equal(m.get('k4'), 99);
});

test('stop rules: chart stop, skip when > 6%, widen when < 3%', () => {
  assert.equal(computeStop(100, 95).stop, 95);
  assert.equal(computeStop(100, 90).skip, true);
  assert.equal(computeStop(100, 90, { ...DEFAULT_RULES, wideStopAction: 'cap' }).stop, 94);
  assert.equal(computeStop(100, 99).stop, 97);
});

test('position size is 10% of equity and limited by cash', () => {
  assert.deepEqual(positionSize({ equity: 500000, cash: 500000, price: 1000 }).qty, 50);
  const s = positionSize({ equity: 500000, cash: 20000, price: 1000 });
  assert.equal(s.qty, 19);
  assert.equal(s.limitedByCash, true);
  assert.equal(capacityCheck({ openPositions: new Array(10).fill({}), industry: 'X' }).ok, false);
});

test('position management: stop, partial at +10% with breakeven, 21-EMA trail', () => {
  const pos = { entryPrice: 100, qtyOpen: 30, qtyInitial: 30, stop: 95, partialDone: false, highest: 100 };
  assert.equal(managePosition(pos, 94.9)[0].type, 'stop');
  const p = managePosition(pos, 110.5)[0];
  assert.equal(p.type, 'partial');
  assert.equal(p.qty, 10);
  assert.equal(p.newStop, 100);
  const after = { ...pos, qtyOpen: 20, stop: 100, partialDone: true };
  assert.equal(managePosition(after, 115, { isCloseCheck: false, trailLevel: 120 }).length, 0, 'trail only at the close check');
  assert.equal(managePosition(after, 115, { isCloseCheck: true, trailLevel: 120 })[0].type, 'trail');
  assert.equal(managePosition(after, 99.9)[0].type, 'stop', 'breakeven stop');
  // 10% trailing variant
  const t = managePosition({ ...after, highest: 130 }, 128, {}, { ...DEFAULT_RULES, trailMethod: 'pct10' });
  assert.equal(t[0].type, 'raiseStop');
  assert.equal(t[0].newStop, 117);
});

test('delivery charges are about 0.12% per side plus DP on sells', () => {
  const b = deliveryCharges('BUY', 100, 1000);
  const s = deliveryCharges('SELL', 100, 1000);
  assert.ok(b > 100 && b < 130, `buy ${b}`);
  assert.ok(s > 110 && s < 140, `sell ${s}`);
});

test('volume pace projects the full-day volume', () => {
  assert.equal(volumeFraction(375), 1);
  assert.ok(Math.abs(volumePace(270000, 60, 1_000_000) - 1) < 0.01);
});

test('score caps invalid setups at grade D', () => {
  const a = { trend: { pass: true, passCount: 8 }, rsRating: 99, vcp: { valid: false, count: 3, finalDepthPct: 3 } };
  assert.ok(scoreSetup(a).score <= 49);
});

test('stats: win rate, profit factor, drawdown', () => {
  const trades = [
    { symbol: 'A', entryDate: '2026-01-01', exitDate: '2026-01-10', entryPrice: 100, qtyInitial: 10, realized: 300, rMultiple: 6 },
    { symbol: 'B', entryDate: '2026-01-02', exitDate: '2026-01-05', entryPrice: 100, qtyInitial: 10, realized: -50, rMultiple: -1 },
  ];
  const s = computeStats(trades, [
    { date: '2026-01-01', equity: 1000 },
    { date: '2026-01-05', equity: 900 },
    { date: '2026-01-10', equity: 1250 },
  ]);
  assert.equal(s.winRate, 50);
  assert.equal(s.profitFactor, 6);
  assert.equal(s.maxDrawdownPct, -10);
  assert.equal(s.rDistribution[0].count, 1);
});

test('confirmation checks: VWAP, range position, gap rule, candle hold', () => {
  const base = { ltp: 101, pivot: 100, dayOpen: 99, dayHigh: 101.5, dayLow: 98, vwap: 100, orHigh: 100.2, lastBar: { c: 100.8, bucket: 3 }, armedBucket: 3, minutes: 60, volPace: 2 };
  assert.equal(evaluateChecks(base).confirmed, true);
  assert.equal(evaluateChecks({ ...base, vwap: 101.5 }).checks.vwap, false);
  assert.equal(evaluateChecks({ ...base, dayHigh: 106 }).checks.rangePos, false, 'long upper wick');
  assert.equal(evaluateChecks({ ...base, lastBar: { c: 99.9, bucket: 3 } }).checks.holdCandle, false);
  assert.equal(evaluateChecks({ ...base, lastBar: { c: 100.8, bucket: 2 } }).checks.holdCandle, false, 'candle must be after the cross');
  assert.equal(evaluateChecks({ ...base, ltp: 100.1 }).checks.buffer, false, 'must clear the pivot by 0.3%');
  // gapped above the pivot: needs the 30-minute high
  assert.equal(evaluateChecks({ ...base, dayOpen: 100.5, orHigh: 101.3 }).checks.gap, false);
  assert.equal(evaluateChecks({ ...base, dayOpen: 100.5, orHigh: 100.9 }).checks.gap, true);
  assert.equal(evaluateChecks({ ...base, dayOpen: 100.5, minutes: 20 }).checks.gap, false);
  assert.equal(evaluateChecks(base, { ...DEFAULT_CONFIRM, vwap: false }).checks.vwap, null);
});

test('NSE holiday list: bundled 2026 dates are weekdays and NSE dates parse', async () => {
  const { BUNDLED_HOLIDAYS, parseNseDate } = await import('../server/core/holidays.js');
  assert.equal(BUNDLED_HOLIDAYS[2026].length, 15);
  for (const [d] of BUNDLED_HOLIDAYS[2026]) {
    const wd = new Date(d + 'T12:00:00Z').getUTCDay();
    assert.ok(wd >= 1 && wd <= 5, `${d} is a weekday`);
  }
  assert.equal(parseNseDate('26-Jan-2026'), '2026-01-26');
  assert.equal(parseNseDate('3-Mar-2026'), '2026-03-03');
  assert.equal(parseNseDate('bad'), null);
});

test('agents panel: next scheduled job', async () => {
  const { nextJob } = await import('../server/core/pulse.js');
  const settings = { schedule: { login: '08:00', prep: '08:30', closeCheck: '15:20', post: '15:40' }, rules: { twoStage: { enabled: true, addTime: '15:15' } } };
  assert.deepEqual(nextJob(settings, { minutes: 7 * 60 }, 'pre-market'), { at: '08:00', label: 'Login check' });
  assert.deepEqual(nextJob(settings, { minutes: 11 * 60 }, 'market'), { at: '15:15', label: 'Second-half buys' });
  assert.equal(nextJob(settings, { minutes: 17 * 60 }, 'post-market').label, 'Morning scan tomorrow');
  assert.equal(nextJob(settings, { minutes: 11 * 60 }, 'holiday'), null);
});

test('risk-based sizing: same rupee risk per trade, capped at the largest position', async () => {
  const { positionSize, mergeRules } = await import('../server/engine/rules.js');
  const R = mergeRules({ sizing: { method: 'risk', riskPct: 0.75, maxPct: 20 } });
  // 5% stop: 0.75% risk → 15% position
  const a = positionSize({ equity: 1000000, cash: 1000000, price: 100, stop: 95, rules: R });
  assert.equal(a.qty, 1500);
  // 2% stop would be 37.5% → capped at 20%
  const b = positionSize({ equity: 1000000, cash: 1000000, price: 100, stop: 98, rules: R });
  assert.equal(b.qty, 2000);
  // percent sizing unchanged
  const c = positionSize({ equity: 1000000, cash: 1000000, price: 100, stop: 95, rules: mergeRules({}) });
  assert.equal(c.qty, 1000);
});

test('turnover (liquidity) is computed in ₹ crore per day', async () => {
  const { turnoverCr } = await import('../server/engine/analyze.js');
  const c = { close: Array(60).fill(500), volume: Array(60).fill(400000) };
  assert.equal(turnoverCr(c, 59), 20); // ₹500 × 4 lakh = ₹20 crore
});

test('big winners: 8-week hold after a fast +20%, climax sale on a vertical run', async () => {
  const { winnerState, mergeRules, managePosition } = await import('../server/engine/rules.js');
  const R = mergeRules({});
  // +22% within 10 days → 8-week hold on
  const up = [100, 104, 108, 112, 116, 119, 122];
  let w = winnerState({ entryPrice: 100, closes: up, held: 6, rules: R });
  assert.ok(w.newPower && w.powerHold);
  // hold ends after 40 trading days
  w = winnerState({ entryPrice: 100, closes: up, held: 41, powerDate: '2026-01-01', rules: R });
  assert.equal(w.powerHold, false);
  // trailing exit is paused while the hold is on
  const pos = { entryPrice: 100, qtyOpen: 10, qtyInitial: 15, stop: 100, partialDone: true, highest: 125 };
  assert.equal(managePosition(pos, 110, { isCloseCheck: true, trailLevel: 115, powerHold: true }, R).length, 0);
  assert.equal(managePosition(pos, 110, { isCloseCheck: true, trailLevel: 115 }, R)[0].type, 'trail');
  // climax: +30% run with today the biggest up-day
  const climb = [100, 102, 104, 106, 108, 110, 112, 114, 116, 118, 121, 132];
  w = winnerState({ entryPrice: 100, closes: climb, held: 11, rules: R });
  assert.ok(w.climax, w.climaxReason);
  assert.equal(winnerState({ entryPrice: 100, closes: climb, held: 11, climaxDone: true, rules: R }).climax, false, 'only once');
  // steady rise without a big day → no climax
  assert.equal(winnerState({ entryPrice: 100, closes: [100, 103, 106, 109, 112, 115, 118, 121, 124, 127, 128], held: 10, rules: R }).climax, false);
});

test('distribution days: falls of 0.2%+ on heavier total volume, counted over 25 sessions', async () => {
  const { marketRegime } = await import('../server/engine/market.js');
  const idx = [];
  const vol = new Map();
  for (let i = 0; i < 260; i++) {
    const date = `D${String(i).padStart(3, '0')}`;
    const down = i >= 240 && i % 3 === 0; // 7 down days in the last 25
    const close = 10000 + i * 10 - (down ? 60 : 0);
    idx.push({ date, close });
    vol.set(date, down ? 2e9 : 1e9);
  }
  const m = marketRegime(idx, { above50Pct: 65 }, vol);
  assert.ok(m.distDays >= 5, `distribution days ${m.distDays}`);
  assert.ok(m.notes.some((n) => /distribution days/.test(n)));
  assert.equal(marketRegime(idx, { above50Pct: 65 }).distDays, null, 'no volume → fallback');
});

test('rule report card groups trades and suggests changes where a group loses', async () => {
  const { reportCard } = await import('../server/engine/reportcard.js');
  const mk = (score, realized, regime = 'uptrend') => ({ symbol: 'X', score, realized, entry_price: 100, qty_initial: 100, initial_stop: 95, exit_reason: realized > 0 ? 'trail' : 'stop', setup: JSON.stringify({ volPace: 2.2, entryCtx: { regime, sectorRs: 80, baseDepth: 20 } }) });
  const rows = [...Array(8)].map(() => mk(80, 1500)).concat([...Array(6)].map(() => mk(68, -500)));
  const rc = reportCard(rows, { rules: { minScore: 65 } });
  assert.equal(rc.overall.trades, 14);
  const sc = rc.dimensions.find((d) => d.key === 'score');
  assert.equal(sc.buckets.find((b) => b.label === '65–74 (B)').avgR, -1);
  assert.equal(sc.buckets.find((b) => b.label === '75–84 (A)').avgR, 3);
  assert.ok(rc.tips.some((t) => /minimum score to 75/.test(t.text)), JSON.stringify(rc.tips));
});

test('stock list: "all NSE" keeps plain equities only and fills industries it knows', async () => {
  const { KiteFeed } = await import('../server/broker/feeds.js');
  const { openDb } = await import('../server/core/db.js');
  const db = openDb(':memory:');
  db.run("INSERT INTO universe(symbol,name,industry,token,tick,active) VALUES('RELIANCE','Reliance Industries','Oil Gas & Consumable Fuels',738561,0.05,1)");
  const inst = [
    ['RELIANCE', 'RELIANCE INDUSTRIES', 738561],
    ['TINYCO', 'TINY COMPANY', 111],
    ['NIFTYBEES', 'NIP IND ETF NIFTY BEES', 222],
    ['XYZ-BE', 'XYZ LTD', 333],
    ['SMEFIRM-SM', 'SME FIRM', 444],
    ['BAJAJ-AUTO', 'BAJAJ AUTO', 555],
  ].map(([tradingsymbol, name, instrument_token]) => ({ segment: 'NSE', instrument_type: 'EQ', exchange: 'NSE', tradingsymbol, name, instrument_token, tick_size: 0.05 }));
  const feed = new KiteFeed({ kite: { instruments: async () => inst }, db, quotes: new Map() });
  const rows = await feed.universe({ kind: 'all' });
  assert.deepEqual(rows.map((r) => r.symbol).sort(), ['BAJAJ-AUTO', 'RELIANCE', 'TINYCO']);
  assert.equal(rows.find((r) => r.symbol === 'RELIANCE').industry, 'Oil Gas & Consumable Fuels');
  assert.equal(rows.find((r) => r.symbol === 'TINYCO').industry, 'Unclassified');
  assert.equal(db.kvGet('universeKind'), 'all');
  // switching back to an index list refreshes even though the saved list is recent
  const again = await feed.universe({ kind: 'all' });
  assert.equal(again.length, 3);
});

test('unclassified stocks get no sector score instead of one giant fake sector', async () => {
  const { prepareUniverse, analyzeUniverse } = await import('../server/engine/analyze.js');
  const m = generateMarket({ seed: 3, stocks: 30, days: 400 });
  m.stocks.slice(0, 10).forEach((s) => (s.industry = 'Unclassified'));
  const res = analyzeUniverse(prepareUniverse(m.stocks), { indexCandles: m.index });
  const un = res.stocks.filter((a) => a.industry === 'Unclassified');
  assert.ok(un.length && un.every((a) => a.sectorRs === null));
  assert.ok(!res.sectors.some((x) => x.industry === 'Unclassified'));
});

test('results calendar: dates in every style, names matched to symbols, sources merged', async () => {
  const { parseAnyDate, nameKey, extractRows, embeddedJson, fetchResultsCalendar } = await import('../server/core/resultsCalendar.js');
  assert.equal(parseAnyDate('03 Dec 2026'), '2026-12-03');
  assert.equal(parseAnyDate('03-Dec-2026'), '2026-12-03');
  assert.equal(parseAnyDate('2026-12-03T00:00:00'), '2026-12-03');
  assert.equal(parseAnyDate('03/12/2026'), '2026-12-03');
  assert.equal(parseAnyDate('Dec 3, 2026'), '2026-12-03');
  assert.equal(nameKey('Tata Consultancy Services Ltd.'), 'tata consultancy services');

  // BSE-style JSON
  const bse = [
    { scrip_Code: '500325', short_name: 'RELIANCE', Long_Name: 'Reliance Industries Ltd', meeting_date: '05 Dec 2026', URL: 'x' },
    { scrip_Code: '532540', short_name: 'TCS', Long_Name: 'Tata Consultancy Services Ltd', meeting_date: '20 Nov 2026' }, // already past
  ];
  // Moneycontrol-style page: data inside __NEXT_DATA__, by company name only
  const html = `<html><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { list: [{ stockName: 'Infosys Limited', resultDate: '2026-12-08', purpose: 'Quarterly Results' }, { stockName: 'Syncom Formulations (India) Ltd', resultDate: '2026-12-04' }, { stockName: 'Some Unknown Co', resultDate: '2026-12-09' }] } } })}</script></html>`;
  const mc = embeddedJson(html).flatMap((j) => extractRows(j));
  assert.equal(mc.length, 3);
  // NSE-style board meetings: purpose must mention results
  const nse = [{ bm_symbol: 'RELIANCE', bm_date: '04-Dec-2026', bm_purpose: 'Financial Results' }, { bm_symbol: 'INFY', bm_date: '01-Dec-2027', bm_purpose: 'Dividend' }];

  const stocks = [
    { symbol: 'RELIANCE', name: 'Reliance Industries Limited' },
    { symbol: 'TCS', name: 'Tata Consultancy Services Limited' },
    { symbol: 'INFY', name: 'Infosys Limited' },
    { symbol: 'SYNCOMF', name: 'Syncom Formulations (India) Limited' },
  ];
  const cal = await fetchResultsCalendar({
    stocks,
    today: '2026-12-02',
    sources: { BSE: async () => extractRows(bse), Moneycontrol: async () => mc, NSE: async () => extractRows(nse) },
  });
  assert.deepEqual(cal.results, { RELIANCE: '2026-12-04', INFY: '2026-12-08', SYNCOMF: '2026-12-04' });
  assert.deepEqual(cal.used.map((u) => u.source).sort(), ['BSE', 'Moneycontrol', 'NSE']);

  // one site blocked: the others still fill the calendar
  const part = await fetchResultsCalendar({ stocks, today: '2026-12-02', sources: { BSE: async () => extractRows(bse), NSE: async () => { throw new Error('answered 403'); } } });
  assert.deepEqual(part.results, { RELIANCE: '2026-12-05' });
  assert.equal(part.failed[0].source, 'NSE');
  // every site blocked: a clear error naming each
  await assert.rejects(() => fetchResultsCalendar({ stocks, today: '2026-12-02', sources: { BSE: async () => { throw new Error('answered 403'); } } }), /BSE answered 403/);
});

test('surveillance: NSE CSV uploads are read; NSE → BSE → your upload, in that order', async () => {
  const { parseSurveillanceCsv, fetchSurveillanceList, labelFor } = await import('../server/core/surveillance.js');
  assert.equal(labelFor('Long Term ASM'), 'ASM (long term)');
  assert.equal(labelFor('ST-ASM Stage I'), 'ASM (short term)');
  assert.equal(labelFor('GSM Stage II'), 'GSM');
  // NSE long-term ASM download: a title line, then a header, quoted cells
  const lt = '﻿"Long Term ASM Framework"\n"Sr No.","Symbol","Security Name","ISIN","Stage"\n"1","ABCLTD","ABC Ltd","INE000A01011","Stage I"\n"2","XYZ","XYZ, Industries Ltd","INE000A01012","Stage II"\n';
  const rows = parseSurveillanceCsv(lt, 'LT_ASM.csv');
  assert.deepEqual(rows.map((r) => [r.symbol, r.label]), [['ABCLTD', 'ASM (long term)'], ['XYZ', 'ASM (long term)']]);
  assert.equal(rows[1].name, 'XYZ, Industries Ltd');
  const gsm = parseSurveillanceCsv('Symbol,Company Name,Stage\r\nPQR,PQR Ltd,Stage 0\r\n', 'gsm.csv');
  assert.equal(gsm[0].label, 'GSM');
  assert.throws(() => parseSurveillanceCsv('Company,Date\nX,1\n', 'nifty.csv'), /no "Symbol" column/);

  const fail = (m) => async () => { throw new Error(m); };
  const saved = { rows: [...rows, ...gsm], at: '2026-12-01T10:00:00Z' };
  let r = await fetchSurveillanceList({ saved, sources: { NSE: async () => ({ AAA: 'GSM' }), BSE: async () => ({ BBB: 'ASM' }) } });
  assert.equal(r.source, 'NSE');
  r = await fetchSurveillanceList({ saved, sources: { NSE: fail('blocked'), BSE: async () => ({ BBB: 'ASM' }) } });
  assert.equal(r.source, 'BSE');
  r = await fetchSurveillanceList({ saved, sources: { NSE: fail('blocked'), BSE: fail('no answer') } });
  assert.equal(r.source, 'upload');
  assert.deepEqual(r.list, { ABCLTD: 'ASM (long term)', XYZ: 'ASM (long term)', PQR: 'GSM' });
  await assert.rejects(() => fetchSurveillanceList({ saved: null, sources: { NSE: fail('blocked') } }), /upload the lists in Settings/);
});
