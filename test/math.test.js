import { test } from 'node:test';
import assert from 'node:assert/strict';
import { timeCost, opcCost, describePlan } from '../src/opc.js';
import { estimateSession, batteryKwhNeeded } from '../src/charging.js';
import { haversineKm, routeDistance } from '../src/geo.js';
import { tariffKey } from '../src/quote.js';
import { applicable } from '../src/ceme.js';
import { translator } from '../src/i18n.js';

const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

test('timeCost: flat per-minute rate', () => {
  const r = timeCost([{ eur: 0.1, from: 0, to: null }], 30);
  close(r.low, 3); close(r.high, 3);
});

test('timeCost: free then paid after 30 min charges only the extra minutes', () => {
  const tiers = [{ eur: 0, from: 0, to: null }, { eur: 0.18, from: 30, to: null }];
  const r = timeCost(tiers, 50);
  close(r.low, 20 * 0.18); close(r.high, 20 * 0.18);
});

test('timeCost: two rates with the same start are a range', () => {
  const r = timeCost([{ eur: 0.034, from: 0, to: null }, { eur: 0.037, from: 0, to: null }], 10);
  close(r.low, 0.34); close(r.high, 0.37);
});

test('timeCost: até/após tiers split cleanly', () => {
  const tiers = [{ eur: 0.03, from: 0, to: 120 }, { eur: 0.08, from: 120.0166, to: null }];
  const r = timeCost(tiers, 150);
  close(r.low, 120 * 0.03 + (150 - 120.0166) * 0.08, 1e-6);
  close(r.low, r.high, 1e-12);
});

test('timeCost: session shorter than the threshold pays nothing extra', () => {
  close(timeCost([{ eur: 0.2, from: 60, to: null }], 45).high, 0);
});

test('opcCost: flat + energy + time, duplicate values become a range', () => {
  const r = opcCost({ flat: [0.2608], energy: [0.1, 0], time: [{ eur: 0.05, from: 240, to: null }] }, { kwh: 20, minutes: 300 });
  close(r.low, 0.2608 + 0 + 60 * 0.05, 1e-9);
  close(r.high, 0.2608 + 2 + 60 * 0.05, 1e-9);
});

test('describePlan skips zero components', () => {
  assert.equal(describePlan({ flat: [0], time: [{ eur: 0, from: 0, to: null }] }), 'free (no operator fee)');
  assert.equal(describePlan({ energy: [0.31] }), '0.31 €/kWh (excl. VAT)');
});

test('batteryKwhNeeded defaults to 80 %', () => {
  close(batteryKwhNeeded({ batteryKwh: 60, startPct: 20 }), 36);
});

test('estimateSession AC: limited by the slower of car and socket, with losses', () => {
  const s = estimateSession({ kw: 22, dc: false }, { batteryKwh: 50, startPct: 20, targetPct: 80, acKw: 7.4 });
  close(s.batteryKwh, 30);
  close(s.kwh, 30 / 0.88, 1e-9);
  assert.equal(s.peakKw, 7.4);
  close(s.minutes, (30 / 0.88) / (7.4 * 0.95) * 60, 1e-9);
});

test('estimateSession DC: slower above 80 %', () => {
  const to80 = estimateSession({ kw: 150, dc: true }, { batteryKwh: 60, startPct: 20, targetPct: 80, dcKw: 100 });
  const to100 = estimateSession({ kw: 150, dc: true }, { batteryKwh: 60, startPct: 20, targetPct: 100, dcKw: 100 });
  // The last 20 % (12 kWh) takes longer than 12/48 of the first 60 %.
  assert.ok(to100.minutes - to80.minutes > to80.minutes * 12 / 36 * (0.7 / 0.3) * 0.99);
  assert.ok(to80.assumptions.some(a => a.includes('DC average')));
});

test('estimateSession records unknown car limits as assumptions', () => {
  const s = estimateSession({ kw: 50, dc: true }, { batteryKwh: 40, startPct: 10, targetPct: 80 });
  assert.equal(s.peakKw, 50);
  assert.ok(s.assumptions.some(a => a.includes('unknown')));
});

test('haversine Lisbon-Porto is ~274 km', () => {
  const d = haversineKm({ lat: 38.7223, lon: -9.1393 }, { lat: 41.1579, lon: -8.6291 });
  assert.ok(d > 270 && d < 280, String(d));
});

test('routeDistance: off-route distance and position along the route', () => {
  const route = [{ lat: 39, lon: -9 }, { lat: 40, lon: -9 }];
  const d = routeDistance({ lat: 39.5, lon: -8.99 }, route);
  assert.ok(Math.abs(d.km - 0.86) < 0.02, String(d.km));
  assert.ok(Math.abs(d.alongKm - 55.6) < 0.5, String(d.alongKm));
});

test('tariffKey ignores the voltage segment', () => {
  assert.equal(tariffKey('edp-bt-cartoedp-4'), tariffKey('edp-mt-cartoedp-4'));
  assert.notEqual(tariffKey('edp-bt-cartoedp-4'), tariffKey('edp-bt-cartoedp-11'));
  // Some ids end with the voltage (Luzigás indexed tariffs).
  assert.equal(tariffKey('luzigas-ceme-bt'), tariffKey('luzigas-ceme-mt'));
  assert.notEqual(tariffKey('luzigas-ceme-bt'), tariffKey('luzigas-casa-bt'));
});

test('applicable: voltage variant per socket, AC-only tariffs dropped on DC', () => {
  const q = [
    { id: 'a-bt-x', voltage: 'BT' }, { id: 'a-mt-x', voltage: 'MT' },
    { id: 'atl-mt-ac', voltage: 'MT', notes: 'AC_DC_FLAT' },
  ];
  assert.deepEqual(applicable(q, { level: 'MT', dc: true }).map(t => t.id), ['a-mt-x']);
  assert.deepEqual(applicable(q, { level: 'MT', dc: false }).map(t => t.id), ['a-mt-x', 'atl-mt-ac']);
  assert.deepEqual(applicable(q, { level: 'BTE', dc: false }).map(t => t.id), ['a-bt-x']);
});

import { eligible, pickTariffs } from '../src/quote.js';
import { napEurPerKwh, napPlan, parseStatus } from '../src/live.js';

test('estimateSession: dc_10_80_minutes sets the DC average, capped by the charger', () => {
  // 70 % of 60 kWh in 30 min = 84 kW at the battery: on a fast enough charger
  // the session takes the published time, while the meter bills the losses too.
  const fast = estimateSession({ kw: 150, dc: true }, { batteryKwh: 60, startPct: 10, targetPct: 80, dc10to80Minutes: 30 });
  close(fast.minutes, 30, 1e-9);
  close(fast.kwh, 42 / 0.93, 1e-9);
  assert.ok(fast.assumptions.some(a => a.includes('DC average 90 kW at the meter')));
  const slowCharger = estimateSession({ kw: 50, dc: true }, { batteryKwh: 60, startPct: 10, targetPct: 80, dc10to80Minutes: 30 });
  close(slowCharger.minutes, (42 / 0.93) / (50 * 0.95) * 60, 1e-9);
  assert.ok(!fast.assumptions.some(a => a.includes('unknown')));
});

test('estimateSession AC: the average power is an assumption, in both languages', () => {
  const car = { batteryKwh: 50, startPct: 20, targetPct: 80, acKw: 7.4 };
  assert.ok(estimateSession({ kw: 22, dc: false }, car).assumptions.some(a => a.includes('AC average 95% of 7.4 kW')));
  assert.ok(estimateSession({ kw: 22, dc: false }, car, translator('pt')).assumptions.some(a => a.includes('média AC de 95% de 7,4 kW')));
  assert.ok(!estimateSession({ kw: 150, dc: true }, { ...car, dcKw: 100 }).assumptions.some(a => a.includes('AC average')));
});

test('estimateSession: charging curve integrates kW over SoC', () => {
  const flat = estimateSession({ kw: 300, dc: true }, { batteryKwh: 100, startPct: 20, targetPct: 60, curve: [{ soc: 0, kw: 100 }, { soc: 100, kw: 100 }] });
  close(flat.minutes, 40 / 100 * 60, 1e-9);
  const capped = estimateSession({ kw: 50, dc: true }, { batteryKwh: 100, startPct: 20, targetPct: 60, curve: [{ soc: 0, kw: 100 }, { soc: 100, kw: 100 }] });
  close(capped.minutes, 40 / 50 * 60, 1e-9);
});

const q = (id, totalEur, extra = {}) => ({ id, voltage: 'BT', totalEur, ceme: id.split('-')[0], name: id, ...extra });

test('pickTariffs: user tariffs, cheapest of them is the headline', () => {
  const quotes = [q('a-bt-x', 5), q('b-bt-y', 6), q('c-bt-z', 7)];
  const t = pickTariffs(quotes, { level: 'BTN', dc: false }, ['c-mt-z', 'b-mt-y']);
  assert.deepEqual(t.options.map(o => o.id), ['b-bt-y', 'c-bt-z']);
  assert.equal(t.headline.id, 'b-bt-y');
  assert.equal(t.best.id, 'a-bt-x');
});

test('pickTariffs: user tariff whose id ends with the voltage matches the other variant', () => {
  // list_ceme_tariffs hands out the BT id; an MT charger is priced with the MT one.
  const quotes = [q('luzigas-ceme-mt', 5, { voltage: 'MT' }), q('luzigas-ceme-bt', 5)];
  const t = pickTariffs(quotes, { level: 'MT', dc: true }, ['luzigas-ceme-bt']);
  assert.equal(t.headline.id, 'luzigas-ceme-mt');
  assert.equal(t.missing, false);
});

test('pickTariffs: naming a card holds every billing cycle of it', () => {
  const quotes = [q('edp-bt-cartoedp-4', 6), q('edp-bt-cartoedp-5', 5), q('edp-bt-socio', 3)];
  const t = pickTariffs(quotes, { level: 'BTN', dc: false }, ['edp-bt-cartoedp']);
  assert.deepEqual(t.options.map(o => o.id), ['edp-bt-cartoedp-4', 'edp-bt-cartoedp-5']);
  assert.deepEqual(pickTariffs(quotes, { level: 'BTN', dc: false }, ['edp-bt-cartoedp-4']).options.map(o => o.id), ['edp-bt-cartoedp-4', 'edp-bt-cartoedp-5']);
});

test('pickTariffs: naming a card does not hold its versions with a condition', () => {
  // ceme-v2 numbers EDP's home-electricity-client price (-4) and its
  // new-sign-up one like billing cycles: the plain card is neither.
  const quotes = [q('edp-bt-cartoedp-4', 3, { bundle: true }), q('edp-bt-cartoedp-12', 4, { newCustomers: true }),
    q('edp-bt-cartoedp-8', 5), q('edp-bt-cartoedp', 6)];
  const t = pickTariffs(quotes, { level: 'BTN', dc: false }, ['edp-bt-cartoedp']);
  assert.deepEqual(t.options.map(o => o.id), ['edp-bt-cartoedp-8', 'edp-bt-cartoedp']);
  assert.equal(t.headline.id, 'edp-bt-cartoedp-8');
  assert.equal(t.best.id, 'edp-bt-cartoedp-4', 'still the cheapest of all, for the tip');
  // Named exactly (either voltage), it is theirs.
  assert.deepEqual(pickTariffs(quotes, { level: 'BTN', dc: false }, ['edp-mt-cartoedp-4']).options.map(o => o.id),
    ['edp-bt-cartoedp-4', 'edp-bt-cartoedp-8', 'edp-bt-cartoedp']);
});

test('pickTariffs: default is top 3 popular, headline skips ones needing another contract', () => {
  const quotes = [
    q('a-bt-x', 4, { popular: true, bundle: true }), q('b-bt-y', 5), q('c-bt-z', 6, { popular: true }),
    q('d-bt-w', 6, { popular: true }), q('d-bt-w-2', 6, { popular: true, name: 'd-bt-w' }), q('e-bt-v', 7, { popular: true }),
  ];
  const t = pickTariffs(quotes, { level: 'BTN', dc: false });
  assert.deepEqual(t.options.map(o => o.id), ['a-bt-x', 'c-bt-z', 'd-bt-w']);
  assert.equal(t.headline.id, 'c-bt-z');
  assert.deepEqual(pickTariffs(quotes, { level: 'BTN', dc: false }, null, 4).options.map(o => o.id), ['a-bt-x', 'c-bt-z', 'd-bt-w', 'e-bt-v']);
});

test('pickTariffs: counts the cheaper tariffs the default list leaves out', () => {
  // The K=0,010 case: not popular, needs another contract, cheaper than the
  // headline but not the cheapest of all (that one is the tip).
  const quotes = [
    q('l-bt-casa', 3, { popular: true, bundle: true }), q('l-bt-k0010', 3.5, { bundle: true }),
    q('m-bt-closed-4', 4), q('m-bt-closed-5', 4.2), q('n-bt-promo', 2, { newCustomers: true }),
    q('l-bt-ceme', 6, { popular: true }), q('x-bt-dear', 9),
  ];
  const t = pickTariffs(quotes, { level: 'BTN', dc: false });
  assert.equal(t.headline.id, 'l-bt-ceme');
  assert.equal(t.best.id, 'l-bt-casa');
  // k0010 and closed (two cycles, one card); not the promo, not the dearer one
  assert.equal(t.unlistedCheaper, 2);
  assert.equal(pickTariffs([q('a-bt-x', 5, { popular: true })], { level: 'BTN', dc: false }).unlistedCheaper, 0);
  assert.equal(pickTariffs(quotes, { level: 'BTN', dc: false }, ['l-bt-ceme']).unlistedCheaper, undefined);
});

test('pickTariffs: a new-sign-ups-only tariff is never best or headline by default', () => {
  const quotes = [q('l-bt-promo', 3, { newCustomers: true, popular: true }), q('b-bt-y', 5), q('c-bt-z', 6, { popular: true })];
  const t = pickTariffs(quotes, { level: 'BTN', dc: false });
  assert.equal(t.best.id, 'b-bt-y');
  assert.equal(t.headline.id, 'c-bt-z');
  // Passed by the user: they have it, so it can lead.
  const mine = pickTariffs(quotes, { level: 'BTN', dc: false }, ['l-bt-promo', 'c-bt-z']);
  assert.equal(mine.headline.id, 'l-bt-promo');
});

test('napEurPerKwh: the live per-kWh fee, the static price only when the live entry has no fees', () => {
  assert.equal(napEurPerKwh({ fees: [{ policy: 'pricePerDeliveryUnit', eur: 0.4 }] }, 0.3), 0.4);
  assert.equal(napEurPerKwh({ fees: [] }, 0.3), 0.3);
  assert.equal(napEurPerKwh(null, 0.3), 0.3);
  assert.equal(napEurPerKwh({ fees: [{ policy: 'pricePerChargingTime', eur: 0.1 }] }, 0.3), undefined);
  assert.equal(napEurPerKwh({ fees: [{ policy: 'flatRate', eur: 1 }] }, 0.3), undefined);
});

test('napPlan maps NAP policies to the MOBI.E plan shape', () => {
  assert.deepEqual(napPlan([
    { policy: 'pricePerDeliveryUnit', eur: 0.28 }, { policy: 'pricePerChargingTime', eur: 0.05 }, { policy: 'flatRate', eur: 0.11 },
  ]), { energy: [0.28], time: [{ eur: 0.05, from: 0, to: null }], flat: [0.11] });
  assert.equal(napPlan([]), null);
});

test('parseStatus reads point ids, status and fees from a DATEX II stream', async () => {
  const xml = `<?xml version="1.0"?><ns4:payload xmlns="http://datex2.eu/schema/3/common" xmlns:ns2="f" xmlns:ns3="e" xmlns:ns4="p">
  <publicationTime>2026-10-28T16:35:04Z</publicationTime>
  <ns3:energyInfrastructureSiteStatus><ns2:reference id="SITE-1"/><ns3:energyInfrastructureStationStatus><ns2:reference id="SITE-1"/>
  <ns3:refillPointStatus><ns2:reference id="P-1"/><ns3:status>charging</ns3:status>
  <ns3:electricEnergyMixOverride><ns3:rates><ns2:energyPricingPolicy><ns3:pricingPolicy>flatRate</ns3:pricingPolicy><ns3:minimumDeliveryFee>0.26</ns3:minimumDeliveryFee></ns2:energyPricingPolicy>
  <ns2:overallPeriod><overallStartTime>2025-01-01T00:00:00Z</overallStartTime></ns2:overallPeriod></ns3:rates></ns3:electricEnergyMixOverride>
  </ns3:refillPointStatus></ns3:energyInfrastructureStationStatus></ns3:energyInfrastructureSiteStatus></ns4:payload>`;
  // Split mid-tag to prove chunk boundaries don't matter.
  const enc = new TextEncoder();
  const chunks = [enc.encode(xml.slice(0, 333)), enc.encode(xml.slice(333))];
  const { publicationTime, points } = await parseStatus(chunks);
  assert.equal(publicationTime, '2026-10-28T16:35:04Z');
  assert.deepEqual(points.get('SITE-1/P-1'), { status: 'charging', fees: [{ policy: 'flatRate', eur: 0.26 }] });
  assert.equal(points.size, 1);
});

import { LiveStatus } from '../src/live.js';

const FEED = `<?xml version="1.0"?><ns4:payload xmlns="http://datex2.eu/schema/3/common" xmlns:ns2="f" xmlns:ns3="e" xmlns:ns4="p"><publicationTime>T</publicationTime>`
  + Array.from({ length: 1000 }, (_, i) => `<ns3:energyInfrastructureSiteStatus><ns2:reference id="S${i}"/><ns3:refillPointStatus><ns2:reference id="1"/><ns3:status>available</ns3:status></ns3:refillPointStatus></ns3:energyInfrastructureSiteStatus>`).join('')
  + '</ns4:payload>';

function fakeFetch({ delayMs = 0 } = {}) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push(init.headers);
    await new Promise(r => setTimeout(r, delayMs));
    // Like the NAP: Node's default "cache-control: no-cache" would beat the ETag.
    if (init.headers['if-none-match'] === 'v1' && init.headers['cache-control'] === 'max-age=0') return { status: 304, ok: false, headers: new Headers() };
    return { status: 200, ok: true, headers: new Headers({ etag: 'v1' }), body: [new TextEncoder().encode(FEED)] };
  };
  return { impl, calls };
}

test('live: same point id on two sites stays two points', async () => {
  const { points } = await parseStatus([new TextEncoder().encode(FEED)]);
  assert.equal(points.size, 1000);
  assert.ok(points.get('S0/1') && points.get('S999/1'));
});

test('live: fetched on demand, shared by concurrent callers, cached within the TTL', async () => {
  const f = fakeFetch({ delayMs: 20 });
  const live = new LiveStatus({ ttlMs: 60_000, waitMs: 1000, fetchImpl: f.impl });
  let waits = 0;
  await Promise.all([live.ensure({ onWait: () => waits++ }), live.ensure(), live.ensure()]);
  assert.equal(f.calls.length, 1, 'one download for three callers');
  assert.equal(waits, 1);
  assert.equal(live.get('S5', '1').status, 'available');
  await live.ensure({ onWait: () => waits++ });
  assert.equal(f.calls.length, 1, 'within the TTL: no request at all');
  assert.equal(waits, 1);
});

test('live: past the TTL, revalidates with the ETag', async () => {
  const f = fakeFetch();
  const live = new LiveStatus({ ttlMs: 0, maxStaleMs: 0, waitMs: 1000, fetchImpl: f.impl });
  await live.ensure();
  await live.ensure();
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1]['if-none-match'], 'v1');
  assert.equal(live.points.size, 1000, '304 keeps the data');
});

test('live: a slow feed does not hold the caller past the wait budget', async () => {
  const f = fakeFetch({ delayMs: 300 });
  const live = new LiveStatus({ ttlMs: 60_000, waitMs: 30, fetchImpl: f.impl });
  const t0 = Date.now();
  await live.ensure();
  assert.ok(Date.now() - t0 < 200, 'returned on the budget');
  assert.equal(live.points.size, 0);
  assert.equal(live.info().refreshing, true);
  await live.refresh();
  assert.equal(live.points.size, 1000, 'the refresh finished for the next caller');
});

test('live: a truncated download is retried once', async () => {
  let n = 0;
  const impl = async () => {
    n++;
    const text = n === 1 ? FEED.slice(0, FEED.length / 2) : FEED;
    return { status: 200, ok: true, headers: new Headers({ etag: 'v1' }), body: [new TextEncoder().encode(text)] };
  };
  const live = new LiveStatus({ ttlMs: 60_000, waitMs: 1000, fetchImpl: impl });
  await live.ensure();
  assert.equal(n, 2);
  assert.equal(live.points.size, 1000);
  assert.equal(live.info().error, null);
});

test('live: a feed that is down backs off instead of downloading on every request', async () => {
  let n = 0;
  const live = new LiveStatus({ ttlMs: 60_000, waitMs: 1000, fetchImpl: async () => { n++; return { status: 503, ok: false, headers: new Headers() }; } });
  for (let i = 0; i < 10; i++) await live.ensure();
  assert.equal(n, 1, 'an HTTP error is not retried at once, and the next calls wait for the backoff');
  const info = live.info();
  assert.equal(info.failures, 1);
  assert.ok(info.retryAt, 'retryAt says when it tries again');
  // Past the backoff, the next request tries again and recovers.
  live.retryAt = 0;
  live.fetch = fakeFetch().impl;
  await live.ensure();
  assert.equal(live.points.size, 1000);
  assert.equal(live.info().failures, 0);
  assert.equal(live.info().retryAt, null);
});

test('live: the TTL has jitter, within ±10 %', async () => {
  const live = new LiveStatus({ ttlMs: 100_000, waitMs: 1000, fetchImpl: fakeFetch().impl });
  await live.ensure();
  const ttl = live.freshUntil - live.fetchedAt;
  assert.ok(ttl >= 90_000 && ttl <= 110_000, String(ttl));
});

test('eligible: audience tariffs only for that audience or when the user has them', () => {
  const staff = { id: 'edp-bt-cartoedp-5', totalEur: 3, bundle: true, audience: 'edp-staff' };
  const open = { id: 'edp-bt-cartoedp', totalEur: 5, bundle: false, audience: null };
  assert.deepEqual(eligible([staff, open]).map(q => q.id), ['edp-bt-cartoedp']);
  assert.deepEqual(eligible([staff, open], ['meo-staff']).map(q => q.id), ['edp-bt-cartoedp']);
  // For an EDP employee the "condition" is met: it can headline.
  const mine = eligible([staff, open], ['edp-staff']);
  assert.deepEqual(mine.map(q => [q.id, q.bundle]), [['edp-bt-cartoedp-5', false], ['edp-bt-cartoedp', false]]);
  // Passed in tariff_ids (either voltage): they have it.
  assert.deepEqual(eligible([staff, open], [], ['edp-mt-cartoedp-5']).map(q => q.id), ['edp-bt-cartoedp-5', 'edp-bt-cartoedp']);
  // The plain card is not the staff price of it.
  assert.deepEqual(eligible([staff, open], [], ['edp-bt-cartoedp']).map(q => q.id), ['edp-bt-cartoedp']);
  // An employee who names the plain card holds the staff price too.
  const both = eligible([staff, open], ['edp-staff'], ['edp-bt-cartoedp']);
  assert.deepEqual(pickTariffs(both.map(x => ({ ...x, voltage: 'BT' })), { level: 'BTN', dc: false }, ['edp-bt-cartoedp']).headline.id, 'edp-bt-cartoedp-5');
});

test('estimateSession: two curve points at the same soc are a step, not NaN', () => {
  const step = estimateSession({ kw: 300, dc: true }, { batteryKwh: 100, startPct: 20, targetPct: 60,
    curve: [{ soc: 0, kw: 100 }, { soc: 50, kw: 100 }, { soc: 50, kw: 100 }, { soc: 100, kw: 100 }] });
  close(step.minutes, 40 / 100 * 60, 1e-9);
  // From the step on, the later point's power: 50 % to 60 % at 50 kW.
  const down = estimateSession({ kw: 300, dc: true }, { batteryKwh: 100, startPct: 50, targetPct: 60,
    curve: [{ soc: 0, kw: 100 }, { soc: 50, kw: 100 }, { soc: 50, kw: 50 }, { soc: 100, kw: 50 }] });
  assert.ok(Number.isFinite(down.minutes));
  close(down.minutes, 10 / 50 * 60, 0.5);
  // Sampled exactly on the step (49.5 % to 50.5 %, midpoint 50): the later point, 1 kWh at 50 kW.
  const onStep = estimateSession({ kw: 300, dc: true }, { batteryKwh: 100, startPct: 49.5, targetPct: 50.5,
    curve: [{ soc: 0, kw: 100 }, { soc: 50, kw: 100 }, { soc: 50, kw: 50 }, { soc: 100, kw: 50 }] });
  close(onStep.minutes, 1.2, 1e-9);
  // The same when the step is the curve's first point.
  const firstStep = estimateSession({ kw: 300, dc: true }, { batteryKwh: 100, startPct: 49.5, targetPct: 50.5,
    curve: [{ soc: 50, kw: 100 }, { soc: 50, kw: 50 }, { soc: 100, kw: 50 }] });
  close(firstStep.minutes, 1.2, 1e-9);
});
