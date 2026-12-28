// Local ONNX embedding store, exact cosine search, and Reciprocal Rank Fusion (RRF).
// Clean, storage-agnostic core.
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

// Cache version 2 binds meta to binSha256 so torn two-file writes are never trusted.
export const EMBED_CACHE_VERSION = 2;
export const DEFAULT_EMBED_MODEL = 'nomic-ai/nomic-embed-text-v1.5';

export const MODEL_SPECS = {
  'Xenova/bge-small-en-v1.5': {
    pooling: 'cls',
    dtype: 'fp32',
    queryPrefix: 'Represent this sentence for searching relevant passages: ',
    docPrefix: '',
  },
  'Xenova/bge-base-en-v1.5': {
    pooling: 'cls',
    dtype: 'fp32',
    queryPrefix: 'Represent this sentence for searching relevant passages: ',
    docPrefix: '',
  },
  'Xenova/bge-large-en-v1.5': {
    pooling: 'cls',
    dtype: 'fp32',
    queryPrefix: 'Represent this sentence for searching relevant passages: ',
    docPrefix: '',
  },
  'Xenova/bge-m3': {
    pooling: 'cls',
    dtype: 'q8',
    queryPrefix: '',
    docPrefix: '',
  },
  'nomic-ai/nomic-embed-text-v1.5': {
    pooling: 'mean',
    dtype: 'fp32',
    queryPrefix: 'search_query: ',
    docPrefix: 'search_document: ',
  },
  'Snowflake/snowflake-arctic-embed-m-v1.5': {
    pooling: 'cls',
    dtype: 'fp32',
    queryPrefix: 'Represent this sentence for searching relevant passages: ',
    docPrefix: '',
  },
  'mixedbread-ai/mxbai-embed-large-v1': {
    pooling: 'cls',
    dtype: 'fp32',
    queryPrefix: 'Represent this sentence for searching relevant passages: ',
    docPrefix: '',
  },
  'onnx-community/Qwen3-Embedding-0.6B-ONNX': {
    pooling: 'last_token',
    dtype: 'q8',
    queryPrefix: 'Instruct: Given a web search query, retrieve relevant passages that answer the query\nQuery: ',
    docPrefix: '',
  },
};

export function resolveEmbedModel(override = null) {
  return override || process.env.RULINGS_EMBED_MODEL || DEFAULT_EMBED_MODEL;
}

export function modelSpec(model, { dtype = null } = {}) {
  const base = MODEL_SPECS[model] || { pooling: 'mean', dtype: 'q8', queryPrefix: '', docPrefix: '' };
  return {
    ...base,
    dtype: dtype || process.env.RULINGS_EMBED_DTYPE || base.dtype,
  };
}

export function defaultModelCacheDir() {
  if (process.env.RULINGS_MODEL_CACHE_DIR) return process.env.RULINGS_MODEL_CACHE_DIR;
  return join(homedir(), '.cache', 'rulings', 'models');
}

const one = (s, n) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

const headTail = (s, max = 600, head = 360, tail = 220) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  return `${t.slice(0, head).trimEnd()} … ${t.slice(-tail).trimStart()}`;
};

// Build canonical text for embedding a record.
// Modes:
//   'rich'   - includes topic, question, statement, words, picked option, correction summary, and partial excerpts
//   'digest' - mirrors Jev digest format (statement || question + words + picked + correction + partials)
export function formatEmbedText(doc, mode = 'rich') {
  const partialExcerpts = Array.isArray(doc.partials)
    ? doc.partials.flatMap((p) => (Array.isArray(p.excerpts) ? p.excerpts : [])).map((e) => one(e, 240)).filter(Boolean)
    : [];

  if (mode === 'digest') {
    const words = one(doc.words, 160);
    const parts = [doc.topic || '', headTail(doc.statement || doc.question, 600), `words: ${words}`];
    if (doc.pickedOption) {
      const picked = one(doc.pickedOption, 240);
      if (picked !== words) parts.push(`picked: ${picked}`);
    }
    if (doc.correctionSummary) parts.push(`correction: ${one(doc.correctionSummary, 200)}`);
    for (const ex of partialExcerpts) parts.push(`also decided: ${ex}`);
    return parts.filter(Boolean).join(' | ');
  }

  // 'rich': preserve both question and statement when both exist so semantic recall captures
  // both the original phrasing of the question and the distilled register statement.
  const parts = [];
  if (doc.topic) parts.push(`Topic: ${one(doc.topic, 120)}`);
  const q = headTail(doc.question, 600, 380, 200);
  const st = headTail(doc.statement, 500, 320, 160);
  const w = one(doc.words, 300);
  if (q) parts.push(`Question: ${q}`);
  if (st && st !== q) parts.push(`Decision: ${st}`);
  if (w) parts.push(`Words: ${w}`);
  if (doc.pickedOption) {
    const picked = one(doc.pickedOption, 280);
    if (picked && picked !== w) parts.push(`Picked: ${picked}`);
  }
  if (doc.correctionSummary) parts.push(`Correction: ${one(doc.correctionSummary, 240)}`);
  for (const ex of partialExcerpts) parts.push(`Excerpt: ${ex}`);
  return parts.join('\n');
}

export function sha256(input) {
  return createHash('sha256')
    .update(Buffer.isBuffer(input) || ArrayBuffer.isView(input) ? input : String(input))
    .digest('hex');
}

function safeSlug(s) {
  return String(s).replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '');
}

function atomicWriteBuffer(path, buf) {
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, buf, { flag: 'wx' });
  renameSync(tmp, path);
}

export function normalizeVector(vec) {
  const out = vec instanceof Float32Array ? new Float32Array(vec) : Float32Array.from(vec);
  let normSq = 0;
  for (let i = 0; i < out.length; i++) normSq += out[i] * out[i];
  const norm = Math.sqrt(normSq);
  if (norm > 0 && Number.isFinite(norm)) {
    const inv = 1 / norm;
    for (let i = 0; i < out.length; i++) out[i] *= inv;
  }
  return out;
}

// Lazy singleton pipeline cache per (model, dtype) within a process.
const pipelineCache = new Map();
let cacheGen = 0;
let activeEmbeds = 0;
let pendingDispose = false;
let injectedModuleCache = { path: null, fn: null };

async function loadInjectedEmbedder() {
  const callPath = process.env.RULINGS_EMBED_CALL;
  if (!callPath) return null;
  if (injectedModuleCache.path === callPath && injectedModuleCache.fn) return injectedModuleCache.fn;
  const mod = await import(callPath);
  const fn = mod.default || mod.embed;
  if (typeof fn !== 'function') throw new Error(`RULINGS_EMBED_CALL (${callPath}) must export a default function`);
  injectedModuleCache = { path: callPath, fn };
  return fn;
}

export function isMissingTransformersError(err) {
  if (!err) return false;
  if (err.code === 'ERR_TRANSFORMERS_MISSING') return true;
  const msg = String(err.message || err);
  return (
    (err.code === 'ERR_MODULE_NOT_FOUND' || /Cannot find (?:package|module)/i.test(msg)) &&
    /@huggingface\/transformers/.test(msg)
  );
}

async function loadTransformers() {
  if (process.env.RULINGS_EMBED_SIMULATE_MISSING_DEPS === '1') {
    const err = new Error("Cannot find package '@huggingface/transformers' imported from src/lib/embed.mjs");
    err.code = 'ERR_MODULE_NOT_FOUND';
    throw err;
  }
  return import('@huggingface/transformers');
}

const notedDownloads = new Set();
// The first semantic search downloads the model. Say so on stderr (stdout stays clean for --json and MCP stdio).
function noteFirstDownload(model, dtype, cacheDir) {
  if (notedDownloads.has(model) || existsSync(join(cacheDir, model))) return;
  notedDownloads.add(model);
  const size = model === DEFAULT_EMBED_MODEL && (!dtype || dtype === 'fp32') ? ' (about 550 MB)' : '';
  process.stderr.write(`rulings: downloading embedding model ${model}${size} to ${cacheDir}. This happens once.\n`);
}

async function getExtractor(model, dtype) {
  const rawThreads = Number(process.env.RULINGS_EMBED_THREADS ?? 2);
  const threads = Number.isFinite(rawThreads) && rawThreads >= 1 ? Math.floor(rawThreads) : 2;
  const key = `${model}::${dtype}::${threads}`;
  const existing = pipelineCache.get(key);
  if (existing) return existing.promise;

  const gen = cacheGen;
  const entry = { ext: null, gen, promise: null };
  const load = (async () => {
    try {
      const { pipeline, env } = await loadTransformers();
      env.cacheDir = defaultModelCacheDir();
      if (process.env.RULINGS_EMBED_LOCAL_ONLY === '1') env.allowRemoteModels = false;
      else noteFirstDownload(model, dtype, env.cacheDir);
      const opts = {
        ...(dtype && dtype !== 'fp32' ? { dtype } : {}),
        session_options: {
          intraOpNumThreads: threads,
          interOpNumThreads: 1,
        },
      };
      const ext = await pipeline('feature-extraction', model, opts);
      if (entry.gen !== cacheGen) {
        try { await ext?.dispose?.(); } catch {}
        if (pipelineCache.get(key) === entry) pipelineCache.delete(key);
        return getExtractor(model, dtype);
      }
      entry.ext = ext;
      return ext;
    } catch (err) {
      if (pipelineCache.get(key) === entry) pipelineCache.delete(key);
      throw err;
    }
  })();
  entry.promise = load;
  pipelineCache.set(key, entry);
  return load;
}

/**
 * Download the embedding model into the model cache (no-op when it is already there).
 * `onProgress` receives transformers.js progress events ({ status, file, loaded, total }).
 */
export async function prefetchModel({ model = resolveEmbedModel(), dtype = null, onProgress = null } = {}) {
  const spec = modelSpec(model, { dtype });
  const { pipeline, env } = await loadTransformers();
  env.cacheDir = defaultModelCacheDir();
  const alreadyCached = existsSync(join(env.cacheDir, model));
  notedDownloads.add(model);
  const ext = await pipeline('feature-extraction', model, {
    ...(spec.dtype && spec.dtype !== 'fp32' ? { dtype: spec.dtype } : {}),
    ...(onProgress && !alreadyCached ? { progress_callback: onProgress } : {}),
  });
  try { await ext?.dispose?.(); } catch {}
  return { model, cacheDir: env.cacheDir, alreadyCached };
}

export function clearPipelineCache() {
  cacheGen++;
  pendingDispose = false;
  pipelineCache.clear();
  injectedModuleCache = { path: null, fn: null };
}

/** Dispose all cached ONNX extraction pipelines and clear the in-process cache. */
export async function disposePipelineCache() {
  cacheGen++;
  injectedModuleCache = { path: null, fn: null };
  if (activeEmbeds > 0) {
    pendingDispose = true;
    return;
  }
  pendingDispose = false;
  const active = [...pipelineCache.values()];
  pipelineCache.clear();
  for (const entry of active) {
    try {
      const ext = entry.ext || await entry.promise.catch(() => null);
      await ext?.dispose?.();
    } catch {}
  }
}

/** Number of currently cached ONNX extraction pipelines in memory. */
export function activePipelineCount() {
  return pipelineCache.size;
}

export async function embedTexts(texts, { model = resolveEmbedModel(), dtype = null, role = 'doc', batchSize = 8, embedder = null } = {}) {
  if (!texts.length) return [];
  const spec = modelSpec(model, { dtype });
  const prefix = role === 'query' ? spec.queryPrefix : spec.docPrefix;
  const inputs = prefix ? texts.map((t) => prefix + t) : texts;

  if (process.env.RULINGS_EMBED_SIMULATE_MISSING_DEPS === '1') {
    await loadTransformers();
  }

  const custom = embedder || await loadInjectedEmbedder();
  if (custom) {
    const raw = await custom(inputs, { model, dtype: spec.dtype, role });
    if (!Array.isArray(raw) || raw.length !== inputs.length) {
      throw new Error(`embedder returned ${Array.isArray(raw) ? raw.length : typeof raw} vectors for ${inputs.length} inputs`);
    }
    return raw.map(normalizeVector);
  }

  activeEmbeds++;
  try {
    const extractor = await getExtractor(model, spec.dtype);
    const out = new Array(inputs.length);
    if (inputs.length === 1) {
      const tensor = await extractor(inputs, { pooling: spec.pooling, normalize: true });
      const dims = tensor.dims[tensor.dims.length - 1];
      const vec = new Float32Array(dims);
      vec.set(tensor.data.subarray(0, dims));
      return [normalizeVector(vec)];
    }
    // Length-sorted dynamic batching avoids padding short records to 512 tokens on CPU ONNX.
    const order = inputs.map((text, idx) => ({ idx, len: text.length })).sort((a, b) => a.len - b.len);
    let pos = 0;
    while (pos < order.length) {
      const batch = order.slice(pos, pos + batchSize);
      pos += batch.length;
      const slice = batch.map((b) => inputs[b.idx]);
      const tensor = await extractor(slice, { pooling: spec.pooling, normalize: true });
      const dims = tensor.dims[tensor.dims.length - 1];
      const data = tensor.data;
      for (let r = 0; r < batch.length; r++) {
        const vec = new Float32Array(dims);
        vec.set(data.subarray(r * dims, (r + 1) * dims));
        out[batch[r].idx] = normalizeVector(vec);
      }
    }
    return out;
  } finally {
    activeEmbeds--;
    if (activeEmbeds === 0 && pendingDispose) {
      pendingDispose = false;
      await disposePipelineCache();
    }
  }
}

export function cachePaths(cacheDir, { model = resolveEmbedModel(), dtype = null, textMode = 'rich' } = {}) {
  const spec = modelSpec(model, { dtype });
  const slug = safeSlug(`${model}-${spec.dtype}-${textMode}`);
  return {
    metaPath: join(cacheDir, `embeddings-${slug}.json`),
    binPath: join(cacheDir, `embeddings-${slug}.bin`),
  };
}

function loadRawCache(metaPath, binPath, expectedModel, expectedDtype, expectedTextMode) {
  if (!existsSync(metaPath) || !existsSync(binPath)) return null;
  try {
    const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
    if (
      meta.version !== EMBED_CACHE_VERSION ||
      meta.model !== expectedModel ||
      meta.dtype !== expectedDtype ||
      meta.textMode !== expectedTextMode ||
      !Number.isInteger(meta.dims) ||
      meta.dims <= 0 ||
      typeof meta.binSha256 !== 'string' ||
      !Array.isArray(meta.entries) ||
      !meta.entries.every((e) => e && typeof e.id === 'string' && typeof e.hash === 'string')
    ) {
      return null;
    }
    const buf = readFileSync(binPath);
    const expectedBytes = meta.entries.length * meta.dims * 4;
    if (buf.byteLength !== expectedBytes) return null;
    if (sha256(buf) !== meta.binSha256) return null;
    const vecs = new Float32Array(buf.buffer, buf.byteOffset, meta.entries.length * meta.dims);
    // Copy into an aligned Float32Array so slicing/subarray is always safe.
    const aligned = new Float32Array(vecs.length);
    aligned.set(vecs);
    return { dims: meta.dims, entries: meta.entries, vecs: aligned };
  } catch {
    return null;
  }
}

const embedTextCacheByMode = new Map();

function cachedEmbedEntry(doc, textMode, textFn) {
  if (!textFn && doc && typeof doc === 'object') {
    let modeCache = embedTextCacheByMode.get(textMode);
    if (!modeCache) {
      modeCache = new WeakMap();
      embedTextCacheByMode.set(textMode, modeCache);
    }
    let entry = modeCache.get(doc);
    if (entry) return entry;
    const text = formatEmbedText(doc, textMode);
    entry = { text, hash: sha256(text) };
    modeCache.set(doc, entry);
    return entry;
  }
  const text = textFn ? textFn(doc) : formatEmbedText(doc, textMode);
  return { text, hash: sha256(text) };
}

// Synchronize an incremental on-disk embedding store for `docs`.
// Each doc must have `{ id }` or `{ name }`; text is built via `textFn(doc)` or `formatEmbedText(doc, textMode)`.
// Passing `existingStore` (a previously returned store object) skips reading & hashing the .bin cache from disk.
export async function syncEmbeddings(docs, {
  cacheDir = null,
  model = resolveEmbedModel(),
  dtype = null,
  textMode = 'rich',
  textFn = null,
  batchSize = 8,
  embedder = null,
  existingStore = null,
} = {}) {
  const t0 = Date.now();
  const spec = modelSpec(model, { dtype });
  const getId = (d) => d.id ?? d.name;

  const wanted = docs.map((d) => {
    const id = getId(d);
    const { text, hash } = cachedEmbedEntry(d, textMode, textFn);
    return { id, text, hash };
  });

  let existing = null;
  let paths = null;
  if (cacheDir) {
    paths = cachePaths(cacheDir, { model, dtype: spec.dtype, textMode });
  }
  if (
    existingStore &&
    existingStore.model === model &&
    existingStore.dtype === spec.dtype &&
    existingStore.textMode === textMode &&
    Number.isInteger(existingStore.dims) &&
    existingStore.dims > 0 &&
    Array.isArray(existingStore.entries) &&
    existingStore.vecs instanceof Float32Array &&
    existingStore.vecs.length === existingStore.entries.length * existingStore.dims
  ) {
    existing = {
      dims: existingStore.dims,
      entries: existingStore.entries,
      vecs: existingStore.vecs,
    };
  } else if (paths) {
    existing = loadRawCache(paths.metaPath, paths.binPath, model, spec.dtype, textMode);
  }

  const reusedById = new Map();
  if (existing) {
    const { dims, entries, vecs } = existing;
    for (let i = 0; i < entries.length; i++) {
      reusedById.set(entries[i].id, { hash: entries[i].hash, offset: i * dims });
    }
  }

  const toEmbedIdx = [];
  const toEmbedTexts = [];
  for (let i = 0; i < wanted.length; i++) {
    const prev = reusedById.get(wanted[i].id);
    if (!prev || prev.hash !== wanted[i].hash) {
      toEmbedIdx.push(i);
      toEmbedTexts.push(wanted[i].text);
    }
  }

  let newVecs = [];
  if (toEmbedTexts.length) {
    newVecs = await embedTexts(toEmbedTexts, { model, dtype: spec.dtype, role: 'doc', batchSize, embedder });
    if (existing && newVecs[0] && newVecs[0].length !== existing.dims) {
      existing = null;
      reusedById.clear();
      toEmbedIdx.length = 0;
      for (let i = 0; i < wanted.length; i++) toEmbedIdx.push(i);
      newVecs = await embedTexts(wanted.map((w) => w.text), { model, dtype: spec.dtype, role: 'doc', batchSize, embedder });
    }
  }

  const dims = newVecs.length ? newVecs[0].length : (existing?.dims || 0);
  const vecs = new Float32Array(wanted.length * dims);
  const newMap = new Map();
  for (let k = 0; k < toEmbedIdx.length; k++) newMap.set(toEmbedIdx[k], newVecs[k]);

  const ids = new Array(wanted.length);
  const entries = new Array(wanted.length);
  for (let i = 0; i < wanted.length; i++) {
    ids[i] = wanted[i].id;
    entries[i] = { id: wanted[i].id, hash: wanted[i].hash };
    const off = i * dims;
    const fresh = newMap.get(i);
    if (fresh) {
      if (fresh.length !== dims) throw new Error(`embedding dimension mismatch: expected ${dims}, got ${fresh.length}`);
      vecs.set(fresh, off);
    } else if (existing) {
      const prev = reusedById.get(wanted[i].id);
      vecs.set(existing.vecs.subarray(prev.offset, prev.offset + dims), off);
    }
  }

  const unchanged =
    existing &&
    toEmbedIdx.length === 0 &&
    existing.entries.length === entries.length &&
    existing.entries.every((e, i) => e.id === entries[i].id && e.hash === entries[i].hash);

  if (cacheDir && !unchanged && dims > 0) {
    mkdirSync(cacheDir, { recursive: true });
    const binBuf = Buffer.from(vecs.buffer, vecs.byteOffset, vecs.byteLength);
    atomicWriteBuffer(paths.binPath, binBuf);
    const meta = {
      version: EMBED_CACHE_VERSION,
      model,
      dtype: spec.dtype,
      textMode,
      dims,
      binSha256: sha256(binBuf),
      entries,
    };
    atomicWriteBuffer(paths.metaPath, Buffer.from(JSON.stringify(meta)));
  }

  if (
    existing &&
    toEmbedIdx.length === 0 &&
    existing.entries.length === entries.length &&
    existing.entries.every((e, i) => e.id === entries[i].id && e.hash === entries[i].hash) &&
    existingStore &&
    existing.vecs === existingStore.vecs
  ) {
    return {
      ...existingStore,
      stats: {
        total: wanted.length,
        embedded: 0,
        reused: wanted.length,
        wroteCache: false,
        ms: Date.now() - t0,
      },
    };
  }

  return {
    model,
    dtype: spec.dtype,
    textMode,
    dims,
    ids,
    entries,
    vecs,
    stats: {
      total: wanted.length,
      embedded: toEmbedIdx.length,
      reused: wanted.length - toEmbedIdx.length,
      wroteCache: Boolean(cacheDir && !unchanged && dims > 0),
      ms: Date.now() - t0,
    },
  };
}

// Exact cosine similarity over L2-normalized vectors in `store`.
export function cosineSearch(store, queryVec, { limit = 0, allowedIds = null } = {}) {
  const { ids, vecs, dims } = store;
  if (!ids.length || !dims) return [];
  const q = normalizeVector(queryVec);
  if (q.length !== dims) throw new Error(`query vector dims (${q.length}) != store dims (${dims})`);
  const scored = [];
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    if (allowedIds && !allowedIds.has(id)) continue;
    let dot = 0;
    const off = i * dims;
    for (let j = 0; j < dims; j++) dot += vecs[off + j] * q[j];
    scored.push({ id, score: dot });
  }
  scored.sort((a, b) => b.score - a.score);
  return limit > 0 ? scored.slice(0, limit) : scored;
}

// Reciprocal Rank Fusion (RRF) combining dense ranking and BM25 ranking.
// Inputs are ordered arrays of IDs (or objects with `.id` / `.name`).
// Optional `reserveBm25` guarantees the top N BM25 matches stay in the returned pool.
export function rrfFuse(denseRanked, bm25Ranked, {
  k = 60,
  kDense = null,
  kBm25 = null,
  wDense = 1.0,
  wBm25 = 0.5,
  denseLimit = 800,
  bm25Limit = 150,
  reserveBm25 = 20,
  limit = 400,
} = {}) {
  const kd = kDense ?? k;
  const kb = kBm25 ?? k;
  const toId = (x) => (typeof x === 'string' ? x : (x.id ?? x.name));
  const scores = new Map();
  const denseRank = new Map();
  const bm25Rank = new Map();

  const dCap = denseLimit > 0 ? Math.min(denseLimit, denseRanked.length) : denseRanked.length;
  for (let i = 0; i < dCap; i++) {
    const id = toId(denseRanked[i]);
    if (denseRank.has(id)) continue;
    denseRank.set(id, i + 1);
    scores.set(id, (scores.get(id) || 0) + wDense / (kd + i + 1));
  }
  const bCap = bm25Limit > 0 ? Math.min(bm25Limit, bm25Ranked.length) : bm25Ranked.length;
  for (let i = 0; i < bCap; i++) {
    const id = toId(bm25Ranked[i]);
    if (bm25Rank.has(id)) continue;
    bm25Rank.set(id, i + 1);
    scores.set(id, (scores.get(id) || 0) + wBm25 / (kb + i + 1));
  }

  const ordered = [...scores.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([id, score]) => ({
      id,
      score,
      denseRank: denseRank.get(id) ?? null,
      bm25Rank: bm25Rank.get(id) ?? null,
    }));

  if (limit <= 0 || ordered.length <= limit) return ordered;

  if (reserveBm25 > 0) {
    const cap = Math.min(reserveBm25, limit, bm25Ranked.length);
    const protectedIds = [];
    const protectedSet = new Set();
    for (let i = 0; i < bm25Ranked.length && protectedIds.length < cap; i++) {
      const id = toId(bm25Ranked[i]);
      if (protectedSet.has(id)) continue;
      protectedSet.add(id);
      protectedIds.push(id);
    }
    const top = ordered.slice(0, limit);
    const inTop = new Set(top.map((x) => x.id));
    const missing = protectedIds
      .filter((id) => !inTop.has(id))
      .map((id) => ({
        id,
        score: scores.get(id) || 0,
        denseRank: denseRank.get(id) ?? null,
        bm25Rank: bm25Rank.get(id) ?? null,
      }));
    if (missing.length) {
      const kept = [];
      let needTrim = missing.length;
      for (let i = top.length - 1; i >= 0; i--) {
        if (needTrim > 0 && !protectedSet.has(top[i].id)) {
          needTrim--;
          continue;
        }
        kept.push(top[i]);
      }
      kept.reverse();
      return [...kept, ...missing].slice(0, limit);
    }
    return top;
  }
  return ordered.slice(0, limit);
}

// High-level Stage-0 hybrid retrieval: syncs incremental embeddings, embeds the query,
// scores exact cosine similarity, and fuses with BM25 via RRF.
export async function stage0Retrieve(docs, query, bm25Ranked, {
  cacheDir = null,
  model = resolveEmbedModel(),
  dtype = null,
  textMode = 'rich',
  limit = 400,
  rrfK = 60,
  wDense = 1.0,
  wBm25 = 0.5,
  denseLimit = 800,
  bm25Limit = 150,
  reserveBm25 = 20,
  embedder = null,
  store = null,
  existingStore = null,
} = {}) {
  const t0 = Date.now();
  const activeStore = store || await syncEmbeddings(docs, { cacheDir, model, dtype, textMode, embedder, existingStore });
  const tSync = Date.now();
  const [qVec] = await embedTexts([query], { model, dtype, role: 'query', embedder });
  const tQuery = Date.now();
  const dense = cosineSearch(activeStore, qVec);
  const fused = rrfFuse(dense, bm25Ranked, { k: rrfK, wDense, wBm25, denseLimit, bm25Limit, reserveBm25, limit });
  return {
    pool: fused,
    dense,
    store: activeStore,
    timing: {
      sync_ms: tSync - t0,
      query_embed_ms: tQuery - tSync,
      rank_ms: Date.now() - tQuery,
      total_ms: Date.now() - t0,
    },
  };
}
