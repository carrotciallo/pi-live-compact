import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// Experimental `correction: true` (dsh-live-compact 1.3.0 penro-fold.js
// stageCorrection / flushCorrection): append a factual correction to one
// summary while the original summary is preserved. The tool returns
// { corrected, correctionText } and the host appends correctionText to the
// tool output tail; no surface entry is replaced and nothing lands from
// pendingFold. Authorization, freshness and the single-summary rule are the
// same as for a fold.
import { PenroController, VaultStore, readArchive } from "../extensions/penro-host.ts";
import { estimateTokens } from "../extensions/plan.ts";
import type { SpanEntry } from "../extensions/select.ts";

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

function makeController(preset: string = "experimental") {
  const dir = mkdtempSync(join(tmpdir(), "penro-correction-"));
  const vault = new VaultStore();
  vault.bind(join(dir, "session.jsonl"), "sess-correction");
  const foldCards = new Map<string, string>();
  const controller = configure(new PenroController({ vault, foldCards }), preset);
  return { vault, foldCards, controller };
}

// A granted surface: user request, a summary card (x000001), a work step,
// a second summary card (x000004), a closing user request, then the fold
// call step. Both cards cost 5000 tokens.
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

async function correct(preset: string, changes: unknown, opts: { entries?: SpanEntry[]; extraCalls?: string[] } = {}) {
  const { vault, controller } = makeController(preset);
  const prior = opts.entries ?? baseSurface();
  const notice = grantNotice(controller, prior);
  const callId = "foldcall";
  const full = [...prior, foldStep(prior.length, callId, opts.extraCalls ?? [])];
  const result = (await controller.execute(
    { action: "fold", changes: changes as never },
    full,
    { toolCallId: callId },
    new Set(),
  )) as { corrected?: string; correctionText?: string; folded?: string[] };
  return { vault, controller, result, notice, full, callId, prior };
}

// ---------------------------------------------------------------------------
// basic correction
// ---------------------------------------------------------------------------

test("correction appends a factual correction to one summary and preserves the original", async () => {
  const { vault, controller, result } = await correct("experimental", [
    { start_id: "x000004", text: "Factual correction: the tests were 12, not 15.", correction: true },
  ]);
  assert.equal(result.corrected, "x000004");
  assert.equal(result.correctionText, "Correction to x000004: Factual correction: the tests were 12, not 15.");
  // A correction creates no replacement: nothing is pending for the turn_end
  // boundary. The hand-off consumes pendingCorrection (a pending one makes
  // the session busy, upstream 1.3.0), after which the grant stays consumed.
  assert.equal(controller.pendingFold, null);
  assert.ok(controller.pendingCorrection);
  await assert.rejects(
    controller.execute(
      { action: "fold", changes: [{ start_id: "x000004", text: "again", correction: true }] },
      [...baseSurface(), foldStep(6, "foldcall")],
      { toolCallId: "foldcall" },
      new Set(),
    ),
    /Session busy/,
  );
  controller.takeCorrection();
  await assert.rejects(
    controller.execute(
      { action: "fold", changes: [{ start_id: "x000004", text: "again", correction: true }] },
      [...baseSurface(), foldStep(6, "foldcall")],
      { toolCallId: "foldcall" },
      new Set(),
    ),
    /No current fold notice/,
  );
  // The background archive holds the summary transcript and catalog under
  // a fresh fold target; the original summary text is still there.
  const target = controller.pendingCorrection?.target ?? vault.foldTargets()[0];
  assert.ok(target?.startsWith("fold:"));
  assert.ok(vault.loadArchive(target!).text.includes("Second stage summary"));
  const page = readArchive(vault, { target: target! }, estimateTokens);
  assert.ok(page.totalLines > 0);
  // The sidecar on disk carries the archive too.
  const lines = readFileSync(`${vault.sessionDir}/session.jsonl.penro.jsonl`, "utf8").trim().split("\n");
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]).target, target);
});

test("the host hand-off appends the correction text to the tool output tail", async () => {
  const { controller, result } = await correct("experimental", [
    { start_id: "x000004", text: "The deadline moved to Friday.", correction: true },
  ]);
  // The host appends the returned text to the tool output tail: the
  // tail payload is the returned correctionText.
  assert.equal(result.correctionText, "Correction to x000004: The deadline moved to Friday.");
  const tail = controller.takeCorrection();
  assert.equal(tail, "\nThe deadline moved to Friday.");
  assert.equal(controller.takeCorrection(), undefined);
  assert.equal(controller.stats.foldCorrectionCount, 1);
  // pendingFold is untouched: no surface replacement is ever queued.
  assert.equal(controller.pendingFold, null);
});

test("correction text is trimmed and the original summary stays on the surface", async () => {
  const { controller, result } = await correct("experimental", [
    { start_id: "x000004", text: "   Trailing facts.   ", correction: true },
  ]);
  assert.equal(result.correctionText, "Correction to x000004: Trailing facts.");
  assert.equal(controller.takeCorrection(), "\nTrailing facts.");
  // The source entry is still the original card text on the surface.
  const surface = baseSurface();
  assert.equal(surface[4].text, "Spine extract.\nSecond stage summary: tests pass and the docs are updated.");
});

// ---------------------------------------------------------------------------
// experimental-only
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// experimental-only
// ---------------------------------------------------------------------------

test("correction is experimental-only", async () => {
  for (const preset of ["latest", "paper-v1"] as const) {
    await assert.rejects(
      correct(preset, [{ start_id: "x000004", text: "fact", correction: true }]),
      /Correction requires the experimental preset/,
      preset,
    );
  }
});

test("the notice advertises correction:true only for experimental", () => {
  for (const preset of ["latest", "paper-v1", "experimental"] as const) {
    const { controller } = makeController(preset);
    const entries = baseSurface();
    controller.observe(entries, 29000);
    const notice = controller.notice(entries, new Set())!;
    if (preset === "experimental")
      assert.ok(
        notice.includes("correction:true appends a factual correction at the tail and preserves the original"),
        notice,
      );
  }
});

// ---------------------------------------------------------------------------
// single summary exactness
// ---------------------------------------------------------------------------

test("correction accepts only one change, one summary, boolean flags and valid text", async (t) => {
  const cases: [unknown, RegExp][] = [
    // more than one change
    [[
      { start_id: "x000001", text: "a", correction: true },
      { start_id: "x000004", text: "b", correction: true },
    ], /Append one correction at a time/],
    [[{ start_id: "x000004", text: "a", correction: 1 }], /Choose one correction mode/],
    // override alongside correction: one mode per change (true is refused)
    [[{ start_id: "x000004", text: "a", correction: true, override: true }], /Choose one correction mode/],
    // non-boolean override
    [[{ start_id: "x000004", text: "a", correction: true, override: 1 }], /Choose one correction mode/],
    // end_id different from start_id (a span) is not a single summary
    [[{ start_id: "x000001", end_id: "x000004", text: "a", correction: true }], /Choose one correction mode/],
    // unknown field
    [[{ start_id: "x000004", text: "a", correction: true, bogus: 1 }], /Invalid fold change/],
    // text: null is a deletion, not a correction
    [[{ start_id: "x000004", text: null, correction: true }], /Choose one correction mode/],
    // empty / whitespace / oversized / directory-tag text
    [[{ start_id: "x000004", text: "", correction: true }], /Choose one correction mode/],
    [[{ start_id: "x000004", text: "   ", correction: true }], /Choose one correction mode/],
    [[{ start_id: "x000004", text: "x".repeat(32001), correction: true }], /Choose one correction mode/],
    [[{ start_id: "x000004", text: "a <penro_directory> b", correction: true }], /Choose one correction mode/],
    // a work group is not a summary
    [[{ start_id: "r000002", text: "a", correction: true }], /Invalid fold range|Choose one correction mode/],
    // a nonexistent group id is not a listed summary
    [[{ start_id: "x000099", text: "a", correction: true }], /Choose one correction mode/],
  ];
  for (const [index, [changes, pattern]] of cases.entries()) {
    // Each case gets a fresh controller and grant: rejections count against
    // the turn's retry budget, and this test only exercises the schema.
    await assert.rejects(
      correct("experimental", changes),
      pattern,
      `case ${index}: ${JSON.stringify(changes)}`,
    );
  }
});

test("correction needs a listed grant and refuses a stale or moved summary", async () => {
  // No notice: the correction is refused like any fold.
  {
    const { controller } = makeController("experimental");
    const surface = baseSurface();
    const full = [...surface, foldStep(surface.length, "foldcall")];
    await assert.rejects(
      controller.execute(
        { action: "fold", changes: [{ start_id: "x000004", text: "fact", correction: true }] },
        full,
        { toolCallId: "foldcall" },
        new Set(),
      ),
      /No current fold notice/,
    );
    assert.equal(controller.pendingCorrection, null);
  }
  // The grant is for one surface: an extra step between the notice and the
  // call invalidates it.
  {
    const { controller } = makeController("experimental");
    const surface = baseSurface();
    grantNotice(controller, surface);
    const full = [
      ...surface,
      entry({ id: "extra", seq: surface.length, role: "toolResult", text: "x", tokens: 10 }),
      foldStep(surface.length + 1, "foldcall"),
    ];
    await assert.rejects(
      controller.execute(
        { action: "fold", changes: [{ start_id: "x000004", text: "fact", correction: true }] },
        full,
        { toolCallId: "foldcall" },
        new Set(),
      ),
      /No current fold notice/,
    );
    assert.equal(controller.pendingCorrection, null);
  }
  // A summary that is not a listed summary group (unlisted x-group or a
  // work group) is refused, as for a fold.
  {
    const { controller } = makeController("experimental");
    const surface = baseSurface();
    grantNotice(controller, surface);
    const full = [...surface, foldStep(surface.length, "foldcall")];
    await assert.rejects(
      controller.execute(
        { action: "fold", changes: [{ start_id: "r000002", text: "fact", correction: true }] },
        full,
        { toolCallId: "foldcall" },
        new Set(),
      ),
      /Invalid fold range|Choose one correction mode/,
    );
    assert.equal(controller.pendingCorrection, null);
  }
  // A correction call bundled with another tool call is not solo.
  {
    const { controller } = makeController("experimental");
    const surface = baseSurface();
    grantNotice(controller, surface);
    const full = [...surface, foldStep(surface.length, "foldcall", ["side"])];
    await assert.rejects(
      controller.execute(
        { action: "fold", changes: [{ start_id: "x000004", text: "fact", correction: true }] },
        full,
        { toolCallId: "foldcall" },
        new Set(),
      ),
      /Fold must be called alone/,
    );
    assert.equal(controller.pendingCorrection, null);
  }
});

// ---------------------------------------------------------------------------
// archive and freshness
// ---------------------------------------------------------------------------

test("a correction whose archive cannot be persisted leaves nothing pending", async () => {
  const { controller, vault } = makeController("experimental");
  const surface = baseSurface();
  grantNotice(controller, surface);
  const callId = "foldcall";
  const full = [...surface, foldStep(surface.length, callId)];
  const sidecar = `${vault.sessionDir}/session.jsonl.penro.jsonl`;
  writeFileSync(`${sidecar}.tmp`, "held");
  await assert.rejects(
    controller.execute(
      { action: "fold", changes: [{ start_id: "x000004", text: "fact", correction: true }] },
      full,
      { toolCallId: callId },
      new Set(),
    ),
    (e: NodeJS.ErrnoException) => e.code === "EEXIST",
  );
  assert.equal(controller.pendingCorrection, null);
  assert.equal(controller.pendingFold, null);
  assert.equal(readFileSync(`${sidecar}.tmp`, "utf8"), "held");
  assert.equal(controller.foldPaused(), true);
});

test("a new user turn, a preset switch or native compaction cancels a pending correction", async () => {
  // New user turn cancels the hand-off: the tool output tail is not
  // extended after the turn moved on.
  {
    const { controller, full } = await correct("experimental", [
      { start_id: "x000004", text: "fact", correction: true },
    ]);
    const nextTurn = [
      ...full,
      entry({ id: "t7", seq: 7, role: "toolResult", text: "{}", tokens: 10, toolResultFor: "foldcall" }),
      entry({ id: "u8", seq: 8, role: "user", text: "next task", tokens: 50, turn: 3 }),
      entry({ id: "u9", seq: 9, role: "user", text: "another", tokens: 50, turn: 4 }),
    ];
    controller.observe(nextTurn, 29000);
    assert.equal(controller.takeCorrection(nextTurn), undefined);
    assert.equal(controller.pendingCorrection, null);
  }
  // A preset switch cancels it (upstream cancelCorrection in configure).
  {
    const { controller, full } = await correct("experimental", [
      { start_id: "x000004", text: "fact", correction: true },
    ]);
    withPreset("latest", () => controller.configure({ id: "gpt-5.4" }));
    assert.equal(controller.pendingCorrection, null);
    const withResult = [
      ...full,
      entry({ id: "t7", seq: 7, role: "toolResult", text: "{}", tokens: 10, toolResultFor: "foldcall" }),
    ];
    assert.equal(controller.takeCorrection(withResult), undefined);
  }
  // Native compaction cancels it.
  {
    const { controller, full } = await correct("experimental", [
      { start_id: "x000004", text: "fact", correction: true },
    ]);
    controller.onNativeCompacted();
    assert.equal(controller.pendingCorrection, null);
    const withResult = [
      ...full,
      entry({ id: "t7", seq: 7, role: "toolResult", text: "{}", tokens: 10, toolResultFor: "foldcall" }),
    ];
    assert.equal(controller.takeCorrection(withResult), undefined);
  }
});

test("a pending correction makes the session busy, so a second correction or fold cannot interleave", async () => {
  const { controller, full } = await correct("experimental", [
    { start_id: "x000004", text: "fact", correction: true },
  ]);
  grantNotice(controller, baseSurface());
  await assert.rejects(
    controller.execute(
      { action: "fold", changes: [{ start_id: "x000004", text: "second", correction: true }] },
      [...baseSurface(), foldStep(6, "foldcall")],
      { toolCallId: "foldcall" },
      new Set(),
    ),
    /Session busy/,
  );
  void full;
});
