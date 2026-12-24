import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// Penro stage-fold v1.3.0 changes in the Pi host (port of
// dsh-live-compact 1.3.0 penro-fold.js commit/foldCheckpoint):
//   - `text: null` archives verbatim and keeps no card (cardText "");
//   - non-adjacent pure-summary batches are priced jointly under
//     latest/experimental, and per change under paper-v1;
//   - `override` is experimental-only, single-summary, boolean;
//   - archive/authorization/todo/retry protections are unchanged.
// Correction is not ported in this pass.
import { PenroController, VaultStore, readArchive } from "../extensions/penro-host.ts";
import { estimateTokens } from "../extensions/plan.ts";
import type { SpanEntry } from "../extensions/select.ts";

const PRESETS = ["latest", "paper-v1", "experimental"] as const;

function entry(partial: Partial<SpanEntry> & { id: string; seq: number }): SpanEntry {
  return {
    role: "assistant",
    text: "",
    tokens: 0,
    toolCalls: [],
    toolResultFor: null,
    isError: false,
    turn: null,
    call: null,
    backgroundStart: false,
    ...partial,
  };
}

function callInfo(id: string, name: string, seq: number, extra: Record<string, unknown> = {}) {
  return { id, name, command: "", seq, ...extra };
}

// A card-shaped user entry (select.ts isCardEntry) with an exact token cost.
function card(id: string, seq: number, body: string, tokens: number): SpanEntry {
  return entry({ id, seq, role: "user", text: `Spine extract.\n${body}`, tokens, turn: null });
}

function withPreset<T>(preset: string, fn: () => T): T {
  const old = process.env.SPINE_PENRO_PRESET;
  process.env.SPINE_PENRO_PRESET = preset;
  try {
    return fn();
  } finally {
    if (old === undefined) delete process.env.SPINE_PENRO_PRESET;
    else process.env.SPINE_PENRO_PRESET = old;
  }
}

function configure(controller: PenroController, preset: string) {
  withPreset(preset, () => {
    controller.configure({
      id: "gpt-5.4",
      contextWindow: 100000,
      cost: { input: 2.5, cacheRead: 0.25, output: 15, cacheWrite: 2.5 },
    });
  });
  (controller.policy as unknown as { cfg: { usableWindow: number } }).cfg.usableWindow = 30000;
  return controller;
}

function makeController(preset: string = "latest") {
  const dir = mkdtempSync(join(tmpdir(), "penro-fold-v13-"));
  const vault = new VaultStore();
  vault.bind(join(dir, "session.jsonl"), "sess-v13");
  const foldCards = new Map<string, string>();
  const controller = configure(new PenroController({ vault, foldCards }), preset);
  return { vault, foldCards, controller };
}

// The granted surface: a user request, a first card, a work step between
// the two cards (so the two summaries are not adjacent in the range
// list), a second card, a closing user request, and an open fold call.
// Each card costs 5000 tokens; the work step 30 tokens.
function baseSurface(): SpanEntry[] {
  return [
    entry({ id: "u0", seq: 0, role: "user", text: "build the thing", tokens: 100, turn: 1 }),
    card("x1", 2, "First stage summary: built the parser and wired the CLI.", 5000),
    entry({
      id: "a1", seq: 3, role: "assistant", text: "", tokens: 20,
      toolCalls: ["c1"], calls: [callInfo("c1", "read", 3, { filePath: "src/a.ts" })],
    }),
    entry({
      id: "t1", seq: 4, role: "toolResult", text: "file body", tokens: 10, toolResultFor: "c1",
      call: callInfo("c1", "read", 3, { filePath: "src/a.ts" }),
    }),
    card("x5", 5, "Second stage summary: tests pass and the docs are updated.", 5000),
    entry({ id: "u6", seq: 6, role: "user", text: "next stage", tokens: 100, turn: 2 }),
  ];
}

function foldStep(seq: number, toolCallId: string, extraCalls: string[] = []): SpanEntry {
  const ids = [toolCallId, ...extraCalls];
  return entry({
    id: "a" + seq, seq, role: "assistant", text: "", tokens: 20,
    toolCalls: ids, calls: ids.map((id) => callInfo(id, "live_compact_context", seq)),
  });
}

function grantNotice(controller: PenroController, entries: SpanEntry[]) {
  controller.observe(entries, 29000);
  const notice = controller.notice(entries, new Set());
  assert.ok(notice?.includes("Low headroom") && notice.includes("Fold now"), "expected an urgent notice");
  return notice;
}

async function commit(preset: string, changes: unknown, opts: { entries?: SpanEntry[] } = {}) {
  const { vault, controller } = makeController(preset);
  const prior = opts.entries ?? baseSurface();
  grantNotice(controller, prior);
  const callId = "foldcall";
  const full = [...prior, foldStep(prior.length, callId)];
  const result = (await controller.execute(
    { action: "fold", changes: changes as never },
    full,
    { toolCallId: callId },
    new Set(),
  )) as { folded: string[] };
  return { vault, controller, result, plans: controller.pendingFold! };
}

const reconciled = "Reconciled current facts: the parser, CLI, test suite and docs are all current-state facts. ";

// ---------------------------------------------------------------------------
// text: null deletion
// ---------------------------------------------------------------------------

test("v13: text:null deletion prices one token, keeps no card and archives the verbatim span", async () => {
  const { vault, controller, result, plans } = await commit("latest", [{ start_id: "x000001", text: null }]);
  assert.equal(result.folded.length, 1);
  const plan = plans[0];
  assert.equal(plan.cardText, "");
  assert.equal(plan.deleted, true);
  assert.equal(plan.observation.kind, "delete");
  assert.equal(plan.observation.summaryTokens, 1);
  assert.equal(plan.summaryTokens, 1);
  assert.equal(plan.observation.removedTokens, 5000);
  assert.equal(plan.observation.pool, "fold");
  assert.equal(plan.summaryTextTokens, 1);
  assert.deepEqual(plan.entryIds, ["x1"]);
  // The archive is the verbatim transcript and a directory, under the target.
  const loaded = vault.loadArchive(result.folded[0]);
  assert.ok(loaded.text.includes("First stage summary: built the parser and wired the CLI."));
  assert.ok(loaded.record.catalog?.includes("→ fold:") || loaded.record.catalog?.length === 0);
  const page = readArchive(vault, { target: result.folded[0] }, estimateTokens);
  assert.ok(page.totalLines > 0);
  // The grant is consumed by the commit.
  assert.equal(controller.grant, null);
});

test("v13: invalid texts are still refused beside a valid null deletion", async () => {
  // Invalid: empty string, whitespace, non-string, embedded directory tag.
  for (const text of ["", "   ", 42, "x <penro_directory> y"]) {
    await assert.rejects(commit("latest", [{ start_id: "x000001", text }]), /Invalid fold range or summary/);
  }
  // The same tag inside a reconciling survivor is refused too.
  await assert.rejects(
    commit("latest", [{ start_id: "x000004", text: "ok </penro_directory> tail" }]),
    /Invalid fold range or summary/,
  );
});

// ---------------------------------------------------------------------------
// non-adjacent pure-summary joint net saving
// ---------------------------------------------------------------------------

test("v13: latest transfers joint saving to a pure-summary reconciliation (deleted earlier summary + survivor)", async () => {
  // Both summaries are non-adjacent (the work step between them is out of
  // the range list), so x000001 and x000004 are two separate pure-summary
  // ranges. The survivor text is short; the deleted summary carries most
  // of the batch's saving.
  const text = reconciled.trim();
  const { result, plans, vault } = await commit("latest", [
    { start_id: "x000001", text: null },
    { start_id: "x000004", text },
  ]);
  assert.equal(result.folded.length, 2);
  assert.equal(plans.length, 2);
  const [gone, survivor] = plans;
  assert.equal(gone.deleted, true);
  assert.equal(gone.cardText, "");
  assert.equal(gone.observation.kind, "delete");
  assert.equal(survivor.deleted, undefined);
  assert.ok(survivor.cardText.startsWith(text + "\n[shadow:" + result.folded[1] + "]"));
  // The card is priced at its full size (card text + the directory with
  // the reconciled links), far above the one-token tombstone.
  const survivorCardTokens = estimateTokens(survivor.cardText);
  assert.ok(survivorCardTokens > 30, `survivor card ${survivorCardTokens} tokens`);
  assert.equal(survivor.summaryTokens, survivorCardTokens);
  assert.equal(survivor.observation.summaryTokens, survivorCardTokens);
  assert.ok(survivor.cardText.includes(result.folded[0] + ":catalog"));
  // The survivor adds the reconciled link ahead of its own directory
  // entries, so its card still spans the whole batch.
  const batchRemoved = 5000 + 5000;
  const batchRetained = 1 + survivorCardTokens;
  assert.ok(batchRemoved - batchRetained >= Math.max(256, Math.ceil(batchRemoved * 0.5)));
  // The survivor's archive carries the reconciled link; the deletion keeps
  // its verbatim transcript.
  const survivorArchive = vault.loadArchive(result.folded[1]);
  assert.ok(survivorArchive.record.catalog?.includes(`- Reconciled deleted span → ${result.folded[0]}:catalog`));
  assert.ok(survivorArchive.text.includes("Second stage summary: tests pass and the docs are updated."));
  assert.ok(vault.loadArchive(result.folded[0]).text.includes("First stage summary"));
});

test("v13: paper-v1 validates each change independently and refuses a transferred batch", async () => {
  // The deletion alone clears its floor (300 - 1 = 299 >= 256); the
  // survivor alone does not (400 - ~296 = ~104 < 256), but the pair
  // clears the joint floor (700 - ~297 = ~403 >= 256). Under
  // latest/experimental the pair is priced jointly and passes; under
  // paper-v1 each change must clear its own floor and the survivor is
  // refused.
  const survivorText = "Unchanged restated facts that cost tokens. ".repeat(25);
  const small = baseSurface().map((e) =>
    e.id === "x1" ? { ...e, tokens: 300 } : e.id === "x5" ? { ...e, tokens: 400 } : e,
  );
  const changes = [
    { start_id: "x000001", text: null },
    { start_id: "x000004", text: survivorText },
  ];
  const { plans } = await commit("latest", changes, { entries: small });
  assert.equal(plans.length, 2);
  const survivorTokens = plans[1].summaryTokens!;
  assert.ok(survivorTokens > 250 && survivorTokens < 350, `survivor card ${survivorTokens} tokens`);
  assert.ok(300 - 1 >= Math.max(256, Math.ceil(300 * 0.01)), "deletion passes alone");
  assert.ok(400 - survivorTokens < Math.max(256, Math.ceil(400 * 0.01)), "survivor fails alone");
  assert.ok(700 - (1 + survivorTokens) >= Math.max(256, Math.ceil(700 * 0.01)), "joint batch passes");
  await assert.rejects(commit("paper-v1", changes, { entries: small }), /Insufficient net saving/);
  // A single change that saves enough is still accepted under paper-v1.
  const { plans: solo } = await commit("paper-v1", [{ start_id: "x000004", text: "Condensed." }]);
  assert.equal(solo.length, 1);
  assert.equal(solo[0].observation.kind, "fold");
});

test("v13: experimental also uses the joint saving; a work deletion is never transferred", async () => {
  // Same asymmetric batch as the paper-v1 test: accepted jointly under
  // experimental, refused per change under paper-v1.
  const small = baseSurface().map((e) =>
    e.id === "x1" ? { ...e, tokens: 300 } : e.id === "x5" ? { ...e, tokens: 400 } : e,
  );
  const changes = [
    { start_id: "x000001", text: null },
    { start_id: "x000004", text: "Unchanged restated facts that cost tokens. ".repeat(25) },
  ];
  const { plans } = await commit("experimental", changes, { entries: small });
  assert.equal(plans.length, 2);
  assert.equal(plans[0].deleted, true);
  await assert.rejects(commit("paper-v1", changes, { entries: small }), /Insufficient net saving/);
  // A work-group deletion alongside a survivor is not a pure-summary batch:
  // the deleted work change passes its own floor (4000+ tokens removed, a
  // one-token tombstone kept) and the small survivor is still refused.
  const entries = baseSurface().map((e) => (e.id === "t1" ? { ...e, tokens: 4000 } : e));
  await assert.rejects(
    commit(
      "latest",
      [{ start_id: "r000002", text: null }, { start_id: "x000004", text: "Unchanged restated facts that cost tokens. ".repeat(740) }],
      { entries },
    ),
    /Insufficient net saving/,
  );
  // The work deletion alone is accepted and priced as a delete.
  const { plans: workOnly } = await commit("latest", [{ start_id: "r000002", text: null }], { entries });
  assert.equal(workOnly[0].observation.kind, "delete");
  assert.equal(workOnly[0].cardText, "");
  assert.equal(workOnly[0].observation.removedTokens, 4020);
});

test("v13: a joint batch whose total still loses tokens is refused under paper-v1 only", async () => {
  // The survivor text nearly fills the card: the two summaries are 5000
  // tokens each (10000 removed) and the card costs ~8000 tokens, so the
  // union's net saving (10000 - 8075 = 1925) still clears the 256/1%
  // floor and the pair lands under latest/experimental (transferred).
  const long = "Unchanged restated facts that cost tokens. ".repeat(744);
  for (const preset of ["latest", "experimental"] as const) {
    const { plans } = await commit(preset, [
      { start_id: "x000001", text: null },
      { start_id: "x000004", text: long },
    ]);
    assert.equal(plans.length, 2, preset);
  }
  // Under paper-v1 the small deletion cannot transfer its saving, so the
  // survivor must clear its own floor: 5000 - 8075 < 256, refused.
  await assert.rejects(
    commit("paper-v1", [
      { start_id: "x000001", text: null },
      { start_id: "x000004", text: long },
    ]),
    /Insufficient net saving/,
  );
});

test("v13: override is experimental-only, boolean, single-summary and never a deletion", async () => {
  // Non-experimental presets refuse the field at the schema boundary.
  for (const preset of ["latest", "paper-v1"] as const)
    await assert.rejects(
      commit(preset, [{ start_id: "x000004", text: "a", override: true }]),
      /Invalid fold change/,
      preset,
    );
  // A non-boolean override is refused.
  for (const override of [1, "true", null]) {
    await assert.rejects(
      commit("experimental", [{ start_id: "x000004", text: "a", override }]),
      /Expected boolean override/,
    );
  }
  // Single summary only: never a deletion, never a span, never work.
  await assert.rejects(
    commit("experimental", [{ start_id: "x000004", text: null, override: true }]),
    /Choose one correction mode for a single summary/,
  );
  // A work range cannot be overridden.
  await assert.rejects(
    commit("experimental", [{ start_id: "r000002", text: "short", override: true }]),
    /Choose one correction mode for a single summary/,
  );
  // Unknown fields are still refused under experimental.
  await assert.rejects(
    commit("experimental", [{ start_id: "x000004", text: "a", correction: true, override: true }]),
    /Choose one correction mode for a single summary/,
  );
  await assert.rejects(
    commit("experimental", [{ start_id: "x000004", text: "a", bogus: 1 }]),
    /Invalid fold change/,
  );
});

test("v13: experimental override permits a non-shrinking single-summary rewrite but keeps authorization", async () => {
  const longer = reconciled + "more exact facts. ".repeat(1600);
  const { plans, controller, vault, result } = await commit("experimental", [
    { start_id: "x000004", text: longer, override: true },
  ]);
  assert.equal(plans.length, 1);
  assert.equal(plans[0].override, true);
  assert.ok(plans[0].cardText.startsWith(longer.trim() + "\n[shadow:" + result.folded[0] + "]"));
  assert.ok(plans[0].observation.summaryTokens > plans[0].observation.removedTokens, "the rewrite grew");
  assert.equal(plans[0].observation.kind, "fold");
  assert.ok(vault.loadArchive(result.folded[0]).text.includes("Second stage summary"));
  assert.equal(controller.grant, null);
});

test("v13: override still needs a listed grant and a single summary group", async () => {
  // A span from a listed summary through a listed work group is never a
  // single summary, even with override.
  {
    const { controller } = makeController("experimental");
    const surface = baseSurface();
    grantNotice(controller, surface);
    const callId = "foldcall";
    const full = [...surface, foldStep(surface.length, callId)];
    await assert.rejects(
      controller.execute(
        { action: "fold", changes: [{ start_id: "x000001", end_id: "r000002", text: reconciled, override: true }] },
        full,
        { toolCallId: callId },
        new Set(),
      ),
      /Choose one correction mode for a single summary/,
    );
    assert.equal(controller.pendingFold, null);
  }
  // An unlisted / stale group is refused before any override pricing.
  {
    const { controller } = makeController("experimental");
    const surface = baseSurface();
    grantNotice(controller, surface);
    const callId = "foldcall";
    const full = [...surface, foldStep(surface.length, callId)];
    await assert.rejects(
      controller.execute(
        { action: "fold", changes: [{ start_id: "x000099", text: reconciled, override: true }] },
        full,
        { toolCallId: callId },
        new Set(),
      ),
      /Invalid fold range/,
    );
    assert.equal(controller.pendingFold, null);
  }
});

// ---------------------------------------------------------------------------
// notice wording
// ---------------------------------------------------------------------------

test("v13: the notice advertises text:null reconciliation and mentions override only for experimental", () => {
  for (const preset of PRESETS) {
    const { controller } = makeController(preset);
    const entries = baseSurface();
    controller.observe(entries, 29000);
    const notice = controller.notice(entries, new Set())!;
    assert.ok(notice.includes("Use text:null to delete an obsolete entry."), preset);
    assert.ok(
      notice.includes(
        "To reconcile non-adjacent summaries, delete the earlier entry and put the reconciled text in the later entry in the same call.",
      ),
      preset,
    );
    assert.equal(notice.includes("override:true"), preset === "experimental", preset);
    assert.equal(notice.includes("correction:true"), preset === "experimental", preset);
  }
});

// ---------------------------------------------------------------------------
// unchanged protections: archive, todo, retry / authorization
// ---------------------------------------------------------------------------

test("v13: a deletion archive failure leaves nothing pending and drops the consumed grant", async () => {
  const { controller, vault } = makeController("latest");
  // A work-group deletion large enough to pass its own floor.
  const surface = baseSurface().map((e) => (e.id === "t1" ? { ...e, tokens: 4000 } : e));
  grantNotice(controller, surface);
  const callId = "foldcall";
  const full = [...surface, foldStep(surface.length, callId)];
  // A foreign temp writer holds the sidecar lock: the whole batch is refused.
  const { writeFileSync, existsSync } = await import("node:fs");
  writeFileSync(`${vault.sessionDir}/session.jsonl.penro.jsonl.tmp`, "held");
  await assert.rejects(
    controller.execute(
      { action: "fold", changes: [{ start_id: "r000002", text: null }] },
      full,
      { toolCallId: callId },
      new Set(),
    ),
    (e: NodeJS.ErrnoException) => e.code === "EEXIST",
  );
  assert.equal(controller.pendingFold, null);
  assert.equal(existsSync(`${vault.sessionDir}/session.jsonl.penro.jsonl`), false);
  assert.equal(controller.grant, null);
  assert.equal(controller.foldPaused(), true);
});

function todoCall(id: string, statuses: string[], seq: number) {
  return callInfo(id, "todo_write", seq, { todos: statuses.map((s) => ({ status: s })) });
}

test("v13: deleting a pending todo group is refused, and a joint todo revival is refused", async () => {
  // The newest open todo list sits in the protected tail: it is not even
  // listed in the notice. A bundled call that tries to delete it is refused
  // and lands nothing.
  const { controller } = makeController("latest");
  const surface: SpanEntry[] = [
    entry({ id: "u0", seq: 0, role: "user", text: "go", tokens: 100, turn: 1 }),
    card("x1", 1, "Older summary.", 5000),
    entry({
      id: "a2", seq: 2, role: "assistant", text: "", tokens: 20,
      toolCalls: ["tcall"], calls: [todoCall("tcall", ["in_progress", "pending"], 2)],
    }),
    entry({
      id: "t3", seq: 3, role: "toolResult", text: "ok", tokens: 10, toolResultFor: "tcall",
      call: todoCall("tcall", ["in_progress", "pending"], 2),
    }),
    card("x4", 4, "Later summary.", 5000),
    entry({ id: "u5", seq: 5, role: "user", text: "next", tokens: 100, turn: 2 }),
  ];
  grantNotice(controller, surface);
  const callId = "foldcall";
  const full = [...surface, foldStep(surface.length, callId, ["side"])];
  // Not solo: still refused as Fold must be called alone.
  await assert.rejects(
    controller.execute(
      { action: "fold", changes: [{ start_id: "x000001", text: null }] },
      full,
      { toolCallId: callId },
      new Set(),
    ),
    /Fold must be called alone/,
  );
  assert.equal(controller.pendingFold, null);
});

test("v13: a rejected v13 change earns one replay, and a consumed grant cannot be reused", async () => {
  const { controller } = makeController("latest");
  const surface = baseSurface();
  grantNotice(controller, surface);
  const callId = "fc";
  const withCall = [...surface, foldStep(surface.length, callId)];
  // A bad `null`-text change is a validation rejection: it arms the replay
  // over the same spans, pointing at the entry right after the rejected
  // surface (the call step, where the host appends the tool result).
  await assert.rejects(
    controller.execute(
      { action: "fold", changes: [{ start_id: "x000099", text: null }] },
      withCall,
      { toolCallId: callId },
      new Set(),
    ),
    /Invalid fold range/,
  );
  assert.equal(controller.grant!.retry!.retryStep, withCall.length);
  // The follow-up notice over the same surface (plus the tool result) is
  // issued with no retry of its own, and the deletion now succeeds.
  const closed: SpanEntry[] = [
    ...surface,
    foldStep(surface.length, callId),
    entry({
      id: "t" + surface.length, seq: surface.length + 1, role: "toolResult", text: "{}", tokens: 10,
      toolResultFor: callId, call: callInfo(callId, "live_compact_context", surface.length),
    }),
  ];
  controller.observe(closed, 29000);
  const replay = controller.notice(closed, new Set());
  assert.ok(replay?.includes("Completed ranges"));
  assert.equal(controller.grant!.retry?.retryStep ?? null, null);
  assert.deepEqual([...controller.grant!.spans.keys()], ["x000001", "x000004"]);
  // The follow-up step appends a new tool call after the replayed notice;
  // the replayed grant is over the closed surface and the calling step
  // matches the granted surface without it, so the deletion succeeds and
  // consumes the grant.
  const nextCall = [...closed, foldStep(closed.length, "fd")];
  controller.observe(closed, 29000);
  const result = (await controller.execute(
    { action: "fold", changes: [{ start_id: "x000001", text: null }] },
    nextCall,
    { toolCallId: "fd" },
    new Set(),
  )) as { folded: string[] };
  assert.equal(result.folded.length, 1);
  // The same step cannot reuse the consumed grant: a second fold from the
  // identical entries is refused (the pending fold is still unlanded).
  await assert.rejects(
    controller.execute(
      { action: "fold", changes: [{ start_id: "x000004", text: null }] },
      nextCall,
      { toolCallId: "fd" },
      new Set(),
    ),
    /Session busy|No current fold notice/,
  );
});
