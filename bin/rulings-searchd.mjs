#!/usr/bin/env node
// Local idle-timeout Unix-socket search worker for a single rulings repository.
// Spawned lazily by search-daemon.mjs; exits automatically after idle timeout (default 30m).
import { createSearchDaemonServer } from '../src/lib/search-daemon.mjs';

function argValue(argv, name) {
  const idx = argv.indexOf(name);
  if (idx < 0) return null;
  const val = argv[idx + 1];
  return val && !val.startsWith('-') ? val : null;
}

const argv = process.argv.slice(2);
const repoRoot = argValue(argv, '--repo') || process.env.RULINGS_REPO || process.env.DECISIONS_REPO || process.cwd();
const sockDir = argValue(argv, '--sock-dir');
const sockPath = argValue(argv, '--sock');
const metaPath = argValue(argv, '--meta');

const daemon = createSearchDaemonServer({
  repoRoot,
  sockDir: sockDir || undefined,
  sockPath: sockPath || undefined,
  metaPath: metaPath || undefined,
  onExit: () => process.exit(0),
});

let shuttingDown = false;
const handleSignal = () => {
  if (shuttingDown) {
    try { daemon.cleanupFiles(); } catch {}
    process.exit(0);
  }
  shuttingDown = true;
  void daemon.shutdown();
};
process.on('SIGTERM', handleSignal);
process.on('SIGINT', handleSignal);
process.on('uncaughtException', (err) => {
  try { daemon.cleanupFiles(); } catch {}
  process.stderr.write(`rulings-searchd fatal: ${err?.stack || err}\n`);
  process.exit(1);
});

try {
  await daemon.start();
} catch (err) {
  try { daemon.cleanupFiles(); } catch {}
  process.stderr.write(`rulings-searchd failed to start: ${err?.message || err}\n`);
  process.exit(1);
}
