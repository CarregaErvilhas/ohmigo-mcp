// The landing, privacy, support and terms pages, rendered on the server in each
// language.
//
// site/index.html carries every sentence in both languages (its #strings
// block) and empty elements tagged data-i="key". Filling them in the browser
// works for people, but search engines and AI crawlers read the HTML as sent:
// many don't run scripts, and the ones that do crawl with an English browser,
// so they saw an empty page or the English one. So here, once at boot, each
// language gets its own copy with the text in place and its own URL:
//   /    Portuguese (the audience)
//   /en  English
// plus the tags that tell search engines what the page is: canonical URL,
// the other language (hreflang), Open Graph for link previews, and JSON-LD.
//
// site/legal.html works the same way for the privacy, support and terms pages, one
// source for six URLs. There the strings block stays behind: with the text in
// place a browser has nothing left to do. The one script those pages send is
// the landing page's <head> script (THEME_SCRIPT), so a theme picked there
// applies here too.
//
// site/grupo.html is the group page (/grupo and /group): the other sites of
// O Carro Elétrico's community, each one's mascot beside a speech bubble. It
// is rendered like the legal pages. The sites, their order, texts and mascots
// come from brand/, the group's Brand repo as a git submodule (brand/README.md).
//
// The landing page has a second version, for people who come for solar panels,
// heating and electricity bills instead of a car: ENERGY_URL, a host of its own
// on this same server. It is the same site/index.html with two differences:
//   - site/renovaveis.json has the strings that say something else there;
//   - in the markup, <!-- only:main --> or <!-- only:energy --> up to
//     <!-- /only --> marks lines only one of the two versions keeps.
// Everything else (the MCP address, the legal, group and data pages) exists
// once, on SITE_URL, and the energy page links there.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { REPO_URL } from './version.js';

export const SITE_URL = (process.env.SITE_URL || 'https://ohmigo.ocarroeletrico.com').replace(/\/$/, '');
export const ENERGY_URL = (process.env.ENERGY_SITE_URL || 'https://ohmigo.renovaveis.net').replace(/\/$/, '');
export const PATHS = { pt: '/', en: '/en' };
const LOCALE = { pt: 'pt_PT', en: 'en_GB' };
const HTML_LANG = { pt: 'pt-PT', en: 'en' };
// The share image's URL carries a hash of the file. X, Facebook and LinkedIn
// cache what they fetched per image URL for days, a failed fetch included (X
// then draws a grey box): a new URL whenever the image changes makes them
// fetch it again. The server answers /og.png whatever the query.
const imageUrl = (origin, file) => `${origin}/og.png?v=${createHash('sha256')
  .update(readFileSync(new URL(`../site/${file}`, import.meta.url))).digest('hex').slice(0, 10)}`;
export const OG_IMAGE_URL = imageUrl(SITE_URL, 'og.png');

const template = readFileSync(new URL('../site/index.html', import.meta.url), 'utf8');
const STRINGS_BLOCK = /<script type="application\/json" id="strings">([\s\S]*?)<\/script>/;
const S = JSON.parse(template.match(STRINGS_BLOCK)[1]);
const only = version => template.replace(/^ *<!-- only:(\w+) -->\n([\s\S]*?)^ *<!-- \/only -->\n/gm, (m, v, lines) => (v === version ? lines : ''));
const source = only('main');

// The two versions of the landing page. `category` is schema.org's, for JSON-LD.
const MAIN = { url: SITE_URL, image: OG_IMAGE_URL, source, strings: S, category: 'TravelApplication' };
const own = JSON.parse(readFileSync(new URL('../site/renovaveis.json', import.meta.url), 'utf8'));
const energyStrings = Object.fromEntries(Object.keys(PATHS).map(lang => [lang, { ...S[lang], ...own[lang] }]));
const ENERGY = {
  url: ENERGY_URL,
  image: imageUrl(ENERGY_URL, 'og-renovaveis.png'),
  // The page's script reads its strings from this block: with the main site's,
  // a click on a topic would bring the car back. "<" escaped so no string can
  // close the script tag.
  source: only('energy')
    .replace(STRINGS_BLOCK, () => `<script type="application/json" id="strings">${JSON.stringify(energyStrings).replace(/</g, '\\u003c')}</script>`)
    .replaceAll('"#precos"', '"#exemplo"').replace('id="precos"', 'id="exemplo"'),
  strings: energyStrings,
  category: 'UtilitiesApplication',
};
// The first script in the landing page's <head>: it applies the saved theme
// before the first paint. Copied as is into the legal pages, so the two can't
// drift; the server allows it there by its hash, as on the landing page.
export const THEME_SCRIPT = source.match(/<head>[\s\S]*?(<script>[\s\S]*?<\/script>)/)[1];
const brand = path => readFileSync(new URL(`../brand/${path}`, import.meta.url));
// Nunito fallback font and its SIL OFL licence, served from the same origin.
export const FONT_FILES = {
  '/fonts/nunito-latin.woff2': { type: 'font/woff2', body: brand('fonts/nunito-latin.woff2') },
  '/fonts/OFL-Nunito.txt': { type: 'text/plain; charset=utf-8', body: brand('fonts/OFL-Nunito.txt') },
};
// Shared cross-promotion widget assets, served straight from brand/.
export const VIZINHO_FILES = {
  '/vizinho.js': { type: 'application/javascript; charset=utf-8', body: brand('vizinho.js') },
  '/vizinho.css': { type: 'text/css; charset=utf-8', body: brand('vizinho.css') },
  '/group.json': { type: 'application/json; charset=utf-8', body: brand('group.json') },
};
// Shared theme, vision and cross-tab storage sync script for every site page.
// Reads localized labels from #theme / #vision data-* attributes so secondary
// pages stay free of #strings JSON payloads.
export const PREFS_SCRIPT = `<script>
(() => {
  const root = document.documentElement;
  const meta = document.querySelector('meta[name="color-scheme"]');
  const systemDark = matchMedia('(prefers-color-scheme: dark)');
  const themeBtn = document.getElementById('theme');
  const visionBtn = document.getElementById('vision');
  const toast = document.getElementById('toast');
  let toastTimer;

  function announce(msg) {
    if (!toast || !msg) return;
    toast.textContent = msg;
    toast.classList.add('on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove('on'), 2400);
  }

  const savedTheme = () => {
    const t = root.dataset.theme;
    return t === 'light' || t === 'dark' ? t : null;
  };
  const isDark = () => (savedTheme() || (systemDark.matches ? 'dark' : 'light')) === 'dark';

  function applyTheme(t) {
    if (t === 'light' || t === 'dark') {
      root.dataset.theme = t;
      if (meta) meta.content = t;
    } else {
      delete root.dataset.theme;
      if (meta) meta.content = 'light dark';
    }
    showTheme();
  }

  function showTheme() {
    if (!themeBtn) return;
    const dark = isDark();
    const target = dark ? 'light' : 'dark';
    const reverts = (target === 'dark') === systemDark.matches;
    const key = reverts ? (dark ? 'toSysLight' : 'toSysDark') : (dark ? 'toLight' : 'toDark');
    const label = themeBtn.dataset[key] || themeBtn.getAttribute('aria-label') || '';
    themeBtn.setAttribute('aria-label', label);
    themeBtn.title = label;
    themeBtn.setAttribute('aria-pressed', String(dark));
  }

  if (themeBtn) {
    themeBtn.addEventListener('click', () => {
      const target = isDark() ? 'light' : 'dark';
      const reverts = (target === 'dark') === systemDark.matches;
      if (reverts) {
        try { localStorage.removeItem('ohmigo.theme'); } catch {}
        applyTheme(null);
      } else {
        try { localStorage.setItem('ohmigo.theme', target); } catch {}
        applyTheme(target);
      }
    });
    systemDark.addEventListener('change', showTheme);
    showTheme();
  }

  const MODES = ['off', 'cb', 'hc'];
  const visionMode = () => (MODES.includes(root.dataset.vision) ? root.dataset.vision : 'off');
  function showVision() {
    if (!visionBtn) return;
    const m = visionMode();
    const key = 'vision' + m[0].toUpperCase() + m.slice(1);
    const label = visionBtn.dataset[key] || visionBtn.getAttribute('aria-label') || '';
    visionBtn.setAttribute('aria-label', label);
    visionBtn.title = label;
    visionBtn.setAttribute('aria-pressed', String(m !== 'off'));
  }
  if (visionBtn) {
    visionBtn.addEventListener('click', () => {
      const next = MODES[(MODES.indexOf(visionMode()) + 1) % MODES.length];
      if (next === 'off') delete root.dataset.vision; else root.dataset.vision = next;
      try { next === 'off' ? localStorage.removeItem('ohmigo.vision') : localStorage.setItem('ohmigo.vision', next); } catch {}
      showVision();
      announce(visionBtn.dataset['toast' + next[0].toUpperCase() + next.slice(1)]);
    });
    showVision();
  }

  addEventListener('storage', e => {
    if (e.key === 'ohmigo.theme' || e.key === null) {
      applyTheme(e.newValue === 'light' || e.newValue === 'dark' ? e.newValue : null);
    }
    if (e.key === 'ohmigo.vision' || e.key === null) {
      if (e.newValue === 'cb' || e.newValue === 'hc') root.dataset.vision = e.newValue;
      else delete root.dataset.vision;
      showVision();
    }
  });
})();
</script>`;

// Each legal page's sections, in order: [heading key, then paragraph keys].
// An array of keys is a bulleted list; 'CTA' is the row of contact buttons.
export const LEGAL = {
  privacy: {
    paths: { pt: '/privacidade', en: '/privacy' },
    sections: [
      ['p1.h', 'p1.p'],
      ['p2.h', 'p2.p1', 'p2.p2', 'p2.p3'],
      ['p3.h', ['p3.li1', 'p3.li2', 'p3.li3'], 'p3.p'],
      ['p4.h', 'p4.p1', 'p4.p2', 'p4.p3'],
      ['p5.h', 'p5.p'],
      ['p6.h', 'p6.p', 'p6.updated'],
    ],
  },
  support: {
    paths: { pt: '/suporte', en: '/support' },
    sections: [
      ['s1.h', 's1.p1', 'CTA'],
      ['s2.h', ['s2.li1', 's2.li2', 's2.li3', 's2.li4']],
      ['s3.h', ['s3.li1', 's3.li2', 's3.li3', 's3.li4']],
      ['s4.h', 's4.p'],
    ],
  },
  terms: {
    paths: { pt: '/termos', en: '/terms' },
    sections: [
      ['t1.h', 't1.p', 't1.p2', 't1.p3'],
      ['t2.h', 't2.p1', 't2.p2'],
      ['t3.h', ['t3.li1', 't3.li2', 't3.li3', 't3.li4'], 't3.p'],
      ['t4.h', 't4.p'],
      ['t5.h', 't5.p'],
      ['t6.h', 't6.p'],
      ['t7.h', 't7.p'],
      ['t8.h', 't8.p'],
      ['t9.h', 't9.p', 't9.updated'],
    ],
  },
};
const NEW_TAB = 'target="_blank" rel="noopener"';
export const CTA = [
  { key: 's1.cta1', attrs: `href="${REPO_URL}/issues" ${NEW_TAB}` },
  { key: 's1.cta2', attrs: 'class="sec" href="mailto:info@ocarroeletrico.com"' },
  { key: 's1.cta3', attrs: `class="sec" href="https://m.me/OCarroEletricoDotCom" ${NEW_TAB}` },
];

// The group's sites, in the order every site of the group lists them. `here`
// is this site: no button to open it, a "you are here" instead. A site with no
// page to visit has no `site`.
const KIT = JSON.parse(brand('group.json'));
if (KIT.schema !== 1) throw new Error(`brand/group.json: unknown schema ${KIT.schema}`);
export const GROUP = KIT.sites.map(s => {
  const here = s.id === 'ohmigo';
  return { id: s.id, here, site: here ? null : s.url, repo: s.repo, private: s.private };
});
export const GROUP_PATHS = { pt: '/grupo', en: '/group' };
// Each mascot's file, and its size from its viewBox: width and height on the
// <img> keep the page from jumping as the images load.
export const GROUP_IMAGES = Object.fromEntries(KIT.sites.map(({ id, mascot }) => {
  const body = brand(mascot.file);
  const [, w, h] = body.toString().match(/viewBox="[\d.-]+ [\d.-]+ ([\d.]+) ([\d.]+)"/);
  return [`/grupo/${id}.svg`, { body, w, h }];
}));

const legalSource = readFileSync(new URL('../site/legal.html', import.meta.url), 'utf8');
const L = JSON.parse(legalSource.match(/<script type="application\/json" id="strings">([\s\S]*?)<\/script>/)[1]);
const groupSource = readFileSync(new URL('../site/grupo.html', import.meta.url), 'utf8');
const G = JSON.parse(groupSource.match(/<script type="application\/json" id="strings">([\s\S]*?)<\/script>/)[1]);

// What every site of the group words the same way, under the page's string keys.
// Plain text, unlike the page's own strings: escape it where it goes into HTML.
function kitStrings(lang) {
  const out = Object.fromEntries(Object.entries(KIT.labels).map(([k, v]) => [`group.${k}`, v[lang]]));
  for (const s of KIT.sites) {
    const k = `group.${s.id}`;
    out[`${k}.name`] = s.name[lang];
    out[`${k}.host`] = s.host;
    out[`${k}.desc`] = s.desc[lang];
    out[`${k}.mascot`] = s.mascot.alt[lang];
    if (s.note) out[`${k}.note`] = s.note[lang];
  }
  return out;
}
// The group page's strings: its own voice (site/grupo.html) plus the kit's. A
// key in both would silently shadow one of them, so it stops the boot.
export const GROUP_STRINGS = Object.fromEntries(Object.keys(GROUP_PATHS).map(lang => {
  const kit = kitStrings(lang);
  const twice = Object.keys(kit).filter(k => k in G[lang]);
  if (twice.length) throw new Error(`site/grupo.html redefines brand/group.json strings: ${twice.join(', ')}`);
  return [lang, { ...G[lang], ...kit }];
}));

const attr = s => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
// Strings may hold markup (<span class="hl">); <title> and meta want text.
const text = s => String(s).replace(/<[^>]+>/g, '');

// hreflang value -> URL for a page that exists in both languages. x-default
// is what a reader in neither language gets: the Portuguese page.
const alternates = (paths, origin = SITE_URL) => [
  ...Object.entries(paths).map(([l, p]) => [HTML_LANG[l], origin + p]),
  ['x-default', origin + paths.pt],
];

// The tags every page shares. Title and description arrive as plain text.
function seo(lang, paths, title, desc, site = MAIN) {
  const url = site.url + paths[lang];
  // The same image on every page, so the landing page's alt text.
  const alt = text(site.strings[lang]['meta.ogalt']);
  return [
    `<link rel="canonical" href="${url}">`,
    ...alternates(paths, site.url).map(([l, u]) => `<link rel="alternate" hreflang="${l}" href="${u}">`),
    `<meta property="og:type" content="website">`,
    `<meta property="og:site_name" content="ohmigo">`,
    `<meta property="og:url" content="${url}">`,
    `<meta property="og:title" content="${attr(title)}">`,
    `<meta property="og:description" content="${attr(desc)}">`,
    `<meta property="og:locale" content="${LOCALE[lang]}">`,
    `<meta property="og:image" content="${site.image}">`,
    `<meta property="og:image:type" content="image/png">`,
    `<meta property="og:image:width" content="1200">`,
    `<meta property="og:image:height" content="630">`,
    `<meta property="og:image:alt" content="${attr(alt)}">`,
    `<meta name="twitter:card" content="summary_large_image">`,
    // X is meant to fall back to og:*, but its card is more reliable with its own tags.
    `<meta name="twitter:title" content="${attr(title)}">`,
    `<meta name="twitter:description" content="${attr(desc)}">`,
    `<meta name="twitter:image" content="${site.image}">`,
    `<meta name="twitter:image:alt" content="${attr(alt)}">`,
  ];
}

function head(lang, site) {
  const t = site.strings[lang], url = site.url + PATHS[lang];
  const ld = {
    '@context': 'https://schema.org',
    '@type': 'WebApplication',
    name: 'ohmigo',
    url,
    description: text(t['meta.desc']),
    inLanguage: HTML_LANG[lang],
    applicationCategory: site.category,
    operatingSystem: 'Any',
    isAccessibleForFree: true,
    offers: { '@type': 'Offer', price: '0', priceCurrency: 'EUR' },
    areaServed: { '@type': 'Country', name: 'Portugal' },
    publisher: { '@type': 'Organization', name: 'O Carro Elétrico', url: 'https://ocarroeletrico.com' },
  };
  const website = {
    '@context': 'https://schema.org',
    '@type': 'WebSite',
    name: 'ohmigo',
    url,
    inLanguage: HTML_LANG[lang],
  };
  // The page's own FAQ, for rich results and for models that read the markup.
  const faq = {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    inLanguage: HTML_LANG[lang],
    mainEntity: [...site.source.matchAll(/data-i="faq\.q(\d+)"/g)].map(([, n]) => ({
      '@type': 'Question',
      name: text(t[`faq.q${n}`]),
      acceptedAnswer: { '@type': 'Answer', text: text(t[`faq.a${n}`].replace(/<\/(p|li)>/g, ' ')).replace(/\s+/g, ' ').trim() },
    })),
  };
  return [
    ...seo(lang, PATHS, text(t['meta.title']), text(t['meta.desc']), site),
    // JSON in a script tag: "<" escaped so no string can close it.
    ...[ld, website, faq].map(o => `<script type="application/ld+json">${JSON.stringify(o).replace(/</g, '\\u003c')}</script>`),
  ].join('\n');
}

// A reader of the English copy stays in English when following a link. These
// URLs don't detect a language, so each link has to name the right page.
const englishLegalLinks = html => html
  .replaceAll('href="/privacidade"', `href="${LEGAL.privacy.paths.en}"`)
  .replaceAll('href="/suporte"', `href="${LEGAL.support.paths.en}"`)
  .replaceAll('href="/termos"', `href="${LEGAL.terms.paths.en}"`)
  .replaceAll('href="/grupo"', `href="${GROUP_PATHS.en}"`);

const fillStrings = (html, t) => html
  .replace(/(<(\w+)\b[^>]*\bdata-i="([^"]+)"[^>]*>)(<\/\2>)/g, (m, open, tag, key, close) => open + (t[key] ?? '') + close)
  .replace(/data-aria="([^"]+)"/g, (m, key) => `aria-label="${attr(t[key] ?? '')}"`)
  .replace(/data-i-attr-([a-z0-9-]+)="([^"]+)"/g, (m, name, key) => `data-${name}="${attr(t[key] ?? '')}"`);

// Pages that only the main site has, linked from the energy page.
const MAIN_ONLY = [...Object.values(LEGAL).flatMap(p => Object.values(p.paths)), ...Object.values(GROUP_PATHS), '/dados'];

export function render(lang, site = MAIN) {
  const t = site.strings[lang];
  const html = fillStrings(site.source
    .replace(/<html lang="[^"]*">/, `<html lang="${HTML_LANG[lang]}">`)
    .replace(/<title>[^<]*<\/title>/, () => `<title>${attr(text(t['meta.title']))}</title>`)
    .replace(/<meta name="description" content="[^"]*">/, () => `<meta name="description" content="${attr(text(t['meta.desc']))}">`)
    .replace(/<!-- seo:[^>]*-->/, () => head(lang, site))
    .replace(/<!-- prefs:[^>]*-->/, () => PREFS_SCRIPT), t)
    .replace(/ aria-current="page"/g, '')
    .replace(`data-lang="${lang}"`, `data-lang="${lang}" aria-current="page"`);
  const linked = lang === 'en' ? englishLegalLinks(html) : html;
  return site === MAIN ? linked : MAIN_ONLY.reduce((h, p) => h.replaceAll(`href="${p}"`, `href="${SITE_URL}${p}"`), linked);
}

function section([h, ...rest], t) {
  const inner = rest.map(k => {
    if (Array.isArray(k)) return `<ul>${k.map(x => `<li>${t[x]}</li>`).join('')}</ul>`;
    if (k === 'CTA') return `<div class="cta">${CTA.map(c => `<a ${c.attrs}>${t[c.key]}</a>`).join('')}</div>`;
    return `<p>${t[k]}</p>`;
  }).join('');
  return `<article><h2>${t[h]}</h2>${inner}</article>`;
}

export function renderLegal(page, lang) {
  const t = L[lang], { paths, sections } = LEGAL[page];
  const title = text(t[`${page}.title`]), desc = text(t[`${page}.desc`]);
  const html = fillStrings(legalSource
    .replace(/<!-- strings:[\s\S]*?<\/script>\n/, '')
    .replace(/<!-- theme:[^>]*-->/, () => THEME_SCRIPT)
    .replace(/<!-- prefs:[^>]*-->/, () => PREFS_SCRIPT)
    .replace(/<html lang="[^"]*">/, `<html lang="${HTML_LANG[lang]}">`)
    .replace(/<title>[^<]*<\/title>/, () => `<title>${attr(title)}</title>`)
    .replace(/<meta name="description" content="[^"]*">/, () => `<meta name="description" content="${attr(desc)}">`)
    .replace(/<!-- seo:[^>]*-->/, () => seo(lang, paths, title, desc).join('\n'))
    .replace('<h1 id="conteudo" tabindex="-1"></h1>', () => `<h1 id="conteudo" tabindex="-1">${t[`${page}.h1`]}</h1>`)
    .replace('<p class="lede" id="lede"></p>', () => `<p class="lede" id="lede">${t[`${page}.lede`]}</p>`)
    .replace('<div id="body"></div>', () => `<div id="body">${sections.map(s => section(s, t)).join('')}</div>`), t);
  return linkUp(html, lang, paths);
}

// The links of a page in its own language. Language always comes from the URL.
function linkUp(html, lang, paths) {
  const linked = lang === 'en' ? englishLegalLinks(html) : html;
  const home = PATHS[lang];
  return linked.replaceAll('href="/"', `href="${home}"`).replaceAll('href="/#', `href="${home}#`).replace(/<a href="" data-lang="(\w+)"/g, (m, l) =>
    `<a href="${paths[l]}" data-lang="${l}"${l === lang ? ' aria-current="page"' : ''}`);
}

// One site of the group: its mascot in a circle of its colour, then a speech
// bubble with the host, the name, what it does and its buttons.
function mate(g, t) {
  const k = `group.${g.id}`, img = GROUP_IMAGES[`/grupo/${g.id}.svg`];
  const kit = key => attr(t[key]);
  const go = g.here ? `<span class="here">${kit('group.here')}</span>`
    : g.site ? `<a class="btn btn-main" href="${attr(g.site)}" ${NEW_TAB}>${kit('group.open')} →</a>` : '';
  const code = `<a class="btn btn-line" href="${attr(g.repo)}" ${NEW_TAB}><svg aria-hidden="true"><use href="#${g.private ? 'i-lock' : 'i-code'}"/></svg>${kit(g.private ? 'group.private' : 'group.code')}</a>`;
  const note = t[`${k}.note`] ? `<p class="mate-note">${kit(`${k}.note`)}</p>` : '';
  return `<li class="mate m-${g.id}">`
    + `<div class="mate-pic"><img src="/grupo/${g.id}.svg" alt="${kit(`${k}.mascot`)}" width="${img.w}" height="${img.h}" loading="lazy"></div>`
    + `<div class="mate-bubble"><p class="mate-host">${kit(`${k}.host`)}</p><h2>${kit(`${k}.name`)}</h2><p>${kit(`${k}.desc`)}</p>${note}`
    + `<p class="mate-links">${go}${code}</p></div></li>`;
}

export function renderGroup(lang) {
  const t = GROUP_STRINGS[lang];
  const title = text(t['group.title']), desc = text(t['group.desc']);
  const ld = {
    '@context': 'https://schema.org',
    '@type': 'CollectionPage',
    name: text(t['group.eyebrow']),
    url: SITE_URL + GROUP_PATHS[lang],
    inLanguage: HTML_LANG[lang],
    hasPart: GROUP.filter(g => g.site || g.here).map(g => ({ '@type': 'WebSite', name: text(t[`group.${g.id}.name`]), url: g.site || `${SITE_URL}/` })),
  };
  const html = fillStrings(groupSource
    .replace(/<!-- strings:[\s\S]*?<\/script>\n/, '')
    .replace(/<!-- theme:[^>]*-->/, () => THEME_SCRIPT)
    .replace(/<!-- prefs:[^>]*-->/, () => PREFS_SCRIPT)
    .replace(/<!-- ohmi,[^>]*-->\n/, '')
    .replace(/<html lang="[^"]*">/, `<html lang="${HTML_LANG[lang]}">`)
    .replace(/<title>[^<]*<\/title>/, () => `<title>${attr(title)}</title>`)
    .replace(/<meta name="description" content="[^"]*">/, () => `<meta name="description" content="${attr(desc)}">`)
    .replace(/<!-- seo:[^>]*-->/, () => [...seo(lang, GROUP_PATHS, title, desc),
      `<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, '\\u003c')}</script>`].join('\n'))
    .replace('<ol class="mates" id="mates"></ol>', () => `<ol class="mates" id="mates">${GROUP.map(g => mate(g, t)).join('')}</ol>`), t);
  return linkUp(html, lang, GROUP_PATHS);
}

const dadosSource = readFileSync(new URL('../site/dados.html', import.meta.url), 'utf8');
export const DADOS_HTML = Buffer.from(dadosSource
  .replace(/<!-- theme:[^>]*-->/, () => THEME_SCRIPT)
  .replace(/<!-- prefs:[^>]*-->/, () => PREFS_SCRIPT));

// The same pages as Markdown, for agents that ask for it (Accept: text/markdown):
// no scripts, styles or drawings, just the words and the links, which is all a
// model needs and far fewer tokens than the HTML.
const entities = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&nbsp;': ' ' };
export function toMarkdown(html, origin = SITE_URL) {
  const body = (html.match(/<body[^>]*>([\s\S]*)<\/body>/) || [, html])[1]
    .replace(/<(script|style|svg|noscript|template)\b[\s\S]*?<\/\1>/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<h([1-3])\b[^>]*>([\s\S]*?)<\/h\1>/g, (m, n, x) => `\n\n${'#'.repeat(n)} ${x}\n\n`)
    .replace(/<a\b[^>]*\bhref="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g, (m, h, x) => {
      const label = x.replace(/<[^>]+>/g, '').trim();
      return label ? `[${label}](${h.startsWith('/') ? origin + h : h})` : '';
    })
    .replace(/<li\b[^>]*>/g, '\n- ')
    .replace(/<\/(p|div|section|article|details|summary|ul|ol|header|footer|main|nav|pre)>|<br\s*\/?>/g, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&(amp|lt|gt|quot|nbsp|#39);/g, m => entities[m]);
  return body.split('\n').map(l => l.replace(/[ \t]+/g, ' ').trim()).join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

export const PAGES = { pt: Buffer.from(render('pt')), en: Buffer.from(render('en')) };

// Every HTML page by URL, as Markdown (see toMarkdown).
export const MARKDOWN = {};
// The mobile popover nav duplicates the header links; omit it from Markdown.
const withoutNavMenu = html => html.replace(/<nav id="nav-menu"[\s\S]*?<\/nav>\n?/, '');
MARKDOWN['/'] = Buffer.from(toMarkdown(withoutNavMenu(PAGES.pt.toString())));
MARKDOWN['/en'] = Buffer.from(toMarkdown(withoutNavMenu(PAGES.en.toString())));

// URL -> its HTML: one copy per URL, rendered once at boot.
export const LEGAL_PAGES = Object.fromEntries(Object.entries(LEGAL).flatMap(([page, { paths }]) =>
  Object.entries(paths).map(([lang, path]) => [path, Buffer.from(renderLegal(page, lang))])));
export const GROUP_PAGES = Object.fromEntries(Object.entries(GROUP_PATHS).map(([lang, path]) => [path, Buffer.from(renderGroup(lang))]));

for (const [path, html] of Object.entries(LEGAL_PAGES)) MARKDOWN[path] = Buffer.from(toMarkdown(html.toString()));
for (const [path, html] of Object.entries(GROUP_PAGES)) MARKDOWN[path] = Buffer.from(toMarkdown(html.toString()));

// The energy page, with the files a crawler asks for on each host. A host has
// one sitemap, for its own pages only.
export const ENERGY_PAGES = Object.fromEntries(Object.entries(PATHS).map(([lang, path]) => [path, Buffer.from(render(lang, ENERGY))]));
export const ENERGY_MARKDOWN = Object.fromEntries(Object.entries(ENERGY_PAGES).map(([path, html]) =>
  [path, Buffer.from(toMarkdown(withoutNavMenu(html.toString()), ENERGY_URL))]));

// Shown instead of the bare "not found" when a browser lands on a dead link.
export const NOT_FOUND = {
  pt: { title: 'Página não encontrada', p: 'Este endereço não existe. Podes voltar à página inicial ou ver as perguntas frequentes.', home: 'Ir para a página inicial', faq: 'Perguntas frequentes', lang: 'pt-PT' },
  en: { title: 'Page not found', p: "This address doesn't exist. You can go back to the home page or read the FAQ.", home: 'Go to the home page', faq: 'FAQ', lang: 'en' },
};
// One page for both languages, in the visitor's: a script can't be assumed
// (CSP allows none here), so the two texts sit side by side. Colours follow the
// system theme, as the other pages do before a theme is saved.
export const NOT_FOUND_HTML = Buffer.from(`<!doctype html>
<html lang="pt-PT">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta name="color-scheme" content="light dark">
<title>404 · ohmigo</title>
<link rel="icon" href="/icon.svg" type="image/svg+xml">
<style>
  :root { color-scheme: light dark; --bg: #fbfaf5; --fg: #0f172a; --green: #15803d; --on: #fff; }
  @media (prefers-color-scheme: dark) { :root { --bg: #0b1410; --fg: #e8f1ec; --green: #4ade80; --on: #052e16; } }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: var(--bg); color: var(--fg); font: 18px/1.5 system-ui, sans-serif; padding: 24px; }
  main { max-width: 520px; }
  h1 { font-size: 28px; margin: 0 0 8px; }
  section + section { margin-top: 28px; padding-top: 24px; border-top: 1px solid color-mix(in srgb, var(--fg) 20%, transparent); }
  a.btn { display: inline-block; margin: 4px 12px 4px 0; padding: 12px 22px; min-height: 24px; border-radius: 999px; background: var(--green); color: var(--on); font-weight: 800; text-decoration: none; }
  a.link { color: var(--green); font-weight: 700; }
  :focus-visible { outline: 3px solid var(--fg); outline-offset: 2px; }
</style>
</head>
<body>
<main>
${[['pt', '/', '/#faq'], ['en', '/en', '/en#faq']].map(([l, home, faq]) => `<section lang="${NOT_FOUND[l].lang}">
<h1>${NOT_FOUND[l].title}</h1>
<p>${NOT_FOUND[l].p}</p>
<p><a class="btn" href="${home}">${NOT_FOUND[l].home}</a> <a class="link" href="${faq}">${NOT_FOUND[l].faq}</a></p>
</section>`).join('\n')}
</main>
</body>
</html>
`);

// Every page worth indexing, each with its other language.
const sitemapEntry = (path, paths, origin) =>
  `  <url><loc>${origin + path}</loc>${alternates(paths, origin).map(([l, u]) => `<xhtml:link rel="alternate" hreflang="${l}" href="${u}"/>`).join('')}</url>`;

const SITEMAP_PATHS = [PATHS, GROUP_PATHS, ...Object.values(LEGAL).map(p => p.paths)];
const sitemap = (origin, pages) => `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">
${pages.flatMap(paths => Object.values(paths).map(p => sitemapEntry(p, paths, origin))).join('\n')}
</urlset>
`;
export const SITEMAP = sitemap(SITE_URL, SITEMAP_PATHS);
export const ENERGY_SITEMAP = sitemap(ENERGY_URL, [PATHS]);
// The same URLs, for IndexNow (src/indexnow.js).
export const SITEMAP_URLS = SITEMAP_PATHS.flatMap(paths => Object.values(paths).map(p => SITE_URL + p));
export const ENERGY_SITEMAP_URLS = Object.values(PATHS).map(p => ENERGY_URL + p);

// What ohmigo is, for AI crawlers (llmstxt.org). English only on purpose: it's
// read by models, not by the people the two-language pages are for.
export const LLMS_TXT = `# ohmigo

> ohmigo is an MCP server (free for personal, non-commercial academic and non-profit use; commercial or heavy use requires a licence, see https://ocarroeletrico.com/en/licensing/) that gives AI assistants the prices at every public EV charger in Portugal published on the National Access Point (NAP), MOBI.E and the networks outside it. It estimates what a charging session costs for each way to pay and whether the charger is available now. It also answers questions on energy and electric cars in Portugal (charging at home and in a condominium, the electrical installation, solar panels, batteries, wind, hydro and geothermal power, heating, electricity and gas tariffs, grants and tax, company cars, AFIR and Decree-Law 93/2025) from the Voltaria guides (https://github.com/CarregaErvilhas/voltaria, CC BY 4.0), which cite their sources. No account, no sign-up, no authentication. All prices are estimates.

MCP server (Streamable HTTP): ${SITE_URL}/mcp

## Tools

- find_chargers, find_cheapest_charging: chargers near a place, ranked by what the session costs
- lookup_charger: turn an operator and town, a shop, an address or a sticker code into a charger
- estimate_charging_cost: price one session at one charger, or at home (private)
- list_ceme_tariffs, list_operators: the energy tariffs (CEME) and charging operators (OPC) that exist
- plan_photo_trip: Caça aos Postos, a round trip past chargers that need a photo or an answer
- energy_ev_rules_portugal: guides and dated facts on energy and electric cars in Portugal, from Voltaria

## Pages

- [Home, in Portuguese](${SITE_URL + PATHS.pt}): what ohmigo is and how to add it to an assistant
- [Home, in English](${SITE_URL + PATHS.en})
- [The group](${SITE_URL + GROUP_PATHS.en}): the other sites of the same community, with their code
- [Privacy](${SITE_URL}/privacy)
- [Support](${SITE_URL}/support)
- [Terms of service](${SITE_URL}/terms)
- [Source code](${REPO_URL})

## Licensing

- Free for personal use (including drivers with a company car), non-commercial academic research and non-profit associations.
- Any commercial, professional or business use of the hosted service, \`/mcp\` endpoint or \`/dados*\` data dumps (including by CEMEs, OPCs, dealerships, fleet managers, consultancies, or integration into commercial apps/agents) requires a prior licence. So does heavy use, even if non-commercial: automated queries in volume, far beyond what one person needs to charge their car.
- Licensing details: https://ocarroeletrico.com/en/licensing/ (PT: https://ocarroeletrico.com/licenciamento/)
- [Terms of service](${SITE_URL}/terms)

## Optional

- [How it works](${REPO_URL}/blob/main/docs/01-how-it-works.md): the files and the tools, for developers
- [Cost math](${REPO_URL}/blob/main/docs/02-cost-math.md): how a session price is built
- [Glossary](${REPO_URL}/blob/main/docs/00-glossary.md): CEME, OPC, DPC, NAP, TAR
`;
