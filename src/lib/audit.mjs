import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { allRecordFiles, looksLikeOneTimeApproval, parseRulingFile } from './record.mjs';
import { byWeight, describeStatus, retiredCitations } from './citations.mjs';
import { followSupersession, isBinding, proposalFiles, supersessionTarget } from './rulings.mjs';

const CANONICAL_REF = /\b(r-\d{8}-[0-9a-f]{6})\b|\brulings\/([\w.-]+)\.md\b/g;
const HISTORICAL = /\b(?:formerly|previously|historical|supersedes|superseded|replaced|withdrawn|earlier product version)\b/i;

function buildReferenceMatcher(statuses) {
  const customIds = [];
  for (const id of statuses.keys()) {
    if (/^r-\d{8}-[0-9a-f]{6}$/.test(id) || /^\d+$/.test(id)) continue;
    customIds.push(id);
  }
  if (!customIds.length) return null;
  customIds.sort((a, b) => b.length - a.length);
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\w-])(?:${customIds.map(esc).join('|')})(?![\\w-])`, 'g');
}

function* markdownFiles(root, prefix = '') {
  for (const entry of readdirSync(join(root, prefix), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(prefix, entry.name);
    if (entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules') yield* markdownFiles(root, path);
    if (entry.isFile() && path.endsWith('.md')) yield path;
  }
}

function scanGoldDocs({ goldRoot, goldRepo }, statuses) {
  if (!goldRoot && !goldRepo) return { source: null, references: [] };
  if (goldRoot && goldRepo) throw new Error('choose either --gold-root or --gold-repo');
  const git = (args) => execFileSync('git', ['-C', goldRepo, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  const revision = goldRepo ? git(['rev-parse', '--verify', 'origin/main^{commit}']).trim() : null;
  const root = goldRepo || goldRoot;
  const paths = gitGoldCandidates();
  const customRefRe = buildReferenceMatcher(statuses);
  const references = [];
  for (const path of paths) {
    const src = revision ? git(['show', `${revision}:${path}`]) : readFileSync(join(root, path), 'utf8');
    const frontmatter = src.match(/^---\r?\n([\s\S]*?)\r?\n---\s*\r?\n/);
    if (!frontmatter || !/^status: gold\s*$/m.test(frontmatter[1])) continue;
    for (const [index, line] of src.split('\n').entries()) {
      const hits = [];
      for (const m of line.matchAll(CANONICAL_REF)) hits.push({ index: m.index, id: m[2] || m[1] });
      if (customRefRe) {
        for (const m of line.matchAll(customRefRe)) hits.push({ index: m.index, id: m[0] });
      }
      hits.sort((a, b) => a.index - b.index);
      const ids = new Set(hits.map((h) => h.id));
      for (const id of ids) {
        const status = statuses.get(id);
        if (isBinding(status)) continue;
        references.push({ path, line: index + 1, id, status: status ?? 'unknown', context: HISTORICAL.test(line) ? 'historical wording' : 'review reference' });
      }
    }
  }
  return { source: { root, revision }, references };

  function gitGoldCandidates() {
    if (!revision) return markdownFiles(root);
    try {
      return git(['grep', '--no-color', '--full-name', '--no-recurse-submodules', '-l', '-z', '-F', '-e', 'status: gold', revision, '--', '*.md'])
        .split('\0').filter(Boolean).map((item) => item.slice(revision.length + 1));
    } catch (err) {
      if (err.status === 1 && !err.stderr) return [];
      throw err;
    }
  }
}

export function audit(repo, options = {}) {
  const rulings = allRecordFiles(repo).filter((path) => path.startsWith(`${repo.rulings}/`)).map((path) => parseRulingFile(path, { root: repo.root }));
  const statuses = new Map(rulings.map(({ name, status }) => [name, status]));
  const proposals = new Set(proposalFiles(repo).map((path) => basename(path, '.md')));
  const statusFor = (id) => statuses.get(id);
  const supersession = [];
  const holds = [];
  const conflicts = [];
  const possibleOneTime = [];
  const citations = [];
  for (const ruling of rulings) {
    const { name: id, status, flags } = ruling;
    if (supersessionTarget(status)) {
      const trace = followSupersession(id, statusFor);
      if (trace.kind === 'missing-target' && proposals.has(trace.target)) trace.kind = 'proposal-target';
      if (trace.kind === 'terminal' && !isBinding(trace.status)) trace.kind = 'inactive-terminal';
      if (trace.kind !== 'terminal') supersession.push({ id, ...trace });
    } else if (status === 'superseded') {
      supersession.push({ id, kind: 'unnamed-target', chain: [id], status });
    }
    const hold = status.match(/^held by open question (\d+)$/);
    if (hold) holds.push({ id, question: Number(hold[1]) });
    const conflictFlags = flags.filter((flag) => /^(?:in-conflict|possible-conflict(?:-q\d+)?|partly-superseded(?:-q\d+)?)$/.test(flag));
    if (conflictFlags.length) conflicts.push({ id, status, flags: conflictFlags });
    if (isBinding(status) && looksLikeOneTimeApproval(ruling)) possibleOneTime.push({ id, status });
    const cites = retiredCitations(id, ruling.src, statusFor);
    if (cites.length) citations.push({ id, cites });
  }
  return { rulingCount: rulings.length, supersession, holds, conflicts, possibleOneTime, citations: citations.sort(byWeight), goldDocs: scanGoldDocs(options, statuses) };
}

export function formatAudit(report) {
  const { rulingCount, supersession, holds, conflicts, possibleOneTime, citations, goldDocs } = report;
  return [
    `Audited ${rulingCount} rulings. Findings are advisory.`,
    `${supersession.length} supersession findings`,
    ...supersession.map(({ kind, chain, status }) => `  ${kind}: ${chain.join(' -> ')}${status ? ` (${status})` : ''}`),
    `${holds.length} held rulings`,
    ...holds.map(({ id, question }) => `  ${id}: open question ${question}`),
    `${conflicts.length} rulings with conflict or partial supersession flags`,
    ...conflicts.map(({ id, status, flags }) => `  ${id} (${status}): ${flags.join(', ')}`),
    `${possibleOneTime.length} possible one-time approvals`,
    ...possibleOneTime.map(({ id }) => `  ${id}`),
    `${citations.length} rulings in force that cite a ruling no longer in force`,
    ...citations.flatMap(({ id, cites }) => cites.map((c) => `  ${id} cites ${c.id} (${describeStatus(c)}) in ${c.section}`)),
    goldDocs.source ? `${goldDocs.references.length} gold-doc references to review (${goldDocs.source.revision ?? goldDocs.source.root})` : 'Gold docs were skipped. Pass --gold-repo or --gold-root to scan them.',
    ...goldDocs.references.map(({ path, line, id, status, context }) => `  ${path}:${line}: ${id} (${status}, ${context})`),
  ].join('\n');
}
