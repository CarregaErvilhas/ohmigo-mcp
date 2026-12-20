// plan_photo_trip end to end, over an in-memory pair, with both files stubbed.
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { CONFIRM_URL, LEAD_CREDIT, LIMITS, SITES_URL } from '../brand/volta.js';
import { Dataset } from '../src/data.js';
import { LiveStatus } from '../src/live.js';
import { createServer } from '../src/mcp.js';
import { forget } from '../src/trip.js';

const START = { lat: 41.1496, lon: -8.5856 };
const at = (dy, dx) => [START.lat + dy / 1000, START.lon + dx / 1000];
// id, lat, lon, kind, has a photo, name, state
const SITES = { sites: [['EDP-PRT-00001', ...at(2, 0), 1, 0, 'Rua A'], ['OSM-n2', ...at(2, 2), 1, 0, null, 'unconfirmed'], ['EDP-PRT-00003', ...at(0, 2), 1, 1, 'Has one']] };
const CONFIRM = { rows: [{ oop: 'CNF-1', lat: at(3, 1)[0], lon: at(3, 1)[1], raw: ['Ainda existe?'], tasks: [], lead: { found: null, place: 'Hotel' } }] };
const realFetch = globalThis.fetch;
let replies, asked;
beforeEach(() => {
  forget();
  asked = [];
  replies = { [SITES_URL]: SITES, [CONFIRM_URL]: CONFIRM };
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    return replies[url] ? Response.json(replies[url]) : new Response('down', { status: 503 });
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
  assert.equal(byId['CNF-1'].questions[0].credit.name, LEAD_CREDIT.name);
  assert.match(d.trip_page, /^https:\/\/postos\.ocarroeletrico\.com\/volta\.html#v1=foot;/);
  assert.match(d.notes[0], /estimativas/);
  // Assistants that only read text get the same answer.
  assert.ok(r.content[0].text.includes(byId['CNF-1'].questions[0].answer_at));
});

test('trip: the files are kept in memory, and the start is never sent', async () => {
  await trip({ km: 3 });
  const again = await trip({ km: 3, skip: ['EDP-PRT-00001'] });
  assert.ok(!again.structuredContent.stops.some(s => s.id === 'EDP-PRT-00001'));
  assert.deepEqual(asked.sort(), [CONFIRM_URL, SITES_URL].sort());
});

test('trip: without the questions, photos only, and it says so', async () => {
  replies[CONFIRM_URL] = null;
  const d = (await trip({ km: 3, lang: 'en' })).structuredContent;
  assert.deepEqual(d.stops.map(s => s.id).sort(), ['EDP-PRT-00001', 'OSM-n2']);
  assert.ok(d.notes.some(n => /only has photos/.test(n)));
});

test('trip: says what is wrong: no limit, no list, nothing near', async () => {
  assert.equal((await trip({})).structuredContent.code, 'tripLimit');
  const empty = (await trip({ km: 3, lat: 37.02, lon: -7.93, lang: 'en' })).structuredContent;
  assert.deepEqual(empty.stops, []);
  assert.match(empty.notes[0], /^Nothing to photograph/);
  forget();
  replies[SITES_URL] = null;
  assert.equal((await trip({ km: 3 })).structuredContent.code, 'tripDown');
});

test('trip: with no list at all, it fails fast and asks again a minute later', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  replies[SITES_URL] = null;
  for (let i = 0; i < 3; i++) assert.equal((await trip({ km: 3 })).structuredContent.code, 'tripDown');
  assert.equal(asked.length, 2);
  t.mock.timers.tick(61_000);
  replies[SITES_URL] = SITES;
  assert.equal((await trip({ km: 3 })).structuredContent.stops.length, 3);
});

test('trip: says so when it stopped at the most stops a trip can have', async () => {
  replies[SITES_URL] = { sites: Array.from({ length: LIMITS.stops + 6 }, (_, i) => [`EDP-PRT-${10000 + i}`, ...at(1 + i / 10, 1), 1, 0, 'Rua A']) };
  const full = (await trip({ mode: 'car', minutes: 480, lang: 'en' })).structuredContent;
  assert.equal(full.stops.length, LIMITS.stops);
  assert.ok(full.notes.some(n => n.startsWith(`A trip has ${LIMITS.stops} stops at most`)));
  const asked3 = (await trip({ mode: 'car', minutes: 480, max_stops: 3, lang: 'en' })).structuredContent;
  assert.ok(!asked3.notes.some(n => /at most/.test(n)));
});

test('trip: an old list stands in while a site is down', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  await trip({ km: 3 });
  t.mock.timers.tick(2 * 60 * 60_000);
  replies[SITES_URL] = null;
  const d = (await trip({ km: 3, lang: 'en' })).structuredContent;
  assert.equal(d.stops.length, 3);
  assert.ok(d.stops.some(s => s.id === 'CNF-1'));
  assert.ok(!d.notes.some(n => /only has photos/.test(n)));
  assert.equal(asked.length, 4);
});

test('trip: a broken confirm never wipes questions or sites from the last good list', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  await trip({ km: 3 });
  t.mock.timers.tick(2 * 60 * 60_000);
  replies[CONFIRM_URL] = { rows: [null] };
  const broken = (await trip({ km: 3, lang: 'en' })).structuredContent;
  assert.equal(broken.stops.length, 3);
  assert.ok(broken.stops.some(s => s.id === 'CNF-1'));
  assert.ok(!broken.notes.some(n => /only has photos/.test(n)));
  // A failed refresh retries after a minute, and still keeps the last good questions.
  assert.equal(asked.length, 4);
  t.mock.timers.tick(61_000);
  const again = (await trip({ km: 3, lang: 'en' })).structuredContent;
  assert.equal(again.stops.length, 3);
  assert.ok(again.stops.some(s => s.id === 'CNF-1'));
  assert.equal(asked.length, 6);
});

test('trip: with no cached list, a broken confirm is photos only and a site error is quick', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  replies[CONFIRM_URL] = { rows: [null] };
  const photos = (await trip({ km: 3, lang: 'en' })).structuredContent;
  assert.deepEqual(photos.stops.map(s => s.id).sort(), ['EDP-PRT-00001', 'OSM-n2']);
  assert.ok(photos.notes.some(n => /only has photos/.test(n)));
  forget();
  replies[SITES_URL] = null;
  const down = (await trip({ km: 3 })).structuredContent;
  assert.equal(down.code, 'tripDown');
  assert.equal(asked.length, 4);
});

test('trip: concurrent calls share one download', async (t) => {
  const gate = Promise.withResolvers();
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    await gate.promise;
    return Response.json(replies[url]);
  };
  const both = Promise.all([trip({ km: 3 }), trip({ km: 3 })]);
  await new Promise(r => setTimeout(r, 20));
  gate.resolve();
  const [a, b] = await both;
  assert.equal(a.structuredContent.stops.length, 3);
  assert.equal(b.structuredContent.stops.length, 3);
  assert.equal(asked.length, 2);
});

test('trip: a broken file never replaces a good list, nor stops a trip of photos', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  for (const rows of [null, {}, [null], [{ oop: 'CNF-1', raw: 'x', lat: 41, lon: -8 }]]) {
    forget();
    replies[CONFIRM_URL] = { rows };
    const d = (await trip({ km: 3, lang: 'en' })).structuredContent;
    assert.equal(d.stops.length, 2);
    assert.ok(d.notes.some(n => /only has photos/.test(n)));
  }
  for (const sites of [null, {}, [], [null], [{ id: 'EDP-PRT-00001', lat: 41, lon: -8 }]]) {
    forget();
    replies = { [SITES_URL]: SITES, [CONFIRM_URL]: CONFIRM };
    await trip({ km: 3 });
    t.mock.timers.tick(2 * 60 * 60_000);
    replies[SITES_URL] = { sites };
    assert.equal((await trip({ km: 3 })).structuredContent.stops.length, 3);
  }
});

test('trip: while the questions are down, the last ones stand in', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  await trip({ km: 3 });
  t.mock.timers.tick(2 * 60 * 60_000);
  replies[CONFIRM_URL] = null;
  const d = (await trip({ km: 3, lang: 'en' })).structuredContent;
  assert.ok(d.stops.some(s => s.id === 'CNF-1'));
  assert.ok(!d.notes.some(n => /only has photos/.test(n)));
  t.mock.timers.tick(61_000);
  await trip({ km: 3 });
  assert.equal(asked.length, 6);
});

test('trip: no open questions is news, not a failure', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  replies[CONFIRM_URL] = { rows: [] };
  const d = (await trip({ km: 3, lang: 'en', skip: ['NOT-THERE'] })).structuredContent;
  assert.equal(d.stops.length, 2);
  assert.ok(!d.notes.some(n => /only has photos/.test(n)));
  t.mock.timers.tick(5 * 60_000);
  await trip({ km: 3 });
  assert.equal(asked.length, 2);
});
