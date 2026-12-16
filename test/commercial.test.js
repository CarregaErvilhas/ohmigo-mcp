// Commercial-use detection (src/commercial.js) and 3-turn licensing flow
// across unit, InMemoryTransport, and HTTP layers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import {
  CommercialGuard,
  LICENSE_URL,
  MAX_FREE_COMMERCIAL_TURNS,
  SESSION_TTL_MS,
} from '../src/commercial.js';
import { Dataset } from '../src/data.js';
import { LiveStatus } from '../src/live.js';
import { createServer } from '../src/mcp.js';

const QUERY_TOOLS = ['find_cheapest_charging', 'estimate_charging_cost', 'lookup_charger', 'list_ceme_tariffs', 'ev_rules_portugal'];
const PRICING_TOOLS = ['find_cheapest_charging', 'estimate_charging_cost'];

function deliver(guard, tool, args, meta, outcome = { ok: true }) {
  const pre = guard.beforeToolCall(tool, args, meta);
  if (pre.blocked) return pre;
  return guard.afterToolCall(tool, args, meta, outcome);
}

test('commercial: schema exposes usage_context on the 5 query tools and licenseNotice in PRESENTING', async () => {
  const ds = new Dataset(JSON.parse(readFileSync(new URL('fixtures/chargers.json', import.meta.url), 'utf8')));
  const server = createServer(() => ds, new LiveStatus());
  const [client, side] = InMemoryTransport.createLinkedPair();
  await server.connect(side);
  const replies = new Map();
  client.onmessage = m => { if (m.id !== undefined) replies.get(m.id)?.(m); };
  const rpc = (id, method, params = {}) => new Promise(resolve => { replies.set(id, resolve); client.send({ jsonrpc: '2.0', id, method, params }); });
  await client.start();
  await rpc(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
  await client.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  const { result: { tools } } = await rpc(2, 'tools/list');
  await server.close();

  for (const name of QUERY_TOOLS) {
    const tool = tools.find(t => t.name === name);
    assert.ok(tool, name);
    const prop = tool.inputSchema.properties.usage_context;
    assert.ok(prop, `${name} missing usage_context`);
    assert.deepEqual(prop.enum, ['personal', 'commercial'], name);
    assert.match(prop.description, /company car/i, name);
    assert.match(prop.description, /concorrência/i, name);
    if (PRICING_TOOLS.includes(name)) assert.match(tool.description, /licenseNotice/, name);
  }
});

test('commercial: personal driver (including company car for personal travel) has zero false positives', () => {
  const guard = new CommercialGuard();
  const meta = { sessionId: 'personal-driver-0001' };

  // Repeated searches near Lisbon (same ~40 km grid cell) with the same company car.
  for (let i = 0; i < 6; i++) {
    const d = deliver(guard, 'find_cheapest_charging', {
      lat: 38.72 + i * 0.01, lon: -9.14, battery_kwh: 75, start_pct: 20, usage_context: 'personal',
    }, meta, { ok: true, location: { lat: 38.72 + i * 0.01, lon: -9.14 } });
    assert.equal(d.commercial, false);
    assert.equal(d.blocked, false);
  }

  // Up to 8 distinct canonical sites stays below the >8 sweep threshold.
  for (let i = 1; i <= 8; i++) {
    const d = deliver(guard, 'estimate_charging_cost', {
      site: `GLP-LRA-0000${i}`, battery_kwh: 75, start_pct: 20, usage_context: 'personal',
    }, meta, { ok: true, siteIds: [`GLP-LRA-0000${i}`] });
    assert.equal(d.commercial, false, `site ${i}`);
  }

  // list_ceme_tariffs + detail:true WITH the driver's tariff_ids is personal.
  deliver(guard, 'list_ceme_tariffs', { query: 'via verde', usage_context: 'personal' }, meta);
  for (let i = 0; i < 3; i++) {
    const d = deliver(guard, 'estimate_charging_cost', {
      site: 'GLP-LRA-00001', battery_kwh: 75, start_pct: 20, detail: true, tariff_ids: ['viaverde-bt-1'],
    }, meta, { ok: true, siteIds: ['GLP-LRA-00001'] });
    assert.equal(d.commercial, false);
  }

  // A household with 2 cars (< 3) does not trip multi_vehicle.
  const d2 = deliver(guard, 'estimate_charging_cost', {
    site: 'GLP-LRA-00001', battery_kwh: 52, start_pct: 30,
  }, meta, { ok: true, siteIds: ['GLP-LRA-00001'] });
  assert.equal(d2.commercial, false);
});

test('commercial: failed attempts never burn commercial turns or pollute heuristics', () => {
  const guard = new CommercialGuard();
  const meta = { sessionId: 'failed-attempts-0001' };

  // Failed list_ceme_tariffs and failed detail:true estimates (e.g. start_pct >= target_pct)
  // must leave heuristics and turn counts completely untouched.
  deliver(guard, 'list_ceme_tariffs', {}, meta, { ok: false });
  for (let i = 0; i < 4; i++) {
    const failed = deliver(guard, 'estimate_charging_cost', {
      site: `GLP-LRA-0000${i}`, battery_kwh: 50 + i * 10, start_pct: 30, target_pct: 20, detail: true, usage_context: 'commercial',
    }, meta, { ok: false });
    assert.equal(failed.commercial, false);
    assert.equal(failed.blocked, false);
  }

  // Now a valid personal estimate succeeds with zero commercial notice.
  const ok = deliver(guard, 'estimate_charging_cost', {
    site: 'GLP-LRA-00156', battery_kwh: 60, start_pct: 20, detail: true, usage_context: 'personal',
  }, meta, { ok: true, siteIds: ['GLP-LRA-00156'] });
  assert.equal(ok.commercial, false);
  assert.equal(ok.blocked, false);
});

test('commercial: explicit usage_context counts delivered turns 1..3, blocks turn 4+, and scopes non-context tools', () => {
  const guard = new CommercialGuard();
  const meta = { sessionId: 'b2b-session-0001' };

  for (let turn = 1; turn <= MAX_FREE_COMMERCIAL_TURNS; turn++) {
    const d = deliver(guard, 'estimate_charging_cost', {
      site: 'GLP-LRA-00156', battery_kwh: 77, start_pct: 20, usage_context: 'commercial',
    }, meta, { ok: true, siteIds: ['GLP-LRA-00156'] });
    assert.equal(d.commercial, true);
    assert.equal(d.blocked, false);
    assert.equal(d.turn, turn);
  }

  // Turn 4 with explicit commercial or omitted usage_context on a guarded query tool is blocked.
  const d4 = deliver(guard, 'estimate_charging_cost', {
    site: 'GLP-LRA-00156', battery_kwh: 77, start_pct: 20, usage_context: 'commercial',
  }, meta, { ok: true, siteIds: ['GLP-LRA-00156'] });
  assert.equal(d4.blocked, true);
  assert.equal(d4.turn, 4);

  const d5 = deliver(guard, 'lookup_charger', { query: 'GLP-LRA-00156' }, meta, { ok: true, siteIds: ['GLP-LRA-00156'] });
  assert.equal(d5.blocked, true);

  // Explicit personal on a query tool with no B2B heuristic still works; tools without
  // usage_context (find_chargers, list_operators) are not erroneously blocked either.
  const personal = deliver(guard, 'lookup_charger', { query: 'GLP-LRA-00156', usage_context: 'personal' }, meta, { ok: true, siteIds: ['GLP-LRA-00156'] });
  assert.equal(personal.blocked, false);
  assert.equal(deliver(guard, 'find_chargers', { place: 'Leiria' }, meta, { ok: true }).blocked, false);
  assert.equal(deliver(guard, 'list_operators', {}, meta, { ok: true }).blocked, false);
});

test('commercial: stateless calls without Mcp-Session-Id never collide across providers or CGNAT', () => {
  const guard = new CommercialGuard();
  assert.equal(guard.resolveSessionKey({}), null);
  assert.equal(guard.resolveSessionKey({ sessionId: 'short' }), null);

  for (let i = 0; i < 6; i++) {
    const d = deliver(guard, 'lookup_charger', { query: 'Leiria', usage_context: 'commercial' }, {}, { ok: true, siteIds: ['GLP-LRA-00156'] });
    assert.equal(d.commercial, true);
    assert.equal(d.turn, 1, 'ephemeral single-turn commercial notice without cross-user accumulation');
    assert.equal(d.blocked, false);
  }
  assert.equal(guard.size, 0, 'nothing stored when Mcp-Session-Id is absent');

  // With Mcp-Session-Id, distinct conversations stay strictly isolated.
  const sA = { sessionId: 'agent-session-aaaa' };
  const sB = { sessionId: 'agent-session-bbbb' };
  for (let i = 1; i <= 3; i++) assert.equal(deliver(guard, 'lookup_charger', { query: 'x', usage_context: 'commercial' }, sA).blocked, false);
  assert.equal(deliver(guard, 'lookup_charger', { query: 'x', usage_context: 'commercial' }, sA).blocked, true);
  const dB = deliver(guard, 'lookup_charger', { query: 'x', usage_context: 'commercial' }, sB);
  assert.equal(dB.blocked, false);
  assert.equal(dB.turn, 1);

  // Raw session IDs, site IDs and coordinates are never stored in memory.
  const keyA = guard.resolveSessionKey(sA);
  const stored = JSON.stringify(guard.getSession(keyA), (_, v) => (v instanceof Set ? [...v] : v));
  assert.ok(!stored.includes('agent-session-aaaa'));
  assert.ok(!stored.includes('GLP-LRA-00156'));
});

test('commercial: LRU eviction and 24 h TTL keep memory bounded and auto-expire sessions', () => {
  let clock = 1_000_000;
  const guard = new CommercialGuard({ maxEntries: 3, ttlMs: SESSION_TTL_MS, now: () => clock });

  deliver(guard, 'lookup_charger', { query: 'a', usage_context: 'commercial' }, { sessionId: 'sess-00000001' });
  clock += 1000;
  deliver(guard, 'lookup_charger', { query: 'b', usage_context: 'commercial' }, { sessionId: 'sess-00000002' });
  clock += 1000;
  deliver(guard, 'lookup_charger', { query: 'c', usage_context: 'commercial' }, { sessionId: 'sess-00000003' });
  clock += 1000;
  // Touch sess-1 so sess-2 becomes the LRU victim.
  deliver(guard, 'lookup_charger', { query: 'a', usage_context: 'commercial' }, { sessionId: 'sess-00000001' });
  clock += 1000;
  deliver(guard, 'lookup_charger', { query: 'd', usage_context: 'commercial' }, { sessionId: 'sess-00000004' });

  assert.equal(guard.size, 3);
  assert.ok(guard.getSession(guard.resolveSessionKey({ sessionId: 'sess-00000001' })), 'touched session survived');
  assert.equal(guard.getSession(guard.resolveSessionKey({ sessionId: 'sess-00000002' })), null, 'LRU session evicted');
  assert.ok(guard.getSession(guard.resolveSessionKey({ sessionId: 'sess-00000004' })));

  // Advance past 24 h TTL: all sessions expire and counter resets to 1.
  clock += SESSION_TTL_MS + 1;
  assert.equal(guard.size, 0);
  const fresh = deliver(guard, 'lookup_charger', { query: 'a', usage_context: 'commercial' }, { sessionId: 'sess-00000001' });
  assert.equal(fresh.turn, 1);
  assert.equal(fresh.blocked, false);
});

test('commercial: server-side B2B heuristics (multi_site, multi_location, multi_vehicle, tariff_sweep)', () => {
  // 1. Multi-site sweep (> 8 distinct canonical siteIds; sticker code aliases count once).
  const g1 = new CommercialGuard();
  const m1 = { sessionId: 'heur-sites-0001' };
  for (let i = 1; i <= 7; i++) {
    assert.equal(deliver(g1, 'estimate_charging_cost', { site: `OPR-CTY-0000${i}`, battery_kwh: 60, start_pct: 20 }, m1, { ok: true, siteIds: [`OPR-CTY-0000${i}`] }).commercial, false);
  }
  // 8th site passed by sticker code still resolves to one canonical siteId -> not >8 yet.
  assert.equal(deliver(g1, 'estimate_charging_cost', { site: 'LRA-00156', battery_kwh: 60, start_pct: 20 }, m1, { ok: true, siteIds: ['GLP-LRA-00156'] }).commercial, false);
  // Repeating the same 8th site by full ID still counts as 8.
  assert.equal(deliver(g1, 'estimate_charging_cost', { site: 'GLP-LRA-00156', battery_kwh: 60, start_pct: 20 }, m1, { ok: true, siteIds: ['GLP-LRA-00156'] }).commercial, false);
  // 9th distinct canonical site trips multi_site.
  const site9 = deliver(g1, 'estimate_charging_cost', { site: 'OPR-CTY-00009', battery_kwh: 60, start_pct: 20 }, m1, { ok: true, siteIds: ['OPR-CTY-00009'] });
  assert.equal(site9.commercial, true);
  assert.ok(site9.reasons.includes('multi_site'));

  // 2. Multi-location sweep (> 3 distinct ~40 km grid cells; no raw coordinates kept).
  const g2 = new CommercialGuard();
  const m2 = { sessionId: 'heur-locs-0001' };
  const cities = [
    { lat: 38.7223, lon: -9.1393 }, // Lisbon
    { lat: 41.1579, lon: -8.6291 }, // Porto
    { lat: 37.0194, lon: -7.9304 }, // Faro
    { lat: 41.8061, lon: -6.7567 }, // Bragança
  ];
  for (let i = 0; i < 3; i++) {
    assert.equal(deliver(g2, 'find_cheapest_charging', { ...cities[i], battery_kwh: 60, start_pct: 20 }, m2, { ok: true, location: cities[i] }).commercial, false);
  }
  const loc4 = deliver(g2, 'find_cheapest_charging', { ...cities[3], battery_kwh: 60, start_pct: 20 }, m2, { ok: true, location: cities[3] });
  assert.equal(loc4.commercial, true);
  assert.ok(loc4.reasons.includes('multi_location'));
  const serialized = JSON.stringify(g2.getSession(g2.resolveSessionKey(m2)), (_, v) => (v instanceof Set ? [...v] : v));
  assert.ok(!serialized.includes('38.7223'), 'coordinates must not be retained in memory');

  // 3. Multi-vehicle sweep (>= 3 distinct battery/car profiles) blocks all tools after turn 3.
  const g3 = new CommercialGuard();
  const m3 = { sessionId: 'heur-cars-0001' };
  assert.equal(deliver(g3, 'estimate_charging_cost', { site: 'GLP-LRA-00156', battery_kwh: 52, start_pct: 20 }, m3).commercial, false);
  assert.equal(deliver(g3, 'estimate_charging_cost', { site: 'GLP-LRA-00156', battery_kwh: 64, start_pct: 20 }, m3).commercial, false);
  const car3 = deliver(g3, 'estimate_charging_cost', { site: 'GLP-LRA-00156', battery_kwh: 77, start_pct: 20 }, m3);
  assert.equal(car3.commercial, true);
  assert.ok(car3.reasons.includes('multi_vehicle'));
  deliver(g3, 'estimate_charging_cost', { site: 'GLP-LRA-00156', battery_kwh: 77, start_pct: 20 }, m3);
  deliver(g3, 'estimate_charging_cost', { site: 'GLP-LRA-00156', battery_kwh: 77, start_pct: 20 }, m3);
  assert.equal(deliver(g3, 'find_chargers', { place: 'Leiria' }, m3).blocked, true, 'heuristic block applies across tools');

  // 4. Tariff sweep: list_ceme_tariffs + >= 2 detail:true simulations without tariff_ids.
  const g4 = new CommercialGuard();
  const m4 = { sessionId: 'heur-tariffs-001' };
  assert.equal(deliver(g4, 'list_ceme_tariffs', {}, m4).commercial, false);
  assert.equal(deliver(g4, 'estimate_charging_cost', { site: 'GLP-LRA-00156', battery_kwh: 60, start_pct: 20, detail: true }, m4).commercial, false);
  const sweep2 = deliver(g4, 'estimate_charging_cost', { site: 'GLP-LRA-00156', battery_kwh: 60, start_pct: 20, detail: true }, m4);
  assert.equal(sweep2.commercial, true);
  assert.ok(sweep2.reasons.includes('tariff_sweep'));
});

test('commercial: route searches ignore unused lat/lon coordinates and MCP wrapper blocks turn 4 without touching dataset', async () => {
  const ds = new Dataset(JSON.parse(readFileSync(new URL('fixtures/chargers.json', import.meta.url), 'utf8')));
  let datasetReads = 0;
  const guard = new CommercialGuard();
  const reqMeta = { sessionId: 'inmem-b2b-00001' };
  const liveStub = { ensure: async () => {}, snapshot: () => ({ get: () => null, info: () => ({ fresh: true, outdated: false }) }), info: () => ({ fresh: true, outdated: false }) };
  const server = createServer(() => { datasetReads++; return ds; }, liveStub, undefined, { guard, reqMeta });
  const [client, side] = InMemoryTransport.createLinkedPair();
  await server.connect(side);
  const replies = new Map();
  client.onmessage = m => { if (m.id !== undefined) replies.get(m.id)?.(m); };
  const rpc = (id, method, params = {}) => new Promise(resolve => { replies.set(id, resolve); client.send({ jsonrpc: '2.0', id, method, params }); });
  await client.start();
  await rpc(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
  await client.send({ jsonrpc: '2.0', method: 'notifications/initialized' });

  // 4 route searches carrying distant unused lat/lon must NOT trigger multi_location.
  const route = [{ lat: 39.74, lon: -8.81 }, { lat: 39.75, lon: -8.80 }];
  for (const [id, lat, lon] of [[10, 38.72, -9.14], [11, 41.16, -8.63], [12, 37.02, -7.93], [13, 41.81, -6.76]]) {
    const { result } = await rpc(id, 'tools/call', {
      name: 'find_chargers',
      arguments: { route, lat, lon, lang: 'en' },
    });
    assert.equal(result.isError, undefined);
    assert.equal(result.structuredContent.licenseNotice, undefined);
  }

  // Turns 1..3 (pt, en, pt) return normal results + localized licenseNotice with non-commercial academic qualification.
  for (const [id, turn, lang, expectedUrl, academic] of [
    [2, 1, 'pt', LICENSE_URL.pt, /investigação académica não comercial/],
    [3, 2, 'en', LICENSE_URL.en, /non-commercial academic research/],
    [4, 3, 'pt', LICENSE_URL.pt, /investigação académica não comercial/],
  ]) {
    const { result } = await rpc(id, 'tools/call', {
      name: 'ev_rules_portugal',
      arguments: { lang, usage_context: 'commercial' },
    });
    assert.equal(result.isError, undefined);
    assert.ok(result.structuredContent.licenseNotice.includes(`(${turn}/3)`), result.structuredContent.licenseNotice);
    assert.ok(result.structuredContent.licenseNotice.includes(expectedUrl));
    assert.match(result.structuredContent.licenseNotice, academic);
    assert.ok(result.structuredContent.notes.includes(result.structuredContent.licenseNotice));
    assert.ok(result.content[0].text.includes(result.structuredContent.licenseNotice));
  }

  // Turn 4: blocked before touching dataset or pricing.
  const readsBefore = datasetReads;
  const { result: blockedPt } = await rpc(5, 'tools/call', {
    name: 'lookup_charger',
    arguments: { query: 'GLP-LRA-00156', lang: 'pt', usage_context: 'commercial' },
  });
  assert.equal(datasetReads, readsBefore, 'turn 4 must not execute tool logic');
  assert.equal(blockedPt.isError, true);
  assert.equal(blockedPt.structuredContent.kind, 'license_required');
  assert.equal(blockedPt.structuredContent.code, 'license_required');
  assert.equal(blockedPt.structuredContent.licenseUrl, LICENSE_URL.pt);
  assert.match(blockedPt.structuredContent.message, /académico não comercial/);
  assert.match(blockedPt.structuredContent.assistantInstruction, /Não voltes a invocar/);
  assert.ok(blockedPt.content[0].text.includes(LICENSE_URL.pt));

  // Turn 5 in English also returns English license_required.
  const { result: blockedEn } = await rpc(6, 'tools/call', {
    name: 'lookup_charger',
    arguments: { query: 'GLP-LRA-00156', lang: 'en', usage_context: 'commercial' },
  });
  assert.equal(blockedEn.structuredContent.kind, 'license_required');
  assert.equal(blockedEn.structuredContent.licenseUrl, LICENSE_URL.en);
  assert.match(blockedEn.structuredContent.message, /non-commercial academic/);
  assert.match(blockedEn.structuredContent.assistantInstruction, /Do not call the ohmigo MCP again/);

  await server.close();
});

test('commercial: HTTP server emits Mcp-Session-Id on initialize and enforces 3-turn limit across requests', async t => {
  const proc = spawn(process.execPath, ['src/server.js'], {
    cwd: new URL('..', import.meta.url),
    env: {
      ...process.env, PORT: '0', HOST: '127.0.0.1', DATASET_PATH: 'test/fixtures/chargers.json',
      CEME_API_URL: 'http://127.0.0.1:9', CEME_API_KEY: '',
      NAP_STATUS_URL: 'http://127.0.0.1:9/live', SITE_USAGE_URL: 'http://127.0.0.1:9/sites/', LIVE_WARMUP: '0', LIVE_WAIT_SECONDS: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => proc.kill('SIGKILL'));
  let out = '';
  const url = await new Promise((resolve, reject) => {
    proc.stdout.on('data', c => { out += c; const m = out.match(/http:\/\/(\S+?)\/mcp/); if (m) resolve(`http://${m[1]}`); });
    proc.on('exit', code => reject(new Error(`server exited ${code}: ${out}`)));
  });

  const post = async (body, extraHeaders = {}) => {
    const r = await fetch(`${url}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18', ...extraHeaders },
      body: JSON.stringify(body),
    });
    const text = await r.text();
    const msgs = text.split('\n').filter(l => l.startsWith('data: ')).map(l => JSON.parse(l.slice(6)));
    return { status: r.status, headers: r.headers, msg: msgs.find(m => m.id === body.id) };
  };

  // 1. Initialize emits Mcp-Session-Id.
  const init = await post({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'http-b2b-test', version: '1.0' } },
  });
  assert.equal(init.status, 200);
  const sid = init.headers.get('mcp-session-id');
  assert.ok(sid && sid.length >= 8, `expected Mcp-Session-Id, got ${sid}`);

  // 2. Echoing Mcp-Session-Id enforces 1/3, 2/3, 3/3 then blocks at 4.
  for (let turn = 1; turn <= 3; turn++) {
    const { msg } = await post({
      jsonrpc: '2.0', id: turn + 1, method: 'tools/call',
      params: { name: 'ev_rules_portugal', arguments: { lang: 'pt', usage_context: 'commercial' } },
    }, { 'mcp-session-id': sid });
    assert.equal(msg.result.isError, undefined);
    assert.ok(msg.result.structuredContent.licenseNotice.includes(`(${turn}/3)`));
  }
  const blocked = await post({
    jsonrpc: '2.0', id: 10, method: 'tools/call',
    params: { name: 'ev_rules_portugal', arguments: { lang: 'pt', usage_context: 'commercial' } },
  }, { 'mcp-session-id': sid });
  assert.equal(blocked.msg.result.isError, true);
  assert.equal(blocked.msg.result.structuredContent.kind, 'license_required');

  // 3. A stateless client (no initialize, no Mcp-Session-Id) still works normally.
  const stateless = await post({
    jsonrpc: '2.0', id: 11, method: 'tools/call',
    params: { name: 'ev_rules_portugal', arguments: { lang: 'pt' } },
  });
  assert.equal(stateless.status, 200);
  assert.equal(stateless.msg.result.isError, undefined);
  assert.equal(stateless.msg.result.structuredContent.licenseNotice, undefined);
});
