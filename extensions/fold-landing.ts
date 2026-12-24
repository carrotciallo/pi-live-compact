// Safe landing of Penro pendingFold plans at the turn_end boundary.
//
// A fold committed through live_compact_context leaves its plans in
// penroCtl.pendingFold until the next turn_end. Between the tool call
// and that boundary the projected surface may have changed (entries
// appended, rewritten or reordered). The original landing loop skipped
// bad plans one by one and landed whatever else matched; that could
// land a partial batch against a surface the fold was not verified
// against.
//
// This module re-validates the WHOLE batch before any side effect:
// every plan's full entry-id span must still be present, contiguous, in
// order, and the batch must be pairwise non-overlapping. If any plan
// fails, nothing lands.
//
// An empty `cardText` marks a plan as archive-only: the whole span is
// omitted (every entry gets `replacement: null`), no card is written on
// the first entry, and the plan carries no fold-card metadata. Other
// plans in the same batch keep their card; validation is unchanged.

export interface FoldPlanLike {
  foldId: string;
  target: string;
  entryIds: string[];
  cardText: string;
}

export interface EntryIdLike {
  id: string;
}

export type LandingError =
  | "empty-entry-ids"
  | "duplicate-entry-id"
  | "span-missing"
  | "span-mismatch"
  | "batch-overlap";

export interface ValidatedLanding<T extends FoldPlanLike> {
  plan: T;
  at: number;
}

export interface FoldLandingValidation<T extends FoldPlanLike> {
  ok: boolean;
  landings: ValidatedLanding<T>[];
  error?: LandingError;
  failedIndex?: number;
}

/**
 * Validate a whole batch of pendingFold plans against the current
 * surface entries. Pure: no side effects. The first failure rejects the
 * entire batch.
 */
export function validateFoldLanding<T extends FoldPlanLike>(
  plans: readonly T[],
  work: readonly EntryIdLike[],
): FoldLandingValidation<T> {
  const landings: ValidatedLanding<T>[] = [];
  const owner = new Map<string, number>();
  for (const [planIndex, plan] of plans.entries()) {
    if (!Array.isArray(plan.entryIds) || plan.entryIds.length === 0) {
      return { ok: false, landings: [], error: "empty-entry-ids", failedIndex: planIndex };
    }
    for (const id of plan.entryIds) {
      if (typeof id !== "string" || id.length === 0) {
        return { ok: false, landings: [], error: "empty-entry-ids", failedIndex: planIndex };
      }
      const previous = owner.get(id);
      if (previous === planIndex) {
        return { ok: false, landings: [], error: "duplicate-entry-id", failedIndex: planIndex };
      }
      if (previous !== undefined) {
        return { ok: false, landings: [], error: "batch-overlap", failedIndex: planIndex };
      }
      owner.set(id, planIndex);
    }
    const at = work.findIndex((entry) => entry.id === plan.entryIds[0]);
    if (at < 0) {
      return { ok: false, landings: [], error: "span-missing", failedIndex: planIndex };
    }
    for (let i = 0; i < plan.entryIds.length; i++) {
      if (work[at + i]?.id !== plan.entryIds[i]) {
        return { ok: false, landings: [], error: "span-mismatch", failedIndex: planIndex };
      }
    }
    landings.push({ plan, at });
  }
  return { ok: true, landings };
}

export interface LandingEdit {
  type: "context_edit";
  targetId: string;
  replacement: { content: { type: "text"; text: string }[] } | null;
}

// --- fold metadata records ------------------------------------------------
//
// A landed fold is recorded as a custom entry so a resumed session can
// recognise its card (`foldCards`: firstEntryId -> foldId). The current
// shape is one record per batch:
//
//   { version: 2, folds: [{ foldId, firstEntryId, entryIds, target }] }
//
// Older sessions carry one record per plan, directly on the data:
//
//   { foldId, firstEntryId, entryIds, target }
//
// Both shapes are accepted on read; only the batch shape is written.
// Plans with an empty `cardText` (archive-only) have no card and write
// no metadata record.

export const FOLD_RECORD_TYPE = "spine-fold";

export interface FoldRecord {
  foldId: string;
  firstEntryId: string;
  entryIds?: string[];
  target?: string;
}

export interface FoldRecordBatch {
  version: 2;
  folds: FoldRecord[];
}

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0;

const cleanRecord = (raw: unknown): FoldRecord | null => {
  if (!raw || typeof raw !== "object") return null;
  const data = raw as { foldId?: unknown; firstEntryId?: unknown; entryIds?: unknown; target?: unknown };
  if (!isNonEmptyString(data.foldId) || !isNonEmptyString(data.firstEntryId)) return null;
  const entryIds = Array.isArray(data.entryIds) && data.entryIds.every((id) => isNonEmptyString(id))
    ? (data.entryIds as string[])
    : undefined;
  return {
    foldId: data.foldId,
    firstEntryId: data.firstEntryId,
    ...(entryIds ? { entryIds } : {}),
    ...(isNonEmptyString(data.target) ? { target: data.target } : {}),
  };
};

/**
 * The metadata record a landed batch writes: ONE entry per batch, so a
 * batch is recorded as one atomic appendEntry rather than one per plan
 * (a partial loop can never leave half the batch recorded).
 */
export function foldBatchRecord<T extends FoldPlanLike>(landed: readonly { plan: T }[]): FoldRecordBatch {
  return {
    version: 2,
    folds: landed
      .filter(({ plan }) => plan.cardText.length > 0)
      .map(({ plan }) => ({
        foldId: plan.foldId,
        firstEntryId: plan.entryIds[0],
        entryIds: [...plan.entryIds],
        target: plan.target,
      })),
  };
}

/**
 * Read fold metadata records back, accepting both the current batch shape
 * and the legacy per-plan shape. Malformed records are skipped.
 */
export function foldRecordsFromMetadata(data: unknown): FoldRecord[] {
  if (!data || typeof data !== "object") return [];
  const batch = (data as { folds?: unknown }).folds;
  if (Array.isArray(batch)) {
    return batch.map(cleanRecord).filter((record): record is FoldRecord => record !== null);
  }
  const single = cleanRecord(data);
  return single ? [single] : [];
}

/**
 * Whether a projected entry's text carries the fold card pointer for a
 * fold id, i.e. the `[shadow:fold:<foldId>]` marker the card was built
 * with. Recognition is restricted to cards actually on the surface with
 * the matching pointer: a `spine-fold` record alone is not proof the
 * card is still there.
 */
export function hasFoldPointer(text: string | null | undefined, foldId: string): boolean {
  if (!isNonEmptyString(text) || !isNonEmptyString(foldId)) return false;
  return text.includes(`[shadow:fold:${foldId}]`);
}

export interface ProjectedFoldEntry {
  id: string;
  text: string;
}

/**
 * Rebuild the in-memory fold-card map from a session's `spine-fold`
 * metadata records and the entries actually projected on the surface.
 * A record registers only when its card is still present and carries
 * the matching `[shadow:fold:<foldId>]` pointer — a stale record whose
 * card was replaced or removed never resurrects a phantom card. Both
 * the batch and legacy record shapes are read.
 */
export function foldCardsFromBranch(
  branch: readonly unknown[],
  projected: readonly ProjectedFoldEntry[],
): Map<string, string> {
  const textById = new Map<string, string>();
  for (const entry of projected) textById.set(entry.id, entry.text);
  const cards = new Map<string, string>();
  for (const entry of branch) {
    const meta = entry as { type?: unknown; customType?: unknown; data?: unknown } | null | undefined;
    if (meta?.type !== "custom" || meta?.customType !== FOLD_RECORD_TYPE) continue;
    for (const record of foldRecordsFromMetadata(meta.data)) {
      const text = textById.get(record.firstEntryId);
      if (text === undefined || !hasFoldPointer(text, record.foldId)) continue;
      cards.set(record.firstEntryId, record.foldId);
    }
  }
  return cards;
}

export interface LandingDraftResult<T extends FoldPlanLike> {
  ok: boolean;
  error?: LandingError;
  failedIndex?: number;
  drafts: LandingEdit[];
  landed: ValidatedLanding<T>[];
  delta: number;
  /** Plans in `landed` with a card to write (`cardText` non-empty). */
  carded: ValidatedLanding<T>[];
  /** Plans in `landed` with an empty `cardText` (archive-only, no card). */
  archived: ValidatedLanding<T>[];
}

/**
 * Build drafts for a validated batch. Returns drafts only when the whole
 * batch validates; otherwise empty drafts with the failure reason. Pure:
 * the caller applies foldCards / appendEntry / onFoldCommitted only
 * when ok, so a rejected batch has no side effects at all.
 *
 * A plan with an empty `cardText` is archive-only: every entry in its
 * span gets `replacement: null` (no card on the first entry), it adds no
 * card tokens to `delta`, and it appears in `archived` rather than
 * `carded` so no fold-card map entry or metadata is written for it.
 */
export function buildFoldLanding<T extends FoldPlanLike>(
  plans: readonly T[],
  work: readonly (EntryIdLike & { tokens: number })[],
  estimate: (text: string) => number,
): LandingDraftResult<T> {
  const validation = validateFoldLanding(plans, work);
  if (!validation.ok) {
    return {
      ok: false,
      error: validation.error,
      failedIndex: validation.failedIndex,
      drafts: [],
      landed: [],
      carded: [],
      archived: [],
      delta: 0,
    };
  }
  const drafts: LandingEdit[] = [];
  const carded: ValidatedLanding<T>[] = [];
  const archived: ValidatedLanding<T>[] = [];
  let delta = 0;
  for (const landing of validation.landings) {
    const { plan, at } = landing;
    const span = work.slice(at, at + plan.entryIds.length);
    const removed = span.reduce((sum, entry) => sum + (Number.isFinite(entry.tokens) ? entry.tokens : 0), 0);
    const hasCard = typeof plan.cardText === "string" && plan.cardText.length > 0;
    const cardTokens = hasCard ? estimate(plan.cardText) : 0;
    delta += cardTokens - removed;
    if (hasCard) carded.push(landing);
    else archived.push(landing);
    drafts.push(
      ...span.map((entry, i) => (
        hasCard && i === 0
          ? { type: "context_edit" as const, targetId: entry.id, replacement: { content: [{ type: "text" as const, text: plan.cardText }] } }
          : { type: "context_edit" as const, targetId: entry.id, replacement: null }
      )),
    );
  }
  return { ok: true, drafts, landed: validation.landings, carded, archived, delta };
}
