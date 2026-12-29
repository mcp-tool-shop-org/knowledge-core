/**
 * Semantic Search — embedding similarity over chunks.
 *
 * Uses Ollama for local embeddings (nomic-embed-text).
 * Falls back gracefully to empty results if Ollama is unavailable or times out.
 *
 * Uses model-scoped cached L2-normalized unit Float32Array vectors in CorpusStore,
 * bounded top-K min-heap scoring, and single-query batched hydration.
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

const DEFAULT_MODEL = "nomic-embed-text";
const DEFAULT_OLLAMA_URL = "http://localhost:11434";
const DEFAULT_TIMEOUT_MS = 3000;
const DEFAULT_BATCH_TIMEOUT_MS = 30_000;
const DEFAULT_EMBED_BATCH_SIZE = 32;

type ScoredChunk = {
  chunk_id: string;
  score: number;
};

/**
 * Generate a single embedding via Ollama API with an AbortSignal timeout.
 */
export async function generateEmbedding(
  text: string,
  model: string = DEFAULT_MODEL,
  ollamaUrl: string = DEFAULT_OLLAMA_URL,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<Float32Array | null> {
  const safeTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
  try {
    const response = await fetch(`${ollamaUrl}/api/embed`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, input: text }),
      signal: AbortSignal.timeout(safeTimeout),
    });
    if (!response.ok) return null;
    const data = await response.json() as { embeddings?: unknown };
    if (!Array.isArray(data.embeddings) || !Array.isArray(data.embeddings[0])) return null;
    return new Float32Array(data.embeddings[0] as number[]);
  } catch {
    return null;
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
): Promise<Float32Array[] | null> {
  if (texts.length === 0) return [];
  const safeTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_BATCH_TIMEOUT_MS;
  try {
    const response = await fetch(`${ollamaUrl}/api/embed`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, input: texts }),
      signal: AbortSignal.timeout(safeTimeout),
    });
    if (!response.ok) return null;
    const data = await response.json() as { embeddings?: unknown };
    if (!Array.isArray(data.embeddings) || data.embeddings.length !== texts.length) {
      return null;
    }
    const vectors: Float32Array[] = new Array(texts.length);
    for (let i = 0; i < texts.length; i++) {
      const raw = data.embeddings[i];
      if (!Array.isArray(raw)) return null;
      vectors[i] = new Float32Array(raw as number[]);
    }
    return vectors;
  } catch {
    return null;
  }
}

/**
 * Embed all chunks in the store that don't have embeddings for the target model yet.
 * Batches HTTP requests to Ollama and commits each batch in a single SQLite transaction.
 * Falls back to per-chunk embedding if a batch request fails or returns a mismatched count.
 */
export async function embedCorpus(
  store: CorpusStore,
  model: string = DEFAULT_MODEL,
  ollamaUrl: string = DEFAULT_OLLAMA_URL,
  batchSize: number = DEFAULT_EMBED_BATCH_SIZE,
  timeoutMs: number = DEFAULT_BATCH_TIMEOUT_MS,
): Promise<{ embedded: number; failed: number }> {
  const unembedded = store.getUnembeddedChunks(model);
  if (unembedded.length === 0) {
    return { embedded: 0, failed: 0 };
  }

  const safeBatchSize = !Number.isFinite(batchSize)
    ? DEFAULT_EMBED_BATCH_SIZE
    : Math.max(1, Math.floor(batchSize));

  let embedded = 0;
  let failed = 0;

  for (let offset = 0; offset < unembedded.length; offset += safeBatchSize) {
    const batch = unembedded.slice(offset, offset + safeBatchSize);
    const texts = batch.map((c) => c.content);
    const vectors = await generateEmbeddings(texts, model, ollamaUrl, timeoutMs);

    if (vectors && vectors.length === batch.length) {
      const entries: EmbeddingBatchEntry[] = batch.map((chunk, i) => ({
        chunk_id: chunk.chunk_id,
        vector: vectors[i],
        model,
      }));
      store.insertEmbeddings(entries);
      embedded += entries.length;
      continue;
    }

    // Fall back to per-chunk embedding so one bad chunk does not drop the batch
    const fallbackEntries: EmbeddingBatchEntry[] = [];
    for (const chunk of batch) {
      const vector = await generateEmbedding(chunk.content, model, ollamaUrl, timeoutMs);
      if (vector) {
        fallbackEntries.push({ chunk_id: chunk.chunk_id, vector, model });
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
 * Score a precomputed query embedding against cached model-scoped unit vectors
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

  const cached = store.getNormalizedEmbeddings(model);
  if (cached.length === 0) return [];

  const { unit: queryUnit, isZero: queryIsZero } = normalizeVector(queryVec);
  const queryDims = queryUnit.length;

  // Bounded min-heap of size <= safeLimit
  const heap: ScoredChunk[] = [];

  for (let i = 0; i < cached.length; i++) {
    const entry = cached[i];
    let score = 0;
    if (!queryIsZero && !entry.isZero && entry.vector.length === queryDims) {
      let dot = 0;
      const vec = entry.vector;
      for (let d = 0; d < queryDims; d++) {
        dot += queryUnit[d] * vec[d];
      }
      score = Number.isFinite(dot) ? dot : 0;
    }

    if (heap.length < safeLimit) {
      heap.push({ chunk_id: entry.chunk_id, score });
      siftUp(heap, heap.length - 1);
    } else if (score > heap[0].score) {
      heap[0] = { chunk_id: entry.chunk_id, score };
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
): Promise<SemanticCandidate[]> {
  const queryVec = await generateEmbedding(queryText, model, ollamaUrl, timeoutMs);
  if (!queryVec) return []; // Graceful fallback — lexical-only mode

  return semanticSearchWithVector(store, queryVec, limit, model);
}

// ── Min-Heap Helpers ────────────────────────────────────────────────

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
