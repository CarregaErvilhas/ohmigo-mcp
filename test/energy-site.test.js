// The landing page's second version, for energy at home (ENERGY_URL in
// src/site.js): the same template with the strings of site/renovaveis.json, on
// a host of its own, and nothing else on that host that the main site has.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { ENERGY_MARKDOWN, ENERGY_PAGES, ENERGY_SITEMAP, ENERGY_SITEMAP_URLS, PAGES, SITEMAP, SITEMAP_URLS } from '../src/site.js';

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const own = JSON.parse(read('site/renovaveis.json'));
const ORIGIN = 'https://ohmigo.renovaveis.net', MAIN = 'https://ohmigo.ocarroeletrico.com';
const LANGS = { pt: '/', en: '/en' };
const page = lang => ENERGY_PAGES[LANGS[lang]].toString();
// The strings the page's own script reads, as the browser gets them.
const strings = html => {
  const open = '<script type="application/json" id="strings">', i = html.indexOf(open) + open.length;
  return JSON.parse(html.slice(i, html.indexOf('</script>', i)));
};
const mainStrings = strings(PAGES.pt.toString());

test('energy: en and pt say the same things, and nothing that the main page already says', () => {
  assert.deepEqual(Object.keys(own.pt), Object.keys(own.en));
  for (const l of ['pt', 'en']) for (const [k, v] of Object.entries(own[l])) assert.notEqual(v, mainStrings[l][k], `${l} ${k} repeats the main page`);
});

test('energy: every string in the file is used', () => {
  const template = read('site/index.html'), topics = new Set([...page('pt').matchAll(/data-topic="([^"]+)"/g)].map(m => m[1]));
  for (const k of Object.keys(own.pt)) {
    const [, topic] = k.match(/^topic\.(\w+)\./) ?? [];
    assert.ok(topic ? topics.has(topic) : k.startsWith('meta.') || template.includes(`data-i="${k}"`), `unused ${k}`);
  }
});

for (const [lang, path] of Object.entries(LANGS)) {
  test(`energy ${path}: the head names this host, and the image is its own`, () => {
    const h = page(lang);
    assert.ok(h.includes(`<link rel="canonical" href="${ORIGIN}${path}">`), 'canonical');
    assert.ok(h.includes(`<link rel="alternate" hreflang="pt-PT" href="${ORIGIN}/">`), 'hreflang pt');
    assert.ok(h.includes(`<link rel="alternate" hreflang="en" href="${ORIGIN}/en">`), 'hreflang en');
    assert.ok(h.includes(`<title>${own[lang]['meta.title']}</title>`), 'title');
    assert.ok(h.includes(`<meta name="description" content="${own[lang]['meta.desc']}">`), 'description');
    const image = new URL(h.match(/<meta property="og:image" content="([^"]+)">/)[1]);
    assert.equal(image.origin + image.pathname, `${ORIGIN}/og.png`);
    const ld = [...h.matchAll(/<script type="application\/ld\+json">(.*)<\/script>/g)].map(m => JSON.parse(m[1]));
    assert.deepEqual(ld.map(o => o['@type']), ['WebApplication', 'WebSite', 'FAQPage']);
    assert.equal(ld[0].url, ORIGIN + path);
    assert.ok(ld[2].mainEntity.some(q => q.name === own[lang]['faq.q4']), 'its own FAQ');
  });

  test(`energy ${path}: the markup is whole and every topic has its strings`, () => {
    const h = page(lang), t = strings(h)[lang];
    assert.ok(!h.includes('<!-- only:') && !h.includes('<!-- /only'), 'no marker sent');
    assert.doesNotMatch(h, /data-i="[^"]+"><\/(p|h\d|span|a|div|li|button|summary|b)>/, 'no element left empty');
    const topics = [...h.matchAll(/data-topic="([^"]+)"/g)].map(m => m[1]);
    assert.equal(topics.length, 8);
    for (const topic of topics) for (const part of ['label', 'q', 'a', 'src']) assert.ok(t[`topic.${topic}.${part}`], `${topic}.${part}`);
    // The card shows the first topic before anyone clicks.
    assert.ok(h.includes(`data-i="topic.${topics[0]}.q">${t[`topic.${topics[0]}.q`]}</p>`));
    for (const [, id] of h.matchAll(/href="#([^"]+)"/g)) assert.ok(h.includes(`id="${id}"`), `#${id}`);
    assert.ok(h.includes(`<code id="url">${MAIN}/mcp</code>`), 'one MCP address');
  });

  // The page is for people who may not have a car: what pricing a charge
  // needs explained (cards, networks) stays on the main site.
  test(`energy ${path}: no charging vocabulary, and links to what only the main site has`, () => {
    const md = ENERGY_MARKDOWN[path].toString();
    for (const word of ['CEME', 'MOBI.E', 'NAP', 'Tesla', 'Cabo Solto']) assert.ok(!md.includes(word), word);
    const legal = lang === 'pt' ? ['/privacidade', '/suporte', '/termos', '/grupo', '/dados'] : ['/privacy', '/support', '/terms', '/group', '/dados'];
    for (const p of legal) assert.ok(md.includes(`](${MAIN}${p})`), p);
  });
}

test('energy: the main page keeps none of it, and each sitemap has its own host only', () => {
  for (const p of Object.values(PAGES)) assert.ok(!p.toString().includes('<!-- only:') && !p.toString().includes('data-topic="panels"'));
  const hosts = urls => [...new Set(urls.map(u => new URL(u).host))];
  const listed = xml => [...xml.matchAll(/(?:<loc>|href=")([^<"]+)/g)].map(m => m[1]);
  assert.deepEqual(hosts([...ENERGY_SITEMAP_URLS, ...listed(ENERGY_SITEMAP)]), [new URL(ORIGIN).host]);
  assert.deepEqual(hosts([...SITEMAP_URLS, ...listed(SITEMAP)]), [new URL(MAIN).host]);
  assert.equal(ENERGY_SITEMAP.match(/<loc>/g).length, 2);
});

test('energy: the link preview image stays small and keeps the size the head declares', () => {
  const png = readFileSync(new URL('../site/og-renovaveis.png', import.meta.url));
  assert.ok(png.length < 100 * 1024, `${png.length} bytes`);
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1200, 630]);
});

// The server picks the version by the Host header, which fetch() won't set.
let child, port;
before(async () => {
  child = spawn(process.execPath, ['src/server.js'], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, PORT: '0', HOST: '127.0.0.1', DATASET_PATH: 'test/fixtures/chargers.json', LIVE_WARMUP: '0', NAP_STATUS_URL: 'http://127.0.0.1:9/live', INDEXNOW: 'off' },
  });
  port = await new Promise((resolve, reject) => {
    child.stdout.on('data', d => { const m = String(d).match(/127\.0\.0\.1:(\d+)/); if (m) resolve(Number(m[1])); });
    child.once('exit', code => reject(new Error(`server exited: ${code}`)));
  });
});
after(() => child?.kill());
const ask = (path, { host = 'ohmigo.renovaveis.net', method = 'GET', headers = {} } = {}) => new Promise((resolve, reject) => {
  request({ port, path, method, headers: { ...headers, host } }, res => {
    const chunks = [];
    res.on('data', c => chunks.push(c)).on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
  }).on('error', reject).end(method === 'POST' ? '{}' : undefined);
});

test('energy host: serves its own page, image, sitemap and robots.txt', async () => {
  for (const [path, body] of Object.entries(ENERGY_PAGES)) {
    const r = await ask(path);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, body);
    // The page's scripts run by hash, so its own must be in the policy.
    assert.match(r.headers['content-security-policy'], /script-src 'self' 'sha256-/);
  }
  assert.deepEqual((await ask('/', { headers: { accept: 'text/markdown' } })).body, ENERGY_MARKDOWN['/']);
  assert.deepEqual((await ask('/og.png')).body, readFileSync(new URL('../site/og-renovaveis.png', import.meta.url)));
  assert.equal((await ask('/sitemap.xml')).body.toString(), ENERGY_SITEMAP);
  assert.ok((await ask('/robots.txt')).body.toString().endsWith(`Sitemap: ${ORIGIN}/sitemap.xml\n`));
  for (const path of ['/icon.svg', '/vizinho.js', '/group.json', '/grupo/ohmigo.svg', '/fonts/nunito-latin.woff2', '/healthz']) assert.equal((await ask(path)).status, 200, path);
});

test('energy host: what only the main site has goes there', async () => {
  for (const path of ['/termos', '/privacy', '/grupo', '/dados', '/dados.json', '/dados/postos.json?op=X', '/llms.txt']) {
    const r = await ask(path);
    assert.equal(r.status, 301, path);
    assert.equal(r.headers.location, MAIN + path);
  }
});

test('energy host: /mcp says where the server is, and sends a browser to the install steps', async () => {
  // A client may open with a GET for the event stream, or end with a DELETE.
  for (const [method, headers] of [['POST', { 'content-type': 'application/json' }], ['GET', { accept: 'text/event-stream' }], ['DELETE', {}]]) {
    const r = await ask('/mcp', { method, headers });
    assert.equal(r.status, 404, method);
    assert.equal(JSON.parse(r.body).error, `The ohmigo MCP server is at ${MAIN}/mcp`, method);
  }
  const b = await ask('/mcp', { headers: { accept: 'text/html' } });
  assert.equal(b.status, 302);
  assert.equal(b.headers.location, '/?from=mcp#instalar');
});

test('energy host: matched whole, whatever the case or the default port; any other host is the main site', async () => {
  for (const host of ['OHMIGO.renovaveis.net', 'ohmigo.renovaveis.net:443']) assert.deepEqual((await ask('/', { host })).body, ENERGY_PAGES['/'], host);
  for (const host of ['ohmigo.ocarroeletrico.com', 'renovaveis.net', 'ohmigo.renovaveis.net.example.com', 'localhost']) assert.deepEqual((await ask('/', { host })).body, PAGES.pt, host);
});
