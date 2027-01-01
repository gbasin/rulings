#!/usr/bin/env node
// rulings — git-backed immutable decision ledger & hybrid search CLI.
// Global: [--repo PATH] (or set RULINGS_REPO / DECISIONS_REPO)
//   init [dir]                     initialize a new rulings repository (rulings/, proposals/, .gitignore)
//   instructions                   print the agent instructions block for AGENTS.md / CLAUDE.md
//   bootstrap [--project DIR] [--since 30d|DATE | --all] [--agent claude,codex]   find decisions in this project's past agent sessions; prints a prompt for your agent
//   bootstrap propose <drafts.jsonl> | pending | show <ref> | accept <id>... | reject <id>...   [--no-push] [--remote R]
//   search "<subject>" [--no-model] [--json] [--limit N] [--approach NAME]   search standing rulings (default local-hybrid or rulings.config.json)
//   search-batch <queries.jsonl> --out-index F [--out-model F]   {"id","query"} lines -> {"id","hits":[ids]}
//   record <json-file|-> [--supersedes <id>] [--consulted <id>] [--force] [--allow-one-time] [--json] [--no-push] [--remote R]   record a ruling (words + the question)
//   lean <json-file|-> [--no-push] [--remote R] [--unverified]   file a lean or question back (never binds)
//   show <id>                      a ruling or proposal by id or alias
//   status <ruling> <status> [--no-push] [--remote R]   update a ruling's status header
//   audit [--json] [--gold-repo PATH | --gold-root PATH]   deterministic maintenance findings
//   check                          ruling immutability, status headers, proposal isolation, refusal scan
//   mcp                            run the stdio MCP server (same as rulings-mcp)
//   --version | --help             show version or usage
import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { join, basename, relative, resolve, sep } from 'node:path';
import { execFileSync } from 'node:child_process';
import * as L from '../src/lib/rulings.mjs';
import * as Rec from '../src/lib/record.mjs';
import * as S from '../src/lib/search.mjs';
import { notifyDaemonWarm, searchViaDaemonOrLocal } from '../src/lib/search-daemon.mjs';

const pkgVersion = () => {
  try {
    return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
};
const usageText = () => {
  const lines = readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(1);
  const out = [];
  for (const line of lines) {
    if (!line.startsWith('//')) break;
    out.push(line.replace(/^\/\/ ?/, ''));
  }
  return out.join('\n');
};

const argv = process.argv.slice(2);
if (argv.includes('mcp') && argv.indexOf('mcp') === argv.findIndex((x, i) => !x.startsWith('-') && argv[i - 1] !== '--repo')) {
  // `rulings mcp` lets a client start the server from the package's default command, for example `npx rulings mcp`.
  await import('./rulings-mcp.mjs');
  await new Promise(() => {}); // the server exits the process when stdin closes
}
const flag = (name, dflt = null) => {
  const i = argv.indexOf(name);
  if (i < 0) return dflt;
  const v = argv[i + 1];
  if (v == null || String(v).startsWith('-')) throw new Error(`${name} requires a value`);
  argv.splice(i, 2);
  return v;
};
let repoPath;
try {
  repoPath = flag('--repo') || undefined;
} catch (err) {
  console.error(err.message);
  process.exit(2);
}
if (argv[0] === '--version' || argv[0] === '-v' || argv[0] === 'version') {
  console.log(pkgVersion());
  process.exit(0);
}
if (!argv.length || argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help') {
  console.log(usageText());
  process.exit(0);
}
if (argv[0] === 'search' && (argv.includes('--help') || argv.includes('-h'))) {
  console.log('Usage: rulings search "<subject>" [--no-model] [--json] [--limit N] [--approach NAME] (default local-hybrid, or configured via rulings.config.json; approaches: local-hybrid, anthropic-hybrid, openai-hybrid, jev-hybrid, jev-triple)');
  process.exit(0);
}
if (argv[0] === 'instructions') {
  // Print the block that tells an agent when to search and record (append it to AGENTS.md or CLAUDE.md).
  process.stdout.write(readFileSync(new URL('../src/agent-instructions.md', import.meta.url), 'utf8'));
  process.exit(0);
}
if (argv[0] === 'init') {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log('Usage: rulings init [dir] [--repo dir] [--no-model]   (--no-model skips the embedding model download)');
    process.exit(0);
  }
  try {
    const target = resolve(repoPath || argv.slice(1).find((a) => !a.startsWith('-')) || process.cwd());
    mkdirSync(join(target, 'rulings'), { recursive: true });
    mkdirSync(join(target, 'proposals'), { recursive: true });
    const giPath = join(target, '.gitignore');
    if (!existsSync(giPath)) {
      writeFileSync(giPath, '.cache/\n');
    } else {
      const existing = readFileSync(giPath, 'utf8');
      if (!existing.split('\n').some((l) => l.trim() === '.cache/' || l.trim() === '.cache')) {
        const prefix = existing.trim().length ? `${existing.replace(/\n*$/, '\n')}` : '';
        writeFileSync(giPath, `${prefix}.cache/\n`);
      }
    }
    let gitInited = false;
    let inGit = existsSync(join(target, '.git'));
    if (!inGit) {
      try {
        execFileSync('git', ['-C', target, 'rev-parse', '--git-dir'], { stdio: 'ignore' });
        inGit = true;
      } catch {}
    }
    if (!inGit) {
      try { execFileSync('git', ['-C', target, 'init', '-q', '-b', 'main'], { stdio: 'ignore' }); }
      catch { execFileSync('git', ['-C', target, 'init', '-q'], { stdio: 'ignore' }); }
      gitInited = true;
    }
    const quotedTarget = /\s/.test(target) ? JSON.stringify(target) : target;
    console.log(`Initialized rulings repository at ${target}${gitInited ? ' (git initialized)' : ''}.`);
    // Fetch the embedding model now, while someone is watching, so the first agent search is fast.
    const skipModel = argv.includes('--no-model') || process.env.RULINGS_EMBED_LOCAL_ONLY === '1' || Boolean(process.env.RULINGS_EMBED_CALL);
    if (!skipModel) {
      try {
        const { prefetchModel, resolveEmbedModel } = await import('../src/lib/embed.mjs');
        const tty = process.stderr.isTTY;
        let last = -1;
        let shown = false;
        const res = await prefetchModel({
          onProgress: (e) => {
            if (e?.status !== 'progress' || !/\.onnx$/.test(String(e.file || '')) || !e.total) return;
            const pct = Math.floor((e.loaded / e.total) * 100);
            const step = tty ? pct : Math.floor(pct / 25) * 25;
            if (step === last) return;
            last = step;
            shown = true;
            const line = `Downloading embedding model ${resolveEmbedModel()}: ${step}% of ${Math.round(e.total / 1e6)} MB`;
            process.stderr.write(tty ? `\r${line}` : `${line}\n`);
          },
        });
        if (shown && tty) process.stderr.write('\n');
        console.log(res.alreadyCached && !shown ? `Embedding model already in ${res.cacheDir}.` : `Embedding model saved to ${res.cacheDir}.`);
      } catch (err) {
        console.error(`Could not download the embedding model (${String(err?.message || err).split('\n')[0]}). Keyword search still works; the model downloads on the first full search.`);
      }
    }
    console.log([
      'Next:',
      '  git add .gitignore && git commit -m "Initialize rulings"',
      `  claude mcp add rulings -- rulings-mcp --repo ${quotedTarget}    # Claude Code`,
      `  codex mcp add rulings -- rulings-mcp --repo ${quotedTarget}     # Codex`,
      '  rulings instructions >> AGENTS.md                               # in each project: tell agents when to search and record',
      `  rulings --repo ${quotedTarget} bootstrap                        # in each project: find decisions in past agent sessions`,
      'Optional: search is local and free. To add Jev reranking (needs a TypeSafe key), see https://github.com/gbasin/rulings#the-search-setup-i-use',
    ].join('\n'));
    process.exit(0);
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
}
const r = L.repo(repoPath);
if (!existsSync(r.rulings)) {
  console.error(`${r.root} is not a rulings repository (no rulings/ folder). Run "rulings init", or set RULINGS_REPO or --repo.`);
  process.exit(2);
}
const readArg = (p) => (p === '-' ? readFileSync(0, 'utf8') : readFileSync(p, 'utf8'));
process.stdout.on('error', (e) => { if (e.code === 'EPIPE') process.exit(0); throw e; });
const out = (s) => process.stdout.write(s.endsWith('\n') ? s : s + '\n');

const [cmd, ...rest] = argv;
const bool = (name) => { const i = rest.indexOf(name); if (i < 0) return false; rest.splice(i, 1); return true; };
const rflag = (name, dflt = null) => {
  const i = rest.indexOf(name);
  if (i < 0) return dflt;
  const v = rest[i + 1];
  if (v == null || String(v).startsWith('-')) throw new Error(`${name} requires a value`);
  rest.splice(i, 2);
  return v;
};
const rflags = (name) => { const out = []; for (let i; (i = rest.indexOf(name)) >= 0; ) { const v = rest[i + 1]; if (v == null || String(v).startsWith('-')) throw new Error(`${name} requires a value`); rest.splice(i, 2); for (const item of String(v).split(',')) if (item.trim()) out.push(item.trim()); } return out; };
try {
  switch (cmd) {
    case 'record': case 'lean': {
      const noPush = bool('--no-push'); const remote = rflag('--remote', 'origin'); bool('--no-check'); const unverified = bool('--unverified');
      const allowOneTime = bool('--allow-one-time');
      const force = bool('--force');
      const json = bool('--json');
      const hasSupersedesFlag = rest.includes('--supersedes');
      if (cmd === 'lean' && hasSupersedesFlag) {
        throw new Error('a lean cannot supersede a binding ruling');
      }
      const consulted = cmd === 'record' ? rflags('--consulted') : [];
      const supersedeFlags = cmd === 'record' ? rflags('--supersedes') : [];
      if (!rest[0] && process.stdin.isTTY) throw new Error(`${cmd} requires a <json-file|-> argument`);
      const rec = JSON.parse(readArg(rest[0] || '-'));
      if (cmd === 'lean' && (Array.isArray(rec.supersedes) ? rec.supersedes.length > 0 : Boolean(rec.supersedes))) {
        throw new Error('a lean cannot supersede a binding ruling');
      }
      const optErr = Rec.validateOptions(rec);
      if (optErr) throw new Error(optErr);
      if (cmd === 'record') {
        const missing = Rec.validate(rec, { allowOneTime });
        if (missing.length) { console.error(`not recorded: missing ${missing.join('; ')}\n${Rec.LEAN_HINT}`); process.exit(3); }
        if (!allowOneTime) {
          const { checkOneTimeGate } = await import('../src/lib/gate.mjs');
          const gate = await checkOneTimeGate(rec, { repo: r });
          if (gate.oneTime) {
            console.error(`not recorded: one-time approval belongs on the PR, Issue, or transcript, not in standing rulings (${gate.reason}; pass --allow-one-time to override)\n${Rec.LEAN_HINT}`);
            process.exit(3);
          }
        }
      } else if (!String(rec.words || '').trim()) { console.error('a lean still needs verbatim words'); process.exit(3); }
      const rawSupersedes = cmd === 'record'
        ? [...supersedeFlags, ...(Array.isArray(rec.supersedes) ? rec.supersedes : rec.supersedes ? [rec.supersedes] : [])]
        : [];
      const targetIds = [];
      const targetPaths = [];
      for (const rawId of new Set(rawSupersedes.map((s) => String(s).trim()).filter(Boolean))) {
        const tp = Rec.findRecord(r, rawId);
        if (!tp || !tp.startsWith(r.rulings + sep)) {
          console.error(`cannot supersede unknown ruling ${rawId}`);
          process.exit(1);
        }
        targetIds.push(basename(tp, '.md'));
        targetPaths.push(tp);
      }
      let pushed = 'not pushed (--no-push)';
      const { id, path } = Rec.withRepoLock(r, () => {
        const nextId = cmd === 'record' ? Rec.rulingId(rec) : null;
        const snapshots = new Map();
        for (let i = 0; i < targetIds.length; i++) {
          const tid = targetIds[i];
          const tp = targetPaths[i];
          if (tid === nextId) throw new Error(`ruling ${nextId} cannot supersede itself`);
          const orig = readFileSync(tp, 'utf8');
          const { header } = L.splitRuling(orig);
          const curStatus = header.split('\n')[0].replace(/^status:\s*/, '');
          if (!force && !L.isBinding(curStatus)) {
            throw new Error(`cannot supersede ${tid}: current status is "${curStatus}" (only "in force" or "conditional" rulings may be superseded without --force)`);
          }
          snapshots.set(tp, orig);
        }
        let w = null;
        try {
          w = Rec.writeRecord(r, rec, cmd === 'lean' ? (unverified ? { dir: join(r.root, 'proposals', 'unverified-quote'), lean: true, unverified: true } : { dir: join(r.root, 'proposals', 'leans'), lean: true }) : {});
          for (const tid of targetIds) L.setRulingStatus(r, tid, `superseded by ${w.id}`);
          const msg = targetIds.length
            ? `Ruling ${w.id} (supersedes ${targetIds.join(', ')})`
            : `${cmd === 'lean' ? 'Lean' : 'Ruling'} ${w.id}`;
          Rec.commitPaths(r, [w.path, ...targetPaths], msg);
        } catch (err) {
          if (w?.path) { try { unlinkSync(w.path); } catch {} }
          for (const [tp, orig] of snapshots) { try { L.atomicWrite(tp, orig); } catch {} }
          try { execFileSync('git', ['-C', r.root, 'reset', '-q', '--', ...(w?.path ? [w.path] : []), ...targetPaths], { stdio: 'ignore' }); } catch {}
          throw err;
        }
        if (!noPush) {
          try {
            const p = Rec.pushWithRetry(r, { remote, verify: () => targetIds.forEach((id) => L.assertSupersession(r, id)) });
            pushed = p.noRemote ? `not pushed (no "${remote}" remote; local only)` : `pushed to ${remote} (${p.attempts} attempt${p.attempts > 1 ? 's' : ''})`;
          } catch (err) {
            throw new Error(`${cmd === 'lean' ? 'lean' : 'ruling'} ${w.id} committed locally, push failed: ${err.message}`);
          }
        }
        return w;
      });
      const relPath = relative(r.root, path);
      notifyDaemonWarm(r);
      let reviewData = null;
      let reviewError = null;
      if (cmd === 'record' && !rec.withdrawn) {
        try {
          const { captureReviewData } = await import('../src/lib/capture-review.mjs');
          const active = S.buildIndex(r, undefined, { captureDate: rec.date });
          reviewData = captureReviewData(active, id, consulted);
        } catch (error) {
          reviewError = error;
        }
      }
      const { citingReview, formatCitingReview, formatCitingReviewSummary } = await import('../src/lib/citations.mjs');
      const citing = citingReview(r, targetIds);
      if (json) {
        out(JSON.stringify({
          id,
          path: relPath,
          superseded: targetIds,
          pushed,
          ...(citing ? { citingReview: citing } : {}),
          captureReview: reviewError ? { error: reviewError.message, leads: [] } : reviewData,
        }, null, 2));
        if (citing) console.error(formatCitingReviewSummary(citing));
        break;
      }
      const supNote = targetIds.length ? ` (superseded ${targetIds.join(', ')})` : '';
      out(`${cmd === 'lean' ? 'lean' : 'ruling'} ${id} recorded at ${relPath}${supNote}, committed, ${pushed}`);
      if (citing) console.error(formatCitingReview(citing));
      if (reviewError) {
        console.error(`Ruling recorded. Local review unavailable: ${reviewError.message}`);
      } else if (reviewData?.leads.length) {
        console.error([reviewData.instructions, ...reviewData.leads.map((lead) => lead.snippet)].join('\n'));
      }
      break;
    }
    case 'bootstrap': {
      const B = await import('../src/lib/bootstrap.mjs');
      const usage = 'Usage: rulings bootstrap [--project DIR]... [--since 30d|8w|6m|YYYY-MM-DD | --all] [--agent claude,codex]\n       rulings bootstrap propose <drafts.jsonl> [--decider NAME] | pending | show <ref> | accept <id>... | reject <id>...';
      if (bool('--help') || bool('-h')) { out(usage); break; }
      const noPush = bool('--no-push'); const remote = rflag('--remote', 'origin');
      const push = () => {
        if (noPush) return 'not pushed (--no-push)';
        const p = Rec.withRepoLock(r, () => Rec.pushWithRetry(r, { remote }));
        return p.noRemote ? `not pushed (no "${remote}" remote; local only)` : `pushed to ${remote}`;
      };
      const line = ({ id, rec }) => `${id} | ${rec.date} | ${rec.reading || rec.words.replace(/\s+/g, ' ').slice(0, 160)}`;
      const sub = ['propose', 'pending', 'show', 'accept', 'reject'].includes(rest[0]) ? rest.shift() : 'scan';
      if (sub === 'pending') {
        const items = B.pending(r);
        out(items.length ? items.map(line).join('\n') : 'No unconfirmed bootstrap proposals.');
        break;
      }
      if (sub === 'show') {
        const entry = B.readEntries(r).find((e) => e.ref === rest[0]);
        if (!entry) { console.error(`no entry ${rest[0]}`); process.exit(1); }
        out(B.renderEntry(entry, { full: true }));
        break;
      }
      if (sub === 'propose') {
        const decider = rflag('--decider');
        if (!rest[0]) throw new Error('bootstrap propose requires a <drafts.jsonl|-> argument');
        const drafts = readArg(rest[0]).split('\n').map((l, i) => [l.trim(), i + 1]).filter(([l]) => l).map(([l, n]) => { try { return JSON.parse(l); } catch { throw new Error(`line ${n} is not valid JSON; nothing was filed`); } });
        const { filed, rejected } = B.propose(r, drafts, { decider });
        for (const f of filed) out(line(f));
        for (const x of rejected) console.error(`refused ${x.ref}: ${x.reason}`);
        out(`${filed.length} proposed, ${rejected.length} refused. Proposals never bind until you accept them.${filed.length ? ` Committed, ${push()}.` : ''}`);
        if (rejected.length) process.exitCode = 3;
        break;
      }
      if (sub === 'accept' || sub === 'reject') {
        if (!rest.length || rest.some((a) => a.startsWith('-'))) throw new Error(`bootstrap ${sub} requires proposal ids`);
        const done = B.settle(r, rest, { accept: sub === 'accept' });
        for (const d of done) out(sub === 'accept' ? `ruling ${d.id} recorded at ${d.path}` : `dropped ${d.id}`);
        out(`${done.length} ${sub === 'accept' ? 'confirmed' : 'dropped'}, committed, ${push()}`);
        break;
      }
      const dirs = rflags('--project'); const all = bool('--all'); const sinceArg = rflag('--since');
      const agents = rflags('--agent');
      if (rest.length) throw new Error(`unexpected argument: ${rest[0]}\n${usage}`);
      if (all && sinceArg) throw new Error('use --since or --all, not both');
      const unknown = agents.filter((a) => !B.AGENTS.includes(a));
      if (unknown.length) throw new Error(`unknown agent ${unknown[0]} (supported: ${B.AGENTS.join(', ')})`);
      const project = (dirs.length ? dirs : [process.cwd()]).map((d) => resolve(d));
      const entries = await B.collect({ dirs: project, since: all ? 0 : B.parseSince(sinceArg || '30d'), agents: agents.length ? agents : B.AGENTS });
      const span = all ? 'all history' : `since ${sinceArg || '30d'}`;
      if (!entries.length) {
        out(`Found no answers from you in Claude Code or Codex sessions for ${project.join(', ')} (${span}).\nRun this in the project folder or pass --project. Pass --all to look further back. If the project folder was moved, also pass its old path with a second --project.`);
        break;
      }
      const batches = B.writeScan(r, entries);
      const tokens = Math.round(batches.reduce((n, b) => n + b.chars, 0) / 4000);
      const fits = B.fittingDays(entries);
      const count = new Set(entries.map((e) => e.session)).size;
      console.error([
        `Found ${entries.length} answers in ${count} session${count === 1 ? '' : 's'} for ${project.join(', ')} (${span}; ${entries.at(-1).date} to ${entries[0].date}).`,
        `Your agent will read about ${tokens}k tokens.${fits ? ` That is more than one session can read well. Start with --since ${fits}d (about 150k tokens).` : ''}`,
        'The extract stays in the ledger\'s .cache folder and is not committed.',
        ...(process.stdout.isTTY ? ['', 'Give the prompt below to your agent:', ''] : []),
      ].join('\n'));
      const sh = (s) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`);
      const self = `rulings --repo ${sh(r.root)}`;
      out(readFileSync(new URL('../src/bootstrap-instructions.md', import.meta.url), 'utf8')
        .replaceAll('{{LEDGER}}', r.root).replaceAll('{{DIR}}', B.workDir(r)).replaceAll('{{RULINGS}}', self).replaceAll('{{CMD}}', `${self} bootstrap`)
        .replaceAll('{{BATCHES}}', batches.length === 1 ? 'batch-001.md' : `${batches.length} files (batch-001.md to batch-${String(batches.length).padStart(3, '0')}.md)`));
      break;
    }
    case 'search': {
      const noModel = bool('--no-model'); const json = bool('--json'); const limit = Number(rflag('--limit', 60));
      const explicitApproach = rest.includes('--approach') || Boolean(process.env.RULINGS_SEARCH_APPROACH || process.env.LAW_SEARCH_APPROACH);
      const approach = rflag('--approach', S.defaultApproach(r));
      if (!approach || !rest.join(' ').trim()) throw new Error('Provide a search subject and a valid approach');
      if (noModel) { const res = await S.search(r, rest.join(' '), { limit }); out(json ? JSON.stringify(res) : S.formatResult(res)); break; }
      let res;
      try { res = await searchViaDaemonOrLocal(r, rest.join(' '), { approach, explicitApproach }); }
      catch (e) { if (!e.failures) throw e; console.error(S.formatIncomplete(e)); if (json) out(JSON.stringify({ query: rest.join(' '), error: e.message, failures: e.failures, wordMatches: e.partial?.wordMatches })); process.exit(4); }
      out(json ? JSON.stringify({ ...res, groups: res.groups.map((g) => ({ label: g.label, conflict: g.conflict, ids: g.ids, decides: Object.fromEntries(g.hits.map((h) => [h.name, h.decides])), partials: g.hits.flatMap((h) => h.partials || []) })) }) : S.formatDeep(res));
      break;
    }
    case 'search-batch': {
      const explicitApproach = rest.includes('--approach') || Boolean(process.env.RULINGS_SEARCH_APPROACH || process.env.LAW_SEARCH_APPROACH);
      const approach = rflag('--approach', S.defaultApproach(r));
      if (!approach) throw new Error('Provide a valid approach');
      const outIndex = rflag('--out-index'); const outModel = rflag('--out-model');
      const lines = readFileSync(rest[0], 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
      const wi = []; const wm = []; let failedQueries = 0;
      for (const q of lines) {
        if (outIndex) wi.push(JSON.stringify({ id: q.id, hits: (await S.search(r, q.query, {})).ordered }));
        if (outModel) {
          try {
            const d = await searchViaDaemonOrLocal(r, q.query, { approach, explicitApproach });
            const { ranking, wordMatches, candidates, candidatesCapped, maxCandidates, confirmed, calls, cost, ms, stage0, cached, exactId, fallbackFrom } = d;
            const preview = ranking ? { ranking, wordMatches, candidates, candidatesCapped, maxCandidates, confirmed, calls, cost, ms, ...(stage0 ? { stage0 } : {}), ...(cached ? { cached } : {}), ...(exactId ? { exactId } : {}), ...(fallbackFrom ? { fallbackFrom } : {}) } : {};
            wm.push(JSON.stringify({ id: q.id, hits: d.ordered, held: d.heldIds, ...preview }));
          }
          catch (e) { if (!e.failures) throw e; failedQueries++; wm.push(JSON.stringify({ id: q.id, error: e.message, wordMatches: e.partial?.wordMatches })); }
        }
      }
      if (outIndex) writeFileSync(outIndex, wi.join('\n') + '\n');
      if (outModel) writeFileSync(outModel, wm.join('\n') + '\n');
      out(`${lines.length} queries${outIndex ? `; index-only -> ${outIndex}` : ''}${outModel ? `; model -> ${outModel}` : ''}${failedQueries ? `; ${failedQueries} INCOMPLETE (recorded with "error", not as empty hits)` : ''}`);
      if (failedQueries) process.exit(4);
      break;
    }
    case 'show': {
      const p = Rec.findRecord(r, rest[0]); if (!p) { console.error(`no ruling or proposal ${rest[0]}`); process.exit(1); }
      const original = readFileSync(p, 'utf8');
      const correction = L.captureCorrectionPath(basename(p, '.md'));
      const corrected = correction && existsSync(join(r.root, correction)) ? readFileSync(join(r.root, correction), 'utf8') : null;
      const { readPartialSupersessions } = await import('../src/lib/partials.mjs');
      const id = basename(p, '.md');
      const partials = readPartialSupersessions(r).filter(({ source, replacement }) => source === id || replacement === id);
      const excerpts = partials.map(({ source, replacement, excerpts, active }) => [
        `## Partial supersession: ${source} → ${replacement} (${active ? 'active' : 'historical'}; surviving words from ${source}, computed now, not part of this record)`,
        ...excerpts.map((excerpt) => `> ${excerpt}`),
      ].join('\n\n'));
      const { citationNotice, formatShow } = await import('../src/lib/citations.mjs');
      out(formatShow(original, { corrected, excerpts, notice: citationNotice(r, id, original) }));
      break;
    }
    case 'status': {
      const noPush = bool('--no-push'); const remote = rflag('--remote', 'origin');
      const p = Rec.findRecord(r, rest[0]);
      if (!p || !p.startsWith(r.rulings + sep)) { console.error(`no ruling ${rest[0]}`); process.exit(1); }
      const id = basename(p, '.md');
      const status = rest.slice(1).join(' ');
      let outcome = 'unchanged';
      Rec.withRepoLock(r, () => {
        L.setRulingStatus(r, id, status);
        const committed = Rec.commitPaths(r, [p], `Status ${id}: ${status}`);
        if (committed) {
          if (noPush) outcome = 'committed, not pushed (--no-push)';
          else {
            try {
              const push = Rec.pushWithRetry(r, { remote, verify: () => L.assertSupersession(r, id) });
              outcome = push.noRemote ? `committed, not pushed (no "${remote}" remote; local only)` : `committed, pushed to ${remote} (${push.attempts} attempt${push.attempts > 1 ? 's' : ''})`;
            } catch (err) {
              throw new Error(`ruling ${id} status committed locally, push failed: ${err.message}`);
            }
          }
        }
      });
      notifyDaemonWarm(r);
      out(`ruling ${id}: ${status}, ${outcome}`);
      if (L.isRetired(status)) {
        const { citingReview, formatCitingReview } = await import('../src/lib/citations.mjs');
        const citing = formatCitingReview(citingReview(r, [id]));
        if (citing) console.error(citing);
      }
      break;
    }
    case 'audit': {
      const json = bool('--json');
      for (const name of ['--gold-repo', '--gold-root']) {
        const i = rest.indexOf(name);
        if (i >= 0 && (!rest[i + 1] || rest[i + 1].startsWith('-'))) throw new Error(`${name} requires a path`);
      }
      const goldRepo = rflag('--gold-repo');
      const goldRoot = rflag('--gold-root');
      if (rest.length) throw new Error(`unexpected audit argument: ${rest[0]}`);
      const { audit, formatAudit } = await import('../src/lib/audit.mjs');
      const report = audit(r, { goldRepo, goldRoot });
      out(json ? JSON.stringify(report, null, 2) : formatAudit(report));
      break;
    }
    case 'check': {
      const errs = L.check(r);
      if (errs.length) { for (const e of errs) console.error('check: ' + e); process.exit(1); }
      out('check: ok'); break;
    }
    default: out(usageText());
  }
} catch (e) { console.error(e.message); process.exit(2); }
