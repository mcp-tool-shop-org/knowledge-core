import { describe, it, expect, beforeAll } from "vitest";
import { resolve, join } from "node:path";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";
import { CorpusStore } from "../src/storage/corpus-store.js";
import { ingestCorpusData } from "../src/ingest/ingest.js";
import { retrieve } from "../src/retrieve/retrieve.js";
import { metadataFilter, matchesPattern } from "../src/retrieve/metadata-filter.js";
import { validateBundle, validateOverlay } from "../src/validate.js";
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

      // Attach an embedding referencing chunk-1
      diskStore.insertEmbedding("chunk-1", new Float32Array([0.5, 0.5]), "nomic-embed-text");

      // Re-ingest updated document + chunk content — must upsert without FK failure or FTS duplicates
      corpus.documents[0].title = "Updated Title";
      corpus.documents[0].chunks[0].content = "Updated beta keyword for FTS indexing.";
      corpus.documents[0].chunks[0].tags = ["beta"];
      const second = ingestCorpusData(diskStore, corpus);
      expect(second.errors).toHaveLength(0);

      // Embedding survived re-ingest (FK preserved)
      const emb = diskStore.getEmbedding("chunk-1");
      expect(emb).toBeDefined();
      expect(Array.from(emb!.vector)).toEqual([0.5, 0.5]);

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
