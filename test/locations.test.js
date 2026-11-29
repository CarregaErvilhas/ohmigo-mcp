// Hubs and charging stations from the dataset (data.js locationsOf): a site
// is found by its location's name, and lookup_charger sets the operators at
// one location side by side.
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
    { id: 'EST-w1', name: 'Centro Comercial Colombo', sites: ['EDP-LSB-00798', 'EDP-LSB-00799'], hub: 'HUB-w9' },
    { id: 'EST-w2', name: 'Centro Comercial Colombo', sites: ['GLP-LSB-00516', 'GLP-LSB-00517'], hub: 'HUB-w9' },
  ],
  hubs: [{ id: 'HUB-w9', name: 'Centro Comercial Colombo', kind: 'mall',
    sites: ['EDP-LSB-00798', 'EDP-LSB-00799', 'GLP-LSB-00516', 'GLP-LSB-00517', 'CAP-LSB-00379'] }],
});

test('a site takes its hub as location, else its station area', () => {
  const ds = new Dataset(raw());
  assert.deepEqual(ds.siteById.get('GLP-LSB-00516').location, { id: 'HUB-w9', level: 'hub', name: 'Centro Comercial Colombo' });
  assert.equal(ds.siteById.get('EDP-PRT-00001').location, undefined);
  const noHub = raw();
  noHub.hubs = [];
  assert.equal(new Dataset(noHub).siteById.get('GLP-LSB-00516').location.id, 'EST-w2');
});

test("the location's name finds the sites named only by their code", () => {
  const ds = new Dataset(raw());
  const r = ds.lookup('Galp Colombo', { limit: Infinity });
  assert.deepEqual(r.results.map(h => h.site.id).sort(), ['GLP-LSB-00516', 'GLP-LSB-00517']);
  assert.ok(r.results.every(h => h.matched.includes('location') && !h.missing.length));
});

test('a dataset without locations works as before', () => {
  const old = raw();
  delete old.hubs;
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
  assert.equal(loc.id, 'HUB-w9');
  assert.equal(loc.sites, 5);
  assert.deepEqual(loc.operators.map(o => [o.operator, o.sites, o.sockets, o.maxKw]),
    [['Galp Power OPC', 2, 4, 22], ['EDP Comercial', 2, 4, 11], ['Capwatt Services, S.A.', 1, 2, 150]]);
  assert.equal(locationsTable(ds, ds.lookup('Porto', { limit: Infinity }).results), undefined);
});
