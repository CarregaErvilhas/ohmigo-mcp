// The Voltaria knowledge base is a git submodule (voltaria/). Without it
// checked out these tests skip; CI checks it out.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { AS_SKILLS, descriptionOf, findGuides, findTopics, getFacts, getGuide, getVehicles, readCars, topics, VOLTARIA_AVAILABLE } from '../src/voltaria.js';

const skip = !VOLTARIA_AVAILABLE && 'voltaria/ submodule not checked out';

test('voltaria: a topic is looked up, never joined into a path', { skip }, () => {
  for (const bad of ['../README', '../../package', 'a/b', 'carregamento/afir', 'carregamento', '', '.', 'INCENTIVOS'])
    assert.throws(() => getGuide(bad), /Unknown guide/);
  for (const bad of ['../package', '..', 'x/../incentives'])
    assert.throws(() => getFacts(bad, 'x'), /Unknown facts topic/);
});

// Voltaria v2 puts the guides in area folders. Both layouts must work, so that
// the submodule bump needs no change here.
test('voltaria: guides are found by name, in area folders or not', t => {
  const root = mkdtempSync(join(tmpdir(), 'voltaria-'));
  t.after(() => rmSync(root, { recursive: true }));
  const add = dir => { mkdirSync(join(root, 'skills', dir), { recursive: true }); writeFileSync(join(root, 'skills', dir, 'SKILL.md'), 'x'); };
  const find = () => Object.fromEntries(findGuides(pathToFileURL(root + '/')));
  add('flat');
  add('energia/nested');
  add('energia/too/deep');
  mkdirSync(join(root, 'skills', 'solar')); // an area with no guides yet
  writeFileSync(join(root, 'skills', 'solar', 'README.md'), 'x');
  assert.deepEqual(find(), {
    flat: { dir: 'skills/flat/', area: undefined },
    nested: { dir: 'skills/energia/nested/', area: 'energia' },
  });
  add('solar/nested');
  assert.throws(find, /two guides named "nested"/);
});

test('voltaria: serves every guide', { skip }, () => {
  const all = [...findGuides(new URL('../voltaria/', import.meta.url)).keys()].sort();
  assert.deepEqual(topics().guides.map(g => g.topic).sort(), all);
  assert.ok(getGuide('bateria-em-casa').content.length > 0);
});

// Voltaria's own eval questions say which guide answers each. The floors are a little
// under what the search gets today: a guide that nobody finds is as good as missing.
test('voltaria: the search finds the guide for a question', { skip }, () => {
  const { questions } = JSON.parse(readFileSync(new URL('../voltaria/evals/questions.json', import.meta.url), 'utf8'));
  const share = n => questions.filter(q => findTopics(q.question).slice(0, n).some(m => q.skills.includes(m.topic))).length / questions.length;
  assert.ok(share(1) >= 0.75, `first: ${share(1)}`);
  assert.ok(share(3) >= 0.92, `first three: ${share(3)}`);
});

test('voltaria: a search answers with few topics, each with its area and one sentence', { skip }, () => {
  const found = findTopics('BATERIA para guardar a energia dos paineis');
  assert.ok(found.length > 0 && found.length <= 4);
  for (const m of found) assert.ok(m.area && m.about.length > 20 && m.about.length <= 160, m.topic);
  for (const nothing of ['', 'a', 'de', '???', 'zzzz']) assert.deepEqual(findTopics(nothing), []);
});

test('voltaria: every listed guide loads', { skip }, () => {
  const { guides } = topics();
  assert.ok(guides.length > 0);
  for (const { topic } of guides) assert.ok(getGuide(topic).content.length > 0);
});

test('voltaria: facts match on every word, flag ended ones, hide future ones', { skip }, () => {
  const { facts } = topics();
  const t = facts[0];
  const all = getFacts(t, '');
  assert.ok(all.length > 0);
  assert.deepEqual(getFacts(t, 'zzzzqqqq'), []);
  const long = new Date('2100-01-01');
  assert.ok(getFacts(t, '', 'pt', long).every(f => f.ended === !!f.validTo));
  assert.ok(getFacts(t, '', 'pt', new Date('1990-01-01')).length < all.length || all.every(f => !f.validFrom));
});

const car = (brand, model, ...versions) => ({ brand, model, category: 'M1', versions });
const version = (name, market, from, to = null) => ({
  id: name, name, market, years: { from, to },
  sources: { s: { kind: 'fabricante', name: 'Ficha', url: 'https://example.org/', market, checkedAt: '2026-12-28' } },
  range: { source: 's', wltpKm: 400 },
});
const CARS = [
  car('Nissan', 'Leaf', version('40 kWh', 'NL', 2018, 2025), version('130 kW', 'NL', 2026)),
  car('Peugeot', 'e-2008', version('115 kW', 'NL', 2024), version('Elétrico 156', 'PT', 2026)),
  car('Citroën', 'ë-C3', version('83 kW', 'NL', 2024)),
];

test('vehicles: found by brand, model, version and the year it was sold', () => {
  const names = q => getVehicles(q, CARS).vehicles.map(v => v.version);
  assert.deepEqual(names('leaf 2019'), ['40 kWh']);
  assert.deepEqual(names('Nissan 130'), ['130 kW']);
  assert.deepEqual(names('citroen e-c3'), ['83 kW'], 'accents and case do not matter');
  assert.deepEqual(names('leaf diesel'), []);
});

test('vehicles: numbers and short words match whole, however they are written', () => {
  const cars = [car('Tesla', 'Model 3', version('208 kW, 448 km', 'NL', 2019)), car('Tesla', 'Model Y', version('220 kW, 435 km', 'NL', 2022)),
    car('Volkswagen', 'ID.3', version('150 kW, 426 km', 'NL', 2020)), car('Hyundai', 'Ioniq 5', version('125 kW, 384 km', 'NL', 2021))];
  const models = q => getVehicles(q, cars).vehicles.map(v => v.model);
  assert.deepEqual(models('model 3'), ['Model 3']);
  assert.deepEqual(models('model y'), ['Model Y']);
  for (const q of ['id3', 'ID.3', 'id 3', 'id3 150kw']) assert.deepEqual(models(q), ['ID.3'], q);
  assert.deepEqual(models('tesla 38'), [], '38 is not in "384 km" nor in "208"');
});

test('vehicles: a name of letters and numbers is one name, not two words', () => {
  const cars = [car('Kia', 'EV6', version('168 kW', 'NL', 2021)), car('MG', 'S6 EV', version('180 kW', 'NL', 2026)),
    car('Peugeot', 'e-208', version('100 kW', 'NL', 2019))];
  const models = q => getVehicles(q, cars).vehicles.map(v => v.model);
  assert.deepEqual(models('ev6'), ['EV6']);
  assert.deepEqual(models('s6'), ['S6 EV']);
  for (const q of ['e208', 'e-208', '208', '100kw']) assert.deepEqual(models(q), ['e-208'], q);
});

test('vehicles: a version without an end year reaches today, not any year', () => {
  const years = (q, now) => getVehicles(q, CARS, new Date(now)).vehicles.map(v => v.version);
  assert.deepEqual(years('leaf 2027', '2026-12-28'), []);
  assert.deepEqual(years('leaf 2027', '2027-03-01'), ['130 kW']);
  const unknown = (q, now) => getVehicles(q, CARS, new Date(now)).yearUnknown;
  assert.equal(unknown('leaf 2027', '2027-03-01'), '2027', 'read in 2026: nobody knows');
  assert.equal(unknown('leaf 2026', '2027-03-01'), undefined);
  assert.equal(unknown('e-2008', '2027-03-01'), undefined);
  assert.deepEqual(years('leaf 2025', '2027-03-01'), ['40 kWh'], 'an end year is an end');
  assert.deepEqual(years('e-2008', '2026-12-28'), ['Elétrico 156', '115 kW'], 'a model name is not a year');
});

test('vehicles: a Portuguese version comes first, and 2008 is a Peugeot before it is a year', () => {
  assert.deepEqual(getVehicles('peugeot 2008', CARS).vehicles.map(v => v.market), ['PT', 'NL']);
});

test('vehicles: every version says where its values come from and when they were read', () => {
  const [v] = getVehicles('leaf 2019', CARS).vehicles;
  assert.deepEqual(v.sources, { s: { name: 'Ficha', url: 'https://example.org/', market: 'NL', checkedAt: '2026-12-28' } });
  assert.equal(v.range.source, 's');
});

test('vehicles: a wide search answers with the models, not with a hundred versions', () => {
  const many = [...CARS, car('Kia', 'EV6', ...Array.from({ length: 20 }, (_, i) => version(`v${i}`, 'NL', 2022)))];
  assert.deepEqual(getVehicles('', CARS).models, { Nissan: ['Leaf'], Peugeot: ['e-2008'], 'Citroën': ['ë-C3'] });
  const wide = getVehicles('2024', many);
  assert.equal(wide.vehicles, undefined);
  assert.deepEqual(wide.models.Kia, ['EV6']);
  assert.equal(wide.yearUnknown, undefined);
  const later = getVehicles('2027', many, new Date('2027-03-01'));
  assert.deepEqual([later.vehicles, later.yearUnknown], [undefined, '2027'], 'a list of models says it too');
  const one = getVehicles('ev6', many);
  assert.deepEqual([one.vehicles.length, one.tooMany], [12, 20]);
});

test('vehicles: the files in Voltaria load, and are a topic', { skip }, () => {
  assert.ok(topics().facts.includes('vehicles'));
  const cars = readCars(new URL('../voltaria/', import.meta.url));
  assert.ok(cars.length > 0 && cars.every(c => c.brand && c.model && c.versions.length));
  assert.ok(getVehicles('renault 5').vehicles.length > 0);
});

// The topic list is all the assistant sees before choosing a guide.
test('voltaria: every guide has a description that says when to use it', { skip }, () => {
  for (const { topic, description } of topics().guides) {
    assert.ok(description.length >= 100, `${topic}: description too short or missing`);
    assert.match(description, /\bUsa\b/, `${topic}: says nothing about when to use it`);
  }
});

test('voltaria: descriptionOf reads quoted and plain frontmatter, and nothing else', () => {
  assert.equal(descriptionOf('---\nname: x\ndescription: "a \\"b\\" c"\n---\nbody'), 'a "b" c');
  assert.equal(descriptionOf('---\ndescription: plain\n---\n'), 'plain');
  assert.equal(descriptionOf('no frontmatter\ndescription: x'), '');
});

// The guides are written in the voltaria repo and name ohmigo's tools in
// asides like "(no ohmigo: `ev_rules_portugal` com `topic: \"incentives\"`)".
// A rename here doesn't reach them: they once named get_facts, which never
// existed, with a facts topic that didn't either. Tool names come from the
// registrations in src/mcp.js; topics from what is on disk.
test('voltaria: the tools and topics the guides name in "no ohmigo" asides exist', { skip }, async () => {
  // Here, not at the top: mcp.js needs the other submodules, and this file must load without them.
  const { KNOWLEDGE_TOOL, OLD_KNOWLEDGE_TOOL } = await import('../src/mcp.js');
  const src = readFileSync(new URL('../src/mcp.js', import.meta.url), 'utf8');
  // The old name too, while the guides move to the new one: server.js still takes it.
  const tools = new Set([KNOWLEDGE_TOOL, OLD_KNOWLEDGE_TOOL, ...[...src.matchAll(/(?:registerTool\(|registerAppTool\(server, )'([a-z_]+)'/g)].map(m => m[1])]);
  const { guides, facts } = topics();
  const known = new Set([...facts, ...guides.map(g => g.topic)]);
  for (const { topic } of guides) {
    for (const [aside] of getGuide(topic).content.matchAll(/no ohmigo:[^)]*\)/g)) {
      for (const [, name] of aside.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)) assert.ok(tools.has(name), `${topic}: "${name}" is not an ohmigo tool`);
      for (const [, t] of aside.matchAll(/topic: "([^"]+)"/g)) assert.ok(known.has(t), `${topic}: topic "${t}" doesn't exist`);
    }
  }
});

// The guides as MCP skills (SEP-2640): what a client that supports the
// extension sees, over an in-memory pair, no HTTP.
// A guide renamed or removed in Voltaria would otherwise vanish from the skills unnoticed.
test('voltaria: the electric mobility guides are served as skills, and each SKILL.md matches its digest', { skip }, async () => {
  const { createHash } = await import('node:crypto');
  const { InMemoryTransport } = await import('@modelcontextprotocol/server');
  const { Dataset } = await import('../src/data.js');
  const { LiveStatus } = await import('../src/live.js');
  const { createServer } = await import('../src/mcp.js');
  const ds = new Dataset(JSON.parse(readFileSync(new URL('fixtures/chargers.json', import.meta.url), 'utf8')));
  const server = createServer(() => ds, new LiveStatus());
  const [client, side] = InMemoryTransport.createLinkedPair();
  await server.connect(side);
  const replies = new Map();
  client.onmessage = m => { if (m.id !== undefined) replies.get(m.id)?.(m); };
  let id = 0;
  const rpc = (method, params = {}) => new Promise(resolve => { const n = ++id; replies.set(n, resolve); client.send({ jsonrpc: '2.0', id: n, method, params }); });
  await client.start();
  const init = await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'skills', version: '0' } });
  await client.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.ok(init.result.capabilities.extensions?.['io.modelcontextprotocol/skills'], 'skills extension not declared');

  const { result } = await rpc('skills/list');
  const names = [...AS_SKILLS].sort();
  assert.deepEqual(result.skills.map(s => s.frontmatter.name).sort(), names);
  for (const s of result.skills) {
    assert.equal(s.uri, `skill://voltaria/${s.frontmatter.name}/SKILL.md`);
    const read = await rpc('resources/read', { uri: s.uri });
    const text = read.result.contents[0].text;
    assert.equal(text, getGuide(s.frontmatter.name).content);
    const md = s.resources.find(r => r.uri === s.uri);
    assert.equal(md.digest, 'sha256:' + createHash('sha256').update(text).digest('hex'));
  }
  const bad = await rpc('skills/get', { uri: 'skill://voltaria/../package/SKILL.md' });
  assert.equal(bad.error?.code, -32602);
  await server.close();
});
