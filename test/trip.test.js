// plan_photo_trip end to end, over an in-memory pair, with the list stubbed.
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { LIMITS, MISSIONS_URL } from '../cabosolto/volta.js';
import { Dataset } from '../src/data.js';
import { LiveStatus } from '../src/live.js';
import { createServer } from '../src/mcp.js';
import { forget } from '../src/trip.js';

const START = { lat: 41.1496, lon: -8.5856 };
const at = (dy, dx) => [START.lat + dy / 1000, START.lon + dx / 1000];
const place = (id, dy, dx, extra) => ({ id, lat: at(dy, dx)[0], lon: at(dy, dx)[1], name: 'Rua A', photo: true, ...extra });
const list = (...places) => ({ v: 1, credit: { name: 'Somebody', url: 'https://example.org/map' }, hints: [], places });
const MISSIONS = list(place('EDP-PRT-00001', 2, 0), place('OSM-n2', 2, 2, { maybe: true, name: { pt: 'Possível posto em Porto', en: 'Possible charger in Porto' } }),
  place('CNF-1', 3, 1, { photo: undefined, maybe: true, asks: [{ id: 'CNF-1', lat: at(3, 1)[0], lon: at(3, 1)[1], text: ['Ainda existe?'], lead: true }] }));
const realFetch = globalThis.fetch;
let reply, asked;
beforeEach(() => {
  forget();
  asked = [];
  reply = MISSIONS;
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    return reply ? Response.json(reply) : new Response('down', { status: 503 });
  };
});
afterEach(() => { globalThis.fetch = realFetch; });

async function trip(args) {
  const ds = new Dataset(JSON.parse(readFileSync(new URL('fixtures/chargers.json', import.meta.url), 'utf8')));
  const server = createServer(() => ds, new LiveStatus());
  const [client, side] = InMemoryTransport.createLinkedPair();
  await server.connect(side);
  const waiting = new Map();
  client.onmessage = m => { if (m.id !== undefined) waiting.get(m.id)?.(m); };
  const rpc = (id, method, params) => new Promise(resolve => { waiting.set(id, resolve); client.send({ jsonrpc: '2.0', id, method, params }); });
  await client.start();
  await rpc(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'trip', version: '0' } });
  await client.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  const { result } = await rpc(2, 'tools/call', { name: 'plan_photo_trip', arguments: { ...START, mode: 'foot', ...args } });
  await server.close();
  return result;
}

test('trip: stops with what each one needs, the links and the credit', async () => {
  const r = await trip({ minutes: 90, lang: 'pt' });
  assert.ok(!r.isError, r.content[0].text);
  const d = r.structuredContent;
  assert.equal(d.kind, 'trip');
  assert.deepEqual(d.stops.map(s => s.id).sort(), ['CNF-1', 'EDP-PRT-00001', 'OSM-n2']);
  assert.ok(d.total_minutes <= 90);
  const byId = Object.fromEntries(d.stops.map(s => [s.id, s]));
  assert.match(byId['EDP-PRT-00001'].send_photo, /^https:\/\/olhaoposto\.ocarroeletrico\.com\//);
  assert.equal(byId['OSM-n2'].may_have_no_charger, true);
  assert.equal(byId['CNF-1'].questions[0].credit.name, 'Somebody');
  assert.match(d.trip_page, /^https:\/\/cabosolto\.ocarroeletrico\.com\/#v1=foot;/);
  assert.match(d.notes[0], /estimativas/);
  // Assistants that only read text get the same answer.
  assert.ok(r.content[0].text.includes(byId['CNF-1'].questions[0].answer_at));
});

test('trip: the list is kept in memory, and the start is never sent', async () => {
  await trip({ km: 3 });
  const again = await trip({ km: 3, skip: ['EDP-PRT-00001'] });
  assert.ok(!again.structuredContent.stops.some(s => s.id === 'EDP-PRT-00001'));
  assert.deepEqual(asked, [MISSIONS_URL]);
});

// The engine's own fixture has what a filter would leave out or rename.
test('trip: every place of the list, with its name and questions as they come', async () => {
  reply = JSON.parse(readFileSync(new URL('../cabosolto/test/fixtures/missions.json', import.meta.url), 'utf8'));
  const { lat, lon } = reply.places[0];
  for (const lang of ['pt', 'en']) {
    const { stops } = (await trip({ lat, lon, mode: 'car', minutes: 480, lang })).structuredContent;
    const said = stops.map(s => [s.id, s.name, (s.questions ?? []).map(q => q.text)]).sort((a, b) => a[0].localeCompare(b[0]));
    assert.deepEqual(said, reply.places.map(p => [p.id, p.name[lang] ?? p.name, (p.asks ?? []).map(a => a.text)]).sort((a, b) => a[0].localeCompare(b[0])));
  }
});

test('trip: says what is wrong: no limit, no list, nothing near', async () => {
  assert.equal((await trip({})).structuredContent.code, 'tripLimit');
  const empty = (await trip({ km: 3, lat: 37.02, lon: -7.93, lang: 'en' })).structuredContent;
  assert.deepEqual(empty.stops, []);
  assert.match(empty.notes[0], /^Nothing to photograph/);
  forget();
  reply = null;
  assert.equal((await trip({ km: 3 })).structuredContent.code, 'tripDown');
});

test('trip: with no list at all, it fails fast and asks again a minute later', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  reply = null;
  for (let i = 0; i < 3; i++) assert.equal((await trip({ km: 3 })).structuredContent.code, 'tripDown');
  assert.equal(asked.length, 1);
  t.mock.timers.tick(61_000);
  reply = MISSIONS;
  assert.equal((await trip({ km: 3 })).structuredContent.stops.length, 3);
});

test('trip: says so when it stopped at the most stops a trip can have', async () => {
  reply = list(...Array.from({ length: LIMITS.stops + 6 }, (_, i) => place(`EDP-PRT-${10000 + i}`, 1 + i / 10, 1)));
  const full = (await trip({ mode: 'car', minutes: 480, lang: 'en' })).structuredContent;
  assert.equal(full.stops.length, LIMITS.stops);
  assert.ok(full.notes.some(n => n.startsWith(`A trip has ${LIMITS.stops} stops at most`)));
  const asked3 = (await trip({ mode: 'car', minutes: 480, max_stops: 3, lang: 'en' })).structuredContent;
  assert.ok(!asked3.notes.some(n => /at most/.test(n)));
});

test('trip: the last good list stands in while the site is down or the file is broken', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  await trip({ km: 3 });
  t.mock.timers.tick(2 * 60 * 60_000);
  for (const bad of [null, {}, { sites: [] }, { ...MISSIONS, v: 2 }, list(), list(null)]) {
    reply = bad;
    const before = asked.length;
    assert.equal((await trip({ km: 3 })).structuredContent.stops.length, 3);
    await trip({ km: 3 });
    assert.equal(asked.length, before + 1); // asked again only a minute later
    t.mock.timers.tick(61_000);
  }
});

test('trip: concurrent calls share one download', async () => {
  const gate = Promise.withResolvers();
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    await gate.promise;
    return Response.json(reply);
  };
  const both = Promise.all([trip({ km: 3 }), trip({ km: 3 })]);
  await new Promise(r => setTimeout(r, 20));
  gate.resolve();
  for (const r of await both) assert.equal(r.structuredContent.stops.length, 3);
  assert.equal(asked.length, 1);
});
