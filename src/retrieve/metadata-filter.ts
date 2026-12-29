/**
 * Metadata Filter — applies overlay governance to candidates.
 *
 * Handles: forbidden sources, excluded roles, stale penalties,
 * trust-tier boosts, document-type boosts, domain boosts.
 *
 * Populates the rejected array with real reasons.
 */

import type { RoleOverlay, RejectedCandidate } from "../types.js";
import type { MergedCandidate } from "./merge-candidates.js";
import { parseStrictStringArray } from "../validate.js";

export type FilteredCandidate = MergedCandidate & {
  metadata_score: number;
  overlay_hits: string[];
};

export type FilterResult = {
  passed: FilteredCandidate[];
  rejected: RejectedCandidate[];
  forbidden_hits: number;
  stale_count: number;
};

/**
 * Apply overlay governance to candidate pool.
 */
export function metadataFilter(
  candidates: MergedCandidate[],
  overlay: RoleOverlay | null,
  roleId?: string,
  now?: Date,
): FilterResult;
export function metadataFilter(
  candidates: MergedCandidate[],
  overlay: RoleOverlay | null,
  now?: Date,
): FilterResult;
export function metadataFilter(
  candidates: MergedCandidate[],
  overlay: RoleOverlay | null,
  roleIdOrNow?: string | Date,
  nowArg?: Date,
): FilterResult {
  const explicitRoleId = typeof roleIdOrNow === "string" ? roleIdOrNow : undefined;
  const now = roleIdOrNow instanceof Date ? roleIdOrNow : (nowArg ?? new Date());
  const effectiveRoleId = explicitRoleId?.trim() || overlay?.role_id?.trim() || undefined;

  const passed: FilteredCandidate[] = [];
  const rejected: RejectedCandidate[] = [];
  let forbiddenHits = 0;
  let staleCount = 0;

  for (const candidate of candidates) {
    const overlayHits: string[] = [];
    let metadataScore = 0.5; // base
    let isRejected = false;
    let rejectReason: RejectedCandidate["reason"] | null = null;
    let rejectNotes = "";

    // ── Forbidden Source Check (strict precedence over allowed/preferred) ──
    if (overlay?.source_policy.forbidden_sources) {
      for (const rule of overlay.source_policy.forbidden_sources) {
        if (matchesPattern(candidate.source_id, rule.pattern) ||
            matchesPattern(candidate.document_type, rule.pattern) ||
            matchesPattern(candidate.domain, rule.pattern)) {
          isRejected = true;
          rejectReason = "forbidden_source";
          rejectNotes = `${rule.pattern}: ${rule.reason}`;
          forbiddenHits++;
          break;
        }
      }
    }

    if (isRejected) {
      rejected.push({ chunk_id: candidate.chunk_id, reason: rejectReason!, notes: rejectNotes });
      continue;
    }

    // ── Allowed Source Check ────────────────────────────────────
    const allowedSources = overlay?.source_policy.allowed_sources;
    if (allowedSources && allowedSources.length > 0) {
      const isAllowed = allowedSources.some(
        (rule) =>
          matchesPattern(candidate.source_id, rule.pattern) ||
          matchesPattern(candidate.document_type, rule.pattern) ||
          matchesPattern(candidate.domain, rule.pattern),
      );
      if (!isAllowed) {
        forbiddenHits++;
        rejected.push({
          chunk_id: candidate.chunk_id,
          reason: "forbidden_source",
          notes: `Source '${candidate.source_id}' (${candidate.document_type}/${candidate.domain}) not in allowed_sources`,
        });
        continue;
      }
    }

    // ── Role Exclusion Check (unconditional, fail-closed on malformed JSON) ──
    const excludedParsed = parseStrictStringArray(candidate.excluded_roles);
    if (!excludedParsed.valid) {
      rejected.push({
        chunk_id: candidate.chunk_id,
        reason: "role_mismatch",
        notes: `Malformed excluded_roles metadata (${excludedParsed.reason})`,
      });
      continue;
    }
    if (effectiveRoleId && excludedParsed.values.includes(effectiveRoleId)) {
      rejected.push({
        chunk_id: candidate.chunk_id,
        reason: "role_mismatch",
        notes: `Chunk explicitly excludes role: ${effectiveRoleId}`,
      });
      continue;
    }

    // ── Applicable Roles Check (fail-closed on malformed JSON) ──
    const applicableParsed = parseStrictStringArray(candidate.applicable_roles);
    if (!applicableParsed.valid) {
      rejected.push({
        chunk_id: candidate.chunk_id,
        reason: "role_mismatch",
        notes: `Malformed applicable_roles metadata (${applicableParsed.reason})`,
      });
      continue;
    }
    const applicableRoles = applicableParsed.values;
    if (overlay === null) {
      // no_overlay fallback: shared corpus only (or explicitly scoped to effectiveRoleId)
      if (applicableRoles.length > 0 && (!effectiveRoleId || !applicableRoles.includes(effectiveRoleId))) {
        rejected.push({
          chunk_id: candidate.chunk_id,
          reason: "role_mismatch",
          notes: effectiveRoleId
            ? `Chunk restricted to roles [${applicableRoles.join(", ")}] — excluded for ${effectiveRoleId} without overlay`
            : `Chunk restricted to roles [${applicableRoles.join(", ")}] — shared corpus only without overlay`,
        });
        continue;
      }
    } else if (effectiveRoleId) {
      if (applicableRoles.length > 0 && !applicableRoles.includes(effectiveRoleId)) {
        // Not hard-rejected, but penalized
        metadataScore *= (1 - (overlay.retrieval_policy.role_mismatch_penalty ?? 0.5));
        overlayHits.push(`penalty:role-mismatch(-${overlay.retrieval_policy.role_mismatch_penalty ?? 0.5})`);
      } else if (applicableRoles.includes(effectiveRoleId)) {
        metadataScore *= 1.3;
        overlayHits.push("boost:applicable-role");
      }
    }

    // ── Staleness Check ─────────────────────────────────────────
    if (overlay?.retrieval_policy.freshness_max_age_days && candidate.updated_at) {
      const updatedAt = new Date(candidate.updated_at);
      const ageDays = (now.getTime() - updatedAt.getTime()) / (1000 * 60 * 60 * 24);
      if (Number.isFinite(ageDays) && ageDays > overlay.retrieval_policy.freshness_max_age_days) {
        metadataScore *= (1 - (overlay.retrieval_policy.stale_penalty ?? 0.5));
        overlayHits.push(`penalty:stale(${Math.round(ageDays)}d > ${overlay.retrieval_policy.freshness_max_age_days}d)`);
        staleCount++;
      }
    }

    // ── Trust Tier Boost ────────────────────────────────────────
    if (overlay?.source_policy.trust_tier_boosts) {
      const boosts = overlay.source_policy.trust_tier_boosts as Record<string, unknown>;
      const boost = Object.hasOwn(boosts, candidate.trust_tier) ? boosts[candidate.trust_tier] : undefined;
      if (typeof boost === "number" && Number.isFinite(boost)) {
        metadataScore *= boost;
        overlayHits.push(`boost:trust-tier(${candidate.trust_tier}×${boost})`);
      }
    }

    // ── Document Type Boost ─────────────────────────────────────
    if (overlay?.source_policy.document_type_boosts) {
      const boosts = overlay.source_policy.document_type_boosts;
      const boost = Object.hasOwn(boosts, candidate.document_type) ? boosts[candidate.document_type] : undefined;
      if (typeof boost === "number" && Number.isFinite(boost)) {
        metadataScore *= boost;
        overlayHits.push(`boost:doc-type(${candidate.document_type}×${boost})`);
      }
    }

    // ── Domain Boost ────────────────────────────────────────────
    if (overlay?.source_policy.domain_boosts) {
      const boosts = overlay.source_policy.domain_boosts;
      const boost = Object.hasOwn(boosts, candidate.domain) ? boosts[candidate.domain] : undefined;
      if (typeof boost === "number" && Number.isFinite(boost)) {
        metadataScore *= boost;
        overlayHits.push(`boost:domain(${candidate.domain}×${boost})`);
      }
    }

    // ── Preferred Source Boost ───────────────────────────────────
    if (overlay?.source_policy.preferred_sources) {
      for (const rule of overlay.source_policy.preferred_sources) {
        if (matchesPattern(candidate.source_id, rule.pattern) ||
            matchesPattern(candidate.document_type, rule.pattern) ||
            matchesPattern(candidate.domain, rule.pattern)) {
          metadataScore *= (rule.boost ?? 1.5);
          overlayHits.push(`boost:preferred-source(${rule.pattern}×${rule.boost ?? 1.5})`);
          break;
        }
      }
    }

    // Clamp metadata score to reasonable range
    metadataScore = Math.max(0.01, Math.min(metadataScore, 10.0));

    passed.push({
      ...candidate,
      metadata_score: metadataScore,
      overlay_hits: overlayHits,
    });
  }

  return { passed, rejected, forbidden_hits: forbiddenHits, stale_count: staleCount };
}

// ── Helpers ─────────────────────────────────────────────────────────

export function matchesPattern(value: string, pattern: string): boolean {
  const trimmed = pattern.trim();
  if (trimmed.length === 0) return false;
  return value.toLowerCase().includes(trimmed.toLowerCase());
}
