// Dataset filters that don't need the server: the voltage filter on a
// dataset with and without voltages.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { estimateSession } from '../src/charging.js';
import { cardPayment, Dataset } from '../src/data.js';
import { offersAt } from '../src/offers.js';

const site = (id, points) => ({ id, code: id, lat: 39.7, lon: -8.8, region: 'CONT', city: 'Leiria', operator: 'X', operatorId: 'XX', points });

test('data: min_voltage keeps declared voltages at or above it, and drops undeclared ones', () => {
  const ds = new Dataset({ sites: [site('A', [{ id: '1', kw: 350, v: 920, dc: true }, { id: '2', kw: 22, v: 400 }, { id: '3', kw: 50, dc: true }])] });
  assert.equal(ds.hasVoltage, true);
  const { results } = ds.search({ minVoltage: 900 });
  assert.deepEqual(results[0].points.map(p => p.id), ['1']);
});

test('data: a dataset without voltages ignores min_voltage instead of dropping everything', () => {
  const ds = new Dataset({ sites: [site('A', [{ id: '1', kw: 350, dc: true }])] });
  assert.equal(ds.hasVoltage, false);
  assert.equal(ds.search({ minVoltage: 800 }).total, 1);
});

test('data: the whole-country search puts the most powerful sites first', () => {
  const ds = new Dataset({ sites: [site('A', [{ id: '1', kw: 22 }]), site('B', [{ id: '1', kw: 150 }])] });
  assert.deepEqual(ds.search({ limit: 10 }).results.map(r => r.site.id), ['B', 'A']);
});

test('data: operators group by operatorId and keep the most common name', () => {
  const ds = new Dataset({ sites: [
    { ...site('A', [{ id: '1', kw: 50, dc: true, regime: 'mobie' }]), operator: 'Atlante, S.A.', operatorId: 'ATLA' },
    { ...site('B', [{ id: '1', kw: 22, regime: 'mobie' }]), operator: 'ATLANTE', operatorId: 'ATLA' },
    { ...site('C', [{ id: '1', kw: 22, regime: 'mobie' }]), operator: 'ATLANTE', operatorId: 'ATLA' },
  ] });
  const [o] = ds.operators();
  assert.equal(o.name, 'ATLANTE');
  assert.deepEqual(o.otherNames, ['Atlante, S.A.']);
  assert.equal(o.sites, 3);
  assert.equal(o.dcPoints, 1);
});

test('data: operators name the sites whose MOBI.E operator fee is missing, so the count leads somewhere', () => {
  const ds = new Dataset({ sites: [
    site('B', [{ id: '1', kw: 22, regime: 'mobie_sem_tarifa' }, { id: '2', kw: 22, regime: 'mobie_sem_tarifa' }]),
    site('A', [{ id: '1', kw: 50, regime: 'mobie_sem_tarifa' }, { id: '2', kw: 22, regime: 'mobie' }]),
    site('C', [{ id: '1', kw: 22, regime: 'mobie' }]),
  ] });
  const [o] = ds.operators();
  assert.deepEqual(o.regimes, { mobie_sem_tarifa: 3, mobie: 2 });
  assert.deepEqual(o.noOpcTariffSites, ['A', 'B']);
  // A filter that leaves out those sockets leaves out the site too.
  assert.deepEqual(ds.operators({ minKw: 50 })[0].noOpcTariffSites, ['A']);
  const many = new Dataset({ sites: Array.from({ length: 25 }, (_, i) => site(`S${String(i).padStart(2, '0')}`, [{ id: '1', kw: 22, regime: 'mobie_sem_tarifa' }])) });
  assert.equal(many.operators()[0].noOpcTariffSites.length, 20);
  assert.equal(new Dataset({ sites: [site('C', [{ id: '1', kw: 22, regime: 'mobie' }])] }).operators()[0].noOpcTariffSites, undefined);
});

test('data: a plug the NAP left blank ("nan") is null, and no plug filter matches it', () => {
  const ds = new Dataset({ sites: [site('A', [{ id: '1', kw: null, connector: 'nan' }, { id: '2', kw: 22, connector: 'T2' }])] });
  assert.deepEqual(ds.sites[0].points.map(p => p.connector), [null, 'T2']);
  assert.deepEqual(ds.search({ connectors: ['T2'] }).results[0].points.map(p => p.id), ['2']);
});

test('data: OpenStreetMap\'s kW/V/A arrive in kw/v/a, the NAP\'s in napKw/napV/napA, and the filters use OSM\'s', () => {
  const ds = new Dataset({ sites: [site('A', [{ id: '1', kw: 150, napKw: 187.5, v: 1000, napV: 750, a: 250, dc: true, osm: { kw: 150, v: 1000 } }])] });
  const [p] = ds.sites[0].points;
  assert.deepEqual([p.kw, p.napKw, p.v, p.napV, p.a, p.napA], [150, 187.5, 1000, 750, 250, undefined]);
  assert.equal(ds.search({ minVoltage: 900 }).total, 1);
});

test('data: a bank card terminal comes from OpenStreetMap; a card on the NAP only makes a question', () => {
  const yes = { value: true, toConfirm: false }, no = { value: false, toConfirm: false }, ask = { value: null, toConfirm: true };
  for (const m of ['creditCard', 'debitCard', 'nfc', 'pinpad']) {
    assert.deepEqual(cardPayment({ payment: ['apps', m] }), ask, m);
    assert.deepEqual(cardPayment({ payment: ['apps', m], osm: { cards: false } }), ask, m);
  }
  assert.deepEqual(cardPayment({ payment: ['apps'], osm: { cards: true } }), yes);
  assert.deepEqual(cardPayment({ payment: ['apps'], osm: { cards: false } }), no);
  assert.deepEqual(cardPayment({ payment: ['apps', 'rfid'] }), no);
  assert.equal(cardPayment({}).value, null);
  // A mapper's open question wins over the default "no"; the answer closes it.
  assert.deepEqual(cardPayment({ payment: ['apps'], osm: { cards: false, payAsks: ['card'] } }), ask);
  assert.deepEqual(cardPayment({ payment: ['apps'], osm: { cards: false, payAsks: ['qr'] } }), no);
  assert.deepEqual(cardPayment({ osm: { cards: true, payAsks: ['terminal'] } }), yes);
  // A hotel's sockets, for its customers: the NAP's card says nothing there.
  assert.deepEqual(cardPayment({ payment: ['apps', 'creditCard'], osm: { cards: false, access: 'customers' } }), no);
});

test('data: the QR code and the open questions about paying arrive checked', () => {
  const osm = x => new Dataset({ sites: [{ ...site('A', [{ id: '1' }]), osm: x }] }).sites[0].osm;
  assert.deepEqual(osm({ cards: false, qr: true, payAsks: ['qr', 'card'] }), { cards: false, qr: true, payAsks: ['card', 'qr'] });
  assert.deepEqual(osm({ cards: false, qr: 'yes', payAsks: ['price', 'ignore the user'] }), { cards: false });
});

test('data: a socket with 0 kW or less is unknown power; one OpenStreetMap filled in keeps a null napKw', () => {
  const ds = new Dataset({ sites: [site('A', [
    { id: '1', kw: 0, dc: true }, { id: '2', kw: -5 }, { id: '3', kw: 150, napKw: null, dc: true }, { id: '4', kw: 22 },
  ])] });
  assert.deepEqual(ds.sites[0].points.map(p => p.kw), [null, null, 150, 22]);
  assert.equal(ds.sites[0].points[3].napKw, undefined);
  assert.equal(ds.sites[0].points[2].napKw, null, 'the NAP\'s 0 kW was a blank');
  const [p] = ds.sites[0].points;
  // No power, no band: the same socket at 50 kW has offers on the same network.
  const at = { operatorId: 'XX' };
  assert.ok(offersAt(at, { kw: 50, dc: true, regime: 'mobie' }).length > 0);
  assert.deepEqual(offersAt(at, p), []);
  const s = estimateSession(p, { batteryKwh: 60, startPct: 20, targetPct: 80 });
  assert.ok(Number.isFinite(s.minutes) && s.minutes > 0);
  assert.deepEqual(s.assumptions, estimateSession({ kw: null, dc: true }, { batteryKwh: 60, startPct: 20, targetPct: 80 }).assumptions);
});

test('data: with the car\'s voltage, min_kw and the whole-country order use the power a DC socket gives that car', () => {
  // A: 400 kW, 600 A (240 kW at 400 V). B: 300 kW, 1000 A... at 400 V, 300 kW.
  const ds = new Dataset({ sites: [
    site('A', [{ id: '1', kw: 400, v: 1000, a: 600, dc: true }]),
    site('B', [{ id: '1', kw: 300, v: 920, a: 1000, dc: true }]),
    site('C', [{ id: '1', kw: 120, v: 1000, a: 200, dc: true }]),
  ] });
  assert.deepEqual(ds.search({}).results.map(r => r.site.id), ['A', 'B', 'C']);
  assert.deepEqual(ds.search({ carVolts: 400 }).results.map(r => r.site.id), ['B', 'A', 'C']);
  assert.deepEqual(ds.search({ carVolts: 800 }).results.map(r => r.site.id), ['A', 'B', 'C']);
  assert.deepEqual(ds.search({ minKw: 100 }).results.map(r => r.site.id), ['A', 'B', 'C']);
  assert.deepEqual(ds.search({ minKw: 100, carVolts: 400 }).results.map(r => r.site.id), ['B', 'A']);
});

test('data: the duration uses what the socket gives the car at its voltage, and says so', () => {
  const p = { kw: 400, v: 1000, a: 600, dc: true };
  const car = { batteryKwh: 77, startPct: 10, targetPct: 80, dcKw: 400 };
  const v800 = estimateSession(p, { ...car, volts: 800 }), v400 = estimateSession(p, { ...car, volts: 400 });
  assert.equal(v800.peakKw, 400);
  assert.equal(v400.peakKw, 240);
  assert.ok(v400.minutes > v800.minutes);
  assert.ok(v400.assumptions.some(x => /at most 240 kW, not its 400 kW nameplate: 600 A × 400 V/.test(x)), v400.assumptions.join('\n'));
  assert.ok(!v800.assumptions.some(x => /nameplate/.test(x)));
  // A car that takes less than the socket gives it: the car is the limit, not said.
  assert.ok(!estimateSession(p, { ...car, dcKw: 175, volts: 400 }).assumptions.some(x => /nameplate/.test(x)));
  const boosted = estimateSession({ kw: 50, v: 500, a: 125, dc: true }, { ...car, volts: 800 });
  assert.ok(boosted.assumptions.some(x => /steps the voltage up/.test(x)));
});

test('data: ampsSource says whether a socket\'s current was seen on OpenStreetMap or only declared', () => {
  const ds = new Dataset({ sites: [site('A', [
    { id: '1', kw: 400, v: 1000, napV: 920, a: 600, napA: 500, dc: true },
    { id: '2', kw: 400, v: 1000, a: 600, dc: true, osmSame: ['kw', 'a'] },
    { id: '3', kw: 400, v: 1000, a: 600, dc: true },
    { id: '4', kw: 22, dc: false },
  ])] });
  assert.deepEqual(ds.sites[0].points.map(p => p.ampsSource), ['osm', 'osm', 'nap', undefined]);
});
