// Commercial-use detection (src/commercial.js) and 3-turn licensing flow
// across unit, InMemoryTransport, and HTTP layers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import {
  CommercialGuard,
  extractClientIp,
  ipInCidr,
  isSharedPlatformIp,
  isSharedPlatformUserAgent,
  LICENSE_URL,
  MAX_FREE_COMMERCIAL_TURNS,
  SESSION_TTL_MS,
} from '../src/commercial.js';
import { Dataset } from '../src/data.js';
import { LiveStatus } from '../src/live.js';
import { createServer } from '../src/mcp.js';

const QUERY_TOOLS = ['find_cheapest_charging', 'estimate_charging_cost', 'lookup_charger', 'list_ceme_tariffs', 'ev_rules_portugal'];

function deliver(guard, tool, args, meta, outcome = { ok: true }) {
  const pre = guard.beforeToolCall(tool, args, meta);
  if (pre.blocked) return pre;
  return guard.afterToolCall(tool, args, meta, outcome, pre);
}

test('commercial: schema exposes usage_context and licenseNotice guidance on the 5 query tools', async () => {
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
    assert.match(tool.description, /licenseNotice/, name);
  }
});

test('commercial: personal driver (including company car for personal travel) has zero false positives', () => {
  const guard = new CommercialGuard();
  const meta = { sessionId: 'personal-driver-0001' };

  // Repeated searches near Lisbon (< 30 km apart) with the same company car.
  for (let i = 0; i < 6; i++) {
    const d = guard.beforeToolCall('find_cheapest_charging', {
      lat: 38.72 + i * 0.01, lon: -9.14, battery_kwh: 75, start_pct: 20, usage_context: 'personal',
    }, meta);
    assert.equal(d.commercial, false);
    assert.equal(d.blocked, false);
  }

  // Up to 8 distinct sites stays below the >8 sweep threshold.
  for (let i = 1; i <= 8; i++) {
    const d = guard.beforeToolCall('estimate_charging_cost', {
      site: `GLP-LRA-0000${i}`, battery_kwh: 75, start_pct: 20, usage_context: 'personal',
    }, meta);
    assert.equal(d.commercial, false, `site ${i}`);
  }

  // list_ceme_tariffs + detail:true WITH the driver's tariff_ids is personal.
  guard.beforeToolCall('list_ceme_tariffs', { query: 'via verde', usage_context: 'personal' }, meta);
  for (let i = 0; i < 3; i++) {
    const d = guard.beforeToolCall('estimate_charging_cost', {
      site: 'GLP-LRA-00001', battery_kwh: 75, start_pct: 20, detail: true, tariff_ids: ['viaverde-bt-1'],
    }, meta);
    assert.equal(d.commercial, false);
  }

  // A household with 2 cars (< 3) does not trip multi_vehicle.
  const d2 = guard.beforeToolCall('estimate_charging_cost', {
    site: 'GLP-LRA-00001', battery_kwh: 52, start_pct: 30,
  }, meta);
  assert.equal(d2.commercial, false);
});

test('commercial: explicit usage_context counts delivered turns 1..3, skips errors, and blocks on turn 4+', () => {
  const guard = new CommercialGuard();
  const meta = { sessionId: 'b2b-session-0001' };

  // Retryable errors must not consume commercial turns.
  for (let i = 0; i < 3; i++) {
    const failed = deliver(guard, 'estimate_charging_cost', {
      site: 'GLP-LRA-00156', battery_kwh: 77, start_pct: 20, usage_context: 'commercial',
    }, meta, { ok: false });
    assert.equal(failed.blocked, false);
  }

  for (let turn = 1; turn <= MAX_FREE_COMMERCIAL_TURNS; turn++) {
    const d = deliver(guard, 'estimate_charging_cost', {
      site: 'GLP-LRA-00156', battery_kwh: 77, start_pct: 20, usage_context: 'commercial',
    }, meta);
    assert.equal(d.commercial, true);
    assert.equal(d.blocked, false);
    assert.equal(d.turn, turn);
  }

  const d4 = deliver(guard, 'estimate_charging_cost', {
    site: 'GLP-LRA-00156', battery_kwh: 77, start_pct: 20, usage_context: 'commercial',
  }, meta);
  assert.equal(d4.commercial, true);
  assert.equal(d4.blocked, true);
  assert.equal(d4.turn, 4);

  // Omitting usage_context after exhausting the 3 commercial turns stays blocked.
  const d5 = deliver(guard, 'lookup_charger', { query: 'GLP-LRA-00156' }, meta);
  assert.equal(d5.blocked, true);
  assert.equal(d5.turn, 4);
});

test('commercial: shared OpenAI and Anthropic egress IPs never collide without Mcp-Session-Id', () => {
  assert.equal(isSharedPlatformIp('160.79.104.42'), true);
  assert.equal(isSharedPlatformIp('::ffff:160.79.104.42'), true);
  assert.equal(isSharedPlatformIp('2607:6bc0::1234'), true);
  assert.equal(isSharedPlatformIp('20.171.206.15'), true);
  assert.equal(isSharedPlatformIp('23.98.142.180'), true);
  assert.equal(isSharedPlatformIp('198.51.100.10'), false);
  assert.equal(ipInCidr('not-an-ip', '160.79.104.0/21'), false);
  assert.equal(isSharedPlatformUserAgent('ChatGPT-User/1.0'), true);
  assert.equal(isSharedPlatformUserAgent('Claude-User'), true);
  assert.equal(isSharedPlatformUserAgent('MyCustomClient/1.0'), false);

  const guard = new CommercialGuard();
  for (const ip of ['160.79.104.42', '20.171.206.15', '2607:6bc0::1']) {
    // Without Mcp-Session-Id, no fallback key is created and users never collide.
    assert.equal(guard.resolveSessionKey({ ip, userAgent: 'Mozilla/5.0' }), null, ip);
    for (let i = 0; i < 6; i++) {
      const d = guard.beforeToolCall('lookup_charger', { query: 'Leiria', usage_context: 'commercial' }, { ip, userAgent: 'Mozilla/5.0' });
      assert.equal(d.commercial, true);
      assert.equal(d.turn, 1, 'ephemeral single-turn commercial notice without cross-user accumulation');
      assert.equal(d.blocked, false);
    }
  }
  assert.equal(guard.size, 0, 'nothing stored for shared platform IPs without Mcp-Session-Id');

  // With Mcp-Session-Id, sessions from the same OpenAI IP are tracked and isolated.
  const sA = { sessionId: 'openai-session-aaaa', ip: '20.171.206.15', userAgent: 'ChatGPT-User' };
  const sB = { sessionId: 'openai-session-bbbb', ip: '20.171.206.15', userAgent: 'ChatGPT-User' };
  for (let i = 1; i <= 3; i++) assert.equal(deliver(guard, 'lookup_charger', { query: 'x', usage_context: 'commercial' }, sA).blocked, false);
  assert.equal(deliver(guard, 'lookup_charger', { query: 'x', usage_context: 'commercial' }, sA).blocked, true);
  const dB = deliver(guard, 'lookup_charger', { query: 'x', usage_context: 'commercial' }, sB);
  assert.equal(dB.blocked, false);
  assert.equal(dB.turn, 1);
});

test('commercial: stateless fallback hashes IP + User-Agent + clientInfo.name for non-shared IPs', () => {
  const guard = new CommercialGuard();
  const ip = '198.51.100.25';
  guard.noteClientInfo({ ip, userAgent: 'custom-mcp/1.0', clientName: 'acme-bot' });
  const k1 = guard.resolveSessionKey({ ip, userAgent: 'custom-mcp/1.0' });
  const k2 = guard.resolveSessionKey({ ip, userAgent: 'custom-mcp/1.0', clientName: 'acme-bot' });
  const k3 = guard.resolveSessionKey({ ip, userAgent: 'custom-mcp/1.0', clientName: 'other-bot' });
  assert.ok(k1?.startsWith('fp:'));
  assert.equal(k1, k2);
  assert.notEqual(k1, k3);
  assert.ok(!k1.includes(ip), 'raw IP is never stored in key');

  for (let i = 1; i <= 3; i++) {
    const d = deliver(guard, 'lookup_charger', { query: 'Leiria', usage_context: 'commercial' }, { ip, userAgent: 'custom-mcp/1.0' });
    assert.equal(d.turn, i);
    assert.equal(d.blocked, false);
  }
  assert.equal(deliver(guard, 'lookup_charger', { query: 'Leiria', usage_context: 'commercial' }, { ip, userAgent: 'custom-mcp/1.0' }).blocked, true);

  // If a second distinct clientName initializes on the same IP + UA, the hint
  // becomes ambiguous rather than silently reassigning calls to the newer name.
  guard.noteClientInfo({ ip, userAgent: 'custom-mcp/1.0', clientName: 'other-bot' });
  const kAmbiguous = guard.resolveSessionKey({ ip, userAgent: 'custom-mcp/1.0' });
  assert.notEqual(kAmbiguous, k3, 'ambiguous IP+UA must not silently adopt the second client name');
  assert.equal(kAmbiguous, guard.resolveSessionKey({ ip, userAgent: 'custom-mcp/1.0', clientName: '' }));

  // extractClientIp prefers cf-connecting-ip, then x-forwarded-for, then socket.
  assert.equal(extractClientIp({ headers: { 'cf-connecting-ip': '203.0.113.5', 'x-forwarded-for': '198.51.100.1' }, socket: { remoteAddress: '127.0.0.1' } }), '203.0.113.5');
  assert.equal(extractClientIp({ headers: { 'x-forwarded-for': '198.51.100.2, 10.0.0.1' }, socket: { remoteAddress: '127.0.0.1' } }), '198.51.100.2');
  assert.equal(extractClientIp({ headers: {}, socket: { remoteAddress: '::ffff:198.51.100.3' } }), '198.51.100.3');
});

test('commercial: LRU eviction and 24 h TTL keep memory bounded and auto-expire sessions', () => {
  let clock = 1_000_000;
  const guard = new CommercialGuard({ maxEntries: 3, ttlMs: SESSION_TTL_MS, now: () => clock });

  guard.beforeToolCall('lookup_charger', { query: 'a', usage_context: 'commercial' }, { sessionId: 'sess-00000001' });
  clock += 1000;
  guard.beforeToolCall('lookup_charger', { query: 'b', usage_context: 'commercial' }, { sessionId: 'sess-00000002' });
  clock += 1000;
  guard.beforeToolCall('lookup_charger', { query: 'c', usage_context: 'commercial' }, { sessionId: 'sess-00000003' });
  clock += 1000;
  // Touch sess-1 so sess-2 becomes the LRU victim.
  guard.beforeToolCall('lookup_charger', { query: 'a', usage_context: 'commercial' }, { sessionId: 'sess-00000001' });
  clock += 1000;
  guard.beforeToolCall('lookup_charger', { query: 'd', usage_context: 'commercial' }, { sessionId: 'sess-00000004' });

  assert.equal(guard.size, 3);
  assert.ok(guard.getSession('sid:sess-00000001'), 'touched session survived');
  assert.equal(guard.getSession('sid:sess-00000002'), null, 'LRU session evicted');
  assert.ok(guard.getSession('sid:sess-00000004'));

  // Advance past 24 h TTL: all sessions expire and counter resets to 1.
  clock += SESSION_TTL_MS + 1;
  assert.equal(guard.size, 0);
  const fresh = guard.beforeToolCall('lookup_charger', { query: 'a', usage_context: 'commercial' }, { sessionId: 'sess-00000001' });
  assert.equal(fresh.turn, 1);
  assert.equal(fresh.blocked, false);
});

test('commercial: server-side B2B heuristics (multi_site, multi_location, multi_vehicle, tariff_sweep)', () => {
  // 1. Multi-site sweep (> 8 distinct siteIds).
  const g1 = new CommercialGuard();
  const m1 = { sessionId: 'heur-sites-0001' };
  for (let i = 1; i <= 8; i++) {
    assert.equal(g1.beforeToolCall('estimate_charging_cost', { site: `OPR-CTY-0000${i}`, battery_kwh: 60, start_pct: 20 }, m1).commercial, false);
  }
  const site9 = g1.beforeToolCall('estimate_charging_cost', { site: 'OPR-CTY-00009', battery_kwh: 60, start_pct: 20 }, m1);
  assert.equal(site9.commercial, true);
  assert.ok(site9.reasons.includes('multi_site'));

  // 2. Multi-location sweep (> 3 distant geographic searches).
  const g2 = new CommercialGuard();
  const m2 = { sessionId: 'heur-locs-0001' };
  const cities = [
    { lat: 38.7223, lon: -9.1393 }, // Lisbon
    { lat: 41.1579, lon: -8.6291 }, // Porto
    { lat: 37.0194, lon: -7.9304 }, // Faro
    { lat: 41.8061, lon: -6.7567 }, // Bragança
  ];
  for (let i = 0; i < 3; i++) {
    assert.equal(g2.beforeToolCall('find_cheapest_charging', { ...cities[i], battery_kwh: 60, start_pct: 20 }, m2).commercial, false);
  }
  const loc4 = g2.beforeToolCall('find_cheapest_charging', { ...cities[3], battery_kwh: 60, start_pct: 20 }, m2);
  assert.equal(loc4.commercial, true);
  assert.ok(loc4.reasons.includes('multi_location'));

  // 3. Multi-vehicle sweep (>= 3 distinct battery/car profiles).
  const g3 = new CommercialGuard();
  const m3 = { sessionId: 'heur-cars-0001' };
  assert.equal(g3.beforeToolCall('estimate_charging_cost', { site: 'GLP-LRA-00156', battery_kwh: 52, start_pct: 20 }, m3).commercial, false);
  assert.equal(g3.beforeToolCall('estimate_charging_cost', { site: 'GLP-LRA-00156', battery_kwh: 64, start_pct: 20 }, m3).commercial, false);
  const car3 = g3.beforeToolCall('estimate_charging_cost', { site: 'GLP-LRA-00156', battery_kwh: 77, start_pct: 20 }, m3);
  assert.equal(car3.commercial, true);
  assert.ok(car3.reasons.includes('multi_vehicle'));

  // 4. Tariff sweep: list_ceme_tariffs + >= 2 detail:true simulations without tariff_ids.
  const g4 = new CommercialGuard();
  const m4 = { sessionId: 'heur-tariffs-001' };
  assert.equal(g4.beforeToolCall('list_ceme_tariffs', {}, m4).commercial, false);
  assert.equal(g4.beforeToolCall('estimate_charging_cost', { site: 'GLP-LRA-00156', battery_kwh: 60, start_pct: 20, detail: true }, m4).commercial, false);
  const sweep2 = g4.beforeToolCall('estimate_charging_cost', { site: 'GLP-LRA-00156', battery_kwh: 60, start_pct: 20, detail: true }, m4);
  assert.equal(sweep2.commercial, true);
  assert.ok(sweep2.reasons.includes('tariff_sweep'));
});

test('commercial: MCP tool wrapper attaches pt/en licenseNotice on turns 1..3 and blocks turn 4 without calling dataset', async () => {
  const ds = new Dataset(JSON.parse(readFileSync(new URL('fixtures/chargers.json', import.meta.url), 'utf8')));
  let datasetReads = 0;
  const guard = new CommercialGuard();
  const reqMeta = { sessionId: 'inmem-b2b-00001' };
  const server = createServer(() => { datasetReads++; return ds; }, new LiveStatus(), undefined, { guard, reqMeta });
  const [client, side] = InMemoryTransport.createLinkedPair();
  await server.connect(side);
  const replies = new Map();
  client.onmessage = m => { if (m.id !== undefined) replies.get(m.id)?.(m); };
  const rpc = (id, method, params = {}) => new Promise(resolve => { replies.set(id, resolve); client.send({ jsonrpc: '2.0', id, method, params }); });
  await client.start();
  await rpc(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
  await client.send({ jsonrpc: '2.0', method: 'notifications/initialized' });

  // Turns 1..3 (pt, en, pt) return normal results + licenseNotice.
  for (const [id, turn, lang, expectedUrl] of [
    [2, 1, 'pt', LICENSE_URL.pt],
    [3, 2, 'en', LICENSE_URL.en],
    [4, 3, 'pt', LICENSE_URL.pt],
  ]) {
    const { result } = await rpc(id, 'tools/call', {
      name: 'ev_rules_portugal',
      arguments: { lang, usage_context: 'commercial' },
    });
    assert.equal(result.isError, undefined);
    assert.ok(result.structuredContent.licenseNotice.includes(`(${turn}/3)`), result.structuredContent.licenseNotice);
    assert.ok(result.structuredContent.licenseNotice.includes(expectedUrl));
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
  assert.match(blockedPt.structuredContent.assistantInstruction, /Não voltes a invocar/);
  assert.ok(blockedPt.content[0].text.includes(LICENSE_URL.pt));

  // Turn 5 in English also returns English license_required.
  const { result: blockedEn } = await rpc(6, 'tools/call', {
    name: 'lookup_charger',
    arguments: { query: 'GLP-LRA-00156', lang: 'en', usage_context: 'commercial' },
  });
  assert.equal(blockedEn.structuredContent.kind, 'license_required');
  assert.equal(blockedEn.structuredContent.licenseUrl, LICENSE_URL.en);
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
  }, { 'cf-connecting-ip': '198.51.100.99' });
  assert.equal(stateless.status, 200);
  assert.equal(stateless.msg.result.isError, undefined);
  assert.equal(stateless.msg.result.structuredContent.licenseNotice, undefined);
});
