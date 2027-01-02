// Runtime validation for overlay and bundle JSON.
// Keeps type safety at the boundary — ingested JSON must pass these checks.

import type {
  TrustTier,
  FreshnessStatus,
  ContentType,
  RejectionReason,
  RetrievalWarningCode,
  FallbackState,
  CitationStyle,
} from "./types.js";

const TRUST_TIERS: TrustTier[] = ["authoritative", "preferred", "general", "untrusted"];
const FRESHNESS_STATUSES: FreshnessStatus[] = ["fresh", "aging", "stale", "undated"];
const CONTENT_TYPES: ContentType[] = ["paragraph", "table", "list", "code", "excerpt"];
const REJECTION_REASONS: RejectionReason[] = [
  "forbidden_source", "stale", "low_score", "role_mismatch",
  "duplicate", "conflict_downrank", "budget_cut",
];
const WARNING_CODES: RetrievalWarningCode[] = [
  "NO_HIGH_TRUST_MATCH", "ONLY_SHARED_CORPUS", "STALE_DOMINANT",
  "FORBIDDEN_SOURCE_HIT", "LOW_DIVERSITY", "CONFLICTING_EVIDENCE",
  "SEMANTIC_FALLBACK",
];
const FALLBACK_STATES: FallbackState[] = [
  "no_overlay", "no_strong_match", "stale_dominant",
  "forbidden_hit", "conflicting", "healthy",
];
const CITATION_STYLES: CitationStyle[] = ["inline", "footnote", "bundle_only"];

export type ValidationResult = {
  valid: boolean;
  errors: string[];
};

export function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

export type StrictStringArrayResult =
  | { valid: true; values: string[] }
  | { valid: false; reason: string };

/**
 * Parse a JSON-encoded string array strictly for security-sensitive metadata
 * (such as applicable_roles and excluded_roles). Rejects missing, malformed,
 * non-array, non-string, or blank-string payloads so callers can fail closed.
 */
export function parseStrictStringArray(raw: string | null | undefined): StrictStringArrayResult {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    return { valid: false, reason: "missing or empty JSON array" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { valid: false, reason: "invalid JSON syntax" };
  }
  if (!Array.isArray(parsed)) {
    return { valid: false, reason: "expected a JSON array" };
  }
  for (let i = 0; i < parsed.length; i++) {
    const item = parsed[i];
    if (typeof item !== "string" || item.trim().length === 0) {
      return { valid: false, reason: `element at index ${i} must be a non-empty string` };
    }
  }
  return { valid: true, values: parsed as string[] };
}

/**
 * Parse a JSON-encoded string array safely without throwing on malformed or non-array payloads.
 */
export function parseStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    return [];
  }
}

function err(errors: string[], msg: string): void {
  errors.push(msg);
}

function ownProp(obj: Record<string, unknown>, field: string): unknown {
  return Object.hasOwn(obj, field) ? obj[field] : undefined;
}

function checkString(errors: string[], obj: Record<string, unknown>, field: string, label: string): void {
  const val = ownProp(obj, field);
  if (typeof val !== "string" || val.length === 0) {
    err(errors, `${label}.${field} must be a non-empty string`);
  }
}

function checkTrimmedString(errors: string[], obj: Record<string, unknown>, field: string, label: string): void {
  const val = ownProp(obj, field);
  if (typeof val !== "string" || val.trim().length === 0) {
    err(errors, `${label}.${field} must be a non-empty string`);
  }
}

function checkSourceRules(
  errors: string[],
  sourcePolicy: Record<string, unknown>,
  field: string,
  required: boolean,
): void {
  const val = ownProp(sourcePolicy, field);
  if (val === undefined) {
    if (required) {
      err(errors, `source_policy.${field} must be an array`);
    }
    return;
  }
  if (!Array.isArray(val)) {
    err(errors, `source_policy.${field} must be an array`);
    return;
  }
  for (let i = 0; i < val.length; i++) {
    const rule = val[i];
    const ruleLabel = `source_policy.${field}[${i}]`;
    if (!isPlainObject(rule)) {
      err(errors, `${ruleLabel} must be an object`);
      continue;
    }
    checkTrimmedString(errors, rule, "pattern", ruleLabel);
    checkTrimmedString(errors, rule, "reason", ruleLabel);
    const boost = ownProp(rule, "boost");
    if (boost !== undefined) {
      if (typeof boost !== "number" || !Number.isFinite(boost) || boost <= 0) {
        err(errors, `${ruleLabel}.boost must be a finite positive number`);
      }
    }
  }
}

function checkUnitInterval(
  errors: string[],
  obj: Record<string, unknown>,
  field: string,
  label: string,
): void {
  const val = ownProp(obj, field);
  if (val === undefined) return;
  if (typeof val !== "number" || !Number.isFinite(val) || val < 0 || val > 1) {
    err(errors, `${label}.${field} must be a number between 0 and 1`);
  }
}

function checkStringArray(errors: string[], obj: Record<string, unknown>, field: string, label: string): void {
  const val = ownProp(obj, field);
  if (!Array.isArray(val) || !val.every((v) => typeof v === "string")) {
    err(errors, `${label}.${field} must be an array of strings`);
  }
}

function checkNumber(errors: string[], obj: Record<string, unknown>, field: string, label: string): void {
  const val = ownProp(obj, field);
  if (typeof val !== "number" || !Number.isFinite(val)) {
    err(errors, `${label}.${field} must be a number`);
  }
}

function checkEnum<T extends string>(
  errors: string[],
  obj: Record<string, unknown>,
  field: string,
  allowed: T[],
  label: string,
): void {
  const val = ownProp(obj, field);
  if (typeof val !== "string" || !allowed.includes(val as T)) {
    err(errors, `${label}.${field} must be one of: ${allowed.join(", ")}`);
  }
}

// ─── Overlay Validation ──────────────────────────────────────────

export function validateOverlay(data: unknown): ValidationResult {
  const errors: string[] = [];
  if (!isPlainObject(data)) {
    return { valid: false, errors: ["Overlay must be an object"] };
  }

  const o = data;

  if (ownProp(o, "version") !== "1.0") err(errors, "version must be '1.0'");
  checkTrimmedString(errors, o, "role_id", "overlay");
  checkString(errors, o, "label", "overlay");
  checkString(errors, o, "mission", "overlay");
  checkStringArray(errors, o, "anti_goals", "overlay");

  // vocabulary
  const vocab = ownProp(o, "vocabulary");
  if (!isPlainObject(vocab)) {
    err(errors, "overlay.vocabulary must be an object");
  } else {
    checkStringArray(errors, vocab, "preferred_terms", "vocabulary");
    checkStringArray(errors, vocab, "boost_phrases", "vocabulary");
    if (ownProp(vocab, "suppress_phrases") !== undefined) {
      checkStringArray(errors, vocab, "suppress_phrases", "vocabulary");
    }
    const synonyms = ownProp(vocab, "synonyms");
    if (synonyms !== undefined) {
      if (!isPlainObject(synonyms)) {
        err(errors, "vocabulary.synonyms must be an object");
      } else {
        for (const [k, vals] of Object.entries(synonyms)) {
          if (!Array.isArray(vals) || !vals.every((item) => typeof item === "string")) {
            err(errors, `vocabulary.synonyms.${k} must be an array of strings`);
          }
        }
      }
    }
  }

  // source_policy
  const sourcePolicy = ownProp(o, "source_policy");
  if (!isPlainObject(sourcePolicy)) {
    err(errors, "overlay.source_policy must be an object");
  } else {
    checkSourceRules(errors, sourcePolicy, "preferred_sources", true);
    checkSourceRules(errors, sourcePolicy, "allowed_sources", false);
    checkSourceRules(errors, sourcePolicy, "forbidden_sources", false);
    for (const boostMapField of ["trust_tier_boosts", "document_type_boosts", "domain_boosts"] as const) {
      const mapVal = ownProp(sourcePolicy, boostMapField);
      if (mapVal !== undefined) {
        if (!isPlainObject(mapVal)) {
          err(errors, `source_policy.${boostMapField} must be an object`);
        } else {
          for (const [k, v] of Object.entries(mapVal)) {
            if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) {
              err(errors, `source_policy.${boostMapField}.${k} must be a finite positive number`);
            }
          }
        }
      }
    }
  }

  // retrieval_policy
  const rp = ownProp(o, "retrieval_policy");
  if (!isPlainObject(rp)) {
    err(errors, "overlay.retrieval_policy must be an object");
  } else {
    checkNumber(errors, rp, "max_selected_chunks", "retrieval_policy");
    const maxSel = ownProp(rp, "max_selected_chunks");
    if (typeof maxSel === "number" && Number.isFinite(maxSel) && maxSel < 1) {
      err(errors, "retrieval_policy.max_selected_chunks must be >= 1");
    }
    checkNumber(errors, rp, "lexical_weight", "retrieval_policy");
    checkNumber(errors, rp, "semantic_weight", "retrieval_policy");
    checkNumber(errors, rp, "metadata_weight", "retrieval_policy");
    checkNumber(errors, rp, "rerank_weight", "retrieval_policy");
    checkUnitInterval(errors, rp, "stale_penalty", "retrieval_policy");
    checkUnitInterval(errors, rp, "role_mismatch_penalty", "retrieval_policy");

    const maxPerSource = ownProp(rp, "max_chunks_per_source");
    if (maxPerSource !== undefined && (typeof maxPerSource !== "number" || !Number.isFinite(maxPerSource) || maxPerSource < 1)) {
      err(errors, "retrieval_policy.max_chunks_per_source must be a number >= 1");
    }
    const maxAge = ownProp(rp, "freshness_max_age_days");
    if (maxAge !== undefined && (typeof maxAge !== "number" || !Number.isFinite(maxAge) || maxAge <= 0)) {
      err(errors, "retrieval_policy.freshness_max_age_days must be a positive number");
    }
    const reqDiv = ownProp(rp, "require_source_diversity");
    if (reqDiv !== undefined && typeof reqDiv !== "boolean") {
      err(errors, "retrieval_policy.require_source_diversity must be a boolean");
    }

    // Weights must be non-negative and sum to ~1.0 (±0.01 tolerance)
    const weightFields = [
      "lexical_weight",
      "semantic_weight",
      "metadata_weight",
      "rerank_weight",
    ] as const;
    const weights = weightFields.map((f) => ownProp(rp, f));
    for (let i = 0; i < weightFields.length; i++) {
      const wVal = weights[i];
      if (typeof wVal === "number" && Number.isFinite(wVal) && wVal < 0) {
        err(errors, `retrieval_policy.${weightFields[i]} must be non-negative`);
      }
    }
    if (weights.every((w): w is number => typeof w === "number" && Number.isFinite(w))) {
      const sum = weights.reduce((a, b) => a + b, 0);
      if (Math.abs(sum - 1.0) > 0.01) {
        err(errors, `retrieval_policy weights must sum to 1.0, got ${sum.toFixed(3)}`);
      }
    }
  }

  // synthesis_policy
  const synthPolicy = ownProp(o, "synthesis_policy");
  if (!isPlainObject(synthPolicy)) {
    err(errors, "overlay.synthesis_policy must be an object");
  } else {
    checkStringArray(errors, synthPolicy, "prioritize", "synthesis_policy");
    checkStringArray(errors, synthPolicy, "avoid", "synthesis_policy");
    if (ownProp(synthPolicy, "citation_style") !== undefined) {
      checkEnum(errors, synthPolicy, "citation_style", CITATION_STYLES, "synthesis_policy");
    }
  }

  // eval_profile
  const evalProfile = ownProp(o, "eval_profile");
  if (!isPlainObject(evalProfile)) {
    err(errors, "overlay.eval_profile must be an object");
  } else {
    checkString(errors, evalProfile, "golden_set_id", "eval_profile");
    checkStringArray(errors, evalProfile, "distinctiveness_checks", "eval_profile");
  }

  return { valid: errors.length === 0, errors };
}

// ─── Bundle Validation ───────────────────────────────────────────

export function validateBundle(data: unknown): ValidationResult {
  const errors: string[] = [];
  if (!isPlainObject(data)) {
    return { valid: false, errors: ["Bundle must be an object"] };
  }

  const b = data;

  if (ownProp(b, "version") !== "1.0") err(errors, "version must be '1.0'");
  checkString(errors, b, "role_id", "bundle");

  // query trace
  const query = ownProp(b, "query");
  if (!isPlainObject(query)) {
    err(errors, "bundle.query must be an object");
  } else {
    if (typeof ownProp(query, "task_text") !== "string") {
      err(errors, "query.task_text must be a string");
    }
    checkStringArray(errors, query, "lexical_query", "query");
    checkStringArray(errors, query, "semantic_query", "query");
    checkString(errors, query, "generated_at", "query");
  }

  // selected chunks
  const selected = ownProp(b, "selected");
  if (!Array.isArray(selected)) {
    err(errors, "bundle.selected must be an array");
  } else {
    for (let i = 0; i < selected.length; i++) {
      const chunk = selected[i];
      if (!isPlainObject(chunk)) {
        err(errors, `selected[${i}] must be an object`);
        continue;
      }
      checkString(errors, chunk, "chunk_id", `selected[${i}]`);
      checkString(errors, chunk, "content", `selected[${i}]`);
      checkEnum(errors, chunk, "content_type", CONTENT_TYPES, `selected[${i}]`);

      const meta = ownProp(chunk, "metadata");
      if (isPlainObject(meta)) {
        checkEnum(errors, meta, "trust_tier", TRUST_TIERS, `selected[${i}].metadata`);
        const freshness = ownProp(meta, "freshness");
        if (isPlainObject(freshness)) {
          checkEnum(errors, freshness, "status", FRESHNESS_STATUSES, `selected[${i}].metadata.freshness`);
        }
      }
    }
  }

  // rejected
  const rejected = ownProp(b, "rejected");
  if (!Array.isArray(rejected)) {
    err(errors, "bundle.rejected must be an array");
  } else {
    for (let i = 0; i < rejected.length; i++) {
      const r = rejected[i];
      if (!isPlainObject(r)) {
        err(errors, `rejected[${i}] must be an object`);
        continue;
      }
      checkString(errors, r, "chunk_id", `rejected[${i}]`);
      checkEnum(errors, r, "reason", REJECTION_REASONS, `rejected[${i}]`);
    }
  }

  // warnings
  const warnings = ownProp(b, "warnings");
  if (Array.isArray(warnings)) {
    for (let i = 0; i < warnings.length; i++) {
      const w = warnings[i];
      if (!isPlainObject(w)) continue;
      checkEnum(errors, w, "code", WARNING_CODES, `warnings[${i}]`);
    }
  }

  // provenance
  if (!isPlainObject(ownProp(b, "provenance"))) {
    err(errors, "bundle.provenance must be an object");
  }

  return { valid: errors.length === 0, errors };
}

// Re-export enum arrays for test/eval use
export const ENUMS = {
  TRUST_TIERS,
  FRESHNESS_STATUSES,
  CONTENT_TYPES,
  REJECTION_REASONS,
  WARNING_CODES,
  FALLBACK_STATES,
  CITATION_STYLES,
} as const;
