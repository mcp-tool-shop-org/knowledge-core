/**
 * Corpus Ingestion Pipeline.
 *
 * Loads fixture corpus JSON into the CorpusStore.
 * Normalizes metadata, validates records, populates FTS index.
 */

import { readFileSync } from "node:fs";
import { CorpusStore } from "../storage/corpus-store.js";
import type { TrustTier, ContentType } from "../types.js";

// ── Fixture Corpus Format ───────────────────────────────────────────

type FixtureChunk = {
  chunk_id: string;
  content: string;
  content_type: ContentType;
  tags?: string[];
  applicable_roles?: string[];
  excluded_roles?: string[];
};

type FixtureDocument = {
  document_id: string;
  source_id: string;
  title: string;
  document_type: string;
  domain: string;
  trust_tier: TrustTier;
  updated_at: string;
  chunks: FixtureChunk[];
};

type FixtureCorpus = {
  version: string;
  description: string;
  documents: FixtureDocument[];
};

// ── Ingestion ───────────────────────────────────────────────────────

export type IngestResult = {
  documents_ingested: number;
  chunks_ingested: number;
  errors: string[];
};

type FieldValidationResult =
  | { ok: true; values: string[] }
  | { ok: false; error: string };

function validateOptionalStringArray(val: unknown, fieldName: string): FieldValidationResult {
  if (val === undefined) {
    return { ok: true, values: [] };
  }
  if (!Array.isArray(val)) {
    return { ok: false, error: `${fieldName} must be an array of non-empty strings` };
  }
  for (let i = 0; i < val.length; i++) {
    const item = val[i];
    if (typeof item !== "string" || item.trim().length === 0) {
      return { ok: false, error: `${fieldName}[${i}] must be a non-empty string` };
    }
  }
  return { ok: true, values: val as string[] };
}

/**
 * Ingest a fixture corpus JSON file into the store.
 * Catches filesystem and JSON parse errors and returns a structured IngestResult.
 */
export function ingestFixtureCorpus(store: CorpusStore, corpusPath: string): IngestResult {
  let raw: string;
  try {
    raw = readFileSync(corpusPath, "utf-8");
  } catch (e) {
    return {
      documents_ingested: 0,
      chunks_ingested: 0,
      errors: [`Failed to read corpus file '${corpusPath}': ${(e as Error).message}`],
    };
  }

  let corpus: unknown;
  try {
    corpus = JSON.parse(raw);
  } catch (e) {
    return {
      documents_ingested: 0,
      chunks_ingested: 0,
      errors: [`Failed to parse corpus JSON '${corpusPath}': ${(e as Error).message}`],
    };
  }

  return ingestCorpusData(store, corpus as FixtureCorpus);
}

/**
 * Ingest corpus data directly (for testing without files).
 */
export function ingestCorpusData(store: CorpusStore, corpus: FixtureCorpus): IngestResult {
  const errors: string[] = [];
  let docsIngested = 0;
  let chunksIngested = 0;

  if (!corpus || typeof corpus !== "object" || Array.isArray(corpus) || !Array.isArray(corpus.documents)) {
    return {
      documents_ingested: 0,
      chunks_ingested: 0,
      errors: ["Invalid corpus: documents array is required"],
    };
  }

  const pendingChunks: Array<{
    chunk_id: string;
    document_id: string;
    content: string;
    content_type: ContentType;
    tags: string;
    applicable_roles: string;
    excluded_roles: string;
  }> = [];

  store.transaction(() => {
    for (const doc of corpus.documents) {
      if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
        errors.push("Invalid document entry");
        continue;
      }

      if (!Array.isArray(doc.chunks)) {
        errors.push(`Document ${String(doc.document_id ?? "(unknown)")}: chunks must be an array`);
        continue;
      }

      try {
        store.insertDocument({
          document_id: doc.document_id,
          source_id: doc.source_id,
          title: doc.title,
          document_type: doc.document_type,
          domain: doc.domain,
          trust_tier: doc.trust_tier,
          updated_at: doc.updated_at,
        });
        docsIngested++;

        for (const chunk of doc.chunks) {
          if (!chunk || typeof chunk !== "object" || Array.isArray(chunk)) {
            errors.push(`Document ${doc.document_id}: invalid chunk entry`);
            continue;
          }

          const tagsCheck = validateOptionalStringArray(chunk.tags, "tags");
          if (!tagsCheck.ok) {
            errors.push(`Chunk ${String(chunk.chunk_id ?? "(unknown)")}: ${tagsCheck.error}`);
            continue;
          }

          const applicableCheck = validateOptionalStringArray(chunk.applicable_roles, "applicable_roles");
          if (!applicableCheck.ok) {
            errors.push(`Chunk ${String(chunk.chunk_id ?? "(unknown)")}: ${applicableCheck.error}`);
            continue;
          }

          const excludedCheck = validateOptionalStringArray(chunk.excluded_roles, "excluded_roles");
          if (!excludedCheck.ok) {
            errors.push(`Chunk ${String(chunk.chunk_id ?? "(unknown)")}: ${excludedCheck.error}`);
            continue;
          }

          pendingChunks.push({
            chunk_id: chunk.chunk_id,
            document_id: doc.document_id,
            content: chunk.content,
            content_type: chunk.content_type,
            tags: JSON.stringify(tagsCheck.values),
            applicable_roles: JSON.stringify(applicableCheck.values),
            excluded_roles: JSON.stringify(excludedCheck.values),
          });
        }
      } catch (e) {
        errors.push(`Document ${doc.document_id}: ${(e as Error).message}`);
      }
    }

    if (pendingChunks.length > 0) {
      try {
        store.insertChunksBulk(pendingChunks);
        chunksIngested += pendingChunks.length;
      } catch {
        // Fall back per-chunk so invalid rows (e.g. CHECK constraint violations) are reported individually
        for (const record of pendingChunks) {
          try {
            store.insertChunk(record);
            chunksIngested++;
          } catch (e) {
            errors.push(`Chunk ${record.chunk_id}: ${(e as Error).message}`);
          }
        }
      }
    }
  });

  return {
    documents_ingested: docsIngested,
    chunks_ingested: chunksIngested,
    errors,
  };
}
