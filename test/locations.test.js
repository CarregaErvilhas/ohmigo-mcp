// Charging stations from the dataset (data.js locationsOf): a site is found
// by its location's name, and lookup_charger sets the operators at the
// locations shown side by side.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Dataset } from '../src/data.js';

const pt = (id, kw) => ({ id, kw, connector: 'CCS', dc: true, regime: 'mobie' });
const site = (id, operator, operatorId, kw, extra = {}) => ({
  id, code: id.slice(4), city: 'Lisboa', address: 'Av. Lusíada', operator, operatorId, lat: 38.75, lon: -9.19, region: 'CONT',
  points: [pt(`${id.slice(4)}-1`, kw), pt(`${id.slice(4)}-2`, kw)], ...extra,
});

const raw = () => ({
  schema: 1, generatedAt: '2026-11-28T00:00:00Z',
  sites: [
    site('EDP-LSB-00798', 'EDP Comercial', 'EDPC', 11, { name: 'Centro Comercial Colombo 1' }),
    site('EDP-LSB-00799', 'EDP Comercial', 'EDPC', 11, { name: 'Centro Comercial Colombo 2' }),
    // Named only by their code on the NAP.
    site('GLP-LSB-00516', 'Galp Power OPC', 'GLPP', 22),
    site('GLP-LSB-00517', 'Galp Power OPC', 'GLPP', 22),
    site('CAP-LSB-00379', 'Capwatt Services, S.A.', 'CAPW', 150),
    site('EDP-PRT-00001', 'EDP Comercial', 'EDPC', 50, { city: 'Porto' }),
  ],
  stationAreas: [
    { id: 'EST-w1', name: 'Centro Comercial Colombo', sites: ['EDP-LSB-00798', 'EDP-LSB-00799'] },
    { id: 'EST-w2', name: 'Centro Comercial Colombo', sites: ['GLP-LSB-00516', 'GLP-LSB-00517'] },
  ],
});

test('a site takes its station area as location; an old model\'s hubs are ignored', () => {
  const ds = new Dataset(raw());
  assert.deepEqual(ds.siteById.get('GLP-LSB-00516').location, { id: 'EST-w2', level: 'stationArea', name: 'Centro Comercial Colombo' });
  assert.equal(ds.siteById.get('EDP-PRT-00001').location, undefined);
  const old = raw();
  old.hubs = [{ id: 'HUB-w9', name: 'Centro Comercial Colombo', kind: 'mall',
    sites: ['EDP-LSB-00798', 'EDP-LSB-00799', 'GLP-LSB-00516', 'GLP-LSB-00517', 'CAP-LSB-00379'] }];
  const ods = new Dataset(old);
  assert.equal(ods.siteById.get('GLP-LSB-00516').location.id, 'EST-w2');
  assert.equal(ods.siteById.get('CAP-LSB-00379').location, undefined);
  assert.equal(ods.locations.has('HUB-w9'), false);
  // Schema 2 is schema 1 without hubs.
  assert.equal(new Dataset({ ...raw(), schema: 2 }).siteById.get('GLP-LSB-00516').location.id, 'EST-w2');
  assert.throws(() => Dataset.check({ ...raw(), schema: 3 }), /schema 3/);
});

test("the location's name finds the sites named only by their code", () => {
  const ds = new Dataset(raw());
  const r = ds.lookup('Galp Colombo', { limit: Infinity });
  assert.deepEqual(r.results.map(h => h.site.id).sort(), ['GLP-LSB-00516', 'GLP-LSB-00517']);
  assert.ok(r.results.every(h => h.matched.includes('location') && !h.missing.length));
});

test('a dataset without locations works as before', () => {
  const old = raw();
  delete old.stationAreas;
  const ds = new Dataset(old);
  assert.equal(ds.locations.size, 0);
  assert.equal(ds.lookup('Galp Colombo', { limit: Infinity }).results[0].missing.length, 1);
});

test('lookup_charger lists every operator at the location of the sites shown', async () => {
  const { locationsTable } = await import('../src/mcp.js');
  const ds = new Dataset(raw());
  const hits = ds.lookup('Galp Colombo', { limit: Infinity }).results;
  const [loc] = locationsTable(ds, hits);
  assert.equal(loc.id, 'EST-w2');
  assert.equal(loc.sites, 2);
  assert.deepEqual(loc.operators.map(o => [o.operator, o.sites, o.sockets, o.maxKw]), [['Galp Power OPC', 2, 4, 22]]);
  // "Colombo" shows both station areas, so their operators sit side by side.
  const both = locationsTable(ds, ds.lookup('Colombo', { limit: Infinity }).results);
  assert.deepEqual(both.map(l => l.id).sort(), ['EST-w1', 'EST-w2']);
  assert.equal(locationsTable(ds, ds.lookup('Porto', { limit: Infinity }).results), undefined);
});

test("lookup_charger shows the location's photos", async () => {
  const withPhotos = raw();
  const ph = (n, credit) => ({ src: `https://pictures.ocarroeletrico.com/L-${n}.thumb.jpg`, page: `https://olhaoposto.ocarroeletrico.com/p/${n}`, credit, license: 'CC BY-SA 4.0' });
  withPhotos.stationAreas[1].photos = [ph(2, 'Rui'), { src: '../evil.jpg' }];
  const ds = new Dataset(withPhotos);
  assert.deepEqual(ds.locations.get('EST-w2').photos.map(p => p.credit), ['Rui']);
  assert.equal(ds.locations.get('EST-w1').photos, undefined);
  const s = ds.siteById.get('GLP-LSB-00516');
  assert.deepEqual(s.locationPhotos.map(p => p.credit), ['Rui']);
  assert.equal(ds.siteById.get('EDP-PRT-00001').locationPhotos, undefined);
  // Not in what find_chargers shows for each site.
  assert.deepEqual(s.location, { id: 'EST-w2', level: 'stationArea', name: 'Centro Comercial Colombo' });
});

test('lookup_charger: a location photo says it is of the location, never of this site', async () => {
  const { sitePhotos } = await import('../src/mcp.js');
  const withPhotos = raw();
  withPhotos.stationAreas[1].photos = [{ src: 'https://pictures.ocarroeletrico.com/L-2.thumb.jpg', page: 'https://olhaoposto.ocarroeletrico.com/p/2', credit: 'Rui', license: 'CC BY-SA 4.0' }];
  const ds = new Dataset(withPhotos);
  const [p] = sitePhotos(ds.siteById.get('GLP-LSB-00516'));
  assert.equal(p.kind, 'location');
  assert.equal(p.location, 'Centro Comercial Colombo');
  assert.match(p.url, /\/L-2\.thumb\.jpg$/);
  assert.equal(p.credit, 'Rui');
  assert.equal(sitePhotos(ds.siteById.get('CAP-LSB-00379')), undefined);
});
