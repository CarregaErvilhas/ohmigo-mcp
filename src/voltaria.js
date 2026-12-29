// Voltaria knowledge base (pt-PT guides on energy and electric cars, and dated facts), read from the
// `voltaria/` git submodule. Content is static per deploy, so it is read once
// and cached; topics are checked against what is on disk, never joined into a
// path from user input.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { SkillsExtension } from '@modelcontextprotocol/server/ext/skills';
import { nodeSkillFiles } from '@modelcontextprotocol/server/ext/skills/node';
import { guideSearch } from './guide-search.js';
import { fold } from './text.js';

const ROOT = new URL('../voltaria/', import.meta.url);
const SAFE = /^[a-z0-9][a-z0-9-]*$/;

export const VOLTARIA_AVAILABLE = existsSync(new URL('skills/', ROOT));

// Where each guide is: topic -> { dir, area }. Voltaria keeps them in area
// folders (skills/<area>/<topic>/), or directly in skills/ before its v2. The
// topic is the identity and the area only where it lives, so nothing outside
// this function depends on the folders.
export function findGuides(root) {
  const found = new Map();
  const visit = (dir, area) => {
    for (const d of readdirSync(new URL(dir, root), { withFileTypes: true })) {
      if (!d.isDirectory() || !SAFE.test(d.name)) continue;
      const path = `${dir}${d.name}/`;
      if (existsSync(new URL(`${path}SKILL.md`, root))) {
        if (found.has(d.name)) throw new Error(`Voltaria has two guides named "${d.name}".`);
        found.set(d.name, { dir: path, area });
      } else if (!area) visit(path, d.name);
    }
  };
  visit('skills/', undefined);
  return found;
}

// Every guide is a topic of the knowledge tool: a new one in Voltaria is served
// with no change here.
const GUIDES = VOLTARIA_AVAILABLE ? findGuides(ROOT) : new Map();

// The guides that are also MCP skills: the electric mobility ones. A client that
// supports skills puts the description of each one in every conversation, used or
// not, so this list doesn't grow with Voltaria. The other guides are in the tool.
export const AS_SKILLS = [
  'carregar-em-casa', 'instalacao-eletrica', 'sub-cpe', 'carregamento-publico', 'autonomia',
  'baterias', 'garantias-de-origem', 'incentivos', 'empresas-e-frotas', 'afir', 'afir-nap',
  'tarifas-de-acesso', 'tecnologia-de-carregamento', 'regime-2010', 'catalogo-ev',
];

// The skills folder as the MCP extension sees it: one folder per topic, with no
// areas. Its URIs are what clients keep, so they must not change when a guide
// moves to another area.
function flatSkillFiles() {
  const files = nodeSkillFiles(fileURLToPath(ROOT));
  const real = path => {
    const [topic, ...rest] = path.split('/');
    const guide = AS_SKILLS.includes(topic) && GUIDES.get(topic);
    if (!guide) throw new TypeError(`Unknown guide "${topic}".`);
    return [guide.dir.slice(0, -1), ...rest].join('/');
  };
  return {
    list: async dir => dir ? files.list(real(dir)) : AS_SKILLS.filter(name => GUIDES.has(name)).map(name => ({ name, kind: 'directory' })),
    read: async path => files.read(real(path)),
  };
}

// Those guides as MCP skills (the Skills extension, SEP-2640):
// clients that support it list them with skills/list and read each SKILL.md
// as a resource, `skill://voltaria/<topic>/SKILL.md`. Clients that don't keep
// using the knowledge tool, which also carries the dated facts the skills lack.
// Built once per deploy (digests of every file), then attached to each
// per-request server.
export const SKILLS = VOLTARIA_AVAILABLE
  ? await SkillsExtension.load(flatSkillFiles(), { prefix: 'voltaria' })
  : null;

// The skill's own "when to use me" line, from its frontmatter: what the
// assistant needs to pick a topic. Values are JSON-quoted strings.
export function descriptionOf(md) {
  const m = /^---\n([\s\S]*?)\n---/.exec(md);
  const line = m && /^description:\s*(.+)$/m.exec(m[1]);
  if (!line) return '';
  const v = line[1].trim();
  try { return v.startsWith('"') ? JSON.parse(v) : v; } catch { return v; }
}

// Vehicle specifications, one file per model in knowledge/vehicles/<brand>/.
// Read on first use: most conversations never ask for them.
let cars = null;
const loadCars = () => cars ??= readCars(ROOT);
// Without reading them: the topic list, which is also what an error answers with, must
// not fail because one of these files is broken.
const CARS_DIR = new URL('knowledge/vehicles/', ROOT);
const HAS_CARS = existsSync(CARS_DIR) && readdirSync(CARS_DIR, { withFileTypes: true }).some(d => d.isDirectory());
export function readCars(root) {
  const dir = new URL('knowledge/vehicles/', root);
  if (!existsSync(dir)) return [];
  const out = [];
  for (const brand of readdirSync(dir, { withFileTypes: true })) {
    if (!brand.isDirectory() || !SAFE.test(brand.name)) continue;
    for (const f of readdirSync(new URL(`${brand.name}/`, dir)).sort())
      if (f.endsWith('.json')) out.push(JSON.parse(readFileSync(new URL(`${brand.name}/${f}`, dir), 'utf8')));
  }
  return out;
}

export const VEHICLES = 'vehicles';
// Its guide sends the assistant to tables in files next to it, which this tool doesn't return.
export const VEHICLES_GUIDE = 'catalogo-ev';
const VEHICLES_MAX = 12; // versions in one answer; a long list helps nobody pick

// Letters and numbers written together are one name, whatever separates them there:
// "id3" and "id.3" find the ID.3, and "ev6" doesn't find an S6 EV. A number is a whole
// number (the 3 of a Model 3 isn't in "350 km"), and one or two letters are a whole
// word (the Y of a Model Y isn't in "Hyundai").
const carWords = query => fold(query).split(/\s+/).flatMap(w => {
  const parts = w.match(/\p{L}+|\d+/gu);
  if (!parts) return [];
  const edge = part => /^\d/.test(part) ? '\\d' : parts.length > 1 || part.length < 3 ? '\\p{L}' : null;
  const [before, after] = [edge(parts[0]), edge(parts.at(-1))];
  return [{ w, re: new RegExp(`${before ? `(?<!${before})` : ''}${parts.join('[^\\p{L}\\d]*')}${after ? `(?!${after})` : ''}`, 'u') }];
});

// Every word must match the brand, model or version ("kia ev6 traseira"). A year
// matches the versions sold that year too ("leaf 2019"); "2008" is also a Peugeot.
// No end year means it was still sold when the source was read, so it reaches today
// and no further; the answer says so (note.vehiclesOpen).
const YEAR = /^20\d\d$/;
const nameOf = (car, v) => fold(`${car.brand} ${car.model} ${v.name}`);
const carMatches = (words, car, v, thisYear) => {
  const hay = nameOf(car, v);
  return words.every(({ w, re }) => re.test(hay) || (YEAR.test(w) && v.years.from <= w && (v.years.to ?? thisYear) >= w));
};

// The year asked for, when it is after the year a version without an end year was
// read: whether it was sold then is unknown, and the answer says it.
const yearNotRead = (words, found) => words.find(({ w, re }) => YEAR.test(w) && found.some(({ car, v }) =>
  v.years.to === null && !re.test(nameOf(car, v)) && Object.values(v.sources).every(s => s.checkedAt.slice(0, 4) < w)))?.w;

// Versions with a Portuguese source first, then the newest. Values stay grouped
// as in Voltaria, each group with the id of its source, because a version can
// mix the type approval with an open database.
export function getVehicles(query, all = loadCars(), now = new Date()) {
  const words = carWords(query);
  if (!words.length) return { models: modelsByBrand(all) };
  const found = all.flatMap(car => car.versions.filter(v => carMatches(words, car, v, now.getUTCFullYear())).map(v => ({ car, v })));
  const year = yearNotRead(words, found);
  const yearUnknown = year ? { yearUnknown: year } : {};
  if (found.length > VEHICLES_MAX && new Set(found.map(f => f.car)).size > 1)
    return { tooMany: found.length, ...yearUnknown, models: modelsByBrand([...new Set(found.map(f => f.car))]) };
  found.sort((a, b) => (b.v.market === 'PT') - (a.v.market === 'PT') || b.v.years.from - a.v.years.from);
  return {
    ...(found.length > VEHICLES_MAX ? { tooMany: found.length } : {}),
    ...yearUnknown,
    vehicles: found.slice(0, VEHICLES_MAX).map(({ car, v: { id, name, sources, ...rest } }) => ({
      brand: car.brand, model: car.model, category: car.category, version: name, ...rest,
      sources: Object.fromEntries(Object.entries(sources).map(([k, x]) => [k, { name: x.name, url: x.url, market: x.market, checkedAt: x.checkedAt }])),
    })),
  };
}

const modelsByBrand = all => {
  const out = {};
  for (const car of all) (out[car.brand] ??= []).push(car.model);
  return out;
};

let cache = null;
function load() {
  if (cache) return cache;
  const guides = new Map();
  for (const [topic, { dir }] of GUIDES) guides.set(topic, readFileSync(new URL(`${dir}SKILL.md`, ROOT), 'utf8'));
  const facts = new Map();
  const kdir = new URL('knowledge/', ROOT);
  if (existsSync(kdir)) {
    for (const f of readdirSync(kdir)) {
      const m = /^([a-z0-9-]+)\.json$/.exec(f);
      if (m) facts.set(m[1], JSON.parse(readFileSync(new URL(f, kdir), 'utf8')).entries ?? []);
    }
  }
  return (cache = { guides, facts });
}

export const topics = () => {
  const { guides, facts } = load();
  return {
    guides: [...guides].sort(([a], [b]) => a.localeCompare(b)).map(([topic, md]) => ({ topic, area: GUIDES.get(topic).area, description: descriptionOf(md) })),
    facts: [...facts.keys(), ...(HAS_CARS ? [VEHICLES] : [])].sort(),
  };
};

// Names only: with the descriptions the list would be longer than a guide.
export const topicNames = () => {
  const { guides, facts } = topics();
  return { guides: guides.map(g => g.topic), facts };
};

export const getGuide = topic => {
  const text = load().guides.get(topic);
  if (text === undefined) throw new Error(`Unknown guide "${topic}".`);
  return { topic, content: text };
};

export const hasGuide = topic => load().guides.has(topic);

// The guides that best match a question, for the assistant to pick one. `about` is only
// the first sentence of the description, enough to choose between a few.
const MATCHES = 4, ABOUT_MAX = 160;
const firstSentence = text => text.split(/(?<=[.:;]) /)[0].slice(0, ABOUT_MAX);
let search = null;
export function findTopics(query) {
  const { guides } = load();
  search ??= guideSearch([...guides].map(([topic, md]) => ({ topic, description: descriptionOf(md), md })));
  return search(query, MATCHES).map(topic => ({ topic, area: GUIDES.get(topic).area, about: firstSentence(descriptionOf(guides.get(topic))) }));
}

export const hasFacts = topic => load().facts.has(topic);

// Every word of the query must appear (any order). Entries not started yet are
// left out; ended ones stay, flagged, because the history is the point of some
// topics (past incentive editions).
export const getFacts = (topic, query, lang = 'pt', now = new Date()) => {
  const entries = load().facts.get(topic);
  if (!entries) throw new Error(`Unknown facts topic "${topic}".`);
  const words = fold(query).split(/\s+/).filter(Boolean);
  return entries
    .filter(e => !e.validFrom || new Date(e.validFrom) <= now)
    .map(e => ({ e, text: e.text?.[lang] ?? e.text?.pt ?? e.text?.en ?? '' }))
    .filter(({ text }) => { const hay = fold(text); return words.every(w => hay.includes(w)); })
    .map(({ e, text }) => ({
      id: e.id, text, source: e.source, checkedAt: e.checkedAt,
      validFrom: e.validFrom, validTo: e.validTo,
      ended: !!e.validTo && new Date(e.validTo) < now,
    }));
};
