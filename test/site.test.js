// The landing page carries its own strings (site/index.html, the #strings
// block), and so do the privacy and support pages. Every sentence exists in both languages, and every data-i key the
// markup uses has a string.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { CTA, DADOS_HTML, FONT_FILES, GROUP, GROUP_IMAGES, GROUP_PAGES, GROUP_PATHS, GROUP_STRINGS, LEGAL, LEGAL_PAGES, OG_IMAGE_URL, PAGES, PREFS_SCRIPT, SITEMAP, THEME_SCRIPT, VIZINHO_FILES } from '../src/site.js';

// The main site's version of the template: without the lines that only the
// energy page keeps (test/energy-site.test.js checks that one).
const html = readFileSync(new URL('../site/index.html', import.meta.url), 'utf8')
  .split('<!-- only:energy -->').map((part, i) => (i ? part.slice(part.indexOf('<!-- /only -->')) : part)).join('');
const S = JSON.parse(html.match(/<script type="application\/json" id="strings">([\s\S]*?)<\/script>/)[1]);

test('site: en and pt have the same keys', () => {
  assert.deepEqual(Object.keys(S.pt).sort(), Object.keys(S.en).sort());
});

test('site: every screen reader label has a string in both languages', () => {
  const used = [...html.matchAll(/data-aria="([^"]+)"/g)].map(m => m[1]);
  assert.ok(used.length >= 1);
  for (const k of used) for (const l of ['pt', 'en']) assert.ok(S[l][k], `missing ${l} ${k}`);
});

test('site: the skip link comes first and lands on the <h1>', () => {
  assert.match(html, /<body>\s*<a class="skip" href="#conteudo" data-i="a11y\.skip"><\/a>/);
  assert.match(html, /<h1 id="conteudo" tabindex="-1"/);
});

test('site: the top links are a named <nav> without logo or controls, and mobile uses popover="auto"', () => {
  const header = html.match(/<header>[\s\S]*?<\/header>/)[0];
  const nav = header.match(/<nav [^>]*data-aria="a11y\.nav">[\s\S]*?<\/nav>/)?.[0] ?? '';
  assert.ok(nav, 'header has a named <nav>');
  assert.doesNotMatch(nav, /class="logo"|id="theme"|id="vision"|data-lang=/, 'logo and controls stay outside <nav>');
  assert.match(header, /class="logo"/);
  assert.match(header, /id="theme"/);
  assert.match(header, /id="vision"/);
  assert.match(header, /data-lang="en"/);
  const menuBtn = header.match(/<button[^>]*popovertarget="nav-menu"[^>]*>/)?.[0] ?? '';
  assert.ok(menuBtn, 'header has a mobile menu button');
  assert.doesNotMatch(menuBtn, /\bpopover=/, 'button itself is not a popover');
  assert.match(html, /<nav id="nav-menu"[^>]*\bpopover="auto"/, 'separate mobile popover panel');
});

test('site: every inline SVG is hidden from screen readers or has a name', () => {
  // Inside the #strings JSON the quotes are escaped (aria-hidden=\"true\").
  for (const [tag] of html.matchAll(/<svg\b[^>]*>/g)) assert.match(tag, /aria-hidden=\\?"true\\?"|aria-label=|data-aria=/, tag);
});

test('site: focus is visible', () => {
  assert.match(html, /:focus-visible \{ outline: 3px solid/);
  assert.doesNotMatch(html, /outline: (none|0)/);
});

test('site: the link preview image stays small and keeps the size the head declares', () => {
  const png = readFileSync(new URL('../site/og.png', import.meta.url));
  assert.ok(png.length < 100 * 1024, `${png.length} bytes`);
  // Width and height sit at fixed offsets in a PNG (its IHDR chunk).
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1200, 630]);
});

test('site: llms.txt follows SITE_URL, as the sitemap does', () => {
  const code = "const { LLMS_TXT } = await import('./src/site.js'); process.stdout.write(LLMS_TXT);";
  const txt = execFileSync(process.execPath, ['--input-type=module', '-e', code], {
    cwd: new URL('..', import.meta.url), env: { ...process.env, SITE_URL: 'https://staging.example/' }, encoding: 'utf8',
  });
  assert.match(txt, /https:\/\/staging\.example\/mcp\n/);
  assert.match(txt, /## Licensing\n/);
  assert.match(txt, /https:\/\/ocarroeletrico\.com\/en\/licensing\//);
  assert.doesNotMatch(txt, /ohmigo\.ocarroeletrico\.com/);
});

test('site: every hero topic button has its question, answer and source in both languages', () => {
  const topics = [...html.matchAll(/data-topic="([^"]+)"/g)].map(m => m[1]);
  assert.ok(topics.length >= 2);
  for (const t of topics) for (const part of ['label', 'q', 'a', 'src']) for (const l of ['pt', 'en']) {
    assert.ok(S[l][`topic.${t}.${part}`], `missing ${l} topic.${t}.${part}`);
  }
});

// The script in <head>, run against a fake browser: what it does to <html>
// before the first paint, for what is saved.
function headScript(saved, { throws = false, vision = null } = {}) {
  const code = html.match(/<head>[\s\S]*?<script>([\s\S]*?)<\/script>/)[1];
  const root = { dataset: {}, classes: new Set(), classList: { add: c => root.classes.add(c) } };
  const meta = { content: 'light dark' };
  runInNewContext(code, {
    document: { documentElement: root, querySelector: s => (s === 'meta[name="color-scheme"]' ? meta : null) },
    localStorage: { getItem: k => { if (throws) throw new Error('blocked'); return k === 'ohmigo.vision' ? vision : saved; } },
  });
  return { theme: root.dataset.theme ?? null, scheme: meta.content, js: root.classes.has('js'), vision: root.dataset.vision ?? null };
}

test('site: a theme picked before applies before the first paint, and nothing else does', () => {
  assert.deepEqual(headScript('dark'), { theme: 'dark', scheme: 'dark', js: true, vision: null });
  assert.deepEqual(headScript('light'), { theme: 'light', scheme: 'light', js: true, vision: null });
  // Nothing saved, or something we never wrote: the system decides (the CSS).
  assert.deepEqual(headScript(null), { theme: null, scheme: 'light dark', js: true, vision: null });
  assert.deepEqual(headScript('sepia'), { theme: null, scheme: 'light dark', js: true, vision: null });
  // Storage blocked (private mode, cookies off): the page still loads.
  assert.deepEqual(headScript('dark', { throws: true }), { theme: null, scheme: 'light dark', js: true, vision: null });
});

test('site: a saved vision mode applies before the first paint; anything else is ignored', () => {
  assert.equal(headScript(null, { vision: 'cb' }).vision, 'cb');
  assert.equal(headScript('dark', { vision: 'hc' }).vision, 'hc');
  assert.equal(headScript(null, { vision: 'rainbow' }).vision, null);
});

test('site: the vision palettes are the same block across all pages, with strings for every mode', () => {
  const block = h => h.match(/\/\* vision: start[\s\S]*?\/\* vision: end \*\//)?.[0];
  assert.ok(block(html), 'landing page has the vision block');
  assert.equal(block(html), block(readFileSync(new URL('../site/legal.html', import.meta.url), 'utf8')));
  assert.equal(block(html), block(readFileSync(new URL('../site/grupo.html', import.meta.url), 'utf8')));
  assert.equal(block(html), block(readFileSync(new URL('../site/dados.html', import.meta.url), 'utf8')));
  for (const l of ['pt', 'en']) for (const m of ['off', 'cb', 'hc']) {
    assert.ok(S[l][`vision.${m}`] && S[l][`vision.toast.${m}`], `missing ${l} vision.${m}`);
  }
});

test('site: every data-i and data-i-attr-* key has a string', () => {
  const used = new Set([
    ...[...html.matchAll(/data-i="([^"]+)"/g)].map(m => m[1]),
    ...[...html.matchAll(/data-i-attr-[a-z-]+="([^"]+)"/g)].map(m => m[1]),
  ]);
  for (const k of used) assert.ok(k in S.pt, `missing ${k}`);
});

// Privacy and support share one source (site/legal.html, its #strings block);
// src/site.js says which strings make up each page and renders every URL.
const legal = readFileSync(new URL('../site/legal.html', import.meta.url), 'utf8');
const L = JSON.parse(legal.match(/<script type="application\/json" id="strings">([\s\S]*?)<\/script>/)[1]);
const pageKeys = Object.values(LEGAL).flatMap(p => p.sections.flat(2)).filter(k => k !== 'CTA');
const legalKeys = new Set([
  ...pageKeys,
  ...CTA.map(c => c.key),
  ...[...legal.matchAll(/data-(?:i|aria)="([^"]+)"/g)].map(m => m[1]),
  ...[...legal.matchAll(/data-i-attr-[a-z-]+="([^"]+)"/g)].map(m => m[1]),
  ...Object.keys(LEGAL).flatMap(page => ['title', 'desc', 'h1', 'lede'].map(f => `${page}.${f}`)),
]);

test('legal: en and pt have the same keys', () => {
  assert.deepEqual(Object.keys(L.pt).sort(), Object.keys(L.en).sort());
});

test('legal: every key the markup and the page lists use has a string', () => {
  for (const k of legalKeys) assert.ok(k in L.pt, `missing ${k}`);
});

test('legal: every string is used', () => {
  for (const k of Object.keys(L.pt)) assert.ok(legalKeys.has(k), `unused ${k}`);
});

const ORIGIN = 'https://ohmigo.ocarroeletrico.com';
const URLS = [
  { path: '/privacidade', twin: '/privacy', page: 'privacy', lang: 'pt', html: 'pt-PT', locale: 'pt_PT' },
  { path: '/privacy', twin: '/privacidade', page: 'privacy', lang: 'en', html: 'en', locale: 'en_GB' },
  { path: '/suporte', twin: '/support', page: 'support', lang: 'pt', html: 'pt-PT', locale: 'pt_PT' },
  { path: '/support', twin: '/suporte', page: 'support', lang: 'en', html: 'en', locale: 'en_GB' },
  { path: '/termos', twin: '/terms', page: 'terms', lang: 'pt', html: 'pt-PT', locale: 'pt_PT' },
  { path: '/terms', twin: '/termos', page: 'terms', lang: 'en', html: 'en', locale: 'en_GB' },
];
// Helpers to inspect scripts and visible text without HTML-filtering regexes.
function extractScripts(doc, { includeJsonLd = true } = {}) {
  const lower = doc.toLowerCase();
  const out = [];
  let pos = 0;
  while (true) {
    const start = lower.indexOf('<script', pos);
    if (start === -1) break;
    const endTag = lower.indexOf('</script>', start);
    if (endTag === -1) break;
    const end = endTag + '</script>'.length;
    const block = doc.slice(start, end);
    if (includeJsonLd || !lower.startsWith('<script type="application/ld+json"', start)) out.push(block);
    pos = end;
  }
  return out;
}

function visibleText(doc) {
  const omit = (s, tag) => {
    const open = `<${tag}`, close = `</${tag}>`;
    let out = '', lower = s.toLowerCase(), pos = 0;
    while (pos < s.length) {
      const start = lower.indexOf(open, pos);
      if (start === -1) { out += s.slice(pos); break; }
      out += s.slice(pos, start);
      const end = lower.indexOf(close, start);
      if (end === -1) break;
      pos = end + close.length;
    }
    return out;
  };
  const body = omit(omit(doc, 'script'), 'style');
  let out = '', inTag = false;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === '<') { inTag = true; out += ' '; }
    else if (ch === '>') inTag = false;
    else if (!inTag) out += ch;
  }
  return out.replace(/\s+/g, ' ');
}

// The text a reader or a crawler gets: the rendered markup, without tags.
const visible = visibleText;
const plain = s => visible(s).trim();

for (const { path, twin, page, lang, html, locale } of URLS) {
  test(`legal ${path}: head says what the URL is`, () => {
    const h = LEGAL_PAGES[path].toString();
    const t = L[lang];
    assert.ok(h.includes(`<html lang="${html}">`), 'lang');
    assert.ok(h.includes(`<title>${t[`${page}.title`]}</title>`), 'title');
    assert.ok(h.includes(`<meta name="description" content="${t[`${page}.desc`]}">`), 'description');
    assert.ok(h.includes(`<link rel="canonical" href="${ORIGIN}${path}">`), 'canonical');
    const ptPath = lang === 'pt' ? path : twin, enPath = lang === 'en' ? path : twin;
    assert.ok(h.includes(`<link rel="alternate" hreflang="pt-PT" href="${ORIGIN}${ptPath}">`), 'hreflang pt');
    assert.ok(h.includes(`<link rel="alternate" hreflang="en" href="${ORIGIN}${enPath}">`), 'hreflang en');
    assert.ok(h.includes(`<link rel="alternate" hreflang="x-default" href="${ORIGIN}${ptPath}">`), 'x-default on the pt URL');
    assert.equal([...h.matchAll(/rel="alternate"/g)].length, 3);
    assert.ok(h.includes(`<meta property="og:url" content="${ORIGIN}${path}">`), 'og:url');
    assert.ok(h.includes(`<meta property="og:title" content="${t[`${page}.title`]}">`), 'og:title');
    assert.ok(h.includes(`<meta property="og:description" content="${t[`${page}.desc`]}">`), 'og:description');
    assert.ok(h.includes(`<meta property="og:locale" content="${locale}">`), 'og:locale');
    // The image URL changes with the file, so a cache that kept a failed fetch fetches it again.
    assert.match(OG_IMAGE_URL, /^https:\/\/ohmigo\.ocarroeletrico\.com\/og\.png\?v=[0-9a-f]{10}$/);
    assert.ok(h.includes(`<meta property="og:image" content="${OG_IMAGE_URL}">`), 'og:image');
    assert.ok(h.includes('<meta name="twitter:card" content="summary_large_image">'), 'twitter:card');
    assert.ok(h.includes(`<meta name="twitter:title" content="${t[`${page}.title`]}">`), 'twitter:title');
    assert.ok(h.includes(`<meta name="twitter:description" content="${t[`${page}.desc`]}">`), 'twitter:description');
    assert.ok(h.includes(`<meta name="twitter:image" content="${OG_IMAGE_URL}">`), 'twitter:image');
  });

  test(`legal ${path}: the content is in the HTML, in one language`, () => {
    const h = LEGAL_PAGES[path].toString();
    const text = visible(h);
    const t = L[lang], other = L[lang === 'pt' ? 'en' : 'pt'];
    assert.ok(h.includes(`>${t[`${page}.h1`]}</h1>`), 'h1');
    assert.ok(text.includes(t[`${page}.lede`]), 'lede');
    for (const k of LEGAL[page].sections.flat(2)) {
      if (k === 'CTA') continue;
      assert.ok(text.includes(plain(t[k])), `${k} in place`);
      if (t[k] !== other[k]) assert.ok(!text.includes(plain(other[k])), `${k} of the other language`);
    }
    // Only the first-paint theme script and the shared preference toggle script.
    assert.deepEqual(extractScripts(h), [THEME_SCRIPT, PREFS_SCRIPT], 'only the theme and prefs scripts');
    assert.ok(h.indexOf(THEME_SCRIPT) < h.indexOf('<style>'), 'the theme script runs before the page is styled');
    assert.doesNotMatch(h, /data-i="[^"]+"><\//, 'no element left empty');
    assert.doesNotMatch(h, /<!-- /, 'no source comment sent');
  });

  test(`legal ${path}: links stay in the language, the buttons go to the other URL`, () => {
    const h = LEGAL_PAGES[path].toString();
    assert.match(h, new RegExp(`<a href="${path}" data-lang="${lang}"[^>]* aria-current="page"`));
    assert.match(h, new RegExp(`<a href="${twin}" data-lang="${lang === 'pt' ? 'en' : 'pt'}"`));
    const footer = h.match(/<footer>[\s\S]*<\/footer>/)[0];
    assert.match(footer, /<nav\b[^>]*aria-label="[^"]+">/, 'footer links sit in a named <nav>');
    const [home, privacy, support] = lang === 'pt' ? ['/', '/privacidade', '/suporte'] : ['/en', '/privacy', '/support'];
    for (const href of [home, privacy, support]) assert.ok(footer.includes(`href="${href}"`), href);
  });
}

test('landing: language comes from the URL, never a localStorage redirect', () => {
  assert.doesNotMatch(html, /ohmigo\.lang/, 'no language stored or read from localStorage');
  assert.doesNotMatch(html, /location\.replace/, 'no automatic redirect from /');
});

test('prefs: theme toggle reverts to system preference and syncs across tabs via storage', () => {
  const code = PREFS_SCRIPT.slice('<script>'.length, -'</script>'.length);
  const root = { dataset: {} };
  const meta = { content: 'light dark' };
  const stored = new Map();
  const listeners = {};
  const btn = () => {
    const attrs = {};
    const on = {};
    return {
      dataset: {
        toDark: 'Mudar para escuro', toLight: 'Mudar para claro',
        toSysDark: 'Escuro (sistema)', toSysLight: 'Claro (sistema)',
        visionOff: 'Cores: normal', visionCb: 'Cores: daltonismo', visionHc: 'Cores: alto contraste',
        toastOff: 'Normal', toastCb: 'Daltonismo', toastHc: 'Alto contraste',
      },
      title: '',
      setAttribute: (k, v) => { attrs[k] = v; },
      getAttribute: k => attrs[k] ?? null,
      addEventListener: (t, fn) => { on[t] = fn; },
      click: () => on.click(),
    };
  };
  const themeBtn = btn();
  const visionBtn = btn();
  const toast = { textContent: '', classList: { add() {}, remove() {} } };
  const mql = { matches: false, addEventListener: (t, fn) => { listeners.mql = fn; } };
  runInNewContext(code, {
    document: {
      documentElement: root,
      querySelector: s => (s === 'meta[name="color-scheme"]' ? meta : null),
      getElementById: id => ({ theme: themeBtn, vision: visionBtn, toast }[id] ?? null),
    },
    matchMedia: () => mql,
    localStorage: {
      getItem: k => stored.get(k) ?? null,
      setItem: (k, v) => stored.set(k, v),
      removeItem: k => stored.delete(k),
    },
    addEventListener: (t, fn) => { listeners[t] = fn; },
    setTimeout: () => 1,
    clearTimeout: () => {},
  });
  // System is light; first click picks dark and persists it.
  assert.equal(themeBtn.getAttribute('aria-label'), 'Mudar para escuro');
  themeBtn.click();
  assert.equal(root.dataset.theme, 'dark');
  assert.equal(meta.content, 'dark');
  assert.equal(stored.get('ohmigo.theme'), 'dark');
  assert.equal(themeBtn.getAttribute('aria-label'), 'Claro (sistema)');
  // Clicking again reverts to system (light) and deletes ohmigo.theme.
  themeBtn.click();
  assert.equal(root.dataset.theme, undefined);
  assert.equal(meta.content, 'light dark');
  assert.equal(stored.has('ohmigo.theme'), false);
  // Another tab updates theme and vision via the storage event.
  listeners.storage({ key: 'ohmigo.theme', newValue: 'dark' });
  assert.equal(root.dataset.theme, 'dark');
  assert.equal(meta.content, 'dark');
  listeners.storage({ key: 'ohmigo.vision', newValue: 'hc' });
  assert.equal(root.dataset.vision, 'hc');
  assert.equal(visionBtn.getAttribute('aria-pressed'), 'true');
});

test('landing: the footer links to the pages in its own language', () => {
  assert.ok(PAGES.pt.toString().includes('href="/privacidade"'));
  const en = PAGES.en.toString();
  assert.ok(en.includes('href="/privacy"') && en.includes('href="/support"'));
  assert.ok(!en.includes('href="/privacidade"') && !en.includes('href="/suporte"'));
});

test('sitemap: every legal URL lists both languages', () => {
  for (const { path, twin, lang } of URLS) {
    const ptPath = lang === 'pt' ? path : twin, enPath = lang === 'en' ? path : twin;
    const entry = SITEMAP.match(new RegExp(`<url><loc>${ORIGIN}${path}</loc>.*</url>`))?.[0] ?? '';
    assert.ok(entry.includes(`hreflang="pt-PT" href="${ORIGIN}${ptPath}"`), `${path} pt`);
    assert.ok(entry.includes(`hreflang="en" href="${ORIGIN}${enPath}"`), `${path} en`);
    assert.ok(entry.includes(`hreflang="x-default" href="${ORIGIN}${ptPath}"`), `${path} x-default`);
  }
});

// The group page (site/grupo.html): the community's sites, from brand/.
const grupo = readFileSync(new URL('../site/grupo.html', import.meta.url), 'utf8');
const G = JSON.parse(grupo.match(/<script type="application\/json" id="strings">([\s\S]*?)<\/script>/)[1]);

test('group: en and pt have the same keys, and every key used has a string', () => {
  assert.deepEqual(Object.keys(G.pt).sort(), Object.keys(G.en).sort());
  const used = [
    ...[...grupo.matchAll(/data-(?:i|aria)="([^"]+)"/g)].map(m => m[1]),
    ...[...grupo.matchAll(/data-i-attr-[a-z-]+="([^"]+)"/g)].map(m => m[1]),
  ];
  for (const g of GROUP) for (const f of ['name', 'host', 'desc', 'mascot']) used.push(`group.${g.id}.${f}`);
  for (const lang of ['pt', 'en']) for (const k of used) assert.ok(GROUP_STRINGS[lang][k], `missing ${lang} ${k}`);
});

// A site added in the Brand repo needs its colour here, or its circle is blank.
test('group: this site is in the list, and every site has its colour', () => {
  assert.equal(GROUP.filter(g => g.here).length, 1);
  for (const { id } of GROUP) assert.match(grupo, new RegExp(`\\.m-${id} \\{ --c:`), id);
});

test('brand: the mascots and fonts served are the submodule\'s, with no copy in site/ and no PWA install script', () => {
  const brand = path => readFileSync(new URL(`../brand/${path}`, import.meta.url));
  for (const [path, { body }] of Object.entries(GROUP_IMAGES)) assert.deepEqual(body, brand(path.slice(1)), path);
  for (const [path, { body }] of Object.entries(FONT_FILES)) assert.deepEqual(body, brand(path.slice(1)), path);
  for (const [path, { body }] of Object.entries(VIZINHO_FILES)) assert.deepEqual(body, brand(path.slice(1)), path);
  for (const page of Object.values(PAGES)) assert.doesNotMatch(page.toString(), /install-bar|install-dialog|site\.webmanifest|data-install-|license-bar/);
  for (const copy of ['grupo', 'fonts', 'install.js', 'vizinho.js', 'vizinho.css', 'group.json', 'license-bar.js', 'license-bar.css']) assert.ok(!existsSync(new URL(`../site/${copy}`, import.meta.url)), copy);
});

for (const [lang, path] of Object.entries(GROUP_PATHS)) {
  test(`group ${path}: every site in order, with its mascot and its buttons, in one language`, () => {
    const h = GROUP_PAGES[path].toString(), t = GROUP_STRINGS[lang], other = GROUP_STRINGS[lang === 'pt' ? 'en' : 'pt'];
    assert.ok(h.includes(`<link rel="canonical" href="${ORIGIN}${path}">`), 'canonical');
    const items = [...h.matchAll(/<li class="mate m-(\w+)">([\s\S]*?)<\/li>/g)];
    assert.deepEqual(items.map(m => m[1]), GROUP.map(g => g.id), 'order');
    for (const [[, id, li], g] of items.map((m, i) => [m, GROUP[i]])) {
      assert.ok(GROUP_IMAGES[`/grupo/${id}.svg`], `${id} mascot file`);
      assert.match(li, new RegExp(`<img src="/grupo/${id}\\.svg" alt="[^"]+" width="[\\d.]+" height="[\\d.]+"`));
      assert.ok(li.includes(`href="${g.repo}"`), `${id} GitHub`);
      assert.equal(li.includes(t['group.here']), !!g.here, `${id} you are here`);
      assert.equal(li.includes(t['group.private']), !!g.private, `${id} private`);
      if (g.site) assert.ok(li.includes(`href="${g.site}"`), `${id} site`);
    }
    // ohmigo is here; AmpereArchive has no page: two items without the open button.
    assert.equal([...h.matchAll(new RegExp(`>${t['group.open']} →<`, 'g'))].length, GROUP.filter(g => g.site).length);
    assert.ok(!h.includes(other['group.lead']), 'no text of the other language');
    // Only the first-paint theme script and the shared preference toggle script; no outside hosts.
    assert.deepEqual(extractScripts(h, { includeJsonLd: false }), [THEME_SCRIPT, PREFS_SCRIPT]);
    assert.doesNotMatch(h, /<(img|script|link)\b[^>]*(src|href)="https?:\/\/(?!ohmigo\.ocarroeletrico\.com)[^"]*"[^>]*>/, 'no outside resources');
    assert.doesNotMatch(h, /data-i="[^"]+"><\//, 'no element left empty');
    assert.doesNotMatch(h, /<!-- /, 'no source comment sent');
    for (const [tag] of h.matchAll(/<svg\b[^>]*>/g)) assert.match(tag, /aria-hidden="true"|aria-label=/, tag);
  });
}

test('group: linked from the landing, legal and dados footers, in each language, and in the sitemap', () => {
  assert.ok(PAGES.pt.toString().includes('href="/grupo"'));
  assert.ok(PAGES.en.toString().includes('href="/group"') && !PAGES.en.toString().includes('href="/grupo"'));
  assert.ok(LEGAL_PAGES['/privacidade'].toString().includes('href="/grupo"'));
  assert.ok(LEGAL_PAGES['/privacy'].toString().includes('href="/group"'));
  assert.ok(DADOS_HTML.toString().includes('href="/grupo"'));
  for (const path of Object.values(GROUP_PATHS)) assert.ok(SITEMAP.includes(`<loc>${ORIGIN}${path}</loc>`), path);
});

test('site: brand v1.1.1 invariants (color-scheme, footer navs, voice)', () => {
  const allRendered = [
    ['/', PAGES.pt.toString()],
    ['/en', PAGES.en.toString()],
    ...Object.entries(GROUP_PAGES).map(([p, b]) => [p, b.toString()]),
    ...Object.entries(LEGAL_PAGES).map(([p, b]) => [p, b.toString()]),
    ['/dados', DADOS_HTML.toString()],
  ];
  for (const [path, page] of allRendered) {
    assert.ok(page.includes('<meta name="color-scheme" content="light dark">'), `${path} color-scheme meta`);
    assert.match(page, /<a class="skip" href="#conteudo"/, `${path} skip link`);
    assert.match(page, /id="theme"/, `${path} #theme`);
    assert.match(page, /id="vision"/, `${path} #vision`);
    const footer = page.match(/<footer>[\s\S]*?<\/footer>/)?.[0] ?? '';
    assert.match(footer, /<nav\b[^>]*aria-label="[^"]+">/, `${path} footer <nav>`);
    const licenseUrl = path === '/en' || path === '/group' || path === '/privacy' || path === '/support' || path === '/terms'
      ? 'https://ocarroeletrico.com/en/licensing/'
      : 'https://ocarroeletrico.com/licenciamento/';
    assert.ok(footer.includes(`href="${licenseUrl}"`), `${path} footer licensing link`);
    const txt = visibleText(page);
    assert.doesNotMatch(txt, /\p{Emoji_Presentation}/u, `${path} no emoji`);
    assert.ok((txt.match(/!/g) || []).length <= 1, `${path} at most one exclamation mark`);
  }
  // Global hidden invariant.
  assert.match(html, /\[hidden\]\s*\{\s*display:\s*none\s*!important;\s*\}/);
  // Brand & controls stay outside <nav> on group, legal and dados pages too.
  for (const src of [grupo, legal, DADOS_HTML.toString()]) {
    const header = src.match(/<header>[\s\S]*?<\/header>/)[0];
    const nav = header.match(/<nav\b[^>]*>[\s\S]*?<\/nav>/)?.[0] ?? '';
    assert.ok(nav, 'header has <nav>');
    assert.doesNotMatch(nav, /class="logo"|id="theme"|id="vision"|data-lang=/, 'logo and controls stay outside <nav>');
  }
  assert.match(PAGES.pt.toString(), /class="license-note"[^>]*><b>Uso comercial:<\/b>/);
  assert.match(PAGES.en.toString(), /class="license-note"[^>]*><b>Business use:<\/b>/);
  assert.match(DADOS_HTML.toString(), /class="license-banner"[^>]*>/);
});
