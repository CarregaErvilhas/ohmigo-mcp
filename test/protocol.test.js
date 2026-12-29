// The two versions of MCP the server speaks at the same address: up to
// 2025-11-25 a client opens with `initialize`; since 2026-07-28 every request
// carries its version and who is calling. The other tests call it
// the old way, except a client that hangs up (rank-load.test.js): both.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { KNOWLEDGE_TOOL, OLD_KNOWLEDGE_TOOL } from '../src/mcp.js';

const VERSION = '2026-07-28';
const META = {
  'io.modelcontextprotocol/protocolVersion': VERSION,
  'io.modelcontextprotocol/clientInfo': { name: 'protocol-test', version: '0' },
  'io.modelcontextprotocol/clientCapabilities': {},
};
const CAR = { site: 'GLP-LRA-00156', battery_kwh: 58, start_pct: 20, lang: 'en' };

let base, proc, ceme, feed, log = '';

before(async () => {
  // Fake ceme-v2, and a live feed that never answers:
  // the first tool call waits for it, and says so.
  ceme = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const send = x => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(x)); };
    if (!raw) return send({ data: [] });
    const b = JSON.parse(raw);
    send({ at: b.at, kwh: b.kwh, region: b.region, omieSpot: null, data: [{ id: 'edp-mt-x', ceme: 'EDP', name: 'Stub', voltage: 'MT', popular: true, bundle: false, totalEur: b.kwh * 0.2, vat: 1.23, period: 'UNICO', kind: 'FIXED' }] });
  }).listen(0, '127.0.0.1');
  feed = createServer(() => {}).listen(0, '127.0.0.1');
  await Promise.all([once(ceme, 'listening'), once(feed, 'listening')]);
  proc = spawn(process.execPath, ['src/server.js'], {
    cwd: new URL('..', import.meta.url), stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env, PORT: '0', HOST: '127.0.0.1', DATASET_PATH: 'test/fixtures/chargers.json', CEME_API_URL: `http://127.0.0.1:${ceme.address().port}`, CEME_API_KEY: 'k',
      NAP_STATUS_URL: `http://127.0.0.1:${feed.address().port}/live`, SITE_USAGE_URL: 'http://127.0.0.1:9/sites/', LIVE_WARMUP: '0', LIVE_WAIT_SECONDS: '1', HEALTHZ_TOKEN: '',
    },
  });
  proc.stderr.on('data', c => { log += c; });
  base = await new Promise((resolve, reject) => {
    let out = '';
    proc.stdout.on('data', c => { out += c; const m = out.match(/http:\/\/(\S+?)\/mcp/); if (m) resolve(`http://${m[1]}`); });
    proc.on('exit', code => reject(new Error(`server exited ${code}: ${out}`)));
  });
});

after(() => { proc.kill('SIGKILL'); ceme.closeAllConnections(); ceme.close(); feed.closeAllConnections(); feed.close(); });

// Every message of the answer, whether it came as one JSON body or as a stream.
async function post(method, params = {}, { meta = META, headers = {}, signal } = {}) {
  const r = await fetch(`${base}/mcp`, {
    method: 'POST', signal,
    headers: {
      'content-type': 'application/json', accept: 'application/json, text/event-stream',
      ...(meta && { 'mcp-protocol-version': meta['io.modelcontextprotocol/protocolVersion'], 'mcp-method': method, ...(params.name && { 'mcp-name': params.name }) }), ...headers,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { ...params, ...(meta && { _meta: { ...params._meta, ...meta } }) } }),
  });
  const text = await r.text();
  const stream = r.headers.get('content-type')?.includes('text/event-stream');
  const msgs = stream ? text.split('\n').filter(l => l.startsWith('data: ')).map(l => JSON.parse(l.slice(6))) : [JSON.parse(text)];
  return { status: r.status, stream, msgs, reply: msgs.find(m => m.id === 1) };
}
const old = { meta: null, headers: { 'mcp-protocol-version': '2025-11-25' } };

// First: it needs a server with no copy of the live feed yet.
test('protocol: a 2026-07-28 client hears why the answer is taking a while', async () => {
  const { stream, msgs, reply } = await post('tools/call', { name: 'estimate_charging_cost', arguments: CAR, _meta: { progressToken: 'p' } });
  assert.equal(stream, true);
  assert.equal(msgs[0].method, 'notifications/progress');
  assert.equal(msgs[0].params.progressToken, 'p');
  assert.ok(!reply.result.isError);
});

test('protocol: server/discover says what the server is, with no initialize', async () => {
  const { status, reply } = await post('server/discover');
  assert.equal(status, 200);
  assert.ok(reply.result.supportedVersions.includes(VERSION));
  assert.match(reply.result.instructions, /EVs and energy in Portugal/);
  assert.ok(reply.result.capabilities.tools);
});

test('protocol: both versions get the same tools and the same prices', async () => {
  const [a, b] = await Promise.all([post('tools/list'), post('tools/list', {}, old)]);
  assert.ok(a.reply.result.tools.length > 5);
  assert.deepEqual(a.reply.result.tools, b.reply.result.tools);
  const call = { name: 'estimate_charging_cost', arguments: { ...CAR, at: new Date(Date.now() + 3_600_000).toISOString() } };
  const [c, d] = await Promise.all([post('tools/call', call), post('tools/call', call, old)]);
  assert.ok(c.reply.result.structuredContent.results[0].best.total > 0);
  assert.deepEqual(c.reply.result.structuredContent.results, d.reply.result.structuredContent.results);
});

// Plugins already installed, and Claude's directory, call the knowledge tool by its old name.
test('protocol: the old name of the knowledge tool works in both versions, unlisted', async () => {
  const { reply: { result: { tools } } } = await post('tools/list');
  assert.ok(tools.some(t => t.name === KNOWLEDGE_TOOL));
  assert.ok(!tools.some(t => t.name === OLD_KNOWLEDGE_TOOL));
  const args = { topic: 'autonomia', lang: 'pt' };
  const answers = [];
  for (const name of [KNOWLEDGE_TOOL, OLD_KNOWLEDGE_TOOL])
    for (const how of [undefined, old]) answers.push((await post('tools/call', { name, arguments: args }, how)).reply.result?.structuredContent);
  assert.ok(answers[0].content.length > 0);
  for (const a of answers) assert.deepEqual(a, answers[0]);
});

test('protocol: a header that names another tool is still refused, whichever name is old', async () => {
  for (const [name, header] of [[OLD_KNOWLEDGE_TOOL, 'find_chargers'], ['find_chargers', OLD_KNOWLEDGE_TOOL]]) {
    const { status, reply } = await post('tools/call', { name, arguments: {} }, { headers: { 'mcp-name': header } });
    assert.equal(status, 400);
    assert.ok(reply.error);
  }
});

test('protocol: a version we do not speak is refused with the ones we do', async () => {
  const { status, reply } = await post('tools/list', {}, { meta: { ...META, 'io.modelcontextprotocol/protocolVersion': '2099-01-01' } });
  assert.equal(status, 400);
  assert.ok(reply.error.data.supported.includes(VERSION));
});

// The tools only change with a deploy. A client that waited for a notice would
// hold a connection open for minutes, for nothing.
test('protocol: nobody is kept waiting for changes that cannot happen', async () => {
  const init = await post('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'x', version: '0' } }, old);
  const found = await post('server/discover');
  for (const c of [init.reply.result.capabilities, found.reply.result.capabilities]) {
    assert.equal(c.tools.listChanged, false);
    assert.equal(c.resources.listChanged, false);
  }
  const { reply } = await post('subscriptions/listen', { notifications: { toolsListChanged: true, resourcesListChanged: true } }, { signal: AbortSignal.timeout(3_000) });
  assert.ok(reply.result, 'the stream ends by itself');
});

test('protocol: a browser client may send the headers of 2026-07-28', async () => {
  const r = await fetch(`${base}/mcp`, { method: 'OPTIONS', headers: { origin: 'https://claude.ai', 'access-control-request-method': 'POST' } });
  const allowed = r.headers.get('access-control-allow-headers').split(', ');
  for (const h of ['mcp-protocol-version', 'mcp-method', 'mcp-name']) assert.ok(allowed.includes(h), h);
});

test('protocol: a refused request is one line in the log', async () => {
  await post('tools/list', {}, { meta: { ...META, 'io.modelcontextprotocol/protocolVersion': 'x\ny' }, headers: { 'mcp-protocol-version': 'z' } });
  const lines = log.split('\n').filter(l => l.startsWith('[ohmigo] mcp:'));
  assert.ok(lines.length >= 1);
  for (const l of lines) JSON.parse(l.slice('[ohmigo] mcp: '.length));
});
