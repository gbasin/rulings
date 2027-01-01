// Rulings in force that cite a ruling no longer in force. Computed from the ids already in the text and
// each ruling's current status, so nothing is stored and nothing can go out of date. Advisory only: a
// citation may be background, and only the decision-maker can say whether the citing ruling still holds.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { followSupersession, isBinding, isRetired, readStatus } from './rulings.mjs';

// Ids need a hyphen: a bare number such as 74 is too often just a number. ADR-1.2 is not a citation of ADR-1.
const ID = /(?<![\w-])\w+(?:-\w+)+(?![\w-]|\.\d)/g;
// Where a citation carries the most meaning, first. Anything else (questions, imported sections) sits between.
const RANK = [/^(?:His )?[Ww]ords/, /^Reading/, /^Options shown/, /^Note/];
const rankOf = (section) => { if (section === 'Record') return 9; const i = RANK.findIndex((re) => re.test(section)); return i < 0 ? 5 : i; };

function excerptAround(line, index, id) {
  const start = Math.max(0, index - 140);
  const end = Math.min(line.length, index + id.length + 110);
  return `${start ? '…' : ''}${line.slice(start, end).trim()}${end < line.length ? '…' : ''}`;
}

// The line after the option that starts at `start`. An option's text may run over several lines, with the
// "(picked)" mark on the last one. In the older format, options sit in the Question section and end at a blank line.
function optionEnd(lines, start, section) {
  let end = start + 1;
  while (end < lines.length && !/^(?:- |## )/.test(lines[end]) && !(section === 'Question' && !lines[end])) end++;
  return end;
}

// The retired rulings that `src` (ruling `id`) cites. Leaves out rulings that `id` itself replaced and options
// nobody picked. A ruling that also names the replacement still counts: it may have been written before the
// cited ruling was retired.
export function retiredCitations(id, src, statusFor) {
  const header = src.match(/^---\nstatus: ([^\n]*)\n[\s\S]*?---\n/);
  if (!header || !isBinding(header[1])) return [];
  const body = src.slice(header[0].length);
  const found = new Map();
  const lines = body.split('\n');
  let section = '';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('## ')) { section = line.slice(3).replace(/ \(.*$/, '').trim(); continue; }
    if (/^- (?:supersedes|superseded-by|related-existing): /.test(line)) continue;
    if (/^(?:Options shown|Question)$/.test(section) && line.startsWith('- ')) {
      const end = optionEnd(lines, i, section);
      if (!lines.slice(i, end).some((l) => l.includes('(picked)'))) { i = end - 1; continue; }
    }
    for (const { 0: cited, index } of line.matchAll(ID)) {
      if (cited === id) continue;
      const previous = found.get(cited);
      if (previous && rankOf(previous.section) <= rankOf(section)) continue;
      const status = previous?.status ?? statusFor(cited);
      if (!isRetired(status)) continue;
      const trace = followSupersession(cited, statusFor);
      if (trace.chain.includes(id)) continue;
      const current = trace.kind === 'terminal' && trace.target !== cited && isBinding(trace.status) ? trace.target : null;
      found.set(cited, { id: cited, status, current, section, excerpt: excerptAround(line, index, cited) });
    }
  }
  return [...found.values()].sort((a, b) => rankOf(a.section) - rankOf(b.section));
}

// For a ruling about to be read: only its own text and the status headers it points at are opened.
export function retiredCitationsIn(r, id, src) {
  return retiredCitations(id, src, (target) => { try { return readStatus(r, target); } catch { return undefined; } }); // `check` reports malformed files
}

// For rulings just retired: `git grep` finds the few files naming them, and only those are parsed.
// The two --no- flags undo user git settings that would change the paths it prints.
export function citingRulings(r, ids) {
  if (!ids.length) return [];
  let paths;
  try {
    paths = execFileSync('git', ['-C', r.root, 'grep', '--no-color', '--no-full-name', '-l', '-z', '-F', ...ids.flatMap((id) => ['-e', id]), '--', relative(r.root, r.rulings)],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }).split('\0').filter((p) => p.endsWith('.md'));
  } catch (err) {
    if (err.status === 1 && !err.stderr) return []; // no match
    throw err;
  }
  const wanted = new Set(ids);
  return paths.flatMap((path) => {
    const id = basename(path, '.md');
    const cites = retiredCitationsIn(r, id, readFileSync(join(r.root, path), 'utf8')).filter((c) => wanted.has(c.id));
    return cites.length ? [{ id, cites }] : [];
  }).sort(byWeight);
}

// Strongest citation first, then newest ruling first.
export const byWeight = (a, b) => rankOf(a.cites[0].section) - rankOf(b.cites[0].section) || b.id.localeCompare(a.id);

export const describeStatus = ({ status, current }) => status + (current && status !== `superseded by ${current}` ? `, now ${current}` : '');

const CITING_INSTRUCTIONS = 'These rulings are still in force and cite one you just retired. Read each with show <id>. If the change undercuts one, ask the decision-maker whether it still holds. Do not change its status on your own. A citation that is only background needs no action.';

// The review handed back after a ruling is retired; null when nothing cites it. Never throws: the ruling is already committed.
export function citingReview(r, ids) {
  try {
    const rulings = citingRulings(r, ids);
    return rulings.length ? { instructions: CITING_INSTRUCTIONS, rulings } : null;
  } catch (error) {
    return { error: error.message, rulings: [] };
  }
}

export function formatCitingReview(review) {
  if (!review) return '';
  if (review.error) return `Citing rulings could not be checked: ${review.error}`;
  return [review.instructions, ...review.rulings.flatMap(({ id, cites }) => cites.map((c) => `${id} cites ${c.id} in ${c.section}: ${c.excerpt}`))].join('\n');
}

// One-line summary for stderr in --json mode so batch CLI callers that inspect stderr or pipe stdout still see it.
export function formatCitingReviewSummary(review) {
  if (!review) return '';
  if (review.error) return `citingReview: could not be checked (${String(review.error).replace(/\s+/g, ' ').trim()})`;
  const total = review.rulings.length;
  const shown = review.rulings.slice(0, 5).map(({ id, cites }) => `${id} (cites ${cites[0].id} in ${cites[0].section})`);
  const more = total > shown.length ? `, +${total - shown.length} more` : '';
  return `citingReview: ${total} ruling${total === 1 ? '' : 's'} in force cite${total === 1 ? 's' : ''} a retired ruling: ${shown.join(', ')}${more}. Read with show <id>.`;
}

// Shown near the top of a ruling so the reader learns of it before relying on the text.
export function citationNotice(r, id, src) {
  const cites = retiredCitationsIn(r, id, src);
  if (!cites.length) return null;
  return [
    '## Cites rulings no longer in force (computed now, not part of the record)',
    cites.map((c) => `- ${c.id} (${describeStatus(c)}), cited in ${c.section}: ${c.excerpt}`).join('\n'),
    'This ruling is still in force. Read what replaced the cited ruling before relying on the part that cites it, and ask if it is unclear whether that part still holds.',
  ].join('\n\n');
}

// Place computed advisories (partial-supersession excerpts and retired-citation notice) right before the first
// section heading so truncating CLI pipes (head/sed/cut) keep them, while leaving frontmatter at line 1 and
// full capture corrections at the bottom.
export function formatShow(original, { corrected = null, excerpts = [], notice = null } = {}) {
  const top = [...excerpts, notice].filter(Boolean).map((part) => part.trimEnd()).join('\n\n');
  let primary = original.trimEnd();
  if (top) {
    const fm = original.match(/^---\n[\s\S]*?\n---\n/);
    if (fm) {
      const header = fm[0];
      const body = original.slice(header.length);
      const heading = body.match(/(?:^|\n)## /);
      if (heading) {
        const cut = heading.index + (heading[0].startsWith('\n') ? 1 : 0);
        const preamble = body.slice(0, cut).trimEnd();
        const sections = body.slice(cut).trimEnd();
        primary = preamble
          ? `${header}${preamble}\n\n${top}\n\n---\n\n${sections}`
          : `${header}\n${top}\n\n---\n\n${sections}`;
      } else {
        const trimmedBody = body.trimEnd();
        primary = trimmedBody ? `${header}${trimmedBody}\n\n---\n\n${top}` : `${header}\n${top}`;
      }
    } else {
      primary = `${primary}\n\n---\n\n${top}`;
    }
  }
  return [primary, corrected].filter(Boolean).map((part) => part.trimEnd()).join('\n\n---\n\n');
}
