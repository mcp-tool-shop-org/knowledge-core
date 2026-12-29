import { describe, it, expect, afterEach, vi } from "vitest";
import { CorpusStore } from "../src/storage/corpus-store.js";
import {
  generateEmbedding,
  generateEmbeddings,
  embedCorpus,
  semanticSearch,
  cosineSimilarity,
  resolveOllamaEmbedUrl,
  validateEmbeddingVector,
  resetSemanticSearchState,
} from "../src/retrieve/semantic-search.js";
import { mergeCandidates } from "../src/retrieve/merge-candidates.js";
import { rerank } from "../src/retrieve/rerank.js";
import { retrieve } from "../src/retrieve/retrieve.js";
import { validateBundle } from "../src/validate.js";

const MOCK_OLLAMA = "http://127.0.0.1:11434";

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
  resetSemanticSearchState();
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

      const results = await semanticSearch(store, "auth query", 3, "model-a", MOCK_OLLAMA);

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
      const first = await semanticSearch(store, "q", 2, "nomic-embed-text", MOCK_OLLAMA);
      expect(first[0].semantic_score).toBeCloseTo(0, 5);

      // Insert new matching vector via insertEmbedding — cache must reflect immediately
      store.insertEmbedding("chunk-2", new Float32Array([1, 0, 0]), "nomic-embed-text");
      const second = await semanticSearch(store, "q", 2, "nomic-embed-text", MOCK_OLLAMA);
      expect(second[0].chunk_id).toBe("chunk-2");
      expect(second[0].semantic_score).toBeCloseTo(1, 5);

      // Replace chunk-2 via insertEmbeddings with orthogonal vector and boost chunk-0
      store.insertEmbeddings([
        { chunk_id: "chunk-2", vector: new Float32Array([0, 1, 0]), model: "nomic-embed-text" },
        { chunk_id: "chunk-0", vector: new Float32Array([1, 0, 0]), model: "nomic-embed-text" },
      ]);
      const third = await semanticSearch(store, "q", 2, "nomic-embed-text", MOCK_OLLAMA);
      expect(third[0].chunk_id).toBe("chunk-0");
      expect(third[0].semantic_score).toBeCloseTo(1, 5);

      // Moving chunk-0 to another model removes it from nomic-embed-text cache
      store.insertEmbedding("chunk-0", new Float32Array([1, 0, 0]), "other-model");
      const fourth = await semanticSearch(store, "q", 5, "nomic-embed-text", MOCK_OLLAMA);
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

      const results = await semanticSearch(store, "q", 4, "m", MOCK_OLLAMA);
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

      const direct = await generateEmbedding("hello", "nomic-embed-text", MOCK_OLLAMA, 30);
      expect(direct).toBeNull();

      resetSemanticSearchState();
      const start = performance.now();
      const bundle = await retrieve({
        store,
        roleId: "shared-reader",
        taskText: "authentication access control",
        overlay: null,
        lexicalOnly: false,
        ollamaUrl: MOCK_OLLAMA,
        embeddingTimeoutMs: 40,
      });
      const elapsed = performance.now() - start;

      expect(elapsed).toBeLessThan(1500);
      expect(bundle.selected.length).toBeGreaterThan(0);
      expect(bundle.diagnostics.semantic_degraded).toBe(true);
      expect(bundle.warnings.some((w) => w.code === "SEMANTIC_FALLBACK")).toBe(true);
      expect(validateBundle(bundle).valid).toBe(true);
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
        ollamaUrl: MOCK_OLLAMA,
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

      const res = await embedCorpus(store, "model-x", MOCK_OLLAMA, 2);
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

      expect(await embedCorpus(emptyStore, "m", MOCK_OLLAMA)).toEqual({ embedded: 0, failed: 0 });
      expect(await embedCorpus(fullStore, "m", MOCK_OLLAMA)).toEqual({ embedded: 0, failed: 0 });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(insertSpy).not.toHaveBeenCalled();
    } finally {
      emptyStore.close();
      fullStore.close();
    }
  });

  it("falls back to per-chunk generateEmbedding on batch payload error or mismatched vector count", async () => {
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

      const res = await embedCorpus(store, "m", MOCK_OLLAMA, 10);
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
      const res = await embedCorpus(store, "new-m", MOCK_OLLAMA, 0);
      expect(res).toEqual({ embedded: 2, failed: 0 });
    } finally {
      store.close();
    }
  });

  it("generateEmbeddings returns [] for empty input without calling fetch", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    expect(await generateEmbeddings([], "m", MOCK_OLLAMA)).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("Ollama URL validation & SSRF boundary (171120df)", () => {
  it("allows loopback URLs and anchors requests to /api/embed with redirect: error", async () => {
    expect(resolveOllamaEmbedUrl("http://localhost:11434")).toBe("http://localhost:11434/api/embed");
    expect(resolveOllamaEmbedUrl("http://127.0.0.1:11434/custom/path")).toBe("http://127.0.0.1:11434/api/embed");
    expect(resolveOllamaEmbedUrl("http://[::1]:11434")).toBe("http://[::1]:11434/api/embed");
    expect(resolveOllamaEmbedUrl("https://ollama.internal.example:11434", true)).toBe(
      "https://ollama.internal.example:11434/api/embed",
    );

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe("http://127.0.0.1:11434/api/embed");
      expect(init?.redirect).toBe("error");
      return mockJsonResponse({ embeddings: [[0.5, 0.5]] });
    });
    vi.stubGlobal("fetch", fetchMock);

    const vec = await generateEmbedding("hello", "m", "http://127.0.0.1:11434/ignored-path");
    expect(vec).not.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("rejects non-loopback, non-http(s), credentialed, query, and fragment URLs without calling fetch", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const badUrls = [
      "http://169.254.169.254",
      "https://evil.example.com",
      "file:///etc/passwd",
      "ftp://localhost:11434",
      "http://user:pass@localhost:11434",
      "http://localhost:11434?x=1",
      "http://localhost:11434#frag",
      "not-a-url",
      "",
    ];

    for (const bad of badUrls) {
      await expect(generateEmbedding("text", "m", bad)).rejects.toThrow(/Invalid Ollama URL/);
      await expect(generateEmbeddings(["text"], "m", bad)).rejects.toThrow(/Invalid Ollama URL/);
    }

    const store = seedStore(1);
    try {
      await expect(embedCorpus(store, "m", "https://remote.example.com")).rejects.toThrow(/non-loopback/);
      await expect(
        retrieve({
          store,
          roleId: "reader",
          taskText: "auth",
          overlay: null,
          lexicalOnly: false,
          ollamaUrl: "https://remote.example.com",
        }),
      ).rejects.toThrow(/non-loopback/);
    } finally {
      store.close();
    }

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("permits remote Ollama when allowRemoteOllama: true is explicitly set", async () => {
    const store = seedStore(1);
    try {
      store.insertEmbedding("chunk-0", new Float32Array([1, 0]), "m");
      const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
        expect(url).toBe("https://ollama.example.test:11434/api/embed");
        expect(init?.redirect).toBe("error");
        return mockJsonResponse({ embeddings: [[1, 0]] });
      });
      vi.stubGlobal("fetch", fetchMock);

      const bundle = await retrieve({
        store,
        roleId: "reader",
        taskText: "authentication",
        overlay: null,
        lexicalOnly: false,
        embeddingModel: "m",
        ollamaUrl: "https://ollama.example.test:11434",
        allowRemoteOllama: true,
      });

      expect(bundle.selected).toHaveLength(1);
      expect(bundle.diagnostics.semantic_degraded).toBeUndefined();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      store.close();
    }
  });
});

describe("vector validation, degradation surfacing, weight renormalization, and merge coverage (f2885024)", () => {
  it("validateEmbeddingVector rejects empty, non-finite, float32-overflow, and mismatched-dimension vectors", () => {
    expect(validateEmbeddingVector([])).toBeNull();
    expect(validateEmbeddingVector("not-array")).toBeNull();
    expect(validateEmbeddingVector([1, Number.NaN])).toBeNull();
    expect(validateEmbeddingVector([1, Number.POSITIVE_INFINITY])).toBeNull();
    expect(validateEmbeddingVector([1, "2" as any])).toBeNull();
    expect(validateEmbeddingVector([1e300, 1])).toBeNull(); // overflows float32 to Infinity
    expect(validateEmbeddingVector([1, 2], 3)).toBeNull();
    expect(Array.from(validateEmbeddingVector([1, 2], 2)!)).toEqual([1, 2]);
  });

  it("embedCorpus refuses to persist empty, NaN, Infinity, or mismatched-dimension vectors", async () => {
    const store = seedStore(4);
    try {
      // Seed chunk-0 with 2-dim vector so model "m" expects dim=2
      store.insertEmbedding("chunk-0", new Float32Array([1, 0]), "m");

      const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { input: string[] | string };
        if (Array.isArray(body.input)) {
          // Batch contains invalid vectors -> rejected -> falls back to per-chunk
          return mockJsonResponse({ embeddings: [[], [1, Number.NaN], [1, 0, 0]] });
        }
        if (body.input.includes("Chunk 1")) {
          return mockJsonResponse({ embeddings: [[]] }); // empty
        }
        if (body.input.includes("Chunk 2")) {
          return mockJsonResponse({ embeddings: [[1, 0, 0]] }); // mismatched dim (3 vs 2)
        }
        return mockJsonResponse({ embeddings: [[0.5, 0.5]] }); // valid 2-dim for Chunk 3
      });
      vi.stubGlobal("fetch", fetchMock);

      const res = await embedCorpus(store, "m", MOCK_OLLAMA, 10);
      expect(res).toEqual({ embedded: 1, failed: 2 });
      expect(store.getEmbedding("chunk-1")).toBeUndefined();
      expect(store.getEmbedding("chunk-2")).toBeUndefined();
      expect(store.getEmbedding("chunk-3")).toBeDefined();
      expect(store.getUnembeddedChunks("m").map((c) => c.chunk_id)).toEqual(["chunk-1", "chunk-2"]);
    } finally {
      store.close();
    }
  });

  it("surfaces SEMANTIC_FALLBACK warning, renormalizes rerank weights on outage, and supports strict policy", async () => {
    const store = seedStore(2);
    try {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          throw new Error("ECONNREFUSED");
        }),
      );

      // Default fallback policy
      const degradedBundle = await retrieve({
        store,
        roleId: "shared-reader",
        taskText: "authentication",
        overlay: null,
        lexicalOnly: false,
        ollamaUrl: MOCK_OLLAMA,
      });

      expect(validateBundle(degradedBundle).valid).toBe(true);
      expect(degradedBundle.diagnostics.semantic_degraded).toBe(true);
      expect(degradedBundle.diagnostics.semantic_fallback_reason).toBe("network_error");
      expect(degradedBundle.warnings.some((w) => w.code === "SEMANTIC_FALLBACK")).toBe(true);

      // Intentional lexicalOnly: true must NOT emit SEMANTIC_FALLBACK
      const lexicalBundle = await retrieve({
        store,
        roleId: "shared-reader",
        taskText: "authentication",
        overlay: null,
        lexicalOnly: true,
      });
      expect(lexicalBundle.diagnostics.semantic_degraded).toBeUndefined();
      expect(lexicalBundle.warnings.some((w) => w.code === "SEMANTIC_FALLBACK")).toBe(false);

      // Renormalized scores on degraded bundle are higher than un-renormalized lexicalOnly scores
      expect(degradedBundle.selected[0].scores.final).toBeGreaterThan(lexicalBundle.selected[0].scores.final);

      // Strict policy throws on failure
      resetSemanticSearchState();
      await expect(
        retrieve({
          store,
          roleId: "shared-reader",
          taskText: "authentication",
          overlay: null,
          lexicalOnly: false,
          ollamaUrl: MOCK_OLLAMA,
          semanticFailurePolicy: "strict",
        }),
      ).rejects.toThrow(/Semantic search failed \(network_error\)/);
    } finally {
      store.close();
    }
  });

  it("covers semantic-only mergeCandidates insertion, rerank weight renormalization, and generateEmbeddings catch path", async () => {
    const baseChunk = {
      document_id: "d1",
      source_id: "s1",
      title: "T",
      document_type: "guide",
      domain: "security",
      trust_tier: "authoritative" as const,
      updated_at: "2026-02-01T00:00:00Z",
      content: "content",
      content_type: "paragraph" as const,
      tags: "[]",
      applicable_roles: "[]",
      excluded_roles: "[]",
    };

    const { merged, deduped_count } = mergeCandidates(
      [{ ...baseChunk, chunk_id: "lex-only", bm25_score: 2, retrieval_lane: "lexical" }],
      [
        { ...baseChunk, chunk_id: "lex-only", semantic_score: 0.9, retrieval_lane: "semantic" },
        { ...baseChunk, chunk_id: "sem-only", semantic_score: 0.85, retrieval_lane: "semantic" },
      ],
    );
    expect(deduped_count).toBe(1);
    const semOnly = merged.find((m) => m.chunk_id === "sem-only");
    expect(semOnly).toBeDefined();
    expect(semOnly!.lexical_score).toBe(0);
    expect(semOnly!.semantic_score).toBe(0.85);
    expect(semOnly!.sources).toEqual(["semantic"]);

    // Rerank with semanticAvailable: false vs true
    const candidate = { ...semOnly!, lexical_score: 1, semantic_score: 0, metadata_score: 1, overlay_hits: [] };
    const normal = rerank([candidate], null, { semanticAvailable: true }).ranked[0].final_score;
    const renorm = rerank([candidate], null, { semanticAvailable: false }).ranked[0].final_score;
    expect(renorm).toBeGreaterThan(normal);

    // generateEmbeddings catch path on network error
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("socket hang up");
      }),
    );
    expect(await generateEmbeddings(["a", "b"], "m", MOCK_OLLAMA)).toBeNull();
  });
});

describe("query embedding cache, in-flight coalescing, and circuit breaker (cb87cbc8)", () => {
  it("caches repeated queries in LRU cache and coalesces concurrent identical requests", async () => {
    const store = seedStore(2);
    try {
      store.insertEmbedding("chunk-0", new Float32Array([1, 0]), "nomic-embed-text");
      const fetchMock = vi.fn(async () => {
        await new Promise((r) => setTimeout(r, 10));
        return mockJsonResponse({ embeddings: [[1, 0]] });
      });
      vi.stubGlobal("fetch", fetchMock);

      // 5 identical retrieve() calls -> exactly 1 HTTP POST
      for (let i = 0; i < 5; i++) {
        const b = await retrieve({
          store,
          roleId: "reader",
          taskText: "authentication",
          overlay: null,
          lexicalOnly: false,
          ollamaUrl: MOCK_OLLAMA,
        });
        expect(b.selected.length).toBeGreaterThan(0);
      }
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Concurrent identical generateEmbedding calls coalesce into 1 HTTP POST
      resetSemanticSearchState({ cacheMaxEntries: 2 });
      fetchMock.mockClear();
      const [v1, v2, v3] = await Promise.all([
        generateEmbedding("concurrent-q", "m", MOCK_OLLAMA),
        generateEmbedding("concurrent-q", "m", MOCK_OLLAMA),
        generateEmbedding("concurrent-q", "m", MOCK_OLLAMA),
      ]);
      expect(v1).not.toBeNull();
      expect(v2).not.toBeNull();
      expect(v3).not.toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // LRU eviction when max entries (2) is exceeded
      await generateEmbedding("q-2", "m", MOCK_OLLAMA);
      await generateEmbedding("q-3", "m", MOCK_OLLAMA); // evicts "concurrent-q"
      expect(fetchMock).toHaveBeenCalledTimes(3);
      await generateEmbedding("concurrent-q", "m", MOCK_OLLAMA); // cache miss -> refetches
      expect(fetchMock).toHaveBeenCalledTimes(4);
    } finally {
      store.close();
    }
  });

  it("opens circuit breaker on hanging server, fast-fails subsequent calls, and recovers via half-open probe", async () => {
    const store = seedStore(2);
    try {
      store.insertEmbedding("chunk-0", new Float32Array([1, 0]), "nomic-embed-text");
      resetSemanticSearchState({ breakerBaseCooldownMs: 60, breakerMaxCooldownMs: 240 });

      let serverHealthy = false;
      const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
        if (serverHealthy) {
          return Promise.resolve(mockJsonResponse({ embeddings: [[1, 0]] }));
        }
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const err = new Error("The operation was aborted due to timeout");
            err.name = "TimeoutError";
            reject(err);
          });
        });
      });
      vi.stubGlobal("fetch", fetchMock);

      // 3 consecutive retrieve() calls: 1st times out, 2nd & 3rd fast-fail via open circuit
      const b1 = await retrieve({
        store,
        roleId: "reader",
        taskText: "authentication",
        overlay: null,
        lexicalOnly: false,
        ollamaUrl: MOCK_OLLAMA,
        embeddingTimeoutMs: 25,
      });
      expect(b1.diagnostics.semantic_fallback_reason).toBe("timeout");

      const tFast = performance.now();
      const b2 = await retrieve({
        store,
        roleId: "reader",
        taskText: "authentication",
        overlay: null,
        lexicalOnly: false,
        ollamaUrl: MOCK_OLLAMA,
        embeddingTimeoutMs: 2000,
      });
      const b3 = await retrieve({
        store,
        roleId: "reader",
        taskText: "authentication",
        overlay: null,
        lexicalOnly: false,
        ollamaUrl: MOCK_OLLAMA,
        embeddingTimeoutMs: 2000,
      });
      expect(performance.now() - tFast).toBeLessThan(200);
      expect(b2.diagnostics.semantic_fallback_reason).toBe("circuit_open");
      expect(b3.diagnostics.semantic_fallback_reason).toBe("circuit_open");
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Wait for cooldown to elapse and server to recover -> half-open probe closes breaker
      await new Promise((r) => setTimeout(r, 80));
      serverHealthy = true;

      const recovered = await retrieve({
        store,
        roleId: "reader",
        taskText: "authentication",
        overlay: null,
        lexicalOnly: false,
        ollamaUrl: MOCK_OLLAMA,
      });
      expect(recovered.diagnostics.semantic_degraded).toBeUndefined();
      expect(recovered.warnings.some((w) => w.code === "SEMANTIC_FALLBACK")).toBe(false);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      store.close();
    }
  });

  it("aborts 100-chunk embedCorpus immediately on outage while preserving per-chunk fallback for HTTP 400", async () => {
    const outageStore = seedStore(100);
    const payloadStore = seedStore(3);
    try {
      const hangFetch = vi.fn((_url: string, init?: RequestInit) => {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const err = new Error("Timeout");
            err.name = "TimeoutError";
            reject(err);
          });
        });
      });
      vi.stubGlobal("fetch", hangFetch);

      const outageRes = await embedCorpus(outageStore, "m", MOCK_OLLAMA, 32, 25);
      expect(outageRes).toEqual({ embedded: 0, failed: 100 });
      // Must NOT send 100 per-chunk fallback requests — only 1 timed-out batch request!
      expect(hangFetch).toHaveBeenCalledTimes(1);

      // Now verify HTTP 400 bad chunk still isolates via per-chunk fallback
      resetSemanticSearchState();
      const badChunkFetch = vi.fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { input: string[] | string };
        if (Array.isArray(body.input)) {
          return mockJsonResponse({ error: "bad input in batch" }, false, 400);
        }
        if (body.input.includes("Chunk 1")) {
          return mockJsonResponse({ error: "bad chunk 1" }, false, 400);
        }
        return mockJsonResponse({ embeddings: [[0.5, 0.5]] });
      });
      vi.stubGlobal("fetch", badChunkFetch);

      const payloadRes = await embedCorpus(payloadStore, "m", MOCK_OLLAMA, 10);
      expect(payloadRes).toEqual({ embedded: 2, failed: 1 });
      expect(payloadStore.getEmbedding("chunk-0")).toBeDefined();
      expect(payloadStore.getEmbedding("chunk-1")).toBeUndefined();
      expect(payloadStore.getEmbedding("chunk-2")).toBeDefined();
    } finally {
      outageStore.close();
      payloadStore.close();
    }
  });
});
