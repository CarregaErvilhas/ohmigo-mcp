// Finds which Voltaria guide answers a question, so the tool's description
// doesn't have to list the topics: a new guide is found from its own text and
// costs no conversation a single character.
//
// The ranking is BM25, the usual formula of text search engines: a guide scores
// for each word of the question it has, more when few guides have that word, less
// when it only has it because it is long. Words in the topic's name and in the
// description count more than words in the text.
import { fold } from './text.js';

// Words are cut to this many letters, a crude way to join "bateria" and "baterias".
const STEM = 6;
const WEIGHT = { name: 3, description: 2, headings: 1, body: 1 };
// BM25's own knobs: how much repeating a word still counts (K1), and how much a long
// guide is held back (B). These and the weights were chosen on half of the questions in
// voltaria/evals/questions.json; test/voltaria.test.js checks the search on all of them.
const K1 = 8, B = 0.3;

// Folded, like the words they are compared with. "Portugal" is in every guide's subject.
const STOP = new Set(('a o as os um uma uns umas de do da dos das e ou em no na nos nas por para com sem que se ao aos '
  + 'me meu minha eu tenho ter ha e sao ser foi vou posso pode podem quero como qual quais quanto quantos quando onde '
  + 'porque isto isso este esta esse essa mais menos muito ja nao sim tem mas entre sobre usa utilizador pergunta explica '
  + 'portugal the a an of to in for and or is are do does can i my what how when where which with on it be').split(' '));

const words = text => (fold(text).match(/[\p{L}\d]+/gu) ?? []).filter(w => w.length > 1 && !STOP.has(w)).map(w => w.slice(0, STEM));

// guides: [{ topic, description, md }] -> (query, limit) => topics, best first.
export function guideSearch(guides) {
  const docs = guides.map(({ topic, description, md }) => {
    // Without the frontmatter (the description is weighed on its own) and the sources.
    const body = md.replace(/^---\n[\s\S]*?\n---/, '').split(/^## Fontes/m)[0];
    const headings = [...body.matchAll(/^##+\s+(.+)$/gm)].map(m => m[1]).join('\n');
    const count = new Map();
    let length = 0;
    for (const [text, weight] of [[topic.replaceAll('-', ' '), WEIGHT.name], [description, WEIGHT.description], [headings, WEIGHT.headings], [body, WEIGHT.body]])
      for (const w of words(text)) { count.set(w, (count.get(w) ?? 0) + weight); length += weight; }
    return { topic, count, length };
  });
  const average = docs.reduce((sum, d) => sum + d.length, 0) / docs.length;
  const having = new Map(); // word -> how many guides have it
  for (const d of docs) for (const w of d.count.keys()) having.set(w, (having.get(w) ?? 0) + 1);
  const rarity = w => Math.log(1 + (docs.length - having.get(w) + 0.5) / (having.get(w) + 0.5));

  return (query, limit) => {
    const asked = [...new Set(words(query))];
    return docs
      .map(d => ({
        topic: d.topic,
        score: asked.reduce((sum, w) => {
          const n = d.count.get(w);
          return n ? sum + rarity(w) * n * (K1 + 1) / (n + K1 * (1 - B + B * d.length / average)) : sum;
        }, 0),
      }))
      .filter(d => d.score > 0)
      .sort((x, y) => y.score - x.score)
      .slice(0, limit)
      .map(d => d.topic);
  };
}
