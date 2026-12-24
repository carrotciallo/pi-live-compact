import assert from "node:assert/strict";
import test from "node:test";

// Regression tests for pendingFold landing safety (fold-landing.ts):
// the whole batch is re-validated before any side effect — full span
// presence, id order, and batch-wide non-overlap. Any failure lands
// nothing (no drafts, no foldCards, no appendEntry, no onFoldCommitted).
import {
  buildFoldLanding,
  validateFoldLanding,
  foldBatchRecord,
  foldRecordsFromMetadata,
  hasFoldPointer,
  foldCardsFromBranch,
  type FoldPlanLike,
} from "../extensions/fold-landing.ts";

interface WorkEntry {
  id: string;
  tokens: number;
}

const work = (ids: string[], tokens = 100): WorkEntry[] => ids.map((id) => ({ id, tokens }));
const plan = (foldId: string, entryIds: string[], cardText = "card"): FoldPlanLike => ({
  foldId,
  target: "fold:" + foldId,
  entryIds,
  cardText,
});
const estimate = (text: string) => Array.from(text).length;
const ids = (batch: WorkEntry[]) => batch.map((e) => e.id);

// --- validateFoldLanding -------------------------------------------------

test("a valid single span and a valid multi-span batch both validate", () => {
  const entries = work(["a", "b", "c", "d", "e", "f"]);
  const single = validateFoldLanding([plan("f1", ["b", "c", "d"])], entries);
  assert.equal(single.ok, true);
  assert.deepEqual(single.landings.map((l) => [l.plan.foldId, l.at]), [["f1", 1]]);

  const batch = validateFoldLanding(
    [plan("f1", ["a", "b"]), plan("f2", ["d", "e", "f"])],
    entries,
  );
  assert.equal(batch.ok, true);
  assert.deepEqual(batch.landings.map((l) => [l.plan.foldId, l.at]), [["f1", 0], ["f2", 3]]);
});

test("span missing from the surface rejects the whole batch", () => {
  // Plan 1 is fine, but plan 2's first entry vanished (surface changed
  // between the fold call and turn_end).
  const entries = work(["a", "b", "c", "d"]);
  const result = validateFoldLanding(
    [plan("f1", ["a", "b"]), plan("f2", ["x", "y"])],
    entries,
  );
  assert.equal(result.ok, false);
  assert.equal(result.error, "span-missing");
  assert.equal(result.failedIndex, 1);
  assert.deepEqual(result.landings, []);
});

test("span mismatch (full length not contiguous in order) rejects the batch", () => {
  // The first id is present but the following id is not adjacent, i.e.
  // the span no longer matches what was folded.
  const entries = work(["a", "b", "interloper", "c"]);
  const result = validateFoldLanding([plan("f1", ["a", "b", "c"])], entries);
  assert.equal(result.ok, false);
  assert.equal(result.error, "span-mismatch");
  assert.equal(result.failedIndex, 0);

  // The span is truncated: only its prefix still exists.
  const truncated = work(["a", "b"]);
  const short = validateFoldLanding([plan("f1", ["a", "b", "c"])], truncated);
  assert.equal(short.ok, false);
  assert.equal(short.error, "span-mismatch");
});

test("empty entryIds and duplicate ids inside a plan are rejected", () => {
  const entries = work(["a", "b", "c"]);
  const empty = validateFoldLanding([plan("f1", [])], entries);
  assert.equal(empty.ok, false);
  assert.equal(empty.error, "empty-entry-ids");
  const dup = validateFoldLanding([plan("f1", ["a", "a"])], entries);
  assert.equal(dup.ok, false);
  assert.equal(dup.error, "duplicate-entry-id");
});

test("overlapping plans within the batch are rejected", () => {
  const entries = work(["a", "b", "c", "d"]);
  const overlap = validateFoldLanding(
    [plan("f1", ["a", "b"]), plan("f2", ["b", "c"])],
    entries,
  );
  assert.equal(overlap.ok, false);
  assert.equal(overlap.error, "batch-overlap");
  assert.equal(overlap.failedIndex, 1);

  // A span fully contained in another plan also counts as overlap.
  const contained = validateFoldLanding(
    [plan("f1", ["a", "b", "c"]), plan("f2", ["b"])],
    entries,
  );
  assert.equal(contained.ok, false);
  assert.equal(contained.error, "batch-overlap");
});

// --- buildFoldLanding ----------------------------------------------------

test("a valid batch produces drafts only for the validated span, in order", () => {
  const entries = work(["a", "b", "c", "d"], 200);
  const result = buildFoldLanding([plan("f1", ["b", "c"], "CARD")], entries, estimate);
  assert.equal(result.ok, true);
  assert.equal(result.drafts.length, 2);
  assert.equal(result.drafts[0].type, "context_edit");
  assert.equal(result.drafts[0].targetId, "b");
  assert.equal(result.drafts[0].replacement?.content[0].text, "CARD");
  assert.equal(result.drafts[1].targetId, "c");
  assert.equal(result.drafts[1].replacement, null);
  // Delta = cardTokens (4) - removed (400).
  assert.equal(result.delta, 4 - 400);
  assert.deepEqual(result.landed.map((l) => l.plan.foldId), ["f1"]);
});

test("empty cardText omits the whole span with no card on the first entry", () => {
  // whitespace-only is not empty: it still writes a card.
  const blank = buildFoldLanding([plan("f0", ["a"], " ")], work(["a"], 100), estimate);
  assert.equal(blank.ok, true);
  assert.equal(blank.drafts[0].replacement?.content[0].text, " ");
  assert.equal(blank.carded.length, 1);
  assert.equal(blank.archived.length, 0);

  const entries = work(["a", "b", "c", "d"], 200);
  const result = buildFoldLanding([plan("f1", ["b", "c"], "")], entries, estimate);
  assert.equal(result.ok, true);
  assert.equal(result.drafts.length, 2);
  assert.deepEqual(result.drafts.map((d) => d.targetId), ["b", "c"]);
  for (const draft of result.drafts) {
    assert.equal(draft.type, "context_edit");
    assert.equal(draft.replacement, null);
  }
  // No card tokens: delta is the archive-only shrink.
  assert.equal(result.delta, -400);
  assert.deepEqual(result.archived.map((l) => l.plan.foldId), ["f1"]);
  assert.deepEqual(result.carded, []);
  assert.deepEqual(result.landed.map((l) => l.plan.foldId), ["f1"]);
});

test("empty cardText writes no fold-card metadata; carded plans in the same batch still do", () => {
  const mixed = foldBatchRecord([
    { plan: plan("f1", ["a", "b"], "CARD") },
    { plan: plan("f2", ["c", "d"], "") },
  ]);
  assert.equal(mixed.version, 2);
  assert.deepEqual(mixed.folds, [
    { foldId: "f1", firstEntryId: "a", entryIds: ["a", "b"], target: "fold:f1" },
  ]);
  const onlyArchived = foldBatchRecord([{ plan: plan("f3", ["e", "f"], "") }]);
  assert.equal(onlyArchived.version, 2);
  assert.deepEqual(onlyArchived.folds, []);
});

test("a mixed batch keeps whole-batch validation and per-plan card/archive drafts", () => {
  const entries = work(["a", "b", "c", "d"], 100);
  const ok = buildFoldLanding([plan("f1", ["a"], "CARD"), plan("f2", ["b", "c"], "")], entries, estimate);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.drafts, [
    { type: "context_edit", targetId: "a", replacement: { content: [{ type: "text", text: "CARD" }] } },
    { type: "context_edit", targetId: "b", replacement: null },
    { type: "context_edit", targetId: "c", replacement: null },
  ]);
  // Delta = card(4) - removed(300).
  assert.equal(ok.delta, 4 - 300);
  assert.deepEqual(ok.carded.map((l) => l.plan.foldId), ["f1"]);
  assert.deepEqual(ok.archived.map((l) => l.plan.foldId), ["f2"]);

  // Archive-only plans still go through whole-batch validation: a stale
  // span in the batch rejects everything, including the archive-only plan.
  const broken = buildFoldLanding([plan("f1", ["a"], "CARD"), plan("f2", ["x"], "")], entries, estimate);
  assert.equal(broken.ok, false);
  assert.equal(broken.error, "span-missing");
  assert.equal(broken.failedIndex, 1);
  assert.deepEqual(broken.drafts, []);
  assert.deepEqual(broken.landed, []);
  assert.deepEqual(broken.carded, []);
  assert.deepEqual(broken.archived, []);
  assert.equal(broken.delta, 0);

  // Overlap with a previously carded span is still rejected.
  const overlap = validateFoldLanding([plan("f1", ["a", "b"]), plan("f2", ["b"], "")], entries);
  assert.equal(overlap.ok, false);
  assert.equal(overlap.error, "batch-overlap");
  assert.equal(overlap.failedIndex, 1);
});

test("a rejected batch produces no drafts and no landed plans (no side effects)", () => {
  const entries = work(["a", "b", "c", "d"]);
  const result = buildFoldLanding(
    [plan("f1", ["a", "b"]), plan("f2", ["b", "c"])],
    entries,
    estimate,
  );
  assert.equal(result.ok, false);
  assert.equal(result.error, "batch-overlap");
  assert.deepEqual(result.drafts, []);
  assert.deepEqual(result.landed, []);
  assert.equal(result.delta, 0);
});

test("a stale span does not lose the valid plans of the same batch", () => {
  // Both plans are valid against the surface; validation is all-or-nothing
  // only on failure. If the surface is intact, both land together.
  const entries = work(["a", "b", "c", "d"]);
  const ok = buildFoldLanding([plan("f1", ["a", "b"]), plan("f2", ["c", "d"])], entries, estimate);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.drafts.map((d) => d.targetId), ["a", "b", "c", "d"]);

  // Now drop "c": the whole batch must fail even though f1 is still valid.
  const broken = work(["a", "b", "d"]);
  const failed = buildFoldLanding([plan("f1", ["a", "b"]), plan("f2", ["c", "d"])], broken, estimate);
  assert.equal(failed.ok, false);
  assert.deepEqual(failed.drafts, []);
  assert.deepEqual(failed.landed, []);
});

test("malformed plan tokens are treated as zero, never NaN", () => {
  const entries = [{ id: "a", tokens: Number.NaN }, { id: "b", tokens: 50 }];
  const result = buildFoldLanding([plan("f1", ["a", "b"], "xx")], entries, estimate);
  assert.equal(result.ok, true);
  assert.equal(result.delta, 2 - 50);
});

test("ids are checked as exact strings, not coerced", () => {
  const entries = [{ id: 1 as unknown as string, tokens: 1 }, { id: "a", tokens: 1 }];
  const result = validateFoldLanding([plan("f1", ["1", "a"])], entries);
  assert.equal(result.ok, false);
  assert.equal(result.error, "span-missing");
});

test("empty batch validates as a no-op", () => {
  const result = buildFoldLanding([], work(["a"]), estimate);
  assert.equal(result.ok, true);
  assert.deepEqual(result.drafts, []);
  assert.deepEqual(result.landed, []);
  assert.equal(result.delta, 0);
});

// --- metadata records ----------------------------------------------------

test("a landed batch writes one record carrying every plan", () => {
  const record = foldBatchRecord([
    { plan: plan("f1", ["a", "b"]) },
    { plan: plan("f2", ["c", "d", "e"]) },
  ]);
  assert.equal(record.version, 2);
  assert.deepEqual(record.folds, [
    { foldId: "f1", firstEntryId: "a", entryIds: ["a", "b"], target: "fold:f1" },
    { foldId: "f2", firstEntryId: "c", entryIds: ["c", "d", "e"], target: "fold:f2" },
  ]);
});

test("legacy per-plan records and the batch shape both read back", () => {
  // Legacy: one record directly on the data.
  const legacy = foldRecordsFromMetadata({ foldId: "f1", firstEntryId: "a", entryIds: ["a", "b"], target: "fold:f1" });
  assert.equal(legacy.length, 1);
  assert.equal(legacy[0].foldId, "f1");
  assert.equal(legacy[0].firstEntryId, "a");
  // Current: a batch of plans.
  const batch = foldRecordsFromMetadata({
    version: 2,
    folds: [
      { foldId: "f1", firstEntryId: "a" },
      { foldId: "f2", firstEntryId: "c" },
    ],
  });
  assert.deepEqual(batch.map((r) => r.foldId), ["f1", "f2"]);
  // Malformed records are skipped, never crash.
  assert.deepEqual(foldRecordsFromMetadata(null), []);
  assert.deepEqual(foldRecordsFromMetadata({ foldId: 1 }), []);
  assert.deepEqual(foldRecordsFromMetadata({ version: 2, folds: [{ firstEntryId: "a" }, { foldId: "f2", firstEntryId: "c" }] }), [
    { foldId: "f2", firstEntryId: "c" },
  ]);
});

test("only a projected card carrying the matching fold pointer is recognised", () => {
  const branch = [
    { type: "custom", customType: "spine-fold", data: { version: 2, folds: [
      { foldId: "f1", firstEntryId: "a" },
      { foldId: "f2", firstEntryId: "b" },
    ] } },
    // Legacy record with the card still projected.
    { type: "custom", customType: "spine-fold", data: { foldId: "f3", firstEntryId: "c" } },
    // Legacy record whose card is no longer projected (stale).
    { type: "custom", customType: "spine-fold", data: { foldId: "f4", firstEntryId: "gone" } },
  ];
  const projected = [
    { id: "a", text: "Stage one\n[shadow:fold:f1]\n<penro_directory>" },
    // karta with a DIFFERENT fold pointer must not register f2.
    { id: "b", text: "Stage one\n[shadow:fold:other]\n<penro_directory>" },
    { id: "c", text: "Stage two\n[shadow:fold:f3]\n<penro_directory>" },
  ];
  const cards = foldCardsFromBranch(branch, projected);
  assert.deepEqual([...cards.entries()], [["a", "f1"], ["c", "f3"]]);
  assert.equal(cards.has("b"), false);
  assert.equal(cards.has("gone"), false);
});

test("a card entry without its pointer is not recognised", () => {
  assert.equal(hasFoldPointer("no pointer here", "f1"), false);
  assert.equal(hasFoldPointer("[shadow:fold:other]", "f1"), false);
  assert.equal(hasFoldPointer("x\n[shadow:fold:f1]\ny", "f1"), true);
  assert.equal(hasFoldPointer(undefined, "f1"), false);
  assert.equal(hasFoldPointer("[shadow:fold:f1]", ""), false);
});

// Keep the ids helper referenced for readability of future cases.
void ids;
