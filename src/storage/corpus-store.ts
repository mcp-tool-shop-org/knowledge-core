/**
 * Corpus Store — SQLite + FTS5 backed document/chunk storage.
 *
 * Owns: storage, indexing, basic retrieval primitives.
 * Does NOT own: scoring, reranking, overlay logic.
 */

import Database from "better-sqlite3";
import type { TrustTier, ContentType } from "../types.js";

// ── Schema Types ────────────────────────────────────────────────────

export type DocumentRecord = {
  document_id: string;
  source_id: string;
  title: string;
  document_type: string;
  domain: string;
  trust_tier: TrustTier;
  updated_at: string; // ISO 8601
};

export type ChunkRecord = {
  chunk_id: string;
  document_id: string;
  content: string;
  content_type: ContentType;
  tags: string; // JSON array
  applicable_roles: string; // JSON array
  excluded_roles: string; // JSON array
};

export type ChunkWithDocument = ChunkRecord & DocumentRecord;

export type NormalizedEmbeddingEntry = {
  chunk_id: string;
  vector: Float32Array;
  isZero: boolean;
};

export type EmbeddingBatchEntry = {
  chunk_id: string;
  vector: Float32Array;
  model: string;
};

export type CorpusStoreOptions = {
  /** SQLite busy timeout in milliseconds for concurrent lock retries (default 5000) */
  busyTimeoutMs?: number;
  /** Maximum byte budget for in-memory normalized embedding matrices across models (default 128 MiB) */
  maxEmbeddingCacheBytes?: number;
};

/**
 * Contiguous Structure-of-Arrays representation of L2-normalized unit vectors for one model.
 */
export type NormalizedVectorMatrix = {
  chunkIds: string[];
  /** Contiguous flat unit vectors of length capacity * dimensions */
  data: Float32Array;
  /** Primary vector dimensionality (0 if all cached vectors are empty/zero) */
  dimensions: number;
  /** Per-entry flag: 1 if zero/invalid, 0 if valid unit vector */
  isZero: Uint8Array;
  /** Fallback storage for rare entries whose dimension differs from primary dimensions */
  irregularVectors: Map<number, Float32Array>;
  indexByChunkId: Map<string, number>;
  count: number;
  capacity: number;
  byteSize: number;
};

const ENTRY_OVERHEAD_BYTES = 64;

// ── Store ───────────────────────────────────────────────────────────

export class CorpusStore {
  private static readonly HYDRATE_BATCH_SIZE = 500;
  private static readonly BULK_FTS_REBUILD_THRESHOLD = 100;
  private static readonly MAX_HYDRATE_STMT_CACHE = 16;
  private static readonly DEFAULT_BUSY_TIMEOUT_MS = 5000;
  private static readonly DEFAULT_MAX_EMBEDDING_CACHE_BYTES = 128 * 1024 * 1024;

  private db: Database.Database;
  private maxEmbeddingCacheBytes: number;
  private totalCacheBytes = 0;
  private normalizedCache = new Map<string, NormalizedVectorMatrix>();
  private hydrateStmtCache = new Map<number, Database.Statement>();

  private stmtInsertDocument: Database.Statement;
  private stmtGetChunkContent: Database.Statement;
  private stmtInsertChunk: Database.Statement;
  private stmtGetChunkWithDocument: Database.Statement;
  private stmtSearchFTS: Database.Statement;
  private stmtInsertEmbedding: Database.Statement;
  private stmtDeleteEmbedding: Database.Statement;
  private stmtGetEmbedding: Database.Statement;
  private stmtGetEmbeddingsByModel: Database.Statement;
  private stmtCountEmbeddingsByModel: Database.Statement;
  private stmtGetModelDimensions: Database.Statement;
  private stmtGetUnembeddedChunksAll: Database.Statement;
  private stmtGetUnembeddedChunksByModel: Database.Statement;
  private stmtChunkCount: Database.Statement;
  private stmtDocumentCount: Database.Statement;

  constructor(dbPath: string = ":memory:", options: CorpusStoreOptions = {}) {
    this.db = new Database(dbPath);
    const busyTimeout =
      options.busyTimeoutMs !== undefined && Number.isFinite(options.busyTimeoutMs)
        ? Math.max(0, Math.floor(options.busyTimeoutMs))
        : CorpusStore.DEFAULT_BUSY_TIMEOUT_MS;
    this.maxEmbeddingCacheBytes =
      options.maxEmbeddingCacheBytes !== undefined && Number.isFinite(options.maxEmbeddingCacheBytes)
        ? Math.max(0, Math.floor(options.maxEmbeddingCacheBytes))
        : CorpusStore.DEFAULT_MAX_EMBEDDING_CACHE_BYTES;

    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.db.pragma(`busy_timeout = ${busyTimeout}`);
    this.init();

    // Compile all hot prepared statements once after schema initialization
    this.stmtInsertDocument = this.db.prepare(`
      INSERT INTO documents (document_id, source_id, title, document_type, domain, trust_tier, updated_at)
      VALUES (@document_id, @source_id, @title, @document_type, @domain, @trust_tier, @updated_at)
      ON CONFLICT(document_id) DO UPDATE SET
        source_id = excluded.source_id,
        title = excluded.title,
        document_type = excluded.document_type,
        domain = excluded.domain,
        trust_tier = excluded.trust_tier,
        updated_at = excluded.updated_at
    `);

    this.stmtGetChunkContent = this.db.prepare(
      "SELECT document_id, content, content_type, tags, applicable_roles, excluded_roles FROM chunks WHERE chunk_id = ?",
    );

    this.stmtInsertChunk = this.db.prepare(`
      INSERT INTO chunks (chunk_id, document_id, content, content_type, tags, applicable_roles, excluded_roles)
      VALUES (@chunk_id, @document_id, @content, @content_type, @tags, @applicable_roles, @excluded_roles)
      ON CONFLICT(chunk_id) DO UPDATE SET
        document_id = excluded.document_id,
        content = excluded.content,
        content_type = excluded.content_type,
        tags = excluded.tags,
        applicable_roles = excluded.applicable_roles,
        excluded_roles = excluded.excluded_roles
    `);

    this.stmtGetChunkWithDocument = this.db.prepare(`
      SELECT c.*, d.source_id, d.title, d.document_type, d.domain, d.trust_tier, d.updated_at
      FROM chunks c JOIN documents d ON c.document_id = d.document_id
      WHERE c.chunk_id = ?
    `);

    this.stmtSearchFTS = this.db.prepare(`
      SELECT c.*, d.source_id, d.title, d.document_type, d.domain, d.trust_tier, d.updated_at,
             -rank AS bm25_score
      FROM chunks_fts fts
      JOIN chunks c ON c.rowid = fts.rowid
      JOIN documents d ON c.document_id = d.document_id
      WHERE chunks_fts MATCH ?
      ORDER BY rank
      LIMIT ?
    `);

    this.stmtInsertEmbedding = this.db.prepare(`
      INSERT OR REPLACE INTO embeddings (chunk_id, vector, model, dimensions)
      VALUES (?, ?, ?, ?)
    `);

    this.stmtDeleteEmbedding = this.db.prepare(
      "DELETE FROM embeddings WHERE chunk_id = ?",
    );

    this.stmtGetEmbedding = this.db.prepare(
      "SELECT vector, model, dimensions FROM embeddings WHERE chunk_id = ?",
    );

    this.stmtGetEmbeddingsByModel = this.db.prepare(
      "SELECT chunk_id, vector, model, dimensions FROM embeddings WHERE model = ?",
    );

    this.stmtCountEmbeddingsByModel = this.db.prepare(
      "SELECT COUNT(*) as count FROM embeddings WHERE model = ?",
    );

    this.stmtGetModelDimensions = this.db.prepare(
      "SELECT dimensions FROM embeddings WHERE model = ? AND dimensions > 0 LIMIT 1",
    );

    this.stmtGetUnembeddedChunksAll = this.db.prepare(`
      SELECT c.chunk_id, c.content
      FROM chunks c
      LEFT JOIN embeddings e ON c.chunk_id = e.chunk_id
      WHERE e.chunk_id IS NULL
    `);

    this.stmtGetUnembeddedChunksByModel = this.db.prepare(`
      SELECT c.chunk_id, c.content
      FROM chunks c
      LEFT JOIN embeddings e ON c.chunk_id = e.chunk_id AND e.model = ?
      WHERE e.chunk_id IS NULL
    `);

    this.stmtChunkCount = this.db.prepare("SELECT COUNT(*) as count FROM chunks");
    this.stmtDocumentCount = this.db.prepare("SELECT COUNT(*) as count FROM documents");
  }

  private init(): void {
    this.db.transaction(() => {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS documents (
          document_id TEXT PRIMARY KEY,
          source_id TEXT NOT NULL,
          title TEXT NOT NULL,
          document_type TEXT NOT NULL,
          domain TEXT NOT NULL,
          trust_tier TEXT NOT NULL CHECK(trust_tier IN ('authoritative','preferred','general','untrusted')),
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS chunks (
          chunk_id TEXT PRIMARY KEY,
          document_id TEXT NOT NULL REFERENCES documents(document_id),
          content TEXT NOT NULL,
          content_type TEXT NOT NULL CHECK(content_type IN ('paragraph','table','list','code','excerpt')),
          tags TEXT NOT NULL DEFAULT '[]',
          applicable_roles TEXT NOT NULL DEFAULT '[]',
          excluded_roles TEXT NOT NULL DEFAULT '[]'
        );

        CREATE INDEX IF NOT EXISTS idx_chunks_document_id ON chunks(document_id);

        CREATE TABLE IF NOT EXISTS embeddings (
          chunk_id TEXT PRIMARY KEY REFERENCES chunks(chunk_id),
          vector BLOB NOT NULL,
          model TEXT NOT NULL,
          dimensions INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_embeddings_model ON embeddings(model);
      `);

      // Detect legacy standalone chunks_fts table and migrate atomically inside this transaction
      const ftsRow = this.db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'chunks_fts'")
        .get() as { sql: string | null } | undefined;

      const isLegacyFts =
        ftsRow !== undefined &&
        (typeof ftsRow.sql !== "string" || !/content\s*=\s*['"]?chunks['"]?/i.test(ftsRow.sql));

      if (isLegacyFts) {
        this.db.exec(`
          DROP TRIGGER IF EXISTS chunks_ai;
          DROP TRIGGER IF EXISTS chunks_ad;
          DROP TRIGGER IF EXISTS chunks_au;
          DROP TABLE IF EXISTS chunks_fts;
        `);
      }

      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
          content,
          tags,
          content='chunks',
          content_rowid='rowid',
          tokenize='porter unicode61'
        );

        CREATE TRIGGER IF NOT EXISTS chunks_ai AFTER INSERT ON chunks BEGIN
          INSERT INTO chunks_fts(rowid, content, tags) VALUES (new.rowid, new.content, new.tags);
        END;

        CREATE TRIGGER IF NOT EXISTS chunks_ad AFTER DELETE ON chunks BEGIN
          INSERT INTO chunks_fts(chunks_fts, rowid, content, tags) VALUES ('delete', old.rowid, old.content, old.tags);
        END;

        CREATE TRIGGER IF NOT EXISTS chunks_au AFTER UPDATE ON chunks BEGIN
          INSERT INTO chunks_fts(chunks_fts, rowid, content, tags) VALUES ('delete', old.rowid, old.content, old.tags);
          INSERT INTO chunks_fts(rowid, content, tags) VALUES (new.rowid, new.content, new.tags);
        END;
      `);

      if (isLegacyFts) {
        this.db.exec("INSERT INTO chunks_fts(chunks_fts) VALUES('rebuild')");
      }
    })();
  }

  // ── Transactions ────────────────────────────────────────────────

  /**
   * Execute a function inside a single SQLite transaction.
   */
  transaction<T>(fn: () => T): T {
    const runTx = this.db.transaction(fn);
    try {
      return runTx();
    } catch (err) {
      // Rollback may have reverted in-flight writes; clear cache to stay consistent
      this.normalizedCache.clear();
      this.totalCacheBytes = 0;
      throw err;
    }
  }

  // ── Document Operations ─────────────────────────────────────────

  insertDocument(doc: DocumentRecord): void {
    this.stmtInsertDocument.run(doc);
  }

  // ── Chunk Operations ────────────────────────────────────────────

  /**
   * Insert or update a chunk. Skips writes completely when the stored row is
   * already identical (avoiding redundant FTS5 triggers on idempotent re-ingest).
   * When an existing chunk's content changes, invalidates its obsolete embedding
   * in SQLite and in-memory caches so getUnembeddedChunks schedules re-embedding.
   */
  insertChunk(chunk: ChunkRecord): void {
    const apply = (): boolean => {
      const existing = this.stmtGetChunkContent.get(chunk.chunk_id) as Omit<ChunkRecord, "chunk_id"> | undefined;
      if (
        existing !== undefined &&
        existing.document_id === chunk.document_id &&
        existing.content === chunk.content &&
        existing.content_type === chunk.content_type &&
        existing.tags === chunk.tags &&
        existing.applicable_roles === chunk.applicable_roles &&
        existing.excluded_roles === chunk.excluded_roles
      ) {
        return false;
      }
      this.stmtInsertChunk.run(chunk);
      if (existing !== undefined && existing.content !== chunk.content) {
        this.stmtDeleteEmbedding.run(chunk.chunk_id);
        return true;
      }
      return false;
    };

    const contentChanged = this.db.inTransaction ? apply() : this.db.transaction(apply)();
    if (contentChanged) {
      this.removeChunkFromCache(chunk.chunk_id);
    }
  }

  /**
   * Bulk-insert or update chunks efficiently:
   * - Batch-reads existing chunk state in 500-row IN (...) chunks to skip
   *   identical rows with zero FTS5 churn on idempotent re-ingest.
   * - When the number of new/changed chunks meets BULK_FTS_REBUILD_THRESHOLD,
   *   temporarily suspends per-row FTS5 triggers inside the transaction and
   *   executes a single atomic FTS5 rebuild at the end.
   */
  insertChunksBulk(chunks: ChunkRecord[]): { written: number; skipped: number } {
    if (chunks.length === 0) return { written: 0, skipped: 0 };

    // Last-write-wins dedupe if caller passed duplicate chunk_ids in one batch
    const deduped = new Map<string, ChunkRecord>();
    for (const chunk of chunks) {
      deduped.set(chunk.chunk_id, chunk);
    }
    const uniqueChunks = [...deduped.values()];

    const changedEmbeddingIds: string[] = [];
    let written = 0;
    let skipped = 0;

    const applyBulk = (): void => {
      const existingById = new Map<string, Omit<ChunkRecord, "chunk_id">>();
      const batchSize = CorpusStore.HYDRATE_BATCH_SIZE;
      for (let offset = 0; offset < uniqueChunks.length; offset += batchSize) {
        const slice = uniqueChunks.slice(offset, offset + batchSize);
        const placeholders = Array.from({ length: slice.length }, () => "?").join(", ");
        const rows = this.db
          .prepare(
            `SELECT chunk_id, document_id, content, content_type, tags, applicable_roles, excluded_roles
             FROM chunks WHERE chunk_id IN (${placeholders})`,
          )
          .all(...slice.map((c) => c.chunk_id)) as ChunkRecord[];
        for (const row of rows) {
          existingById.set(row.chunk_id, row);
        }
      }

      const toWrite: ChunkRecord[] = [];
      for (const chunk of uniqueChunks) {
        const existing = existingById.get(chunk.chunk_id);
        if (
          existing !== undefined &&
          existing.document_id === chunk.document_id &&
          existing.content === chunk.content &&
          existing.content_type === chunk.content_type &&
          existing.tags === chunk.tags &&
          existing.applicable_roles === chunk.applicable_roles &&
          existing.excluded_roles === chunk.excluded_roles
        ) {
          skipped++;
          continue;
        }
        toWrite.push(chunk);
        if (existing !== undefined && existing.content !== chunk.content) {
          changedEmbeddingIds.push(chunk.chunk_id);
        }
      }

      if (toWrite.length === 0) return;

      const useBulkRebuild = toWrite.length >= CorpusStore.BULK_FTS_REBUILD_THRESHOLD;
      if (useBulkRebuild) {
        this.db.exec(`
          DROP TRIGGER IF EXISTS chunks_ai;
          DROP TRIGGER IF EXISTS chunks_ad;
          DROP TRIGGER IF EXISTS chunks_au;
        `);
      }

      try {
        for (const chunk of toWrite) {
          this.stmtInsertChunk.run(chunk);
          written++;
        }
        for (const chunkId of changedEmbeddingIds) {
          this.stmtDeleteEmbedding.run(chunkId);
        }
        if (useBulkRebuild) {
          this.db.exec("INSERT INTO chunks_fts(chunks_fts) VALUES('rebuild')");
        }
      } finally {
        if (useBulkRebuild) {
          this.db.exec(`
            CREATE TRIGGER IF NOT EXISTS chunks_ai AFTER INSERT ON chunks BEGIN
              INSERT INTO chunks_fts(rowid, content, tags) VALUES (new.rowid, new.content, new.tags);
            END;
            CREATE TRIGGER IF NOT EXISTS chunks_ad AFTER DELETE ON chunks BEGIN
              INSERT INTO chunks_fts(chunks_fts, rowid, content, tags) VALUES ('delete', old.rowid, old.content, old.tags);
            END;
            CREATE TRIGGER IF NOT EXISTS chunks_au AFTER UPDATE ON chunks BEGIN
              INSERT INTO chunks_fts(chunks_fts, rowid, content, tags) VALUES ('delete', old.rowid, old.content, old.tags);
              INSERT INTO chunks_fts(rowid, content, tags) VALUES (new.rowid, new.content, new.tags);
            END;
          `);
        }
      }
    };

    if (this.db.inTransaction) {
      applyBulk();
    } else {
      this.transaction(applyBulk);
    }

    for (const chunkId of changedEmbeddingIds) {
      this.removeChunkFromCache(chunkId);
    }

    return { written, skipped };
  }

  getChunkWithDocument(chunkId: string): ChunkWithDocument | undefined {
    return this.stmtGetChunkWithDocument.get(chunkId) as ChunkWithDocument | undefined;
  }

  /**
   * Batched hydration of ChunkWithDocument rows using chunked parameterized IN (...) queries.
   */
  getChunksWithDocuments(chunkIds: string[]): Map<string, ChunkWithDocument> {
    const result = new Map<string, ChunkWithDocument>();
    if (chunkIds.length === 0) return result;

    const uniqueIds = [...new Set(chunkIds)];
    const batchSize = CorpusStore.HYDRATE_BATCH_SIZE;

    for (let offset = 0; offset < uniqueIds.length; offset += batchSize) {
      const batch = uniqueIds.slice(offset, offset + batchSize);
      const stmt = this.getHydrateStmt(batch.length);
      const rows = stmt.all(...batch) as ChunkWithDocument[];
      for (const row of rows) {
        result.set(row.chunk_id, row);
      }
    }

    return result;
  }

  private getHydrateStmt(count: number): Database.Statement {
    let stmt = this.hydrateStmtCache.get(count);
    if (stmt) {
      // Refresh LRU position
      this.hydrateStmtCache.delete(count);
      this.hydrateStmtCache.set(count, stmt);
      return stmt;
    }

    if (this.hydrateStmtCache.size >= CorpusStore.MAX_HYDRATE_STMT_CACHE) {
      const oldestKey = this.hydrateStmtCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.hydrateStmtCache.delete(oldestKey);
      }
    }

    const placeholders = Array.from({ length: count }, () => "?").join(", ");
    stmt = this.db.prepare(`
      SELECT c.*, d.source_id, d.title, d.document_type, d.domain, d.trust_tier, d.updated_at
      FROM chunks c JOIN documents d ON c.document_id = d.document_id
      WHERE c.chunk_id IN (${placeholders})
    `);
    this.hydrateStmtCache.set(count, stmt);
    return stmt;
  }

  // ── FTS Search ──────────────────────────────────────────────────

  /**
   * Rebuild the external-content FTS5 index from the chunks table inside a transaction.
   */
  rebuildFTS(): void {
    this.db.transaction(() => {
      this.db.exec("INSERT INTO chunks_fts(chunks_fts) VALUES('rebuild')");
    })();
  }

  /**
   * BM25-ranked full-text search over chunk content and tags.
   * Falls back to sanitized quoted tokens only on FTS5 query syntax errors;
   * operational SQLite errors (e.g. SQLITE_BUSY, SQLITE_CORRUPT_VTAB, closed DB) propagate.
   */
  searchFTS(query: string, limit: number = 50): Array<ChunkWithDocument & { bm25_score: number }> {
    if (!query || !query.trim()) return [];
    if (!Number.isFinite(limit) || limit <= 0) return [];
    const safeLimit = Math.floor(limit);

    try {
      return this.stmtSearchFTS.all(query, safeLimit) as Array<ChunkWithDocument & { bm25_score: number }>;
    } catch (err) {
      if (!isFtsSyntaxError(err)) {
        throw err;
      }
      // Fall back to sanitized quoted tokens when caller supplied invalid FTS5 syntax
      const tokens = query
        .replace(/[^\w\s-]/g, " ")
        .split(/\s+/)
        .map((t) => t.trim())
        .filter((t) => /\w/.test(t));
      if (tokens.length === 0) return [];
      const sanitized = [...new Set(tokens)].map((t) => `"${t}"`).join(" OR ");
      try {
        return this.stmtSearchFTS.all(sanitized, safeLimit) as Array<ChunkWithDocument & { bm25_score: number }>;
      } catch (fallbackErr) {
        if (!isFtsSyntaxError(fallbackErr)) {
          throw fallbackErr;
        }
        return [];
      }
    }
  }

  // ── Embedding Operations ────────────────────────────────────────

  insertEmbedding(chunkId: string, vector: Float32Array, model: string): void {
    this.stmtInsertEmbedding.run(
      chunkId,
      Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength),
      model,
      vector.length,
    );
    this.syncCacheOnWrite(chunkId, vector, model);
  }

  /**
   * Insert a batch of embeddings atomically in a single SQLite transaction,
   * updating the in-memory normalized vector cache after commit.
   */
  insertEmbeddings(entries: EmbeddingBatchEntry[]): void {
    if (entries.length === 0) return;
    this.transaction(() => {
      for (const entry of entries) {
        this.stmtInsertEmbedding.run(
          entry.chunk_id,
          Buffer.from(entry.vector.buffer, entry.vector.byteOffset, entry.vector.byteLength),
          entry.model,
          entry.vector.length,
        );
      }
    });
    for (const entry of entries) {
      this.syncCacheOnWrite(entry.chunk_id, entry.vector, entry.model);
    }
  }

  getEmbedding(chunkId: string): { vector: Float32Array; model: string } | undefined {
    const row = this.stmtGetEmbedding.get(chunkId) as
      | { vector: Buffer; model: string; dimensions: number }
      | undefined;
    if (!row) return undefined;
    return {
      vector: decodeFloat32(row.vector, row.dimensions),
      model: row.model,
    };
  }

  /**
   * Return the stored vector dimensionality for a model, if any positive-dimension embeddings exist.
   */
  getModelDimensions(model: string): number | undefined {
    const cached = this.normalizedCache.get(model);
    if (cached && cached.dimensions > 0) {
      return cached.dimensions;
    }
    const row = this.stmtGetModelDimensions.get(model) as { dimensions: number } | undefined;
    return row?.dimensions;
  }

  /**
   * Lazily stream and cache contiguous L2-normalized unit vectors for a specific model,
   * enforcing the configured byte-budget LRU policy across models.
   * Runs count + row scan inside a single SQLite read snapshot so concurrent WAL
   * writers cannot race the preallocated typed-array capacity, with defensive
   * growth if extra rows ever arrive.
   */
  getNormalizedMatrix(model: string): NormalizedVectorMatrix {
    const existing = this.normalizedCache.get(model);
    if (existing) {
      // Refresh LRU order
      this.normalizedCache.delete(model);
      this.normalizedCache.set(model, existing);
      return existing;
    }

    const loadSnapshot = (): NormalizedVectorMatrix => {
      const totalRows = (this.stmtCountEmbeddingsByModel.get(model) as { count: number }).count;
      let capacity = Math.max(totalRows, 0);
      const chunkIds: string[] = new Array(capacity);
      let isZero = new Uint8Array(capacity);
      const irregularVectors = new Map<number, Float32Array>();
      const indexByChunkId = new Map<string, number>();

      let dimensions = 0;
      let data = new Float32Array(0);
      let count = 0;

      // Stream rows via iterate() inside the same read snapshot so only one SQLite BLOB Buffer exists at a time
      const iter = this.stmtGetEmbeddingsByModel.iterate(model) as IterableIterator<{
        chunk_id: string;
        vector: Buffer;
        model: string;
        dimensions: number;
      }>;

      for (const row of iter) {
        const idx = count++;
        if (idx >= capacity) {
          const nextCapacity = Math.max(8, capacity * 2, idx + 1);
          const nextIsZero = new Uint8Array(nextCapacity);
          nextIsZero.set(isZero);
          isZero = nextIsZero;
          if (dimensions > 0) {
            const nextData = new Float32Array(nextCapacity * dimensions);
            nextData.set(data);
            data = nextData;
          }
          capacity = nextCapacity;
        }
        chunkIds[idx] = row.chunk_id;
        indexByChunkId.set(row.chunk_id, idx);

        const decoded = decodeFloat32(row.vector, row.dimensions);
        const { unit, isZero: zeroFlag } = normalizeVector(decoded);

        if (zeroFlag) {
          isZero[idx] = 1;
          continue;
        }

        if (dimensions === 0) {
          dimensions = unit.length;
          data = new Float32Array(capacity * dimensions);
        }

        if (unit.length === dimensions) {
          data.set(unit, idx * dimensions);
        } else {
          irregularVectors.set(idx, unit);
        }
      }

      if (count < chunkIds.length) {
        chunkIds.length = count;
      }

      const matrix: NormalizedVectorMatrix = {
        chunkIds,
        data,
        dimensions,
        isZero,
        irregularVectors,
        indexByChunkId,
        count,
        capacity,
        byteSize: 0,
      };
      matrix.byteSize = computeMatrixBytes(matrix);
      return matrix;
    };

    const matrix = this.db.inTransaction ? loadSnapshot() : this.db.transaction(loadSnapshot)();

    if (this.maxEmbeddingCacheBytes > 0) {
      this.normalizedCache.set(model, matrix);
      this.totalCacheBytes += matrix.byteSize;
      this.evictCacheIfNeeded(model);
    }

    return matrix;
  }

  /**
   * Backward-compatible view over cached L2-normalized unit Float32Array embeddings for a model.
   */
  getNormalizedEmbeddings(model: string): readonly NormalizedEmbeddingEntry[] {
    const matrix = this.getNormalizedMatrix(model);
    const list: NormalizedEmbeddingEntry[] = new Array(matrix.count);
    const dims = matrix.dimensions;
    for (let i = 0; i < matrix.count; i++) {
      const isZero = matrix.isZero[i] === 1;
      let vector: Float32Array;
      if (isZero) {
        vector = new Float32Array(dims);
      } else {
        const irregular = matrix.irregularVectors.get(i);
        if (irregular) {
          vector = irregular;
        } else {
          vector = matrix.data.subarray(i * dims, (i + 1) * dims);
        }
      }
      list[i] = { chunk_id: matrix.chunkIds[i], vector, isZero };
    }
    return list;
  }

  /**
   * Select only chunk_id and content for chunks missing from embeddings
   * (optionally scoped to a specific model).
   */
  getUnembeddedChunks(model?: string): Array<{ chunk_id: string; content: string }> {
    if (model !== undefined) {
      return this.stmtGetUnembeddedChunksByModel.all(model) as Array<{ chunk_id: string; content: string }>;
    }
    return this.stmtGetUnembeddedChunksAll.all() as Array<{ chunk_id: string; content: string }>;
  }

  private removeChunkFromCache(chunkId: string, skipModel?: string): void {
    for (const [cachedModel, matrix] of this.normalizedCache) {
      if (cachedModel === skipModel) continue;
      const existingIdx = matrix.indexByChunkId.get(chunkId);
      if (existingIdx === undefined) continue;

      const lastIdx = matrix.count - 1;
      if (existingIdx !== lastIdx) {
        const movedChunkId = matrix.chunkIds[lastIdx];
        matrix.chunkIds[existingIdx] = movedChunkId;
        matrix.isZero[existingIdx] = matrix.isZero[lastIdx];
        matrix.indexByChunkId.set(movedChunkId, existingIdx);

        const dims = matrix.dimensions;
        if (dims > 0) {
          matrix.data.copyWithin(existingIdx * dims, lastIdx * dims, (lastIdx + 1) * dims);
        }

        const movedIrregular = matrix.irregularVectors.get(lastIdx);
        if (movedIrregular !== undefined) {
          matrix.irregularVectors.set(existingIdx, movedIrregular);
          matrix.irregularVectors.delete(lastIdx);
        } else {
          matrix.irregularVectors.delete(existingIdx);
        }
      } else {
        matrix.irregularVectors.delete(existingIdx);
      }

      matrix.chunkIds.pop();
      matrix.indexByChunkId.delete(chunkId);
      matrix.count = lastIdx;
      this.updateMatrixByteSize(matrix);
    }
  }

  private syncCacheOnWrite(chunkId: string, vector: Float32Array, model: string): void {
    // embeddings.chunk_id is PRIMARY KEY, so remove from any other cached model bucket
    this.removeChunkFromCache(chunkId, model);

    const matrix = this.normalizedCache.get(model);
    if (!matrix) return;

    const { unit, isZero } = normalizeVector(vector);
    let idx = matrix.indexByChunkId.get(chunkId);

    if (idx === undefined) {
      idx = matrix.count;
      if (idx >= matrix.capacity) {
        this.growMatrix(matrix, Math.max(8, matrix.capacity * 2));
      }
      matrix.chunkIds[idx] = chunkId;
      matrix.indexByChunkId.set(chunkId, idx);
      matrix.count = idx + 1;
    }

    if (isZero) {
      matrix.isZero[idx] = 1;
      matrix.irregularVectors.delete(idx);
      if (matrix.dimensions > 0) {
        matrix.data.fill(0, idx * matrix.dimensions, (idx + 1) * matrix.dimensions);
      }
    } else {
      matrix.isZero[idx] = 0;
      if (matrix.dimensions === 0) {
        matrix.dimensions = unit.length;
        matrix.data = new Float32Array(matrix.capacity * matrix.dimensions);
      }
      if (unit.length === matrix.dimensions) {
        matrix.irregularVectors.delete(idx);
        matrix.data.set(unit, idx * matrix.dimensions);
      } else {
        matrix.irregularVectors.set(idx, unit);
      }
    }

    this.updateMatrixByteSize(matrix);
    this.evictCacheIfNeeded(model);
  }

  private growMatrix(matrix: NormalizedVectorMatrix, newCapacity: number): void {
    const newIsZero = new Uint8Array(newCapacity);
    newIsZero.set(matrix.isZero.subarray(0, matrix.count));
    matrix.isZero = newIsZero;

    if (matrix.dimensions > 0) {
      const newData = new Float32Array(newCapacity * matrix.dimensions);
      newData.set(matrix.data.subarray(0, matrix.count * matrix.dimensions));
      matrix.data = newData;
    }

    matrix.capacity = newCapacity;
  }

  private updateMatrixByteSize(matrix: NormalizedVectorMatrix): void {
    const nextBytes = computeMatrixBytes(matrix);
    this.totalCacheBytes += nextBytes - matrix.byteSize;
    matrix.byteSize = nextBytes;
  }

  private evictCacheIfNeeded(protectedModel: string): void {
    if (this.totalCacheBytes <= this.maxEmbeddingCacheBytes) return;
    for (const [cachedModel, matrix] of this.normalizedCache) {
      if (this.totalCacheBytes <= this.maxEmbeddingCacheBytes) break;
      if (cachedModel === protectedModel) continue;
      this.normalizedCache.delete(cachedModel);
      this.totalCacheBytes -= matrix.byteSize;
    }
  }

  // ── Counts & Diagnostics ────────────────────────────────────────

  chunkCount(): number {
    return (this.stmtChunkCount.get() as { count: number }).count;
  }

  documentCount(): number {
    return (this.stmtDocumentCount.get() as { count: number }).count;
  }

  /** Number of cached prepared hydration statements (bounded for memory safety). */
  getHydrateStmtCacheSize(): number {
    return this.hydrateStmtCache.size;
  }

  /** Models currently resident in the normalized embedding LRU cache. */
  getCachedEmbeddingModels(): string[] {
    return [...this.normalizedCache.keys()];
  }

  // ── Lifecycle ───────────────────────────────────────────────────

  close(): void {
    this.normalizedCache.clear();
    this.totalCacheBytes = 0;
    this.hydrateStmtCache.clear();
    this.db.close();
  }
}

function computeMatrixBytes(matrix: NormalizedVectorMatrix): number {
  let bytes = matrix.data.byteLength + matrix.isZero.byteLength + matrix.count * ENTRY_OVERHEAD_BYTES;
  for (const vec of matrix.irregularVectors.values()) {
    bytes += vec.byteLength;
  }
  return bytes;
}

function isFtsSyntaxError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as { code?: unknown }).code;
  if (code !== "SQLITE_ERROR") return false;
  return /fts5|syntax error|unterminated string|no such column|malformed MATCH|unknown special query/i.test(err.message);
}

export function normalizeVector(v: Float32Array): { unit: Float32Array; isZero: boolean } {
  const len = v.length;
  if (len === 0) {
    return { unit: new Float32Array(0), isZero: true };
  }
  let normSq = 0;
  for (let i = 0; i < len; i++) {
    const x = v[i];
    if (!Number.isFinite(x)) {
      return { unit: new Float32Array(len), isZero: true };
    }
    normSq += x * x;
  }
  const norm = Math.sqrt(normSq);
  if (!Number.isFinite(norm) || norm === 0) {
    return { unit: new Float32Array(len), isZero: true };
  }
  const invNorm = 1 / norm;
  const unit = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    unit[i] = v[i] * invNorm;
  }
  return { unit, isZero: false };
}

export function decodeFloat32(buf: Buffer, dimensions: number): Float32Array {
  const safeDims = Math.max(0, Math.min(dimensions, Math.floor(buf.byteLength / 4)));
  if (buf.byteOffset % 4 === 0) {
    return new Float32Array(buf.buffer, buf.byteOffset, safeDims);
  }
  const copy = new Uint8Array(safeDims * 4);
  copy.set(buf.subarray(0, safeDims * 4));
  return new Float32Array(copy.buffer);
}
