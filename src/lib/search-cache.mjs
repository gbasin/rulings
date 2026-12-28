// Content-addressed LRU query cache and exact-ID fast-path resolver for decisions search.
// Clean, storage-agnostic core.
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const SEARCH_CACHE_VERSION = 2;
export const DEFAULT_CACHE_MAX_ENTRIES = 500;

export function normalizeQuery(query) {
  return String(query || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

// Compute a deterministic content fingerprint of the loaded search index.
// Any added/edited ruling, status change, correction summary edit, or partial supersession
// changes the fingerprint and automatically invalidates cached search results.
export function corpusFingerprint(idx) {
  const h = createHash('sha256');
  h.update(`v=${idx.version || 0}\nn=${idx.n || 0}\nc=${idx.corrCount || 0}\n`);
  h.update(JSON.stringify(idx.partials || []));
  h.update('\n');
  const sortedDocs = [...(idx.docs || [])].sort((a, b) => {
    const ka = a.path || a.name || '';
    const kb = b.path || b.name || '';
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  for (const d of sortedDocs) {
    h.update([
      d.name || '',
      d.status || '',
      d.disposition || '',
      d.group || '',
      d.date || '',
      d.words || '',
      d.question || '',
      d.statement || '',
      d.pickedOption || '',
      d.correctionSummary || '',
    ].join('\u0000'));
    h.update('\u0001');
  }
  return h.digest('hex').slice(0, 32);
}

export function cacheKey({ fingerprint, query, approach, maxCandidates, extra = '' }) {
  return createHash('sha256')
    .update([fingerprint, normalizeQuery(query), String(approach || ''), String(maxCandidates ?? ''), String(extra)].join('\u0000'))
    .digest('hex');
}

export function isCacheEnabled() {
  const env = process.env.RULINGS_SEARCH_CACHE;
  if (env === '0' || env === 'off' || env === 'false') return false;
  return true;
}

function cachePath(cacheDir) {
  return join(cacheDir, 'search-cache.json');
}

function loadStore(cacheDir) {
  const p = cachePath(cacheDir);
  if (!existsSync(p)) return { version: SEARCH_CACHE_VERSION, entries: {} };
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8'));
    if (parsed?.version !== SEARCH_CACHE_VERSION || !parsed.entries || typeof parsed.entries !== 'object' || Array.isArray(parsed.entries)) {
      return { version: SEARCH_CACHE_VERSION, entries: {} };
    }
    return parsed;
  } catch {
    return { version: SEARCH_CACHE_VERSION, entries: {} };
  }
}

function saveStore(cacheDir, store) {
  mkdirSync(cacheDir, { recursive: true });
  const p = cachePath(cacheDir);
  const tmp = `${p}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, JSON.stringify(store), { flag: 'wx' });
  renameSync(tmp, p);
}

export function getCachedResult(cacheDir, key, { force = false } = {}) {
  if (!cacheDir || (!force && !isCacheEnabled())) return null;
  const store = loadStore(cacheDir);
  const item = store.entries[key];
  if (!item || !item.value) return null;
  return item.value;
}

export function compactSearchResult(res) {
  const shrinkHit = (h) => ({
    name: h.name,
    ...(h.decides != null ? { decides: h.decides } : {}),
    ...(h.grade != null ? { grade: h.grade } : {}),
  });
  return {
    ...res,
    groups: (res.groups || []).map((g) => ({ ...g, hits: (g.hits || []).map(shrinkHit) })),
    held: (res.held || []).map((g) => ({ ...g, hits: (g.hits || []).map(shrinkHit) })),
    nonBinding: (res.nonBinding || []).map((g) => ({ ...g, hits: (g.hits || []).map((h) => ({ name: h.name })) })),
  };
}

export function hydrateSearchResult(cached, byName) {
  if (!cached || typeof cached !== 'object') return null;
  const expandHit = (h) => {
    const doc = byName.get(h?.name);
    if (!doc) return null;
    return { ...doc, decides: h.decides ?? null, grade: h.grade ?? null };
  };
  const expandNonBinding = (h) => byName.get(h?.name) || null;
  const groups = [];
  for (const g of cached.groups || []) {
    const hits = (g.hits || []).map(expandHit);
    if (hits.some((h) => !h)) return null;
    groups.push({ ...g, hits });
  }
  const held = [];
  for (const g of cached.held || []) {
    const hits = (g.hits || []).map(expandHit);
    if (hits.some((h) => !h)) return null;
    held.push({ ...g, hits });
  }
  const nonBinding = [];
  for (const g of cached.nonBinding || []) {
    const hits = (g.hits || []).map(expandNonBinding);
    if (hits.some((h) => !h)) return null;
    nonBinding.push({ ...g, hits });
  }
  return { ...cached, groups, held, nonBinding };
}

export function setCachedResult(cacheDir, key, value, { maxEntries = Number(process.env.RULINGS_SEARCH_CACHE_MAX || DEFAULT_CACHE_MAX_ENTRIES), fingerprint = null, force = false } = {}) {
  if (!cacheDir || (!force && !isCacheEnabled())) return false;
  const store = loadStore(cacheDir);
  if (fingerprint) {
    for (const [k, entry] of Object.entries(store.entries)) {
      if (entry?.fingerprint && entry.fingerprint !== fingerprint) delete store.entries[k];
    }
  }
  store.entries[key] = { at: Date.now(), ...(fingerprint ? { fingerprint } : {}), value };
  const keys = Object.keys(store.entries);
  if (maxEntries > 0 && keys.length > maxEntries) {
    keys.sort((a, b) => (store.entries[a]?.at || 0) - (store.entries[b]?.at || 0));
    const drop = keys.length - maxEntries;
    for (let i = 0; i < drop; i++) delete store.entries[keys[i]];
  }
  try {
    saveStore(cacheDir, store);
    return true;
  } catch {
    return false;
  }
}

// Resolve an exact ruling ID or alias query locally without invoking any remote model or embedding runtime.
const SINGLE_TOKEN_QUERY_RE = /^\S{1,120}$/;

export function resolveExactId(docs, query) {
  const raw = String(query || '').trim();
  if (!raw || !SINGLE_TOKEN_QUERY_RE.test(raw)) return null;
  const rawLower = raw.toLowerCase();

  const matchSet = (targets) => {
    for (const d of docs) if (targets.has(String(d.name || ''))) return d;
    for (const d of docs) if (targets.has(String(d.name || '').toLowerCase())) return d;
    for (const d of docs) {
      for (const a of d.aliases || []) {
        const alias = String(a || '').trim();
        if (alias && targets.has(alias)) return d;
      }
    }
    for (const d of docs) {
      for (const a of d.aliases || []) {
        const alias = String(a || '').trim();
        if (alias && targets.has(alias.toLowerCase())) return d;
      }
    }
    return null;
  };

  // Priority 1 & 2: exact-case canonical name, case-insensitive name, exact-case alias, case-insensitive alias.
  for (const d of docs) if (String(d.name || '') === raw) return d;
  for (const d of docs) if (String(d.name || '').toLowerCase() === rawLower) return d;
  for (const d of docs) {
    for (const a of d.aliases || []) {
      const alias = String(a || '').trim();
      if (alias && alias === raw) return d;
    }
  }
  for (const d of docs) {
    for (const a of d.aliases || []) {
      const alias = String(a || '').trim();
      if (alias && alias.toLowerCase() === rawLower) return d;
    }
  }

  // Priority 3: explicit prefix/delimiter normalization only (#series:id <-> series:id <-> series-id), never stripping prefix.
  const norm = new Set();
  if (raw.includes(':')) {
    const bareColon = raw.replace(/^#/, '');
    const colonHyphen = bareColon.replace(/:/g, '-');
    for (const v of [colonHyphen, `#${bareColon}`, bareColon]) {
      if (v !== raw) { norm.add(v); norm.add(v.toLowerCase()); }
    }
  } else {
    const m = raw.match(/^([^:#-]+)-(.+)$/);
    if (m) {
      for (const v of [`#${m[1]}:${m[2]}`, `${m[1]}:${m[2]}`]) {
        norm.add(v); norm.add(v.toLowerCase());
      }
    }
  }
  if (!norm.size) return null;
  return matchSet(norm);
}
