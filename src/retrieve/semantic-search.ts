/**
 * Semantic Search — embedding similarity over chunks.
 *
 * Uses Ollama for local embeddings (nomic-embed-text).
 * Enforces loopback-only Ollama URLs by default (unless explicitly opted in),
 * blocks HTTP redirects, validates returned vectors, caches query embeddings
 * with in-flight deduplication, and applies a per-endpoint circuit breaker
 * to prevent repeated timeout stalls during outages.
 *
 * Uses model-scoped cached contiguous L2-normalized unit Float32Array matrices
 * in CorpusStore, bounded top-K min-heap scoring, and single-query batched hydration.
 */

import {
  normalizeVector,
  type CorpusStore,
  type ChunkWithDocument,
  type EmbeddingBatchEntry,
} from "../storage/corpus-store.js";

export type SemanticCandidate = ChunkWithDocument & {
  semantic_score: number;
  retrieval_lane: "semantic";
};

export type EmbeddingFailureReason =
  | "circuit_open"
  | "timeout"
  | "network_error"
  | "http_5xx"
  | "http_4xx"
  | "invalid_response"
  | "invalid_vector";

export type EmbeddingCallResult<T> = {
  value: T | null;
  failureReason?: EmbeddingFailureReason;
  /** True when the failure reflects an endpoint outage rather than a single bad payload. */
  isOutage: boolean;
};

export type SemanticSearchStateConfig = {
  cacheMaxEntries?: number;
  cacheTtlMs?: number;
  breakerBaseCooldownMs?: number;
  breakerMaxCooldownMs?: number;
};

const DEFAULT_MODEL = "nomic-embed-text";
const DEFAULT_OLLAMA_URL = "http://localhost:11434";
const DEFAULT_TIMEOUT_MS = 3000;
const DEFAULT_BATCH_TIMEOUT_MS = 30_000;
const DEFAULT_EMBED_BATCH_SIZE = 32;

const DEFAULT_CACHE_MAX_ENTRIES = 256;
const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_BREAKER_BASE_COOLDOWN_MS = 5_000;
const DEFAULT_BREAKER_MAX_COOLDOWN_MS = 60_000;
const HTTP_5XX_TRIP_THRESHOLD = 2;

type ScoredChunk = {
  chunk_id: string;
  score: number;
};

type QueryCacheEntry = {
  vector: Float32Array;
  expiresAtMs: number;
};

type EndpointBreaker = {
  state: "closed" | "open" | "half_open";
  consecutiveOutages: number;
  consecutive5xx: number;
  openUntilMs: number;
  probeInFlight: boolean;
};

// ── In-Process Query Cache & Circuit Breaker State ──────────────────

let cacheMaxEntries = DEFAULT_CACHE_MAX_ENTRIES;
let cacheTtlMs = DEFAULT_CACHE_TTL_MS;
let breakerBaseCooldownMs = DEFAULT_BREAKER_BASE_COOLDOWN_MS;
let breakerMaxCooldownMs = DEFAULT_BREAKER_MAX_COOLDOWN_MS;

const queryEmbeddingCache = new Map<string, QueryCacheEntry>();
const inFlightQueryRequests = new Map<string, Promise<EmbeddingCallResult<Float32Array>>>();
const endpointBreakers = new Map<string, EndpointBreaker>();

/**
 * Reset in-process query embedding cache, in-flight deduplication map,
 * and per-endpoint circuit breaker state. Optionally override cache/breaker tuning.
 */
export function resetSemanticSearchState(config?: SemanticSearchStateConfig): void {
  queryEmbeddingCache.clear();
  inFlightQueryRequests.clear();
  endpointBreakers.clear();

  cacheMaxEntries =
    config?.cacheMaxEntries !== undefined && Number.isFinite(config.cacheMaxEntries)
      ? Math.max(0, Math.floor(config.cacheMaxEntries))
      : DEFAULT_CACHE_MAX_ENTRIES;
  cacheTtlMs =
    config?.cacheTtlMs !== undefined && Number.isFinite(config.cacheTtlMs)
      ? Math.max(0, Math.floor(config.cacheTtlMs))
      : DEFAULT_CACHE_TTL_MS;
  breakerBaseCooldownMs =
    config?.breakerBaseCooldownMs !== undefined && Number.isFinite(config.breakerBaseCooldownMs)
      ? Math.max(0, Math.floor(config.breakerBaseCooldownMs))
      : DEFAULT_BREAKER_BASE_COOLDOWN_MS;
  breakerMaxCooldownMs =
    config?.breakerMaxCooldownMs !== undefined && Number.isFinite(config.breakerMaxCooldownMs)
      ? Math.max(breakerBaseCooldownMs, Math.floor(config.breakerMaxCooldownMs))
      : Math.max(breakerBaseCooldownMs, DEFAULT_BREAKER_MAX_COOLDOWN_MS);
}

// ── URL & Vector Validation ─────────────────────────────────────────

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/**
 * Validate an Ollama base URL and resolve the canonical `/api/embed` endpoint.
 * Enforces `http:`/`https:`, rejects embedded credentials, query strings, and
 * fragments, and restricts hosts to loopback unless `allowRemoteOllama` is true.
 */
export function resolveOllamaEmbedUrl(
  ollamaUrl: string,
  allowRemoteOllama: boolean = false,
): string {
  if (typeof ollamaUrl !== "string" || ollamaUrl.trim().length === 0) {
    throw new Error("Invalid Ollama URL: URL must be a non-empty string");
  }

  let parsed: URL;
  try {
    parsed = new URL(ollamaUrl);
  } catch {
    throw new Error(`Invalid Ollama URL: '${ollamaUrl}' is not a valid URL`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Invalid Ollama URL: unsupported protocol '${parsed.protocol}' (only http: and https: are allowed)`,
    );
  }

  if (parsed.username || parsed.password) {
    throw new Error("Invalid Ollama URL: embedded credentials (userinfo) are not allowed");
  }

  if (parsed.search || parsed.hash) {
    throw new Error("Invalid Ollama URL: query strings and fragments are not allowed");
  }

  const host = parsed.hostname.toLowerCase();
  if (!allowRemoteOllama && !LOOPBACK_HOSTS.has(host)) {
    throw new Error(
      `Invalid Ollama URL: non-loopback host '${parsed.hostname}' is blocked by default; set allowRemoteOllama: true to opt in`,
    );
  }

  return new URL("/api/embed", parsed.origin).toString();
}

/**
 * Validate that a raw embedding payload is a non-empty array of finite numbers
 * (remaining finite in float32) and optionally matches expected dimensions.
 */
export function validateEmbeddingVector(
  raw: unknown,
  expectedDims?: number,
): Float32Array | null {
  if (!Array.isArray(raw) && !(raw instanceof Float32Array)) {
    return null;
  }
  const len = raw.length;
  if (len === 0) {
    return null;
  }
  if (expectedDims !== undefined && len !== expectedDims) {
    return null;
  }

  const vec = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    const val = raw[i];
    if (typeof val !== "number" || !Number.isFinite(val)) {
      return null;
    }
    vec[i] = val;
    if (!Number.isFinite(vec[i])) {
      return null;
    }
  }
  return vec;
}

// ── Circuit Breaker Helpers ─────────────────────────────────────────

function getBreaker(endpoint: string): EndpointBreaker {
  let breaker = endpointBreakers.get(endpoint);
  if (!breaker) {
    breaker = {
      state: "closed",
      consecutiveOutages: 0,
      consecutive5xx: 0,
      openUntilMs: 0,
      probeInFlight: false,
    };
    endpointBreakers.set(endpoint, breaker);
  }
  return breaker;
}

function tryAcquireBreaker(endpoint: string): { allowed: boolean; isProbe: boolean } {
  const breaker = getBreaker(endpoint);
  if (breaker.state === "closed") {
    return { allowed: true, isProbe: false };
  }

  const now = Date.now();
  if (breaker.state === "open") {
    if (now < breaker.openUntilMs) {
      return { allowed: false, isProbe: false };
    }
    breaker.state = "half_open";
    breaker.probeInFlight = true;
    return { allowed: true, isProbe: true };
  }

  // half_open: only allow one concurrent probe request
  if (breaker.probeInFlight) {
    return { allowed: false, isProbe: false };
  }
  breaker.probeInFlight = true;
  return { allowed: true, isProbe: true };
}

function recordBreakerSuccess(endpoint: string): void {
  const breaker = getBreaker(endpoint);
  breaker.state = "closed";
  breaker.consecutiveOutages = 0;
  breaker.consecutive5xx = 0;
  breaker.openUntilMs = 0;
  breaker.probeInFlight = false;
}

function recordBreakerPayloadError(endpoint: string, isProbe: boolean): void {
  const breaker = getBreaker(endpoint);
  // The endpoint itself responded cleanly (e.g. HTTP 4xx); close half-open probe
  if (isProbe) {
    breaker.state = "closed";
    breaker.consecutiveOutages = 0;
    breaker.consecutive5xx = 0;
    breaker.openUntilMs = 0;
    breaker.probeInFlight = false;
  } else {
    breaker.consecutive5xx = 0;
  }
}

function recordBreakerOutage(
  endpoint: string,
  reason: "timeout" | "network_error" | "http_5xx",
  isProbe: boolean,
): void {
  const breaker = getBreaker(endpoint);
  breaker.probeInFlight = false;

  if (reason === "http_5xx" && !isProbe && breaker.state === "closed") {
    breaker.consecutive5xx += 1;
    if (breaker.consecutive5xx < HTTP_5XX_TRIP_THRESHOLD) {
      return;
    }
  }

  breaker.consecutiveOutages += 1;
  const backoff = Math.min(
    breakerMaxCooldownMs,
    breakerBaseCooldownMs * Math.pow(2, breaker.consecutiveOutages - 1),
  );
  breaker.state = "open";
  breaker.openUntilMs = Date.now() + backoff;
}

function isBreakerOpen(endpoint: string): boolean {
  const breaker = endpointBreakers.get(endpoint);
  if (!breaker) return false;
  return breaker.state === "open" && Date.now() < breaker.openUntilMs;
}

// ── Query Cache Helpers ─────────────────────────────────────────────

function getCachedQueryEmbedding(key: string): Float32Array | null {
  if (cacheMaxEntries <= 0) return null;
  const entry = queryEmbeddingCache.get(key);
  if (!entry) return null;
  if (cacheTtlMs > 0 && Date.now() >= entry.expiresAtMs) {
    queryEmbeddingCache.delete(key);
    return null;
  }
  // Refresh LRU order
  queryEmbeddingCache.delete(key);
  queryEmbeddingCache.set(key, entry);
  return new Float32Array(entry.vector);
}

function setCachedQueryEmbedding(key: string, vector: Float32Array): void {
  if (cacheMaxEntries <= 0) return;
  if (queryEmbeddingCache.has(key)) {
    queryEmbeddingCache.delete(key);
  } else if (queryEmbeddingCache.size >= cacheMaxEntries) {
    const oldestKey = queryEmbeddingCache.keys().next().value;
    if (oldestKey !== undefined) {
      queryEmbeddingCache.delete(oldestKey);
    }
  }
  queryEmbeddingCache.set(key, {
    vector: new Float32Array(vector),
    expiresAtMs: cacheTtlMs > 0 ? Date.now() + cacheTtlMs : Number.POSITIVE_INFINITY,
  });
}

function classifyFetchError(err: unknown): "timeout" | "network_error" {
  if (err instanceof Error) {
    if (
      err.name === "TimeoutError" ||
      err.name === "AbortError" ||
      /timeout|aborted/i.test(err.message)
    ) {
      return "timeout";
    }
  }
  return "network_error";
}

// ── Embedding Generation ────────────────────────────────────────────

/**
 * Generate a single embedding via Ollama API with URL validation, redirect blocking,
 * LRU caching, in-flight coalescing, circuit breaker protection, and detailed failure metadata.
 */
export async function generateEmbeddingDetailed(
  text: string,
  model: string = DEFAULT_MODEL,
  ollamaUrl: string = DEFAULT_OLLAMA_URL,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
  allowRemoteOllama: boolean = false,
): Promise<EmbeddingCallResult<Float32Array>> {
  const embedUrl = resolveOllamaEmbedUrl(ollamaUrl, allowRemoteOllama);
  const safeTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
  const cacheKey = `${embedUrl}\0${model}\0${text}`;

  const cached = getCachedQueryEmbedding(cacheKey);
  if (cached) {
    return { value: cached, isOutage: false };
  }

  const inFlight = inFlightQueryRequests.get(cacheKey);
  if (inFlight) {
    const shared = await inFlight;
    return shared.value
      ? { value: new Float32Array(shared.value), isOutage: false }
      : shared;
  }

  const gate = tryAcquireBreaker(embedUrl);
  if (!gate.allowed) {
    return { value: null, failureReason: "circuit_open", isOutage: true };
  }

  const requestPromise = (async (): Promise<EmbeddingCallResult<Float32Array>> => {
    try {
      const response = await fetch(embedUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model, input: text }),
        redirect: "error",
        signal: AbortSignal.timeout(safeTimeout),
      });

      if (!response.ok) {
        if (response.status >= 500) {
          recordBreakerOutage(embedUrl, "http_5xx", gate.isProbe);
          return { value: null, failureReason: "http_5xx", isOutage: true };
        }
        recordBreakerPayloadError(embedUrl, gate.isProbe);
        return { value: null, failureReason: "http_4xx", isOutage: false };
      }

      const data = (await response.json()) as { embeddings?: unknown };
      if (!data || !Array.isArray(data.embeddings) || data.embeddings.length === 0) {
        recordBreakerPayloadError(embedUrl, gate.isProbe);
        return { value: null, failureReason: "invalid_response", isOutage: false };
      }

      const vec = validateEmbeddingVector(data.embeddings[0]);
      if (!vec) {
        recordBreakerPayloadError(embedUrl, gate.isProbe);
        return { value: null, failureReason: "invalid_vector", isOutage: false };
      }

      recordBreakerSuccess(embedUrl);
      setCachedQueryEmbedding(cacheKey, vec);
      return { value: vec, isOutage: false };
    } catch (err) {
      const reason = classifyFetchError(err);
      recordBreakerOutage(embedUrl, reason, gate.isProbe);
      return { value: null, failureReason: reason, isOutage: true };
    }
  })();

  inFlightQueryRequests.set(cacheKey, requestPromise);
  try {
    const result = await requestPromise;
    return result.value
      ? { value: new Float32Array(result.value), isOutage: false }
      : result;
  } finally {
    inFlightQueryRequests.delete(cacheKey);
  }
}

/**
 * Generate a single embedding via Ollama API with an AbortSignal timeout.
 */
export async function generateEmbedding(
  text: string,
  model: string = DEFAULT_MODEL,
  ollamaUrl: string = DEFAULT_OLLAMA_URL,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
  allowRemoteOllama: boolean = false,
): Promise<Float32Array | null> {
  const result = await generateEmbeddingDetailed(
    text,
    model,
    ollamaUrl,
    timeoutMs,
    allowRemoteOllama,
  );
  return result.value;
}

/**
 * Generate a batch of embeddings via Ollama /api/embed with URL validation,
 * redirect blocking, vector validation, and circuit breaker protection.
 */
export async function generateEmbeddingsDetailed(
  texts: string[],
  model: string = DEFAULT_MODEL,
  ollamaUrl: string = DEFAULT_OLLAMA_URL,
  timeoutMs: number = DEFAULT_BATCH_TIMEOUT_MS,
  allowRemoteOllama: boolean = false,
): Promise<EmbeddingCallResult<Float32Array[]>> {
  const embedUrl = resolveOllamaEmbedUrl(ollamaUrl, allowRemoteOllama);
  if (texts.length === 0) {
    return { value: [], isOutage: false };
  }

  const gate = tryAcquireBreaker(embedUrl);
  if (!gate.allowed) {
    return { value: null, failureReason: "circuit_open", isOutage: true };
  }

  const safeTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_BATCH_TIMEOUT_MS;
  try {
    const response = await fetch(embedUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, input: texts }),
      redirect: "error",
      signal: AbortSignal.timeout(safeTimeout),
    });

    if (!response.ok) {
      if (response.status >= 500) {
        recordBreakerOutage(embedUrl, "http_5xx", gate.isProbe);
        return { value: null, failureReason: "http_5xx", isOutage: true };
      }
      recordBreakerPayloadError(embedUrl, gate.isProbe);
      return { value: null, failureReason: "http_4xx", isOutage: false };
    }

    const data = (await response.json()) as { embeddings?: unknown };
    if (!data || !Array.isArray(data.embeddings) || data.embeddings.length !== texts.length) {
      recordBreakerPayloadError(embedUrl, gate.isProbe);
      return { value: null, failureReason: "invalid_response", isOutage: false };
    }

    const vectors: Float32Array[] = new Array(texts.length);
    let expectedDims: number | undefined;
    for (let i = 0; i < texts.length; i++) {
      const vec = validateEmbeddingVector(data.embeddings[i], expectedDims);
      if (!vec) {
        recordBreakerPayloadError(embedUrl, gate.isProbe);
        return { value: null, failureReason: "invalid_vector", isOutage: false };
      }
      if (expectedDims === undefined) {
        expectedDims = vec.length;
      }
      vectors[i] = vec;
    }

    recordBreakerSuccess(embedUrl);
    return { value: vectors, isOutage: false };
  } catch (err) {
    const reason = classifyFetchError(err);
    recordBreakerOutage(embedUrl, reason, gate.isProbe);
    return { value: null, failureReason: reason, isOutage: true };
  }
}

/**
 * Generate a batch of embeddings via Ollama /api/embed with an AbortSignal timeout.
 */
export async function generateEmbeddings(
  texts: string[],
  model: string = DEFAULT_MODEL,
  ollamaUrl: string = DEFAULT_OLLAMA_URL,
  timeoutMs: number = DEFAULT_BATCH_TIMEOUT_MS,
  allowRemoteOllama: boolean = false,
): Promise<Float32Array[] | null> {
  const result = await generateEmbeddingsDetailed(
    texts,
    model,
    ollamaUrl,
    timeoutMs,
    allowRemoteOllama,
  );
  return result.value;
}

/**
 * Embed all chunks in the store that don't have embeddings for the target model yet.
 * Batches HTTP requests to Ollama and commits each batch in a single SQLite transaction.
 * Rejects invalid or mismatched-dimension vectors before persistence.
 * Aborts remaining batches on endpoint outages (timeout, network error, 5xx, open circuit)
 * while preserving per-chunk fallback for payload errors (4xx, invalid JSON/vectors, count mismatch).
 */
export async function embedCorpus(
  store: CorpusStore,
  model: string = DEFAULT_MODEL,
  ollamaUrl: string = DEFAULT_OLLAMA_URL,
  batchSize: number = DEFAULT_EMBED_BATCH_SIZE,
  timeoutMs: number = DEFAULT_BATCH_TIMEOUT_MS,
  allowRemoteOllama: boolean = false,
): Promise<{ embedded: number; failed: number }> {
  // Validate URL upfront so invalid/non-loopback URLs fail fast without touching chunks
  const embedUrl = resolveOllamaEmbedUrl(ollamaUrl, allowRemoteOllama);

  const unembedded = store.getUnembeddedChunks(model);
  if (unembedded.length === 0) {
    return { embedded: 0, failed: 0 };
  }

  const safeBatchSize = !Number.isFinite(batchSize)
    ? DEFAULT_EMBED_BATCH_SIZE
    : Math.max(1, Math.floor(batchSize));

  let expectedDims = store.getModelDimensions(model);
  let embedded = 0;
  let failed = 0;

  for (let offset = 0; offset < unembedded.length; offset += safeBatchSize) {
    const remaining = unembedded.length - offset;
    if (isBreakerOpen(embedUrl)) {
      failed += remaining;
      break;
    }

    const batch = unembedded.slice(offset, offset + safeBatchSize);
    const texts = batch.map((c) => c.content);
    const batchResult = await generateEmbeddingsDetailed(
      texts,
      model,
      ollamaUrl,
      timeoutMs,
      allowRemoteOllama,
    );

    if (batchResult.value && batchResult.value.length === batch.length) {
      const validEntries: EmbeddingBatchEntry[] = [];
      for (let i = 0; i < batch.length; i++) {
        const vec = batchResult.value[i];
        if (expectedDims !== undefined && vec.length !== expectedDims) {
          failed++;
          continue;
        }
        if (expectedDims === undefined) {
          expectedDims = vec.length;
        }
        validEntries.push({
          chunk_id: batch[i].chunk_id,
          vector: vec,
          model,
        });
      }
      if (validEntries.length > 0) {
        store.insertEmbeddings(validEntries);
        embedded += validEntries.length;
      }
      continue;
    }

    // Endpoint outage (timeout, network error, HTTP 5xx, open circuit): abort without per-chunk retry storm
    if (batchResult.isOutage) {
      failed += remaining;
      break;
    }

    // Payload error (4xx, invalid vector, mismatched batch count): isolate bad chunks individually
    const fallbackEntries: EmbeddingBatchEntry[] = [];
    for (let i = 0; i < batch.length; i++) {
      if (isBreakerOpen(embedUrl)) {
        failed += batch.length - i;
        break;
      }
      const chunk = batch[i];
      const chunkResult = await generateEmbeddingDetailed(
        chunk.content,
        model,
        ollamaUrl,
        timeoutMs,
        allowRemoteOllama,
      );
      if (chunkResult.value) {
        if (expectedDims !== undefined && chunkResult.value.length !== expectedDims) {
          failed++;
          continue;
        }
        if (expectedDims === undefined) {
          expectedDims = chunkResult.value.length;
        }
        fallbackEntries.push({ chunk_id: chunk.chunk_id, vector: chunkResult.value, model });
      } else {
        failed++;
      }
    }
    if (fallbackEntries.length > 0) {
      store.insertEmbeddings(fallbackEntries);
      embedded += fallbackEntries.length;
    }
  }

  return { embedded, failed };
}

/**
 * Cosine similarity between two vectors.
 */
export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0, normA = 0, normB = 0;
  for (let i = 0; i < a.length; i++) {
    const ai = a[i];
    const bi = b[i];
    if (!Number.isFinite(ai) || !Number.isFinite(bi)) return 0;
    dot += ai * bi;
    normA += ai * ai;
    normB += bi * bi;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (!Number.isFinite(denom) || denom === 0) return 0;
  const result = dot / denom;
  return Number.isFinite(result) ? result : 0;
}

/**
 * Score a precomputed query embedding against cached contiguous model-scoped unit vectors
 * and batch-hydrate the top-K chunks in a single SQLite query.
 */
export function semanticSearchWithVector(
  store: CorpusStore,
  queryVec: Float32Array,
  limit: number = 50,
  model: string = DEFAULT_MODEL,
): SemanticCandidate[] {
  if (!Number.isFinite(limit) || limit <= 0) return [];
  const safeLimit = Math.floor(limit);

  const matrix = store.getNormalizedMatrix(model);
  if (matrix.count === 0) return [];

  const { unit: queryUnit, isZero: queryIsZero } = normalizeVector(queryVec);
  const queryDims = queryUnit.length;
  const matrixDims = matrix.dimensions;
  const data = matrix.data;
  const isZero = matrix.isZero;
  const irregular = matrix.irregularVectors;
  const hasIrregular = irregular.size > 0;
  const chunkIds = matrix.chunkIds;
  const count = matrix.count;
  const sameDims = matrixDims === queryDims && queryDims > 0;
  const unrolledEnd = queryDims - (queryDims % 4);

  // Bounded min-heap of size <= safeLimit
  const heap: ScoredChunk[] = [];

  for (let i = 0; i < count; i++) {
    let score = 0;
    if (!queryIsZero && isZero[i] === 0) {
      if (hasIrregular && irregular.has(i)) {
        const vec = irregular.get(i)!;
        if (vec.length === queryDims) {
          score = dotUnrolled(queryUnit, vec, 0, queryDims, unrolledEnd);
        }
      } else if (sameDims) {
        score = dotUnrolled(queryUnit, data, i * matrixDims, queryDims, unrolledEnd);
      }
    }

    if (heap.length < safeLimit) {
      heap.push({ chunk_id: chunkIds[i], score });
      siftUp(heap, heap.length - 1);
    } else if (score > heap[0].score) {
      heap[0] = { chunk_id: chunkIds[i], score };
      siftDown(heap, 0);
    }
  }

  // Sort top-K descending by score
  heap.sort((a, b) => b.score - a.score);

  // Hydrate all top-K chunks in one batched query
  const topIds = heap.map((item) => item.chunk_id);
  const chunkMap = store.getChunksWithDocuments(topIds);

  const results: SemanticCandidate[] = [];
  for (const item of heap) {
    const chunk = chunkMap.get(item.chunk_id);
    if (chunk) {
      results.push({
        ...chunk,
        semantic_score: item.score,
        retrieval_lane: "semantic",
      });
    }
  }

  return results;
}

/**
 * Run semantic search: embed query, compare against cached model-scoped embeddings.
 * Returns top-k candidates by cosine similarity.
 */
export async function semanticSearch(
  store: CorpusStore,
  queryText: string,
  limit: number = 50,
  model: string = DEFAULT_MODEL,
  ollamaUrl: string = DEFAULT_OLLAMA_URL,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
  allowRemoteOllama: boolean = false,
): Promise<SemanticCandidate[]> {
  const queryVec = await generateEmbedding(
    queryText,
    model,
    ollamaUrl,
    timeoutMs,
    allowRemoteOllama,
  );
  if (!queryVec) return []; // Graceful fallback — lexical-only mode

  return semanticSearchWithVector(store, queryVec, limit, model);
}

// ── Vector & Min-Heap Helpers ───────────────────────────────────────

function dotUnrolled(
  query: Float32Array,
  matrixData: Float32Array,
  baseOffset: number,
  dims: number,
  unrolledEnd: number,
): number {
  let d0 = 0;
  let d1 = 0;
  let d2 = 0;
  let d3 = 0;
  let j = 0;
  for (; j < unrolledEnd; j += 4) {
    const o = baseOffset + j;
    d0 += query[j] * matrixData[o];
    d1 += query[j + 1] * matrixData[o + 1];
    d2 += query[j + 2] * matrixData[o + 2];
    d3 += query[j + 3] * matrixData[o + 3];
  }
  let dot = d0 + d1 + d2 + d3;
  for (; j < dims; j++) {
    dot += query[j] * matrixData[baseOffset + j];
  }
  return Number.isFinite(dot) ? dot : 0;
}

function siftUp(heap: ScoredChunk[], idx: number): void {
  while (idx > 0) {
    const parent = (idx - 1) >> 1;
    if (heap[idx].score < heap[parent].score) {
      const tmp = heap[idx];
      heap[idx] = heap[parent];
      heap[parent] = tmp;
      idx = parent;
    } else {
      break;
    }
  }
}

function siftDown(heap: ScoredChunk[], idx: number): void {
  const len = heap.length;
  while (true) {
    const left = (idx << 1) + 1;
    const right = left + 1;
    let smallest = idx;

    if (left < len && heap[left].score < heap[smallest].score) {
      smallest = left;
    }
    if (right < len && heap[right].score < heap[smallest].score) {
      smallest = right;
    }
    if (smallest === idx) break;

    const tmp = heap[idx];
    heap[idx] = heap[smallest];
    heap[smallest] = tmp;
    idx = smallest;
  }
}
