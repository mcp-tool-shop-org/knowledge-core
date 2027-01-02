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
  generateEmbeddingDetailed,
  resolveOllamaEmbedUrl,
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
  /** Ollama URL (loopback-only by default) */
  ollamaUrl?: string;
  /** Opt in to non-loopback Ollama URLs (default false) */
  allowRemoteOllama?: boolean;
  /** Timeout in milliseconds for Ollama embedding requests (default 3000) */
  embeddingTimeoutMs?: number;
  /**
   * Behavior when semantic search is requested (lexicalOnly !== true) and fails:
   * - "fallback" (default): degrade to lexical-only with SEMANTIC_FALLBACK warning and renormalized weights
   * - "strict": throw an error describing the embedding failure
   */
  semanticFailurePolicy?: "fallback" | "strict";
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

  // Validate Ollama URL synchronously before starting I/O or SQLite queries
  if (!options.lexicalOnly && options.ollamaUrl !== undefined) {
    resolveOllamaEmbedUrl(options.ollamaUrl, options.allowRemoteOllama);
  }

  // 1. Build query
  const query = buildQuery(taskText, overlay, packetContextSummary);

  // 2. Candidate generation (overlap Ollama HTTP RTT with synchronous FTS5)
  const queryEmbeddingPromise = !options.lexicalOnly
    ? generateEmbeddingDetailed(
        query.semantic_text,
        options.embeddingModel,
        options.ollamaUrl,
        options.embeddingTimeoutMs,
        options.allowRemoteOllama,
      )
    : null;

  const lexicalResults = lexicalSearch(store, query.lexical_fts_query);

  let semanticResults: SemanticCandidate[] = [];
  let semanticDegraded = false;
  let semanticFallbackReason: string | undefined;

  if (queryEmbeddingPromise) {
    const embedResult = await queryEmbeddingPromise;
    if (embedResult.value) {
      semanticResults = semanticSearchWithVector(
        store,
        embedResult.value,
        50,
        options.embeddingModel,
      );
    } else {
      const reason = embedResult.failureReason ?? "network_error";
      if (options.semanticFailurePolicy === "strict") {
        throw new Error(`Semantic search failed (${reason})`);
      }
      semanticDegraded = true;
      semanticFallbackReason = reason;
    }
  }

  // 3. Merge + dedupe
  const { merged, deduped_count } = mergeCandidates(lexicalResults, semanticResults);

  // 4. Metadata filter (overlay governance + unconditional role boundary enforcement)
  const filterResult = metadataFilter(merged, overlay, trimmedRoleId);

  // 5. Rerank (renormalize weights when semantic lane is disabled or degraded)
  const { ranked } = rerank(filterResult.passed, overlay, {
    semanticAvailable: !options.lexicalOnly && !semanticDegraded,
  });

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
    semanticDegraded,
    semanticFallbackReason,
  });
}
