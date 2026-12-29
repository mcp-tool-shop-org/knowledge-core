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

type ModelCacheBucket = {
  list: NormalizedEmbeddingEntry[];
  indexByChunkId: Map<string, number>;
};

// ── Store ───────────────────────────────────────────────────────────

export class CorpusStore {
  private static readonly HYDRATE_BATCH_SIZE = 500;

  private db: Database.Database;
  private normalizedCache = new Map<string, ModelCacheBucket>();
  private hydrateStmtCache = new Map<number, Database.Statement>();

  private stmtInsertDocument: Database.Statement;
  private stmtGetDocument: Database.Statement;
  private stmtInsertChunk: Database.Statement;
  private stmtGetChunk: Database.Statement;
  private stmtGetChunkWithDocument: Database.Statement;
  private stmtSearchFTS: Database.Statement;
  private stmtInsertEmbedding: Database.Statement;
  private stmtGetEmbedding: Database.Statement;
  private stmtGetAllEmbeddings: Database.Statement;
  private stmtGetEmbeddingsByModel: Database.Statement;
  private stmtGetUnembeddedChunksAll: Database.Statement;
  private stmtGetUnembeddedChunksByModel: Database.Statement;
  private stmtGetAllChunksWithDocuments: Database.Statement;
  private stmtChunkCount: Database.Statement;
  private stmtDocumentCount: Database.Statement;

  constructor(dbPath: string = ":memory:") {
    this.db = new Database(dbPath);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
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

    this.stmtGetDocument = this.db.prepare(
      "SELECT * FROM documents WHERE document_id = ?",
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

    this.stmtGetChunk = this.db.prepare(
      "SELECT * FROM chunks WHERE chunk_id = ?",
    );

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

    this.stmtGetEmbedding = this.db.prepare(
      "SELECT vector, model, dimensions FROM embeddings WHERE chunk_id = ?",
    );

    this.stmtGetAllEmbeddings = this.db.prepare(
      "SELECT chunk_id, vector, model, dimensions FROM embeddings",
    );

    this.stmtGetEmbeddingsByModel = this.db.prepare(
      "SELECT chunk_id, vector, model, dimensions FROM embeddings WHERE model = ?",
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

    this.stmtGetAllChunksWithDocuments = this.db.prepare(`
      SELECT c.*, d.source_id, d.title, d.document_type, d.domain, d.trust_tier, d.updated_at
      FROM chunks c JOIN documents d ON c.document_id = d.document_id
    `);

    this.stmtChunkCount = this.db.prepare("SELECT COUNT(*) as count FROM chunks");
    this.stmtDocumentCount = this.db.prepare("SELECT COUNT(*) as count FROM documents");
  }

  private init(): void {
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

    // Detect legacy standalone chunks_fts table and migrate to external-content FTS5 + triggers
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
      // Rollback may have reverted in-flight embedding writes; clear cache to stay consistent
      this.normalizedCache.clear();
      throw err;
    }
  }

  // ── Document Operations ─────────────────────────────────────────

  insertDocument(doc: DocumentRecord): void {
    this.stmtInsertDocument.run(doc);
  }

  getDocument(documentId: string): DocumentRecord | undefined {
    return this.stmtGetDocument.get(documentId) as DocumentRecord | undefined;
  }

  // ── Chunk Operations ────────────────────────────────────────────

  insertChunk(chunk: ChunkRecord): void {
    this.stmtInsertChunk.run(chunk);
  }

  getChunk(chunkId: string): ChunkRecord | undefined {
    return this.stmtGetChunk.get(chunkId) as ChunkRecord | undefined;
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
    if (!stmt) {
      const placeholders = Array.from({ length: count }, () => "?").join(", ");
      stmt = this.db.prepare(`
        SELECT c.*, d.source_id, d.title, d.document_type, d.domain, d.trust_tier, d.updated_at
        FROM chunks c JOIN documents d ON c.document_id = d.document_id
        WHERE c.chunk_id IN (${placeholders})
      `);
      this.hydrateStmtCache.set(count, stmt);
    }
    return stmt;
  }

  // ── FTS Search ──────────────────────────────────────────────────

  /**
   * BM25-ranked full-text search over chunk content and tags.
   * Returns chunks joined with document metadata.
   */
  searchFTS(query: string, limit: number = 50): Array<ChunkWithDocument & { bm25_score: number }> {
    if (!query || !query.trim()) return [];
    if (!Number.isFinite(limit) || limit <= 0) return [];
    const safeLimit = Math.floor(limit);

    try {
      return this.stmtSearchFTS.all(query, safeLimit) as Array<ChunkWithDocument & { bm25_score: number }>;
    } catch {
      // Fall back to sanitized quoted tokens if caller supplied invalid FTS5 syntax
      const tokens = query
        .replace(/[^\w\s-]/g, " ")
        .split(/\s+/)
        .map((t) => t.trim())
        .filter((t) => /\w/.test(t));
      if (tokens.length === 0) return [];
      const sanitized = [...new Set(tokens)].map((t) => `"${t}"`).join(" OR ");
      try {
        return this.stmtSearchFTS.all(sanitized, safeLimit) as Array<ChunkWithDocument & { bm25_score: number }>;
      } catch {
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

  getAllEmbeddings(model?: string): Array<{ chunk_id: string; vector: Float32Array; model: string }> {
    const rows = (
      model !== undefined
        ? this.stmtGetEmbeddingsByModel.all(model)
        : this.stmtGetAllEmbeddings.all()
    ) as Array<{ chunk_id: string; vector: Buffer; model: string; dimensions: number }>;
    return rows.map((r) => ({
      chunk_id: r.chunk_id,
      vector: decodeFloat32(r.vector, r.dimensions),
      model: r.model,
    }));
  }

  /**
   * Lazily load and cache L2-normalized unit Float32Array embeddings for a specific model.
   */
  getNormalizedEmbeddings(model: string): readonly NormalizedEmbeddingEntry[] {
    let bucket = this.normalizedCache.get(model);
    if (bucket) return bucket.list;

    const rows = this.stmtGetEmbeddingsByModel.all(model) as Array<{
      chunk_id: string;
      vector: Buffer;
      model: string;
      dimensions: number;
    }>;

    const list: NormalizedEmbeddingEntry[] = new Array(rows.length);
    const indexByChunkId = new Map<string, number>();

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const decoded = decodeFloat32(row.vector, row.dimensions);
      const { unit, isZero } = normalizeVector(decoded);
      list[i] = { chunk_id: row.chunk_id, vector: unit, isZero };
      indexByChunkId.set(row.chunk_id, i);
    }

    bucket = { list, indexByChunkId };
    this.normalizedCache.set(model, bucket);
    return bucket.list;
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

  private syncCacheOnWrite(chunkId: string, vector: Float32Array, model: string): void {
    // embeddings.chunk_id is PRIMARY KEY, so remove from any other cached model bucket
    for (const [cachedModel, bucket] of this.normalizedCache) {
      if (cachedModel === model) continue;
      const existingIdx = bucket.indexByChunkId.get(chunkId);
      if (existingIdx !== undefined) {
        const lastIdx = bucket.list.length - 1;
        if (existingIdx !== lastIdx) {
          const moved = bucket.list[lastIdx];
          bucket.list[existingIdx] = moved;
          bucket.indexByChunkId.set(moved.chunk_id, existingIdx);
        }
        bucket.list.pop();
        bucket.indexByChunkId.delete(chunkId);
      }
    }

    const bucket = this.normalizedCache.get(model);
    if (!bucket) return;

    const { unit, isZero } = normalizeVector(vector);
    const entry: NormalizedEmbeddingEntry = { chunk_id: chunkId, vector: unit, isZero };
    const existingIdx = bucket.indexByChunkId.get(chunkId);
    if (existingIdx !== undefined) {
      bucket.list[existingIdx] = entry;
    } else {
      bucket.indexByChunkId.set(chunkId, bucket.list.length);
      bucket.list.push(entry);
    }
  }

  // ── Bulk Operations ─────────────────────────────────────────────

  getAllChunksWithDocuments(): ChunkWithDocument[] {
    return this.stmtGetAllChunksWithDocuments.all() as ChunkWithDocument[];
  }

  chunkCount(): number {
    return (this.stmtChunkCount.get() as { count: number }).count;
  }

  documentCount(): number {
    return (this.stmtDocumentCount.get() as { count: number }).count;
  }

  // ── Lifecycle ───────────────────────────────────────────────────

  close(): void {
    this.normalizedCache.clear();
    this.hydrateStmtCache.clear();
    this.db.close();
  }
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

function decodeFloat32(buf: Buffer, dimensions: number): Float32Array {
  const safeDims = Math.max(0, Math.min(dimensions, Math.floor(buf.byteLength / 4)));
  if (buf.byteOffset % 4 === 0) {
    return new Float32Array(buf.buffer, buf.byteOffset, safeDims);
  }
  const copy = new Uint8Array(safeDims * 4);
  copy.set(buf.subarray(0, safeDims * 4));
  return new Float32Array(copy.buffer);
}
