import { describe, it, expect, afterEach, vi } from "vitest";
import { CorpusStore } from "../src/storage/corpus-store.js";
import {
  generateEmbedding,
  generateEmbeddings,
  embedCorpus,
  semanticSearch,
  cosineSimilarity,
} from "../src/retrieve/semantic-search.js";
import { retrieve } from "../src/retrieve/retrieve.js";

function seedStore(chunkCount: number): CorpusStore {
  const store = new CorpusStore(":memory:");
  store.transaction(() => {
    store.insertDocument({
      document_id: "doc-main",
      source_id: "shared-docs",
      title: "Semantic Test Corpus",
      document_type: "guide",
      domain: "security",
      trust_tier: "authoritative",
      updated_at: "2026-02-01T00:00:00Z",
    });
    for (let i = 0; i < chunkCount; i++) {
      store.insertChunk({
        chunk_id: `chunk-${i}`,
        document_id: "doc-main",
        content: `Chunk ${i} discussing authentication and access control topic ${i}.`,
        content_type: "paragraph",
        tags: JSON.stringify(["auth", `topic-${i}`]),
        applicable_roles: "[]",
        excluded_roles: "[]",
      });
    }
  });
  return store;
}

function mockJsonResponse(body: unknown, ok = true, status = 200): Response {
  return {
    ok,
    status,
    json: async () => body,
  } as Response;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("semantic search caching, parity, and batch hydration (474e9c8a)", () => {
  it("matches brute-force cosineSimilarity top-K and isolates models", async () => {
    const store = seedStore(6);
    try {
      const vectors = [
        new Float32Array([1, 0, 0, 0]),
        new Float32Array([0.9, 0.4, 0, 0]),
        new Float32Array([0.5, 0.5, 0.5, 0.5]),
        new Float32Array([0, 1, 0, 0]),
        new Float32Array([-1, 0, 0, 0]),
        new Float32Array([0.8, 0.1, 0.1, 0]),
      ];

      store.insertEmbeddings([
        { chunk_id: "chunk-0", vector: vectors[0], model: "model-a" },
        { chunk_id: "chunk-1", vector: vectors[1], model: "model-a" },
        { chunk_id: "chunk-2", vector: vectors[2], model: "model-a" },
        { chunk_id: "chunk-3", vector: vectors[3], model: "model-a" },
        { chunk_id: "chunk-4", vector: vectors[4], model: "model-a" },
        { chunk_id: "chunk-5", vector: vectors[5], model: "model-b" },
      ]);

      const queryVec = new Float32Array([0.95, 0.25, 0, 0]);
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => mockJsonResponse({ embeddings: [Array.from(queryVec)] })),
      );

      const hydrateBatchSpy = vi.spyOn(store, "getChunksWithDocuments");
      const hydrateSingleSpy = vi.spyOn(store, "getChunkWithDocument");

      const results = await semanticSearch(store, "auth query", 3, "model-a", "http://mock-ollama");

      expect(results).toHaveLength(3);
      // model-b chunk-5 must NOT appear in model-a search
      expect(results.some((r) => r.chunk_id === "chunk-5")).toBe(false);

      // Single batched hydration query, zero N+1 single-chunk lookups
      expect(hydrateBatchSpy).toHaveBeenCalledTimes(1);
      expect(hydrateSingleSpy).not.toHaveBeenCalled();

      // Exact cosine parity against brute-force baseline
      const expected = vectors
        .slice(0, 5)
        .map((vec, i) => ({ chunk_id: `chunk-${i}`, score: cosineSimilarity(queryVec, vec) }))
        .sort((a, b) => b.score - a.score)
        .slice(0, 3);

      expect(results.map((r) => r.chunk_id)).toEqual(expected.map((e) => e.chunk_id));
      for (let i = 0; i < expected.length; i++) {
        expect(results[i].semantic_score).toBeCloseTo(expected[i].score, 5);
      }
    } finally {
      store.close();
    }
  });

  it("keeps normalized vector cache synchronized on insertEmbedding and insertEmbeddings", async () => {
    const store = seedStore(3);
    try {
      store.insertEmbedding("chunk-0", new Float32Array([0, 1, 0]), "nomic-embed-text");
      store.insertEmbedding("chunk-1", new Float32Array([0, 0, 1]), "nomic-embed-text");

      const queryVec = new Float32Array([1, 0, 0]);
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => mockJsonResponse({ embeddings: [Array.from(queryVec)] })),
      );

      // Prime cache
      const first = await semanticSearch(store, "q", 2, "nomic-embed-text", "http://mock");
      expect(first[0].semantic_score).toBeCloseTo(0, 5);

      // Insert new matching vector via insertEmbedding — cache must reflect immediately
      store.insertEmbedding("chunk-2", new Float32Array([1, 0, 0]), "nomic-embed-text");
      const second = await semanticSearch(store, "q", 2, "nomic-embed-text", "http://mock");
      expect(second[0].chunk_id).toBe("chunk-2");
      expect(second[0].semantic_score).toBeCloseTo(1, 5);

      // Replace chunk-2 via insertEmbeddings with orthogonal vector and boost chunk-0
      store.insertEmbeddings([
        { chunk_id: "chunk-2", vector: new Float32Array([0, 1, 0]), model: "nomic-embed-text" },
        { chunk_id: "chunk-0", vector: new Float32Array([1, 0, 0]), model: "nomic-embed-text" },
      ]);
      const third = await semanticSearch(store, "q", 2, "nomic-embed-text", "http://mock");
      expect(third[0].chunk_id).toBe("chunk-0");
      expect(third[0].semantic_score).toBeCloseTo(1, 5);

      // Moving chunk-0 to another model removes it from nomic-embed-text cache
      store.insertEmbedding("chunk-0", new Float32Array([1, 0, 0]), "other-model");
      const fourth = await semanticSearch(store, "q", 5, "nomic-embed-text", "http://mock");
      expect(fourth.some((c) => c.chunk_id === "chunk-0")).toBe(false);
    } finally {
      store.close();
    }
  });

  it("handles zero-norm, empty, mismatched-dim, and non-finite vectors safely", async () => {
    const store = seedStore(4);
    try {
      store.insertEmbeddings([
        { chunk_id: "chunk-0", vector: new Float32Array([0, 0, 0]), model: "m" },
        { chunk_id: "chunk-1", vector: new Float32Array([Number.NaN, 1, 0]), model: "m" },
        { chunk_id: "chunk-2", vector: new Float32Array([1, 0]), model: "m" },
        { chunk_id: "chunk-3", vector: new Float32Array([1, 0, 0]), model: "m" },
      ]);

      vi.stubGlobal(
        "fetch",
        vi.fn(async () => mockJsonResponse({ embeddings: [[1, 0, 0]] })),
      );

      const results = await semanticSearch(store, "q", 4, "m", "http://mock");
      expect(results[0].chunk_id).toBe("chunk-3");
      expect(results[0].semantic_score).toBeCloseTo(1, 5);
      for (const r of results.slice(1)) {
        expect(r.semantic_score).toBe(0);
        expect(Number.isFinite(r.semantic_score)).toBe(true);
      }
    } finally {
      store.close();
    }
  });

  it("chunks getChunksWithDocuments cleanly above SQLite batch size (>500 IDs)", () => {
    const store = seedStore(620);
    try {
      const ids = Array.from({ length: 620 }, (_, i) => `chunk-${i}`);
      const hydrated = store.getChunksWithDocuments(ids);
      expect(hydrated.size).toBe(620);
      expect(hydrated.get("chunk-0")?.chunk_id).toBe("chunk-0");
      expect(hydrated.get("chunk-619")?.chunk_id).toBe("chunk-619");
    } finally {
      store.close();
    }
  });

  it("aborts hung Ollama fetch via AbortSignal.timeout and falls back to lexical in retrieve()", async () => {
    const store = seedStore(2);
    try {
      const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
        return new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          expect(signal).toBeDefined();
          if (signal?.aborted) {
            reject(signal.reason ?? new Error("Aborted"));
            return;
          }
          signal?.addEventListener("abort", () => {
            reject(signal.reason ?? new Error("TimeoutError"));
          });
        });
      });
      vi.stubGlobal("fetch", fetchMock);

      const direct = await generateEmbedding("hello", "nomic-embed-text", "http://hung-ollama", 30);
      expect(direct).toBeNull();

      const start = performance.now();
      const bundle = await retrieve({
        store,
        roleId: "shared-reader",
        taskText: "authentication access control",
        overlay: null,
        lexicalOnly: false,
        ollamaUrl: "http://hung-ollama",
        embeddingTimeoutMs: 40,
      });
      const elapsed = performance.now() - start;

      expect(elapsed).toBeLessThan(1500);
      expect(bundle.selected.length).toBeGreaterThan(0);
    } finally {
      store.close();
    }
  });

  it("initiates Ollama embedding fetch BEFORE running synchronous lexicalSearch in retrieve()", async () => {
    const store = seedStore(2);
    try {
      store.insertEmbedding("chunk-0", new Float32Array([1, 0, 0]), "nomic-embed-text");
      const events: string[] = [];

      const origSearchFTS = store.searchFTS.bind(store);
      vi.spyOn(store, "searchFTS").mockImplementation((q, limit) => {
        events.push("searchFTS");
        return origSearchFTS(q, limit);
      });

      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          events.push("fetch-started");
          return mockJsonResponse({ embeddings: [[1, 0, 0]] });
        }),
      );

      const bundle = await retrieve({
        store,
        roleId: "shared-reader",
        taskText: "authentication",
        overlay: null,
        lexicalOnly: false,
        ollamaUrl: "http://mock",
      });

      expect(bundle.selected.length).toBeGreaterThan(0);
      expect(events[0]).toBe("fetch-started");
      expect(events[1]).toBe("searchFTS");
    } finally {
      store.close();
    }
  });
});

describe("batched corpus embedding (d8062521)", () => {
  it("queries only unembedded chunks via SQL anti-join and batches /api/embed calls", async () => {
    const store = seedStore(5);
    try {
      // Pre-embed chunk-0 for model-x so it is skipped
      store.insertEmbedding("chunk-0", new Float32Array([1, 0]), "model-x");

      const unembedded = store.getUnembeddedChunks("model-x");
      expect(unembedded.map((c) => c.chunk_id)).toEqual(["chunk-1", "chunk-2", "chunk-3", "chunk-4"]);

      const requestedBatches: string[][] = [];
      const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { model: string; input: string[] | string };
        expect(body.model).toBe("model-x");
        const inputs = Array.isArray(body.input) ? body.input : [body.input];
        requestedBatches.push(inputs);
        return mockJsonResponse({
          embeddings: inputs.map((_, idx) => [idx + 1, 0.5]),
        });
      });
      vi.stubGlobal("fetch", fetchMock);

      const insertBatchSpy = vi.spyOn(store, "insertEmbeddings");

      const res = await embedCorpus(store, "model-x", "http://mock", 2);
      expect(res).toEqual({ embedded: 4, failed: 0 });
      expect(requestedBatches).toHaveLength(2);
      expect(requestedBatches[0]).toHaveLength(2);
      expect(requestedBatches[1]).toHaveLength(2);
      expect(insertBatchSpy).toHaveBeenCalledTimes(2);
      expect(store.getUnembeddedChunks("model-x")).toHaveLength(0);
    } finally {
      store.close();
    }
  });

  it("returns { embedded: 0, failed: 0 } with zero HTTP calls on empty or fully embedded corpora", async () => {
    const emptyStore = new CorpusStore(":memory:");
    const fullStore = seedStore(2);
    try {
      fullStore.insertEmbeddings([
        { chunk_id: "chunk-0", vector: new Float32Array([1, 0]), model: "m" },
        { chunk_id: "chunk-1", vector: new Float32Array([0, 1]), model: "m" },
      ]);

      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);
      const insertSpy = vi.spyOn(fullStore, "insertEmbeddings");

      expect(await embedCorpus(emptyStore, "m", "http://mock")).toEqual({ embedded: 0, failed: 0 });
      expect(await embedCorpus(fullStore, "m", "http://mock")).toEqual({ embedded: 0, failed: 0 });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(insertSpy).not.toHaveBeenCalled();
    } finally {
      emptyStore.close();
      fullStore.close();
    }
  });

  it("falls back to per-chunk generateEmbedding on batch HTTP error or mismatched vector count", async () => {
    const store = seedStore(3);
    try {
      const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { input: string[] | string };
        // Fail batch array request with mismatched length
        if (Array.isArray(body.input)) {
          return mockJsonResponse({ embeddings: [[1, 0]] }); // length 1 !== 3
        }
        // Per-chunk fallback: fail chunk-1, succeed chunk-0 & chunk-2
        if (body.input.includes("Chunk 1")) {
          return mockJsonResponse({}, false, 500);
        }
        return mockJsonResponse({ embeddings: [[0.5, 0.5]] });
      });
      vi.stubGlobal("fetch", fetchMock);

      const res = await embedCorpus(store, "m", "http://mock", 10);
      expect(res).toEqual({ embedded: 2, failed: 1 });
      expect(store.getEmbedding("chunk-0")).toBeDefined();
      expect(store.getEmbedding("chunk-1")).toBeUndefined();
      expect(store.getEmbedding("chunk-2")).toBeDefined();
    } finally {
      store.close();
    }
  });

  it("clamps invalid batchSize and preserves Float32Array subarray views in insertEmbeddings", async () => {
    const store = seedStore(2);
    try {
      const backing = new Float32Array([99, 1.25, -2.5, 3.75, 88]);
      const view0 = backing.subarray(1, 4); // byteOffset = 4
      const view1 = backing.subarray(2, 5); // byteOffset = 8

      store.insertEmbeddings([
        { chunk_id: "chunk-0", vector: view0, model: "sub-m" },
        { chunk_id: "chunk-1", vector: view1, model: "sub-m" },
      ]);

      expect(Array.from(store.getEmbedding("chunk-0")!.vector)).toEqual([1.25, -2.5, 3.75]);
      expect(Array.from(store.getEmbedding("chunk-1")!.vector)).toEqual([-2.5, 3.75, 88]);

      // Invalid batchSize (0 and -3) clamps to 1 without throwing
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: string, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body)) as { input: string[] };
          return mockJsonResponse({ embeddings: body.input.map(() => [1, 0]) });
        }),
      );
      const res = await embedCorpus(store, "new-m", "http://mock", 0);
      expect(res).toEqual({ embedded: 2, failed: 0 });
    } finally {
      store.close();
    }
  });

  it("generateEmbeddings returns [] for empty input without calling fetch", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    expect(await generateEmbeddings([], "m", "http://mock")).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
