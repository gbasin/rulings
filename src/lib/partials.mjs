import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const validId = (id) => typeof id === 'string' && /^[\w.-]+$/.test(id) && id !== '.' && id !== '..';
const sourcePath = (r, id) => join(r.rulings, `${id}.md`);

function readRuling(r, id) {
  const path = sourcePath(r, id);
  if (!existsSync(path) || !lstatSync(path).isFile()) throw new Error(`missing ruling ${id}`);
  const src = readFileSync(path, 'utf8');
  const match = src.match(/^---\nstatus: ([^\n]+)\n((?:disposition: [^\n]+\n)?)---\n([\s\S]*)$/);
  if (!match) throw new Error(`invalid ruling header in ${id}`);
  const [, status, disposition, body] = match;
  const restricted = Boolean(disposition) || existsSync(join(r.root, 'corrections', `${id}.md`)) ||
    /^- (?:earlier-product-version:|flags: .*\bearlier-product-version\b)/m.test(body);
  const recorded = /^- format: record-v1$/m.test(body);
  const verified = recorded || /^- quote-verified: yes$/m.test(body);
  return { status, body, restricted, recorded, verified };
}

export function readPartialSupersessions(r) {
  const dir = join(r.root, 'partial-supersessions');
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).filter((e) => e.name !== '.DS_Store').sort((a, b) => a.name.localeCompare(b.name)).map((entry) => {
    const source = entry.name.slice(0, -5);
    try {
      if (!entry.isFile() || !entry.name.endsWith('.json') || !validId(source)) throw new Error('expected a <source-id>.json regular file');
      const data = JSON.parse(readFileSync(join(dir, entry.name), 'utf8'));
      if (!data || Object.keys(data).sort().join(',') !== 'excerpts,replacement') throw new Error('expected only replacement and excerpts');
      const { replacement, excerpts } = data;
      if (!validId(replacement) || source === replacement) throw new Error('expected a distinct replacement ruling ID');
      if (!Array.isArray(excerpts) || !excerpts.length || new Set(excerpts).size !== excerpts.length ||
          excerpts.some((excerpt) => typeof excerpt !== 'string' || !excerpt || excerpt !== excerpt.trim() || /[\r\n]/.test(excerpt))) {
        throw new Error('expected distinct, nonempty single-line excerpts');
      }

      const original = readRuling(r, source);
      const next = readRuling(r, replacement);
      if (original.status !== `superseded by ${replacement}`) throw new Error(`source must say "superseded by ${replacement}"`);
      if (original.restricted || /^- condition: /m.test(original.body)) {
        throw new Error('source must be a verified ruling without a correction, version flag, or condition');
      }
      if (!original.verified || !next.verified) throw new Error('both rulings need a verified quote or a record-v1 capture');
      const sectionText = (h) => (original.body.split(`\n## ${h}\n`)[1] || '').split('\n## ')[0];
      const hasWordsSection = /^> /m.test(sectionText('Words'));
      const heading = original.recorded && !hasWordsSection ? 'His words' : 'Words';
      const words = sectionText(heading);
      const quotes = words.split('\n').filter((line) => line.startsWith('> ')).map((line) => line.slice(2));
      if (excerpts.some((excerpt) => !quotes.some((quote) => quote.includes(excerpt)))) {
        throw new Error(`every excerpt must appear verbatim inside one quoted line under "## ${heading}"`);
      }

      return { source, replacement, excerpts, active: next.status === 'in force' && !next.restricted };
    } catch (err) {
      throw new Error(`partial-supersessions/${entry.name}: ${err.message}`);
    }
  });
}

export function partialQuoteLines(partials = []) {
  return partials.flatMap(({ source, excerpts }) => excerpts.map((quote) => `Surviving excerpt from ${source}: "${quote}"`));
}
