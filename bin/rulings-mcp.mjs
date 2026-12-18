#!/usr/bin/env node
// Zero-daemon, lazy-loaded stdio MCP server for a rulings repository.
// Usage: rulings-mcp [--repo PATH]   (or set RULINGS_REPO / DECISIONS_REPO)
import { createInterface } from 'node:readline';
import { format } from 'node:util';
import { createMcpServer } from '../src/lib/mcp-core.mjs';

// Reserve stdout strictly for JSON-RPC frames; route any incidental console or stdout logs to stderr.
const rawWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = process.stderr.write.bind(process.stderr);
const logToStderr = (...args) => {
  process.stderr.write(format(...args) + '\n');
};
console.log = logToStderr;
console.info = logToStderr;
console.debug = logToStderr;
console.warn = logToStderr;

process.stdout.on('error', (err) => {
  if (err?.code === 'EPIPE') process.exit(0);
  throw err;
});

function resolveRepoRoot(argv) {
  const idx = argv.indexOf('--repo');
  if (idx >= 0) {
    const val = argv[idx + 1];
    if (!val || val.startsWith('-')) {
      process.stderr.write('--repo requires a directory path\n');
      process.exit(2);
    }
    return val;
  }
  if (process.env.RULINGS_REPO) return process.env.RULINGS_REPO;
  if (process.env.DECISIONS_REPO) return process.env.DECISIONS_REPO;
  return process.cwd();
}

const repoRoot = resolveRepoRoot(process.argv.slice(2));
let pendingDrain = Promise.resolve();
const server = createMcpServer({
  repoRoot,
  writeFrame: (frame) => {
    const line = JSON.stringify(frame) + '\n';
    if (!rawWrite(line)) {
      pendingDrain = pendingDrain.then(() => new Promise((resolve) => process.stdout.once('drain', resolve)));
    }
  },
});

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let chain = Promise.resolve();

rl.on('line', (line) => {
  chain = chain.then(() => server.handleLine(line)).catch((err) => {
    process.stderr.write(`mcp error: ${err?.stack || err}\n`);
  });
});

rl.on('close', () => {
  chain
    .finally(() => server.shutdown?.())
    .then(() => pendingDrain)
    .finally(() => {
      rawWrite('', () => process.exit(0));
    });
});
