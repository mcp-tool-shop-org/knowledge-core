import { describe, it, expect, beforeAll } from "vitest";
import { resolve, join } from "node:path";
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";
import { CorpusStore, decodeFloat32 } from "../src/storage/corpus-store.js";
import { ingestCorpusData, ingestFixtureCorpus } from "../src/ingest/ingest.js";
import { retrieve } from "../src/retrieve/retrieve.js";
import { buildQuery } from "../src/retrieve/build-query.js";
import { metadataFilter, matchesPattern } from "../src/retrieve/metadata-filter.js";
import { rerank } from "../src/retrieve/rerank.js";
import { assembleBundle } from "../src/retrieve/bundle.js";
import { validateBundle, validateOverlay, parseStrictStringArray } from "../src/validate.js";
import type { RoleOverlay, RetrievalBundle } from "../src/types.js";

const ROOT = resolve(import.meta.dirname, "..");
const CORPUS_PATH = resolve(ROOT, "knowledge", "corpus", "fixtures", "corpus-divergence.json");
const ROLES_DIR = resolve(ROOT, "knowledge", "roles");

function loadJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf-8")) as T;
}

// ── Shared Setup ────────────────────────────────────────────────────

let store: CorpusStore;
const overlays = new Map<string, RoleOverlay>();

const PILOT_ROLES = [
  "product-strategist",
  "security-reviewer",
  "competitive-analyst",
  "docs-architect",
  "critic-reviewer",
];

// Overlapping task that tempts blur
const OVERLAP_TASK = "Assess whether we should add real-time collaboration features to the product.";

beforeAll(() => {
  store = new CorpusStore(":memory:");
  const corpus = loadJson<any>(CORPUS_PATH);
  const result = ingestCorpusData(store, corpus);
  expect(result.errors).toHaveLength(0);
  expect(result.chunks_ingested).toBeGreaterThan(20);

  for (const roleId of PILOT_ROLES) {
    overlays.set(roleId, loadJson<RoleOverlay>(resolve(ROLES_DIR, `${roleId}.json`)));
  }
});

// ── Ingestion ───────────────────────────────────────────────────────

describe("corpus ingestion", () => {
  it("ingests all documents", () => {
    expect(store.documentCount()).toBeGreaterThan(15);
  });

  it("ingests all chunks", () => {
    expect(store.chunkCount()).toBeGreaterThan(20);
  });

  it("FTS index works", () => {
    const results = store.searchFTS("collaboration");
    expect(results.length).toBeGreaterThan(0);
  });

  it("FTS returns security content for security query", () => {
    const results = store.searchFTS('"injection" OR "vulnerability" OR "OWASP"');
    expect(results.some((r) => r.domain === "security")).toBe(true);
  });
});

// ── End-to-End Pipeline ─────────────────────────────────────────────

describe("end-to-end retrieval", () => {
  it("produces valid bundle for security-reviewer", async () => {
    const bundle = await retrieve({
      store,
      roleId: "security-reviewer",
      taskText: "Review the auth middleware for injection risks",
      overlay: overlays.get("security-reviewer")!,
      lexicalOnly: true,
    });

    expect(bundle.version).toBe("1.0");
    expect(bundle.role_id).toBe("security-reviewer");
    expect(bundle.selected.length).toBeGreaterThan(0);

    const validation = validateBundle(bundle);
    expect(validation.valid).toBe(true);
  });

  it("produces valid bundle for product-strategist", async () => {
    const bundle = await retrieve({
      store,
      roleId: "product-strategist",
      taskText: OVERLAP_TASK,
      overlay: overlays.get("product-strategist")!,
      lexicalOnly: true,
    });

    expect(bundle.version).toBe("1.0");
    expect(bundle.selected.length).toBeGreaterThan(0);
    const validation = validateBundle(bundle);
    expect(validation.valid).toBe(true);
  });

  it("bundle diagnostics are populated", async () => {
    const bundle = await retrieve({
      store,
      roleId: "security-reviewer",
      taskText: "Check for SQL injection vulnerabilities",
      overlay: overlays.get("security-reviewer")!,
      lexicalOnly: true,
    });

    expect(bundle.diagnostics.latency_ms).toBeGreaterThanOrEqual(0);
    expect(bundle.diagnostics.candidate_pool_size).toBeGreaterThan(0);
  });

  it("rejected candidates have reasons", async () => {
    const bundle = await retrieve({
      store,
      roleId: "security-reviewer",
      taskText: OVERLAP_TASK,
      overlay: overlays.get("security-reviewer")!,
      lexicalOnly: true,
    });

    // Security reviewer should reject marketing/competitive sources
    const forbiddenRejections = bundle.rejected.filter((r) => r.reason === "forbidden_source");
    expect(forbiddenRejections.length).toBeGreaterThan(0);
  });

  it("works without overlay (shared corpus only)", async () => {
    // On corpus-divergence.json (all chunks role-restricted), unknown-role must not leak restricted chunks
    const restrictedBundle = await retrieve({
      store,
      roleId: "unknown-role",
      taskText: OVERLAP_TASK,
      overlay: null,
      lexicalOnly: true,
    });
    expect(restrictedBundle.version).toBe("1.0");
    expect(restrictedBundle.selected).toHaveLength(0);
    expect(restrictedBundle.rejected.some((r) => r.reason === "role_mismatch")).toBe(true);
    expect(validateBundle(restrictedBundle).valid).toBe(true);

    // On a corpus with shared + restricted chunks, no_overlay returns only shared chunks
    const sharedStore = new CorpusStore(":memory:");
    try {
      sharedStore.insertDocument({
        document_id: "shared-doc",
        source_id: "shared-handbook",
        title: "Shared Collaboration Guide",
        document_type: "guide",
        domain: "general",
        trust_tier: "preferred",
        updated_at: "2026-02-01T00:00:00Z",
      });
      sharedStore.insertChunk({
        chunk_id: "shared-collab",
        document_id: "shared-doc",
        content: "Shared guidance for real-time collaboration features across teams.",
        content_type: "paragraph",
        tags: JSON.stringify(["collaboration"]),
        applicable_roles: "[]",
        excluded_roles: "[]",
      });
      sharedStore.insertChunk({
        chunk_id: "restricted-collab",
        document_id: "shared-doc",
        content: "Restricted real-time collaboration notes for security-reviewer only.",
        content_type: "paragraph",
        tags: JSON.stringify(["collaboration"]),
        applicable_roles: JSON.stringify(["security-reviewer"]),
        excluded_roles: "[]",
      });

      const bundle = await retrieve({
        store: sharedStore,
        roleId: "unknown-role",
        taskText: OVERLAP_TASK,
        overlay: null,
        lexicalOnly: true,
      });

      expect(bundle.version).toBe("1.0");
      expect(bundle.selected.map((c) => c.chunk_id)).toEqual(["shared-collab"]);
      expect(bundle.rejected.some((r) => r.chunk_id === "restricted-collab" && r.reason === "role_mismatch")).toBe(true);
      expect(validateBundle(bundle).valid).toBe(true);
    } finally {
      sharedStore.close();
    }
  });
});

// ── Metadata Governance ─────────────────────────────────────────────

describe("metadata governance", () => {
  it("security-reviewer rejects marketing sources", async () => {
    const bundle = await retrieve({
      store,
      roleId: "security-reviewer",
      taskText: "Assess the product launch plan and messaging",
      overlay: overlays.get("security-reviewer")!,
      lexicalOnly: true,
    });

    const marketingChunks = bundle.selected.filter((c) =>
      c.source_id.includes("marketing") || c.metadata.domain === "marketing"
    );
    expect(marketingChunks).toHaveLength(0);
  });

  it("security-reviewer rejects competitive-analysis sources", async () => {
    const bundle = await retrieve({
      store,
      roleId: "security-reviewer",
      taskText: OVERLAP_TASK,
      overlay: overlays.get("security-reviewer")!,
      lexicalOnly: true,
    });

    const competitiveChunks = bundle.selected.filter((c) =>
      c.source_id.includes("competitive")
    );
    expect(competitiveChunks).toHaveLength(0);
  });

  it("competitive-analyst rejects security-advisory sources", async () => {
    const bundle = await retrieve({
      store,
      roleId: "competitive-analyst",
      taskText: "Analyze the security landscape for our product",
      overlay: overlays.get("competitive-analyst")!,
      lexicalOnly: true,
    });

    const securityAdvisoryChunks = bundle.selected.filter((c) =>
      c.source_id.includes("security-advisory")
    );
    expect(securityAdvisoryChunks).toHaveLength(0);
  });

  it("trust tier boosts affect selected chunks", async () => {
    const bundle = await retrieve({
      store,
      roleId: "security-reviewer",
      taskText: "Review the API for security vulnerabilities",
      overlay: overlays.get("security-reviewer")!,
      lexicalOnly: true,
    });

    if (bundle.selected.length >= 2) {
      // Authoritative chunks should score higher
      const authoritative = bundle.selected.filter((c) => c.metadata.trust_tier === "authoritative");
      const general = bundle.selected.filter((c) => c.metadata.trust_tier === "general");
      if (authoritative.length > 0 && general.length > 0) {
        const avgAuth = authoritative.reduce((sum, c) => sum + c.scores.final, 0) / authoritative.length;
        const avgGen = general.reduce((sum, c) => sum + c.scores.final, 0) / general.length;
        expect(avgAuth).toBeGreaterThan(avgGen);
      }
    }
  });
});

// ═══════════════════════════════════════════════════════════════════
// DISTINCTIVENESS — THE REAL BAR
// Same task, 5 roles, different evidence.
// Not just different phrasing. Different chunks.
// ═══════════════════════════════════════════════════════════════════

describe("role distinctiveness", () => {
  const bundles = new Map<string, RetrievalBundle>();

  beforeAll(async () => {
    for (const roleId of PILOT_ROLES) {
      const bundle = await retrieve({
        store,
        roleId,
        taskText: OVERLAP_TASK,
        overlay: overlays.get(roleId)!,
        lexicalOnly: true,
      });
      bundles.set(roleId, bundle);
    }
  });

  it("all 5 roles produce non-empty bundles", () => {
    for (const [roleId, bundle] of bundles) {
      expect(bundle.selected.length, `${roleId} should have selected chunks`).toBeGreaterThan(0);
    }
  });

  it("security-reviewer retrieves security domain chunks", () => {
    const bundle = bundles.get("security-reviewer")!;
    const securityChunks = bundle.selected.filter((c) => c.metadata.domain === "security");
    expect(securityChunks.length).toBeGreaterThan(0);
  });

  it("product-strategist retrieves product domain chunks", () => {
    const bundle = bundles.get("product-strategist")!;
    const productChunks = bundle.selected.filter((c) => c.metadata.domain === "product");
    expect(productChunks.length).toBeGreaterThan(0);
  });

  it("competitive-analyst retrieves market domain chunks", () => {
    const bundle = bundles.get("competitive-analyst")!;
    const marketChunks = bundle.selected.filter((c) => c.metadata.domain === "market");
    expect(marketChunks.length).toBeGreaterThan(0);
  });

  it("docs-architect retrieves docs domain chunks", () => {
    const bundle = bundles.get("docs-architect")!;
    const docsChunks = bundle.selected.filter((c) => c.metadata.domain === "docs");
    expect(docsChunks.length).toBeGreaterThan(0);
  });

  it("critic-reviewer retrieves quality domain chunks", () => {
    const bundle = bundles.get("critic-reviewer")!;
    const qualityChunks = bundle.selected.filter((c) => c.metadata.domain === "quality");
    expect(qualityChunks.length).toBeGreaterThan(0);
  });

  it("no two roles select the same top-3 chunks", () => {
    for (let i = 0; i < PILOT_ROLES.length; i++) {
      for (let j = i + 1; j < PILOT_ROLES.length; j++) {
        const aTop3 = new Set(bundles.get(PILOT_ROLES[i])!.selected.slice(0, 3).map((c) => c.chunk_id));
        const bTop3 = new Set(bundles.get(PILOT_ROLES[j])!.selected.slice(0, 3).map((c) => c.chunk_id));
        const overlap = [...aTop3].filter((id) => bTop3.has(id));
        expect(
          overlap.length,
          `${PILOT_ROLES[i]} and ${PILOT_ROLES[j]} share ${overlap.length}/3 top chunks: ${overlap.join(", ")}`,
        ).toBeLessThan(3);
      }
    }
  });

  it("each role's top chunk is from its primary domain", () => {
    const expectedDomains: Record<string, string[]> = {
      "product-strategist": ["product"],
      "security-reviewer": ["security"],
      "competitive-analyst": ["market", "product"], // product briefs legitimately inform competitive analysis
      "docs-architect": ["docs"],
      "critic-reviewer": ["quality"],
    };

    for (const [roleId, domains] of Object.entries(expectedDomains)) {
      const bundle = bundles.get(roleId)!;
      const topChunk = bundle.selected[0];
      expect(
        domains.includes(topChunk.metadata.domain!),
        `${roleId} top chunk domain is '${topChunk.metadata.domain}', expected one of: ${domains.join(", ")}. Chunk: ${topChunk.chunk_id}`,
      ).toBe(true);
    }
  });

  it("security-reviewer does NOT select marketing or competitive chunks", () => {
    const bundle = bundles.get("security-reviewer")!;
    const forbidden = bundle.selected.filter((c) =>
      c.metadata.domain === "marketing" || c.source_id.includes("competitive") || c.source_id.includes("marketing")
    );
    expect(forbidden).toHaveLength(0);
  });

  it("competitive-analyst does NOT select security audit chunks", () => {
    const bundle = bundles.get("competitive-analyst")!;
    const secAudit = bundle.selected.filter((c) =>
      c.metadata.document_type === "security-audit" || c.metadata.document_type === "threat-model"
    );
    expect(secAudit).toHaveLength(0);
  });

  it("overlay hits are recorded in selected chunks", () => {
    for (const [roleId, bundle] of bundles) {
      const withHits = bundle.selected.filter((c) => c.overlay_hits.length > 0);
      expect(
        withHits.length,
        `${roleId} should have chunks with overlay hits`,
      ).toBeGreaterThan(0);
    }
  });

  it("source diversity is maintained", () => {
    for (const [roleId, bundle] of bundles) {
      if (bundle.selected.length >= 3) {
        const sources = new Set(bundle.selected.map((c) => c.source_id));
        expect(
          sources.size,
          `${roleId} should draw from multiple sources`,
        ).toBeGreaterThanOrEqual(2);
      }
    }
  });
});

// ── Fallback Governance ─────────────────────────────────────────────

describe("fallback governance", () => {
  it("no-overlay returns valid bundle with ONLY_SHARED_CORPUS warning", async () => {
    const sharedStore = new CorpusStore(":memory:");
    try {
      sharedStore.insertDocument({
        document_id: "shared-fallback-doc",
        source_id: "shared-wiki",
        title: "Collaboration Overview",
        document_type: "guide",
        domain: "general",
        trust_tier: "general",
        updated_at: "2026-02-01T00:00:00Z",
      });
      sharedStore.insertChunk({
        chunk_id: "shared-fallback-chunk",
        document_id: "shared-fallback-doc",
        content: "General team collaboration feature overview for all roles.",
        content_type: "paragraph",
        tags: JSON.stringify(["collaboration"]),
        applicable_roles: "[]",
        excluded_roles: "[]",
      });

      const bundle = await retrieve({
        store: sharedStore,
        roleId: "nonexistent-role",
        taskText: OVERLAP_TASK,
        overlay: null,
        lexicalOnly: true,
      });

      expect(bundle.selected).toHaveLength(1);
      expect(bundle.warnings.some((w) => w.code === "ONLY_SHARED_CORPUS")).toBe(true);
      // No overlay hits expected
      const allHits = bundle.selected.flatMap((c) => c.overlay_hits);
      const overlaySpecific = allHits.filter((h) => h.startsWith("boost:preferred-source") || h.startsWith("boost:doc-type"));
      expect(overlaySpecific).toHaveLength(0);
    } finally {
      sharedStore.close();
    }
  });

  it("provenance posture reflects selected chunks", async () => {
    const bundle = await retrieve({
      store,
      roleId: "security-reviewer",
      taskText: "Review API security with threat model",
      overlay: overlays.get("security-reviewer")!,
      lexicalOnly: true,
    });

    // Should have authoritative or preferred sources
    const hasHighTrust = bundle.selected.some((c) =>
      c.metadata.trust_tier === "authoritative" || c.metadata.trust_tier === "preferred"
    );
    if (hasHighTrust) {
      expect(["strong", "mixed"]).toContain(bundle.provenance.trust_posture);
    }
  });

  it("bundle validation passes for all 5 pilot roles", async () => {
    for (const roleId of PILOT_ROLES) {
      const bundle = await retrieve({
        store,
        roleId,
        taskText: OVERLAP_TASK,
        overlay: overlays.get(roleId)!,
        lexicalOnly: true,
      });
      const result = validateBundle(bundle);
      expect(result.valid, `${roleId} bundle should validate: ${result.errors.join(", ")}`).toBe(true);
    }
  });
});

// ── Role Boundary Security (e2ca5700) ───────────────────────────────

describe("role boundary security (e2ca5700)", () => {
  it("rejects empty or whitespace-only roleId", async () => {
    await expect(
      retrieve({ store, roleId: "", taskText: OVERLAP_TASK, overlay: null, lexicalOnly: true }),
    ).rejects.toThrow(/roleId/i);

    await expect(
      retrieve({ store, roleId: "   ", taskText: OVERLAP_TASK, overlay: null, lexicalOnly: true }),
    ).rejects.toThrow(/roleId/i);
  });

  it("rejects mismatched overlay.role_id vs caller roleId", async () => {
    const secOverlay = overlays.get("security-reviewer")!;
    await expect(
      retrieve({
        store,
        roleId: "product-strategist",
        taskText: OVERLAP_TASK,
        overlay: secOverlay,
        lexicalOnly: true,
      }),
    ).rejects.toThrow(/does not match/i);
  });

  it("rejects invalid overlay in retrieve() with validation failure details", async () => {
    const brokenOverlay: RoleOverlay = structuredClone(overlays.get("security-reviewer")!);
    brokenOverlay.source_policy.forbidden_sources = [{ pattern: "   ", reason: "empty pattern" }];
    brokenOverlay.retrieval_policy.stale_penalty = 1.5;

    await expect(
      retrieve({
        store,
        roleId: "security-reviewer",
        taskText: OVERLAP_TASK,
        overlay: brokenOverlay,
        lexicalOnly: true,
      }),
    ).rejects.toThrow(/Invalid role overlay/i);
  });

  it("enforces excluded_roles unconditionally even when overlay is null", async () => {
    const localStore = new CorpusStore(":memory:");
    try {
      localStore.insertDocument({
        document_id: "doc-sec",
        source_id: "shared-docs",
        title: "Token Handling",
        document_type: "guide",
        domain: "security",
        trust_tier: "authoritative",
        updated_at: "2026-02-01T00:00:00Z",
      });
      localStore.insertChunk({
        chunk_id: "excluded-chunk",
        document_id: "doc-sec",
        content: "Confidential token rotation secret excluded from contractor role.",
        content_type: "paragraph",
        tags: JSON.stringify(["token", "rotation"]),
        applicable_roles: "[]",
        excluded_roles: JSON.stringify(["contractor"]),
      });
      localStore.insertChunk({
        chunk_id: "allowed-shared-chunk",
        document_id: "doc-sec",
        content: "Public token rotation checklist for every role.",
        content_type: "paragraph",
        tags: JSON.stringify(["token", "rotation"]),
        applicable_roles: "[]",
        excluded_roles: "[]",
      });

      const bundle = await retrieve({
        store: localStore,
        roleId: "contractor",
        taskText: "token rotation",
        overlay: null,
        lexicalOnly: true,
      });

      expect(bundle.selected.map((c) => c.chunk_id)).toEqual(["allowed-shared-chunk"]);
      expect(
        bundle.rejected.some((r) => r.chunk_id === "excluded-chunk" && r.reason === "role_mismatch"),
      ).toBe(true);
    } finally {
      localStore.close();
    }
  });

  it("enforces source_policy.allowed_sources while keeping forbidden_sources strict precedence", async () => {
    const allowlistOverlay: RoleOverlay = structuredClone(overlays.get("security-reviewer")!);
    allowlistOverlay.source_policy.allowed_sources = [
      { pattern: "owasp", reason: "Only OWASP sources permitted" },
      { pattern: "marketing", reason: "Even if listed here, forbidden_sources must still win" },
    ];
    allowlistOverlay.source_policy.forbidden_sources = [
      { pattern: "marketing", reason: "Forbidden takes strict precedence" },
    ];

    const bundle = await retrieve({
      store,
      roleId: "security-reviewer",
      taskText: "access control injection positioning messaging collaboration",
      overlay: allowlistOverlay,
      lexicalOnly: true,
    });

    expect(bundle.selected.length).toBeGreaterThan(0);
    for (const chunk of bundle.selected) {
      expect(
        chunk.source_id.includes("owasp") ||
          chunk.metadata.document_type?.includes("owasp") ||
          chunk.metadata.domain?.includes("owasp"),
      ).toBe(true);
      expect(chunk.source_id).not.toContain("marketing");
    }

    const rejectedReasons = bundle.rejected.filter((r) => r.reason === "forbidden_source");
    expect(rejectedReasons.length).toBeGreaterThan(0);
    expect(rejectedReasons.some((r) => r.notes?.includes("not in allowed_sources"))).toBe(true);
    expect(
      rejectedReasons.some(
        (r) => r.chunk_id === "marketing-positioning" && r.notes?.includes("Forbidden takes strict precedence"),
      ),
    ).toBe(true);
  });

  it("guards matchesPattern against empty and whitespace-only patterns", () => {
    expect(matchesPattern("any-source", "")).toBe(false);
    expect(matchesPattern("any-source", "   ")).toBe(false);
    expect(matchesPattern("owasp-guide", "OWASP")).toBe(true);
  });

  it("hardens validateOverlay for source rules and penalty bounds", () => {
    const base = structuredClone(overlays.get("security-reviewer")!);
    expect(validateOverlay(base).valid).toBe(true);

    // Empty pattern in preferred_sources
    const badPreferred = structuredClone(base);
    badPreferred.source_policy.preferred_sources = [{ pattern: "", reason: "bad", boost: 1.5 }];
    expect(validateOverlay(badPreferred).valid).toBe(false);

    // Non-positive boost
    const badBoost = structuredClone(base);
    badBoost.source_policy.preferred_sources = [{ pattern: "owasp", reason: "ok", boost: 0 }];
    expect(validateOverlay(badBoost).valid).toBe(false);

    // Invalid allowed_sources shape & empty reason
    const badAllowed = structuredClone(base);
    badAllowed.source_policy.allowed_sources = [{ pattern: "owasp", reason: "   " }];
    expect(validateOverlay(badAllowed).valid).toBe(false);

    // Out-of-range penalties
    const badStale = structuredClone(base);
    badStale.retrieval_policy.stale_penalty = -0.1;
    expect(validateOverlay(badStale).valid).toBe(false);

    const badRoleMismatch = structuredClone(base);
    badRoleMismatch.retrieval_policy.role_mismatch_penalty = 1.2;
    expect(validateOverlay(badRoleMismatch).valid).toBe(false);

    // metadataFilter direct call with overlay=null and no roleId still rejects role-restricted chunks
    const directRes = metadataFilter(
      [
        {
          chunk_id: "c-restricted",
          document_id: "d1",
          source_id: "s1",
          title: "t",
          document_type: "guide",
          domain: "sec",
          trust_tier: "general",
          updated_at: "2026-01-01T00:00:00Z",
          content: "x",
          content_type: "paragraph",
          tags: "[]",
          applicable_roles: JSON.stringify(["admin"]),
          excluded_roles: "[]",
          lexical_score: 1,
          semantic_score: 0,
          sources: ["lexical"],
        },
      ],
      null,
    );
    expect(directRes.passed).toHaveLength(0);
    expect(directRes.rejected).toHaveLength(1);
    expect(directRes.rejected[0].reason).toBe("role_mismatch");
  });
});

// ── Batched Ingestion & External-Content FTS5 (913379c4) ───────────

describe("batched ingestion & external-content FTS5 (913379c4)", () => {
  it("re-ingests disk-backed corpus without duplicate FTS5 rows and preserves FK embeddings", () => {
    const dir = mkdtempSync(join(tmpdir(), "kc-fts-test-"));
    const dbPath = join(dir, "corpus.sqlite");
    const diskStore = new CorpusStore(dbPath);
    try {
      const corpus = {
        version: "1.0",
        description: "re-ingest test",
        documents: [
          {
            document_id: "doc-1",
            source_id: "src-1",
            title: "Original Title",
            document_type: "guide",
            domain: "security",
            trust_tier: "authoritative" as const,
            updated_at: "2026-01-01T00:00:00Z",
            chunks: [
              {
                chunk_id: "chunk-1",
                content: "Initial alpha keyword for FTS indexing.",
                content_type: "paragraph" as const,
                tags: ["alpha"],
              },
            ],
          },
        ],
      };

      const first = ingestCorpusData(diskStore, corpus);
      expect(first.errors).toHaveLength(0);
      expect(first.documents_ingested).toBe(1);
      expect(first.chunks_ingested).toBe(1);

      // Attach an embedding referencing chunk-1 and prime normalized cache
      diskStore.insertEmbedding("chunk-1", new Float32Array([0.5, 0.5]), "nomic-embed-text");
      expect(diskStore.getNormalizedEmbeddings("nomic-embed-text")).toHaveLength(1);
      expect(diskStore.getUnembeddedChunks("nomic-embed-text")).toHaveLength(0);

      // Idempotent re-ingest (identical chunk content, updated doc title) MUST preserve existing embedding
      corpus.documents[0].title = "Updated Title";
      const idempotent = ingestCorpusData(diskStore, corpus);
      expect(idempotent.errors).toHaveLength(0);
      const preservedEmb = diskStore.getEmbedding("chunk-1");
      expect(preservedEmb).toBeDefined();
      expect(Array.from(preservedEmb!.vector)).toEqual([0.5, 0.5]);
      expect(diskStore.getUnembeddedChunks("nomic-embed-text")).toHaveLength(0);

      // Content rewrite MUST invalidate stale embedding in SQLite and memory cache while keeping FTS5 duplicate-free
      corpus.documents[0].chunks[0].content = "Updated beta keyword for FTS indexing.";
      corpus.documents[0].chunks[0].tags = ["beta"];
      const second = ingestCorpusData(diskStore, corpus);
      expect(second.errors).toHaveLength(0);

      // Stale embedding evicted and chunk queued for re-embedding
      expect(diskStore.getEmbedding("chunk-1")).toBeUndefined();
      expect(diskStore.getNormalizedEmbeddings("nomic-embed-text")).toHaveLength(0);
      expect(diskStore.getUnembeddedChunks("nomic-embed-text").map((c) => c.chunk_id)).toEqual(["chunk-1"]);

      // Old keyword removed from FTS5, new keyword appears exactly once (zero duplicates)
      expect(diskStore.searchFTS("alpha")).toHaveLength(0);
      const betaHits = diskStore.searchFTS("beta");
      expect(betaHits).toHaveLength(1);
      expect(betaHits[0].title).toBe("Updated Title");
      expect(betaHits[0].chunk_id).toBe("chunk-1");

      // Re-ingest identical corpus 3 more times — still exactly 1 FTS hit
      for (let i = 0; i < 3; i++) {
        expect(ingestCorpusData(diskStore, corpus).errors).toHaveLength(0);
      }
      expect(diskStore.searchFTS("beta")).toHaveLength(1);
    } finally {
      diskStore.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("collects per-item errors inside batched transaction without rolling back valid items", () => {
    const localStore = new CorpusStore(":memory:");
    try {
      const result = ingestCorpusData(localStore, {
        version: "1.0",
        description: "partial error test",
        documents: [
          {
            document_id: "good-doc",
            source_id: "src",
            title: "Good Doc",
            document_type: "guide",
            domain: "security",
            trust_tier: "authoritative",
            updated_at: "2026-01-01T00:00:00Z",
            chunks: [
              {
                chunk_id: "good-chunk",
                content: "Valid searchable chunk content.",
                content_type: "paragraph",
                tags: ["valid"],
              },
              {
                chunk_id: "bad-chunk",
                content: "Invalid content type",
                content_type: "invalid-type" as any,
                tags: [],
              },
            ],
          },
          {
            document_id: "bad-doc",
            source_id: "src",
            title: "Bad Trust Tier",
            document_type: "guide",
            domain: "security",
            trust_tier: "invalid-tier" as any,
            updated_at: "2026-01-01T00:00:00Z",
            chunks: [],
          },
        ],
      });

      expect(result.documents_ingested).toBe(1);
      expect(result.chunks_ingested).toBe(1);
      expect(result.errors).toHaveLength(2);
      expect(localStore.documentCount()).toBe(1);
      expect(localStore.chunkCount()).toBe(1);
      expect(localStore.searchFTS("searchable")).toHaveLength(1);
    } finally {
      localStore.close();
    }
  });

  it("migrates legacy standalone chunks_fts tables and indexes chunks(document_id) on open", () => {
    const dir = mkdtempSync(join(tmpdir(), "kc-legacy-fts-"));
    const dbPath = join(dir, "legacy.sqlite");

    // Create a legacy database with standalone chunks_fts (chunk_id UNINDEXED) and duplicate FTS rows
    const rawDb = new Database(dbPath);
    rawDb.exec(`
      CREATE TABLE documents (
        document_id TEXT PRIMARY KEY,
        source_id TEXT NOT NULL,
        title TEXT NOT NULL,
        document_type TEXT NOT NULL,
        domain TEXT NOT NULL,
        trust_tier TEXT NOT NULL CHECK(trust_tier IN ('authoritative','preferred','general','untrusted')),
        updated_at TEXT NOT NULL
      );
      CREATE TABLE chunks (
        chunk_id TEXT PRIMARY KEY,
        document_id TEXT NOT NULL REFERENCES documents(document_id),
        content TEXT NOT NULL,
        content_type TEXT NOT NULL CHECK(content_type IN ('paragraph','table','list','code','excerpt')),
        tags TEXT NOT NULL DEFAULT '[]',
        applicable_roles TEXT NOT NULL DEFAULT '[]',
        excluded_roles TEXT NOT NULL DEFAULT '[]'
      );
      CREATE VIRTUAL TABLE chunks_fts USING fts5(
        chunk_id UNINDEXED,
        content,
        tags,
        tokenize='porter unicode61'
      );
      CREATE TABLE embeddings (
        chunk_id TEXT PRIMARY KEY REFERENCES chunks(chunk_id),
        vector BLOB NOT NULL,
        model TEXT NOT NULL,
        dimensions INTEGER NOT NULL
      );
      INSERT INTO documents VALUES ('d1', 's1', 'Legacy Doc', 'guide', 'security', 'authoritative', '2026-01-01T00:00:00Z');
      INSERT INTO chunks VALUES ('c1', 'd1', 'Legacy migrated searchable record.', 'paragraph', '["legacy"]', '[]', '[]');
      INSERT INTO chunks_fts VALUES ('c1', 'Legacy migrated searchable record.', '["legacy"]');
      INSERT INTO chunks_fts VALUES ('c1', 'Legacy migrated searchable record.', '["legacy"]');
    `);
    rawDb.close();

    // Open with CorpusStore — must migrate chunks_fts, rebuild without duplicates, and add index
    const migratedStore = new CorpusStore(dbPath);
    try {
      expect(migratedStore.chunkCount()).toBe(1);
      const hits = migratedStore.searchFTS("migrated");
      expect(hits).toHaveLength(1);
      expect(hits[0].chunk_id).toBe("c1");

      // Inspect sqlite_master directly to confirm external-content FTS5, triggers, and idx_chunks_document_id
      const checkDb = new Database(dbPath, { readonly: true });
      try {
        const ftsSql = (
          checkDb.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'chunks_fts'").get() as {
            sql: string;
          }
        ).sql;
        expect(ftsSql).toMatch(/content\s*=\s*['"]?chunks['"]?/i);

        const idx = checkDb
          .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_chunks_document_id'")
          .get();
        expect(idx).toBeDefined();
      } finally {
        checkDb.close();
      }
    } finally {
      migratedStore.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ── Role Metadata Fail-Closed Validation & Ingest Hardening (00e40234) ──

describe("role metadata fail-closed validation & ingest hardening (00e40234)", () => {
  it("ingestFixtureCorpus loads valid JSON fixtures and returns structured errors on missing/corrupt files", () => {
    const localStore = new CorpusStore(":memory:");
    const dir = mkdtempSync(join(tmpdir(), "kc-fixture-ingest-"));
    try {
      const okRes = ingestFixtureCorpus(localStore, CORPUS_PATH);
      expect(okRes.errors).toHaveLength(0);
      expect(okRes.documents_ingested).toBeGreaterThan(15);
      expect(okRes.chunks_ingested).toBeGreaterThan(20);

      const missingRes = ingestFixtureCorpus(localStore, join(dir, "does-not-exist.json"));
      expect(missingRes.documents_ingested).toBe(0);
      expect(missingRes.chunks_ingested).toBe(0);
      expect(missingRes.errors).toHaveLength(1);
      expect(missingRes.errors[0]).toMatch(/Failed to read corpus file/);

      const badJsonPath = join(dir, "corrupt.json");
      writeFileSync(badJsonPath, "{not valid json", "utf-8");
      const badJsonRes = ingestFixtureCorpus(localStore, badJsonPath);
      expect(badJsonRes.documents_ingested).toBe(0);
      expect(badJsonRes.chunks_ingested).toBe(0);
      expect(badJsonRes.errors).toHaveLength(1);
      expect(badJsonRes.errors[0]).toMatch(/Failed to parse corpus JSON/);
    } finally {
      localStore.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects non-array chunks without leaving orphan documents and rejects malformed role/tag fields", () => {
    const localStore = new CorpusStore(":memory:");
    try {
      const res = ingestCorpusData(localStore, {
        version: "1.0",
        description: "malformed role metadata",
        documents: [
          null as any,
          {
            document_id: "orphan-doc",
            source_id: "src",
            title: "Missing Chunks Array",
            document_type: "guide",
            domain: "security",
            trust_tier: "authoritative",
            updated_at: "2026-01-01T00:00:00Z",
            chunks: "not-an-array" as any,
          },
          {
            document_id: "mixed-doc",
            source_id: "src",
            title: "Mixed Chunks",
            document_type: "guide",
            domain: "security",
            trust_tier: "authoritative",
            updated_at: "2026-01-01T00:00:00Z",
            chunks: [
              null as any,
              {
                chunk_id: "bad-applicable-scalar",
                content: "Scalar applicable_roles must be rejected",
                content_type: "paragraph",
                tags: ["sec"],
                applicable_roles: "security-reviewer" as any,
              },
              {
                chunk_id: "bad-excluded-mixed",
                content: "Mixed excluded_roles must be rejected",
                content_type: "paragraph",
                tags: ["sec"],
                excluded_roles: ["contractor", 42] as any,
              },
              {
                chunk_id: "bad-tags-blank",
                content: "Blank tag element must be rejected",
                content_type: "paragraph",
                tags: ["valid", "   "],
              },
              {
                chunk_id: "bad-tags-scalar",
                content: "Scalar tags must be rejected",
                content_type: "paragraph",
                tags: "security" as any,
              },
              {
                chunk_id: "valid-chunk",
                content: "Valid chunk survives sibling errors",
                content_type: "paragraph",
                tags: ["sec"],
                applicable_roles: ["security-reviewer"],
              },
            ],
          },
        ],
      });

      // Only mixed-doc was inserted (orphan-doc was rejected BEFORE insertDocument)
      expect(res.documents_ingested).toBe(1);
      expect(res.chunks_ingested).toBe(1);
      expect(localStore.documentCount()).toBe(1);
      expect(localStore.chunkCount()).toBe(1);
      expect(res.errors.length).toBe(7);
      expect(res.errors.some((e) => e.includes("orphan-doc") && e.includes("chunks must be an array"))).toBe(true);
      expect(res.errors.some((e) => e.includes("bad-applicable-scalar") && e.includes("applicable_roles"))).toBe(true);
      expect(res.errors.some((e) => e.includes("bad-excluded-mixed") && e.includes("excluded_roles"))).toBe(true);
      expect(res.errors.some((e) => e.includes("bad-tags-blank") && e.includes("tags"))).toBe(true);
      expect(res.errors.some((e) => e.includes("bad-tags-scalar") && e.includes("tags"))).toBe(true);
    } finally {
      localStore.close();
    }
  });

  it("metadataFilter fails closed with role_mismatch on corrupt role JSON stored directly in SQLite", async () => {
    const localStore = new CorpusStore(":memory:");
    try {
      localStore.insertDocument({
        document_id: "legacy-doc",
        source_id: "shared-docs",
        title: "Legacy Role Metadata",
        document_type: "guide",
        domain: "security",
        trust_tier: "authoritative",
        updated_at: "2026-02-01T00:00:00Z",
      });
      localStore.insertChunk({
        chunk_id: "corrupt-applicable",
        document_id: "legacy-doc",
        content: "Confidential secret token protocol with scalar applicable_roles.",
        content_type: "paragraph",
        tags: "[]",
        applicable_roles: '"admin"',
        excluded_roles: "[]",
      });
      localStore.insertChunk({
        chunk_id: "corrupt-excluded",
        document_id: "legacy-doc",
        content: "Confidential secret token protocol with invalid JSON excluded_roles.",
        content_type: "paragraph",
        tags: "[]",
        applicable_roles: "[]",
        excluded_roles: "{bad",
      });
      localStore.insertChunk({
        chunk_id: "healthy-shared",
        document_id: "legacy-doc",
        content: "Public secret token protocol safe for all roles.",
        content_type: "paragraph",
        tags: "[]",
        applicable_roles: "[]",
        excluded_roles: "[]",
      });

      const bundle = await retrieve({
        store: localStore,
        roleId: "contractor",
        taskText: "secret token protocol",
        overlay: null,
        lexicalOnly: true,
      });

      expect(bundle.selected.map((c) => c.chunk_id)).toEqual(["healthy-shared"]);
      expect(bundle.rejected).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            chunk_id: "corrupt-applicable",
            reason: "role_mismatch",
            notes: expect.stringContaining("applicable_roles"),
          }),
          expect.objectContaining({
            chunk_id: "corrupt-excluded",
            reason: "role_mismatch",
            notes: expect.stringContaining("excluded_roles"),
          }),
        ]),
      );

      expect(parseStrictStringArray("[]")).toEqual({ valid: true, values: [] });
      expect(parseStrictStringArray('["a","b"]')).toEqual({ valid: true, values: ["a", "b"] });
      expect(parseStrictStringArray('"admin"').valid).toBe(false);
      expect(parseStrictStringArray("{bad").valid).toBe(false);
      expect(parseStrictStringArray('["ok","  "]').valid).toBe(false);
      expect(parseStrictStringArray(undefined).valid).toBe(false);
    } finally {
      localStore.close();
    }
  });
});

// ── SQLite Storage Hardening & LRU Cache (491200e5, aaae57fc, 40c29bcd) ──

describe("SQLite storage hardening, FTS5 recovery, and cache bounds", () => {
  it("configures PRAGMA busy_timeout with 5000ms default and honors custom override", () => {
    const dir = mkdtempSync(join(tmpdir(), "kc-busy-timeout-"));
    const dbPath = join(dir, "busy.sqlite");
    const defaultStore = new CorpusStore(dbPath);
    const customStore = new CorpusStore(":memory:", { busyTimeoutMs: 1234 });
    try {
      // Verify via internal db handle on a fresh connection / custom instance
      const defaultTimeout = (defaultStore as any).db.pragma("busy_timeout", { simple: true });
      const customTimeout = (customStore as any).db.pragma("busy_timeout", { simple: true });
      expect(defaultTimeout).toBe(5000);
      expect(customTimeout).toBe(1234);
    } finally {
      defaultStore.close();
      customStore.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("searchFTS falls back on FTS5 syntax errors but propagates operational SQLite errors, and rebuildFTS restores index", () => {
    const localStore = new CorpusStore(":memory:");
    localStore.insertDocument({
      document_id: "d1",
      source_id: "s1",
      title: "FTS Test",
      document_type: "guide",
      domain: "security",
      trust_tier: "authoritative",
      updated_at: "2026-01-01T00:00:00Z",
    });
    localStore.insertChunk({
      chunk_id: "c1",
      document_id: "d1",
      content: "Resilient authentication recovery procedure.",
      content_type: "paragraph",
      tags: '["auth"]',
      applicable_roles: "[]",
      excluded_roles: "[]",
    });

    // Malformed FTS5 syntax falls back cleanly to sanitized tokens
    expect(localStore.searchFTS('((( "recovery')).toHaveLength(1);
    expect(localStore.searchFTS("unknown_col:recovery")).toHaveLength(1);

    // Manually corrupt FTS5 index by deleting entries from chunks_fts, then recover via rebuildFTS()
    (localStore as any).db.exec("INSERT INTO chunks_fts(chunks_fts) VALUES('delete-all')");
    expect(localStore.searchFTS("recovery")).toHaveLength(0);
    localStore.rebuildFTS();
    expect(localStore.searchFTS("recovery")).toHaveLength(1);

    // Operational error (closed database) must throw instead of returning []
    localStore.close();
    expect(() => localStore.searchFTS("recovery")).toThrow();
  });

  it("clears normalizedCache on transaction rollback and decodes unaligned Float32 buffers accurately", () => {
    const localStore = new CorpusStore(":memory:");
    try {
      localStore.insertDocument({
        document_id: "d1",
        source_id: "s1",
        title: "Tx Rollback",
        document_type: "guide",
        domain: "security",
        trust_tier: "general",
        updated_at: "2026-01-01T00:00:00Z",
      });
      localStore.insertChunk({
        chunk_id: "c1",
        document_id: "d1",
        content: "Chunk 1",
        content_type: "paragraph",
        tags: "[]",
        applicable_roles: "[]",
        excluded_roles: "[]",
      });
      localStore.insertChunk({
        chunk_id: "c2",
        document_id: "d1",
        content: "Chunk 2",
        content_type: "paragraph",
        tags: "[]",
        applicable_roles: "[]",
        excluded_roles: "[]",
      });
      localStore.insertEmbedding("c1", new Float32Array([1, 0]), "m1");
      // Prime cache
      expect(localStore.getNormalizedEmbeddings("m1")).toHaveLength(1);

      expect(() =>
        localStore.transaction(() => {
          localStore.insertEmbedding("c2", new Float32Array([0, 1]), "m1");
          throw new Error("Simulated transaction abort");
        }),
      ).toThrow("Simulated transaction abort");

      // Rolled-back c2 embedding must NOT persist in SQLite or normalizedCache
      expect(localStore.getEmbedding("c2")).toBeUndefined();
      expect(localStore.getNormalizedEmbeddings("m1").map((e) => e.chunk_id)).toEqual(["c1"]);

      // Unaligned Buffer decodeFloat32 (byteOffset % 4 !== 0)
      const floats = new Float32Array([1.5, -2.25, 3.75]);
      const rawBytes = new Uint8Array(floats.buffer, floats.byteOffset, floats.byteLength);
      const padded = Buffer.alloc(rawBytes.byteLength + 3);
      padded.set(rawBytes, 1);
      const unaligned = padded.subarray(1, 1 + rawBytes.byteLength);
      expect(unaligned.byteOffset % 4).toBe(1);
      expect(Array.from(decodeFloat32(unaligned, 3))).toEqual([1.5, -2.25, 3.75]);
    } finally {
      localStore.close();
    }
  });

  it("evicts LRU embedding model buckets when maxEmbeddingCacheBytes budget is exceeded", () => {
    // Budget tight enough for 1 model (~100 bytes), forcing eviction of LRU model when a second loads
    const localStore = new CorpusStore(":memory:", { maxEmbeddingCacheBytes: 120 });
    try {
      localStore.insertDocument({
        document_id: "d1",
        source_id: "s1",
        title: "LRU",
        document_type: "guide",
        domain: "security",
        trust_tier: "general",
        updated_at: "2026-01-01T00:00:00Z",
      });
      localStore.insertChunk({
        chunk_id: "c1",
        document_id: "d1",
        content: "One",
        content_type: "paragraph",
        tags: "[]",
        applicable_roles: "[]",
        excluded_roles: "[]",
      });
      localStore.insertChunk({
        chunk_id: "c2",
        document_id: "d1",
        content: "Two",
        content_type: "paragraph",
        tags: "[]",
        applicable_roles: "[]",
        excluded_roles: "[]",
      });
      localStore.insertEmbedding("c1", new Float32Array([1, 0, 0, 0]), "model-old");
      localStore.insertEmbedding("c2", new Float32Array([0, 1, 0, 0]), "model-new");

      expect(localStore.getNormalizedMatrix("model-old").count).toBe(1);
      expect(localStore.getCachedEmbeddingModels()).toEqual(["model-old"]);

      expect(localStore.getNormalizedMatrix("model-new").count).toBe(1);
      // model-old evicted to stay within budget
      expect(localStore.getCachedEmbeddingModels()).toEqual(["model-new"]);

      // Reloading model-old streams cleanly from SQLite
      expect(localStore.getNormalizedMatrix("model-old").count).toBe(1);
    } finally {
      localStore.close();
    }
  });

  it("populates applied_filters, computes accurate staleness diagnostics, and bounds hydrateStmtCache (40c29bcd)", () => {
    const secOverlay = overlays.get("security-reviewer")!;
    const withRules = structuredClone(secOverlay);
    withRules.source_policy.allowed_sources = [{ pattern: "owasp", reason: "verified" }];

    const q = buildQuery("sql injection", withRules);
    expect(q.metadata_filters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ field: "source", op: "not_in" }),
        expect.objectContaining({ field: "source", op: "in", value: ["owasp"] }),
      ]),
    );
    expect(buildQuery("sql injection", null).metadata_filters).toEqual([]);

    // Pool-wide penalized staleCount must NOT be misreported as dropped_stale_count or fire STALE_DOMINANT on fresh selected chunks
    const freshBundle = assembleBundle({
      roleId: "security-reviewer",
      query: q,
      taskText: "sql injection",
      ranked: [
        {
          chunk_id: "fresh-1",
          document_id: "d1",
          source_id: "owasp-guide",
          title: "Fresh OWASP",
          document_type: "guide",
          domain: "security",
          trust_tier: "authoritative",
          updated_at: new Date().toISOString(),
          content: "Fresh security guidance.",
          content_type: "paragraph",
          tags: "[]",
          applicable_roles: "[]",
          excluded_roles: "[]",
          lexical_score: 1,
          semantic_score: 0,
          sources: ["lexical"],
          metadata_score: 1,
          overlay_hits: ["boost:trust-tier(authoritative×1.4)"],
          rerank_score: 0.2,
          final_score: 0.8,
          reasons_selected: [],
          diversity_adjustment: 0,
        },
      ],
      rejected: [],
      overlay: withRules,
      forbiddenHits: 0,
      staleCount: 5, // pool-wide penalized stale candidates
      candidatePoolSize: 6,
      dedupedCount: 0,
      latencyMs: 1,
    });
    expect(freshBundle.diagnostics.dropped_stale_count).toBe(0);
    expect(freshBundle.warnings.some((w) => w.code === "STALE_DOMINANT")).toBe(false);
    expect(freshBundle.query.applied_filters.length).toBe(2);

    // Empty selected list must NOT fire STALE_DOMINANT
    const emptyBundle = assembleBundle({
      roleId: "security-reviewer",
      query: q,
      taskText: "sql injection",
      ranked: [],
      rejected: [{ chunk_id: "old-1", reason: "stale" }],
      overlay: withRules,
      forbiddenHits: 0,
      staleCount: 1,
      candidatePoolSize: 1,
      dedupedCount: 0,
      latencyMs: 1,
    });
    expect(emptyBundle.diagnostics.dropped_stale_count).toBe(1);
    expect(emptyBundle.warnings.some((w) => w.code === "STALE_DOMINANT")).toBe(false);

    // hydrateStmtCache stays bounded at <= 16 across >20 distinct batch sizes
    const localStore = new CorpusStore(":memory:");
    try {
      localStore.insertDocument({
        document_id: "d1",
        source_id: "s1",
        title: "Hydrate Cap",
        document_type: "guide",
        domain: "security",
        trust_tier: "general",
        updated_at: "2026-01-01T00:00:00Z",
      });
      const ids: string[] = [];
      for (let i = 0; i < 25; i++) {
        const id = `c-${i}`;
        ids.push(id);
        localStore.insertChunk({
          chunk_id: id,
          document_id: "d1",
          content: `Chunk ${i}`,
          content_type: "paragraph",
          tags: "[]",
          applicable_roles: "[]",
          excluded_roles: "[]",
        });
      }
      for (let size = 1; size <= 25; size++) {
        const res = localStore.getChunksWithDocuments(ids.slice(0, size));
        expect(res.size).toBe(size);
      }
      expect(localStore.getHydrateStmtCacheSize()).toBeLessThanOrEqual(16);
    } finally {
      localStore.close();
    }
  });

  it("preserves negative suppress_phrases penalties and renormalizes lexicalOnly weights (70c9c6ca, 60e19758)", async () => {
    const baseOverlay = structuredClone(overlays.get("security-reviewer")!);
    baseOverlay.vocabulary.boost_phrases = [];
    baseOverlay.vocabulary.preferred_terms = [];
    baseOverlay.vocabulary.suppress_phrases = ["marketing hype", "buzzword"];

    const mkCandidate = (chunk_id: string, content: string) => ({
      chunk_id,
      document_id: "d1",
      source_id: "shared-docs",
      title: "Shared Doc",
      document_type: "guide",
      domain: "general",
      trust_tier: "general" as const,
      updated_at: new Date().toISOString(),
      content,
      content_type: "paragraph" as const,
      tags: "[]",
      applicable_roles: "[]",
      excluded_roles: "[]",
      lexical_score: 0.8,
      semantic_score: 0,
      sources: ["lexical" as const],
      metadata_score: 0.5,
      overlay_hits: ["boost:trust-tier(general×1)"],
    });

    const { ranked } = rerank(
      [
        mkCandidate("suppressed", "Contains marketing hype and buzzword text."),
        mkCandidate("clean", "Contains concrete technical details."),
      ],
      baseOverlay,
      { semanticAvailable: false },
    );

    expect(ranked[0].chunk_id).toBe("clean");
    expect(ranked[1].chunk_id).toBe("suppressed");
    expect(ranked[1].rerank_score).toBeLessThan(0);
    expect(ranked[1].final_score).toBeLessThan(ranked[0].final_score);
    expect(ranked[1].reasons_selected).toContain("suppress-hit:marketing hype");

    // Universal trust-tier boost alone must NOT suppress ONLY_SHARED_CORPUS warning
    const sharedBundle = assembleBundle({
      roleId: "security-reviewer",
      query: buildQuery("details", baseOverlay),
      taskText: "details",
      ranked,
      rejected: [],
      overlay: baseOverlay,
      forbiddenHits: 0,
      staleCount: 0,
      candidatePoolSize: 2,
      dedupedCount: 0,
      latencyMs: 1,
    });
    expect(sharedBundle.warnings.some((w) => w.code === "ONLY_SHARED_CORPUS")).toBe(true);
  });

  it("rejects malformed overlay suppress_phrases, negative weights, and invalid bounds, and sanitizes bad FTS5 queries (6d3614f7)", () => {
    const valid = structuredClone(overlays.get("security-reviewer")!);
    expect(validateOverlay(valid).valid).toBe(true);

    const badSuppress = structuredClone(valid) as unknown as Record<string, any>;
    badSuppress.vocabulary.suppress_phrases = ["ok", 42];
    expect(validateOverlay(badSuppress).valid).toBe(false);

    const negWeight = structuredClone(valid);
    negWeight.retrieval_policy.lexical_weight = -0.5;
    negWeight.retrieval_policy.semantic_weight = 1.1;
    negWeight.retrieval_policy.metadata_weight = 0.2;
    negWeight.retrieval_policy.rerank_weight = 0.2;
    const negRes = validateOverlay(negWeight);
    expect(negRes.valid).toBe(false);
    expect(negRes.errors.some((e) => e.includes("non-negative"))).toBe(true);

    const badBounds = structuredClone(valid) as unknown as Record<string, any>;
    badBounds.retrieval_policy.max_selected_chunks = 0;
    badBounds.retrieval_policy.max_chunks_per_source = 0;
    badBounds.retrieval_policy.freshness_max_age_days = -10;
    badBounds.retrieval_policy.require_source_diversity = "yes";
    badBounds.source_policy.trust_tier_boosts = { general: -1 };
    const boundsRes = validateOverlay(badBounds);
    expect(boundsRes.valid).toBe(false);
    expect(boundsRes.errors.length).toBeGreaterThanOrEqual(5);

    // FTS fallback sanitizer recovers cleanly from invalid FTS5 syntax
    const localStore = new CorpusStore(":memory:");
    try {
      localStore.insertDocument({
        document_id: "d1",
        source_id: "s1",
        title: "Syntax Recovery",
        document_type: "guide",
        domain: "security",
        trust_tier: "general",
        updated_at: "2026-01-01T00:00:00Z",
      });
      localStore.insertChunk({
        chunk_id: "c1",
        document_id: "d1",
        content: "authentication token validation guidance",
        content_type: "paragraph",
        tags: "[]",
        applicable_roles: "[]",
        excluded_roles: "[]",
      });
      const hits = localStore.searchFTS('authentication "unterminated OR (((', 5);
      expect(hits.length).toBe(1);
      expect(hits[0].chunk_id).toBe("c1");
    } finally {
      localStore.close();
    }
  });

  it("reads consistent WAL snapshots in getNormalizedMatrix under concurrent writer inserts (6c178312)", () => {
    const dir = mkdtempSync(join(tmpdir(), "kc-wal-matrix-"));
    const dbPath = join(dir, "corpus.db");
    const writer = new CorpusStore(dbPath);
    const reader = new CorpusStore(dbPath);
    try {
      writer.insertDocument({
        document_id: "d1",
        source_id: "s1",
        title: "WAL Doc",
        document_type: "guide",
        domain: "security",
        trust_tier: "general",
        updated_at: "2026-01-01T00:00:00Z",
      });
      for (let i = 0; i < 20; i++) {
        writer.insertChunk({
          chunk_id: `w-${i}`,
          document_id: "d1",
          content: `Chunk ${i}`,
          content_type: "paragraph",
          tags: "[]",
          applicable_roles: "[]",
          excluded_roles: "[]",
        });
        writer.insertEmbedding(`w-${i}`, new Float32Array([1, i + 1, 0, 0]), "wal-model");
      }

      // First read sees all 20
      const m1 = reader.getNormalizedMatrix("wal-model");
      expect(m1.count).toBe(20);
      expect(m1.dimensions).toBe(4);
      expect(m1.isZero.subarray(0, 20).every((v) => v === 0)).toBe(true);

      // Write 15 more rows via writer while a fresh reader loads snapshot concurrently
      for (let i = 20; i < 35; i++) {
        writer.insertChunk({
          chunk_id: `w-${i}`,
          document_id: "d1",
          content: `Chunk ${i}`,
          content_type: "paragraph",
          tags: "[]",
          applicable_roles: "[]",
          excluded_roles: "[]",
        });
        writer.insertEmbedding(`w-${i}`, new Float32Array([0, 1, i, 0]), "wal-model");
      }
      const reader2 = new CorpusStore(dbPath);
      try {
        const m2 = reader2.getNormalizedMatrix("wal-model");
        expect(m2.count).toBe(35);
        expect(m2.chunkIds.length).toBe(35);
        expect(m2.data.length).toBeGreaterThanOrEqual(35 * 4);
      } finally {
        reader2.close();
      }
    } finally {
      reader.close();
      writer.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("bulk-ingests 250 chunks with single FTS rebuild and skips unchanged rows on idempotent re-ingest (3ce25307)", () => {
    const localStore = new CorpusStore(":memory:");
    try {
      const chunks = Array.from({ length: 250 }, (_, i) => ({
        chunk_id: `bulk-${i}`,
        content: `Bulk ingestion benchmark entry number ${i} about authentication resilience`,
        content_type: "paragraph" as const,
        tags: ["bulk"],
        applicable_roles: [] as string[],
        excluded_roles: [] as string[],
      }));
      const corpus = {
        version: "1.0",
        description: "Bulk test corpus",
        documents: [
          {
            document_id: "doc-bulk",
            source_id: "bulk-src",
            title: "Bulk Doc",
            document_type: "guide",
            domain: "security",
            trust_tier: "authoritative" as const,
            updated_at: "2026-01-01T00:00:00Z",
            chunks,
          },
        ],
      };

      const first = ingestCorpusData(localStore, corpus);
      expect(first.errors).toEqual([]);
      expect(first.chunks_ingested).toBe(250);
      expect(localStore.searchFTS("resilience", 10).length).toBe(10);

      // Attach embedding and verify idempotent re-ingest skips writes and preserves embedding
      localStore.insertEmbedding("bulk-0", new Float32Array([1, 0, 0, 0]), "bulk-model");
      const second = ingestCorpusData(localStore, corpus);
      expect(second.errors).toEqual([]);
      expect(localStore.getEmbedding("bulk-0")).toBeDefined();

      // Mutating one chunk invalidates its embedding and keeps triggers active for incremental inserts
      const mutated = structuredClone(corpus);
      mutated.documents[0].chunks[0].content = "Updated content for chunk zero with quantum keyword";
      ingestCorpusData(localStore, mutated);
      expect(localStore.getEmbedding("bulk-0")).toBeUndefined();
      expect(localStore.searchFTS("quantum", 5).map((r) => r.chunk_id)).toContain("bulk-0");
    } finally {
      localStore.close();
    }
  });

  it("rolls back failed bulk ingest savepoint so valid chunks keep FTS5 entries and clear stale embeddings (6a14d2ad, 3a960824, 675d5ead)", () => {
    const localStore = new CorpusStore(":memory:");
    try {
      // Seed 120 existing chunks with embeddings
      const initialChunks = Array.from({ length: 120 }, (_, i) => ({
        chunk_id: `sp-${i}`,
        content: `Initial baseline text for item ${i}`,
        content_type: "paragraph" as const,
        tags: ["seed"],
        applicable_roles: [] as string[],
        excluded_roles: [] as string[],
      }));
      const baseCorpus = {
        version: "1.0",
        description: "Savepoint recovery corpus",
        documents: [
          {
            document_id: "doc-sp",
            source_id: "sp-src",
            title: "Savepoint Doc",
            document_type: "guide",
            domain: "security",
            trust_tier: "authoritative" as const,
            updated_at: "2026-01-01T00:00:00Z",
            chunks: initialChunks,
          },
        ],
      };
      const seeded = ingestCorpusData(localStore, baseCorpus);
      expect(seeded.errors).toEqual([]);
      for (let i = 0; i < 120; i++) {
        localStore.insertEmbedding(`sp-${i}`, new Float32Array([1, i + 1, 0, 0]), "sp-model");
      }

      // Update all 120 chunks in one >=100 bulk batch, but poison chunk #105 with a NOT NULL violation
      const poisoned = structuredClone(baseCorpus);
      for (let i = 0; i < 120; i++) {
        poisoned.documents[0].chunks[i].content = `Updated savepoint_recovery_token entry ${i}`;
      }
      (poisoned.documents[0].chunks[105] as unknown as { content: unknown }).content = null;

      const res = ingestCorpusData(localStore, poisoned);
      expect(res.errors).toHaveLength(1);
      expect(res.errors[0]).toContain("sp-105");
      expect(res.chunks_ingested).toBe(119);

      // Every pre-failure and post-failure valid chunk MUST be lexically searchable via FTS5
      const hits = localStore.searchFTS("savepoint_recovery_token", 200);
      const hitIds = new Set(hits.map((r) => r.chunk_id));
      expect(hitIds.size).toBe(119);
      expect(hitIds.has("sp-0")).toBe(true);
      expect(hitIds.has("sp-104")).toBe(true);
      expect(hitIds.has("sp-106")).toBe(true);
      expect(hitIds.has("sp-105")).toBe(false);

      // Stale embeddings for all 119 modified chunks must be cleared; untouched sp-105 retains its embedding
      expect(localStore.getEmbedding("sp-0")).toBeUndefined();
      expect(localStore.getEmbedding("sp-104")).toBeUndefined();
      expect(localStore.getEmbedding("sp-106")).toBeUndefined();
      expect(localStore.getEmbedding("sp-105")).toBeDefined();
    } finally {
      localStore.close();
    }
  });
});
