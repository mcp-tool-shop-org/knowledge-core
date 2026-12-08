import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { validateOverlay, validateBundle } from "../src/validate.js";
import { buildQuery } from "../src/retrieve/build-query.js";
import { mergeCandidates } from "../src/retrieve/merge-candidates.js";
import { metadataFilter } from "../src/retrieve/metadata-filter.js";
import { rerank } from "../src/retrieve/rerank.js";
import { assembleBundle } from "../src/retrieve/bundle.js";
import { retrieve } from "../src/retrieve/retrieve.js";
import { cosineSimilarity } from "../src/retrieve/semantic-search.js";
import { CorpusStore } from "../src/storage/corpus-store.js";
import { ingestCorpusData } from "../src/ingest/ingest.js";
import type { RoleOverlay, TrustTier, ContentType } from "../src/types.js";

const PROTO_KEY_ARB = fc.constantFrom(
  "toString",
  "constructor",
  "valueOf",
  "hasOwnProperty",
  "__proto__",
  "normal-id",
);

function makeOverlay(overrides: Partial<RoleOverlay> = {}): RoleOverlay {
  return {
    version: "1.0",
    role_id: "fuzz-role",
    label: "Fuzz Role",
    mission: "Fuzz testing retrieval governance",
    anti_goals: ["crashing"],
    vocabulary: {
      preferred_terms: ["security", "governance"],
      synonyms: { auth: ["authentication", "identity"] },
      boost_phrases: ["threat model", "access control"],
      suppress_phrases: ["hype"],
    },
    source_policy: {
      preferred_sources: [{ pattern: "official", reason: "primary source", boost: 1.5 }],
      forbidden_sources: [{ pattern: "blocked-src", reason: "untrusted" }],
      trust_tier_boosts: { authoritative: 1.4, preferred: 1.2, general: 1.0, untrusted: 0.5 },
      document_type_boosts: { spec: 1.3 },
      domain_boosts: { security: 1.4 },
    },
    retrieval_policy: {
      max_selected_chunks: 5,
      lexical_weight: 0.3,
      semantic_weight: 0.3,
      metadata_weight: 0.2,
      rerank_weight: 0.2,
      require_source_diversity: true,
      max_chunks_per_source: 2,
      freshness_max_age_days: 90,
      stale_penalty: 0.5,
      role_mismatch_penalty: 0.4,
    },
    synthesis_policy: {
      prioritize: ["primary evidence"],
      avoid: ["speculation"],
      citation_style: "inline",
    },
    eval_profile: {
      golden_set_id: "fuzz-golden",
      distinctiveness_checks: ["no-prototype-collision"],
    },
    ...overrides,
  };
}

describe("property-based fuzzing", () => {
  it("validateOverlay and validateBundle never throw on arbitrary values and reject non-plain-objects", () => {
    fc.assert(
      fc.property(fc.anything(), (value) => {
        const overlayRes = validateOverlay(value);
        expect(typeof overlayRes.valid).toBe("boolean");
        expect(Array.isArray(overlayRes.errors)).toBe(true);

        const bundleRes = validateBundle(value);
        expect(typeof bundleRes.valid).toBe("boolean");
        expect(Array.isArray(bundleRes.errors)).toBe(true);

        if (typeof value !== "object" || value === null || Array.isArray(value)) {
          expect(overlayRes.valid).toBe(false);
          expect(bundleRes.valid).toBe(false);
        }
      }),
      { numRuns: 200 },
    );
  });

  it("validateOverlay rejects non-finite numbers in retrieval_policy", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY),
        (badNum) => {
          const overlay = makeOverlay();
          overlay.retrieval_policy.lexical_weight = badNum;
          const res = validateOverlay(overlay);
          expect(res.valid).toBe(false);
        },
      ),
      { numRuns: 20 },
    );
  });

  it("buildQuery and CorpusStore.searchFTS never crash on arbitrary taskText strings", async () => {
    const store = new CorpusStore(":memory:");
    try {
      store.insertDocument({
        document_id: "doc-1",
        source_id: "official-docs",
        title: "Security Guide",
        document_type: "spec",
        domain: "security",
        trust_tier: "authoritative",
        updated_at: new Date().toISOString(),
      });
      store.insertChunk({
        chunk_id: "chunk-1",
        document_id: "doc-1",
        content: "Authentication middleware prevents SQL injection and enforces access control.",
        content_type: "paragraph",
        tags: JSON.stringify(["security", "auth"]),
        applicable_roles: "[]",
        excluded_roles: "[]",
      });

      const overlay = makeOverlay();

      await fc.assert(
        fc.asyncProperty(
          fc.oneof(
            fc.string({ maxLength: 200 }),
            fc.constantFrom('"', "(((", ")))", "*:*", "OR AND NOT NEAR", "a:b^2", "---", "x", ""),
          ),
          fc.option(fc.string({ maxLength: 80 }), { nil: undefined }),
          async (taskText, packetSummary) => {
            const built = buildQuery(taskText, overlay, packetSummary);
            expect(Array.isArray(built.lexical_terms)).toBe(true);

            const directHits = store.searchFTS(taskText, 10);
            expect(Array.isArray(directHits)).toBe(true);

            const bundle = await retrieve({
              store,
              roleId: "fuzz-role",
              taskText,
              overlay,
              packetContextSummary: packetSummary,
              lexicalOnly: true,
            });
            expect(bundle.version).toBe("1.0");
            expect(validateBundle(bundle).valid).toBe(true);
          },
        ),
        { numRuns: 100 },
      );
    } finally {
      store.close();
    }
  });

  it("metadataFilter, rerank, and assembleBundle resist prototype collisions and malformed JSON metadata", () => {
    const trustArb = fc.constantFrom<TrustTier>("authoritative", "preferred", "general", "untrusted");
    const contentTypeArb = fc.constantFrom<ContentType>("paragraph", "table", "list", "code", "excerpt");
    const badJsonArb = fc.constantFrom("[]", "null", "{bad", "123", '["fuzz-role"]', '"str"');

    const candidateArb = fc.record({
      chunk_id: fc.string({ minLength: 1, maxLength: 20 }),
      document_id: fc.string({ minLength: 1, maxLength: 20 }),
      source_id: PROTO_KEY_ARB,
      title: fc.string({ maxLength: 40 }),
      document_type: PROTO_KEY_ARB,
      domain: PROTO_KEY_ARB,
      trust_tier: trustArb,
      updated_at: fc.oneof(fc.constant(""), fc.constant("not-a-date"), fc.constant("2025-01-01T00:00:00Z")),
      content: fc.string({ minLength: 1, maxLength: 120 }),
      content_type: contentTypeArb,
      tags: badJsonArb,
      applicable_roles: badJsonArb,
      excluded_roles: badJsonArb,
      bm25_score: fc.double({ min: 0, max: 100, noNaN: true, noDefaultInfinity: true }),
      retrieval_lane: fc.constant<"lexical">("lexical"),
    });

    const overlay = makeOverlay();

    fc.assert(
      fc.property(
        fc.array(candidateArb, { minLength: 0, maxLength: 15 }),
        fc.integer({ min: -5, max: 15 }),
        (rawLexical, maxChunks) => {
          const { merged, deduped_count } = mergeCandidates(rawLexical, []);
          const testOverlay = makeOverlay({
            retrieval_policy: { ...overlay.retrieval_policy, max_selected_chunks: maxChunks },
          });
          const filtered = metadataFilter(merged, testOverlay);
          for (const item of filtered.passed) {
            expect(Number.isFinite(item.metadata_score)).toBe(true);
          }

          const { ranked } = rerank(filtered.passed, testOverlay);
          for (const item of ranked) {
            expect(Number.isFinite(item.final_score)).toBe(true);
          }

          const query = buildQuery("security auth", testOverlay);
          const bundle = assembleBundle({
            roleId: "fuzz-role",
            query,
            taskText: "security auth",
            ranked,
            rejected: filtered.rejected,
            overlay: testOverlay,
            forbiddenHits: filtered.forbidden_hits,
            staleCount: filtered.stale_count,
            candidatePoolSize: merged.length,
            dedupedCount: deduped_count,
            latencyMs: 1,
          });

          expect(validateBundle(bundle).valid).toBe(true);
          for (const count of Object.values(bundle.summary.source_breakdown)) {
            expect(typeof count).toBe("number");
            expect(Number.isFinite(count)).toBe(true);
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it("embeddings round-trip subarray views and cosineSimilarity stays finite", () => {
    fc.assert(
      fc.property(
        fc.array(fc.float({ min: -100, max: 100, noNaN: true, noDefaultInfinity: true }), { minLength: 1, maxLength: 32 }),
        fc.integer({ min: 0, max: 4 }),
        (values, offset) => {
          const backing = new Float32Array(values.length + offset + 2);
          backing.set(values, offset);
          const view = backing.subarray(offset, offset + values.length);

          const store = new CorpusStore(":memory:");
          try {
            store.insertDocument({
              document_id: "d1",
              source_id: "s1",
              title: "T",
              document_type: "spec",
              domain: "security",
              trust_tier: "general",
              updated_at: "2026-01-01T00:00:00Z",
            });
            store.insertChunk({
              chunk_id: "c1",
              document_id: "d1",
              content: "content",
              content_type: "paragraph",
              tags: "[]",
              applicable_roles: "[]",
              excluded_roles: "[]",
            });
            store.insertEmbedding("c1", view, "test-model");
            const loaded = store.getEmbedding("c1");
            expect(loaded).toBeDefined();
            expect(loaded!.vector.length).toBe(view.length);
            for (let i = 0; i < view.length; i++) {
              expect(loaded!.vector[i]).toBe(view[i]);
            }

            const sim = cosineSimilarity(view, loaded!.vector);
            expect(Number.isFinite(sim)).toBe(true);
            expect(sim).toBeGreaterThanOrEqual(-1.0001);
            expect(sim).toBeLessThanOrEqual(1.0001);
          } finally {
            store.close();
          }
        },
      ),
      { numRuns: 50 },
    );
  });

  it("ingestCorpusData handles malformed corpus shapes without uncaught exceptions", () => {
    const store = new CorpusStore(":memory:");
    try {
      fc.assert(
        fc.property(fc.anything(), (payload) => {
          const result = ingestCorpusData(store, payload as Parameters<typeof ingestCorpusData>[1]);
          expect(typeof result.documents_ingested).toBe("number");
          expect(typeof result.chunks_ingested).toBe("number");
          expect(Array.isArray(result.errors)).toBe(true);
        }),
        { numRuns: 50 },
      );
    } finally {
      store.close();
    }
  });
});
