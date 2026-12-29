/**
 * Top-level retrieval — the complete pipeline.
 *
 * task + role overlay + corpus → candidates → filter → rerank → bundle
 *
 * This is the single entry point. No other module should reach into the
 * corpus directly for retrieval purposes.
 */

import type { RetrievalBundle, RoleOverlay } from "../types.js";
import type { CorpusStore } from "../storage/corpus-store.js";
import { validateOverlay } from "../validate.js";
import { buildQuery } from "./build-query.js";
import { lexicalSearch } from "./lexical-search.js";
import {
  generateEmbedding,
  semanticSearchWithVector,
  type SemanticCandidate,
} from "./semantic-search.js";
import { mergeCandidates } from "./merge-candidates.js";
import { metadataFilter } from "./metadata-filter.js";
import { rerank } from "./rerank.js";
import { assembleBundle } from "./bundle.js";

export type RetrieveOptions = {
  store: CorpusStore;
  roleId: string;
  taskText: string;
  overlay: RoleOverlay | null;
  packetContextSummary?: string;
  /** Skip semantic search (faster, lexical-only mode) */
  lexicalOnly?: boolean;
  /** Ollama model for embeddings */
  embeddingModel?: string;
  /** Ollama URL */
  ollamaUrl?: string;
  /** Timeout in milliseconds for Ollama embedding requests (default 3000) */
  embeddingTimeoutMs?: number;
};

/**
 * Run the full retrieval pipeline.
 */
export async function retrieve(options: RetrieveOptions): Promise<RetrievalBundle> {
  const startMs = performance.now();

  const { store, roleId, taskText, overlay, packetContextSummary } = options;

  // 0. Enforce role identity binding and overlay validity before any corpus access
  const trimmedRoleId = typeof roleId === "string" ? roleId.trim() : "";
  if (trimmedRoleId.length === 0) {
    throw new Error("Authorization error: roleId must be a non-empty string");
  }

  if (overlay !== null) {
    const validation = validateOverlay(overlay);
    if (!validation.valid) {
      throw new Error(
        `Invalid role overlay for '${trimmedRoleId}': ${validation.errors.join("; ")}`,
      );
    }
    if (overlay.role_id !== trimmedRoleId) {
      throw new Error(
        `Authorization error: overlay.role_id '${overlay.role_id}' does not match roleId '${trimmedRoleId}'`,
      );
    }
  }

  // 1. Build query
  const query = buildQuery(taskText, overlay, packetContextSummary);

  // 2. Candidate generation (overlap Ollama HTTP RTT with synchronous FTS5)
  const queryEmbeddingPromise = !options.lexicalOnly
    ? generateEmbedding(
        query.semantic_text,
        options.embeddingModel,
        options.ollamaUrl,
        options.embeddingTimeoutMs,
      )
    : null;

  const lexicalResults = lexicalSearch(store, query.lexical_fts_query);

  let semanticResults: SemanticCandidate[] = [];
  if (queryEmbeddingPromise) {
    const queryVec = await queryEmbeddingPromise;
    if (queryVec) {
      semanticResults = semanticSearchWithVector(
        store,
        queryVec,
        50,
        options.embeddingModel,
      );
    }
  }

  // 3. Merge + dedupe
  const { merged, deduped_count } = mergeCandidates(lexicalResults, semanticResults);

  // 4. Metadata filter (overlay governance + unconditional role boundary enforcement)
  const filterResult = metadataFilter(merged, overlay, trimmedRoleId);

  // 5. Rerank
  const { ranked } = rerank(filterResult.passed, overlay);

  // 6. Assemble bundle
  const latencyMs = Math.round(performance.now() - startMs);

  return assembleBundle({
    roleId: trimmedRoleId,
    query,
    taskText,
    packetContextSummary,
    ranked,
    rejected: filterResult.rejected,
    overlay,
    forbiddenHits: filterResult.forbidden_hits,
    staleCount: filterResult.stale_count,
    candidatePoolSize: merged.length,
    dedupedCount: deduped_count,
    latencyMs,
  });
}
