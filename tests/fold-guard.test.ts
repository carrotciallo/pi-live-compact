import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// Penro fold guard (dsh-live-compact 1.2.2-4): bounded retry after a
// find or validation rejection (never a wider scope), the same-turn
// rejection circuit breaker, and joint todo protection across several
// changes of one fold. Assertions port upstream's fold-circuit-breaker
// and penro-hybrid (#114) expectations to Pi's projection shapes.
import { PenroController, VaultStore } from "../extensions/penro-host.ts";
import type { SpanEntry } from "../extensions/select.ts";

const pausedError =
  "Stage fold paused after repeated rejections; do not retry fold—continue the task normally (automatic compaction remains active)";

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

function call(id: string, name: string, command: string, seq: number) {
  return { id, name, command, seq };
}

// The granted surface: a user request, two completed work groups with
// large tool results, then the follow-up user turn.
function surface(): SpanEntry[] {
  return [
    entry({ id: "u1", seq: 0, role: "user", text: "build the thing", tokens: 100, turn: 1 }),
    entry({ id: "a1", seq: 1, tokens: 50, toolCalls: ["c1"], calls: [call("c1", "read", "src/a.ts", 1)] }),
    entry({ id: "t1", seq: 2, role: "toolResult", text: "file body", tokens: 8000, toolResultFor: "c1", call: call("c1", "read", "src/a.ts", 1) }),
    entry({ id: "a2", seq: 3, tokens: 50, toolCalls: ["c2"], calls: [call("c2", "bash", "npm test", 3)] }),
    entry({ id: "t2", seq: 4, role: "toolResult", text: "test output", tokens: 8000, toolResultFor: "c2", call: call("c2", "bash", "npm test", 3) }),
    entry({ id: "u2", seq: 5, role: "user", text: "continue", tokens: 100, turn: 2 }),
  ];
}

// One assistant step that calls live_compact_context, optionally bundled
// with another call, and (unless `open`) its tool result.
function step(seq: number, toolCallId: string, opts: { open?: boolean; extra?: { id: string; name: string } } = {}): SpanEntry[] {
  const calls = [call(toolCallId, "live_compact_context", "", seq)];
  if (opts.extra) calls.push(call(opts.extra.id, opts.extra.name, "", seq));
  const out = [
    entry({ id: "a" + seq, seq, tokens: 50, toolCalls: calls.map((c) => c.id), calls }),
  ];
  if (!opts.open)
    out.push(
      entry({
        id: "t" + seq,
        seq: seq + 1,
        role: "toolResult",
        text: "{}",
        tokens: 10,
        toolResultFor: toolCallId,
        call: call(toolCallId, "live_compact_context", "", seq),
      }),
    );
  return out;
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "penro-fold-guard-"));
  const vault = new VaultStore();
  vault.bind(join(dir, "session.jsonl"), "sess-guard");
  const controller = new PenroController({ vault, foldCards: new Map() });
  controller.configure({ id: "gpt-5.4", contextWindow: 100000, cost: { input: 2.5, cacheRead: 0.25, output: 15, cacheWrite: 2.5 } });
  (controller.policy as unknown as { cfg: { usableWindow: number } }).cfg.usableWindow = 30000;
  const first = surface();
  controller.observe(first, 29000);
  const notice = controller.notice(first, new Set());
  assert.ok(notice?.includes("Low headroom") && notice.includes("Fold now"));
  return { controller, vault, first, notice };
}

// An assistant step preceded by a settled request: observe() counts the
// assistant entry as one new step.
function request(controller: PenroController, entries: SpanEntry[], tokens = 29000) {
  controller.observe(entries, tokens);
}

test("1.2.2 find arms one immediate follow-up notice over the same spans, then never renews", async () => {
  const { controller, first } = setup();
  const granted = [...controller.grant!.spans.entries()];
  const findCall = [...first, ...step(6, "fc", { open: true })];
  // The notice is requested on the granted surface; the model then calls
  // find from a step appended to it.
  controller.notice(first, new Set());
  const found = (await controller.execute({ action: "find", queries: ["file body"] }, findCall, { toolCallId: "fc" }, new Set())) as {
    matches: { id: string }[];
  };
  assert.deepEqual(found.matches.map((m) => m.id), ["r000001"]);
  assert.equal(controller.grant!.retry!.retryStep, first.length);

  // The tool result closes the find step: the next request still gets a
  // notice over exactly the same displayed spans, with no further replay.
  const closed = [...first, ...step(6, "fc")];
  const retryNotice = controller.notice(closed, new Set());
  assert.ok(retryNotice?.includes("r000001..r000003"));
  assert.deepEqual([...controller.grant!.spans.entries()], granted);
  assert.deepEqual([...controller.grant!.allowed], [...controller.grant!.spans.keys()]);
  assert.equal(controller.grant!.retry?.retryStep ?? null, null, "the used follow-up earns no replay of its own");
  const followUpGrant = controller.grant;

  // A find from the follow-up step (the model wakes up on the inlined
  // notice and searches again) arms nothing: the follow-up grant has no
  // retry, so its next request gets no second replay. The previous
  // grant is retired and replaced by the fresh normal notice over the
  // new surface (work is still over budget), never by a widened one.
  const laterCall = [...closed, ...step(8, "fd", { open: true })];
  request(controller, laterCall);
  await controller.execute({ action: "find", queries: ["test output"] }, laterCall, { toolCallId: "fd" }, new Set());
  assert.equal(controller.grant!.retry?.retryStep ?? null, null);
  const later = [...closed, ...step(8, "fd")];
  const fresh = controller.notice(later, new Set());
  assert.ok(fresh?.includes("<live_compact_notice>"));
  assert.deepEqual([...controller.grant!.spans.keys()], ["r000001", "r000003"]);
  assert.equal(controller.grant!.retry?.retryStep ?? null, null, "a fresh grant after a used follow-up starts unarmed");
});

test("1.2.2 a validation rejection earns one follow-up, and a second rejection pauses the turn", async () => {
  const { controller, first } = setup();
  const granted = [...controller.grant!.spans.keys()];
  assert.deepEqual(granted, ["r000001", "r000003"]);
  const original = controller.grant;
  const grantedSpans = [...original!.spans.entries()];

  // First rejection in the granted step.
  const firstCall = [...first, ...step(6, "fc", { open: true })];
  request(controller, firstCall);
  await assert.rejects(
    controller.execute({ action: "fold", changes: [{ start_id: "r000001", text: " " }] }, firstCall, { toolCallId: "fc" }, new Set()),
    /Invalid fold range or summary/,
  );
  assert.equal(controller.turnFoldRejections, 1);
  assert.equal(controller.foldPausedForTurn, false);
  assert.equal(controller.grant, original, "a validation rejection keeps the grant");
  assert.equal(original!.retry!.retryStep, firstCall.length);

  // One immediate follow-up over the same spans: a new grant object,
  // never armed with a replay of its own, never a wider scope.
  const closed = [...first, ...step(6, "fc")];
  const afterReject = controller.notice(closed, new Set());
  assert.ok(afterReject?.includes("r000001..r000003"));
  assert.notEqual(controller.grant, original);
  assert.deepEqual([...controller.grant!.spans.entries()], grantedSpans);
  assert.deepEqual([...controller.grant!.allowed], granted);
  assert.equal(controller.grant!.retry?.retryStep ?? null, null, "the used follow-up earns no replay of its own");

  // The follow-up itself is rejected: the second rejection in the turn
  // pauses folding and drops the grant.
  const secondCall = [...closed, ...step(8, "fd", { open: true })];
  request(controller, secondCall);
  await assert.rejects(
    controller.execute({ action: "fold", changes: [{ start_id: "r000001", text: " " }] }, secondCall, { toolCallId: "fd" }, new Set()),
    /Invalid fold range or summary/,
  );
  assert.equal(controller.turnFoldRejections, 2);
  assert.equal(controller.foldPausedForTurn, true);
  assert.equal(controller.grant, null);
  assert.equal(controller.foldCooldownUntilStep, 0);
  assert.equal(controller.notice(closed, new Set()), undefined);

  // Under the pause, a fold reports the paused reason without counting
  // again; find still answers but arms nothing.
  const secondClosed = [...closed, ...step(8, "fd")];
  const thirdCall = [...secondClosed, ...step(10, "fe", { open: true })];
  request(controller, thirdCall);
  await assert.rejects(
    controller.execute({ action: "fold", changes: [{ start_id: "r000001", text: "x" }] }, thirdCall, { toolCallId: "fe" }, new Set()),
    new Error(pausedError),
  );
  assert.equal(controller.turnFoldRejections, 3);
  assert.equal(controller.grant, null);
  assert.equal(controller.notice(secondClosed, new Set()), undefined);
  await controller.execute({ action: "find", queries: ["file body"] }, thirdCall, { toolCallId: "fe" }, new Set());
  assert.equal(controller.grant, null);

  // A new user turn resets the turn counters but keeps the strike count.
  const newTurn: SpanEntry[] = [
    ...secondClosed,
    entry({ id: "u3", seq: secondClosed.length, role: "user", text: "different task", tokens: 100, turn: 3 }),
  ];
  request(controller, newTurn);
  assert.equal(controller.turnFoldRejections, 0);
  assert.equal(controller.consecutiveFoldRejections, 3);
  assert.equal(controller.foldPausedForTurn, false);
});

test("1.2.4 a bundled fold earns no retry and the cross-turn cooldown grows then caps", async () => {
  const { controller, first } = setup();
  const granted = [...controller.grant!.spans.keys()];
  const bundledCall = [...first, ...step(6, "fc", { open: true, extra: { id: "sib", name: "todo_write" } })];
  request(controller, bundledCall);
  await assert.rejects(
    controller.execute({ action: "fold", changes: [{ start_id: granted[0], text: "nope" }] }, bundledCall, { toolCallId: "fc" }, new Set()),
    new Error("Fold must be called alone"),
  );
  assert.equal(controller.turnFoldRejections, 1);
  assert.equal(controller.grant, null, "a bundled call neither keeps nor renews a grant");

  // One rejection on a later turn, then the doubling cooldown: 8 * (n-1)
  // capped at 32.
  controller.observe(first, 29000);
  controller.turnFoldRejections = 0;
  controller.foldPausedForTurn = false;
  controller.consecutiveFoldRejections = 0;
  const delays: number[] = [];
  for (let strike = 0; strike < 4; strike++) {
    // Fresh surface each turn: a new user request after the last group.
    const base: SpanEntry[] = [
      ...surface(),
      entry({ id: "u" + (10 + strike), seq: 100 + strike * 10, role: "user", text: "next " + strike, tokens: 100, turn: 10 + strike }),
    ];
    controller.observe(base, 29000);
    const notice = controller.notice(base, new Set());
    assert.ok(notice);
    const id = [...controller.grant!.spans.keys()][0];
    const bad = [...base, ...step(200 + strike * 10, "fx" + strike, { open: true })];
    controller.observe(bad.slice(0, -1), 29000);
    await assert.rejects(
      controller.execute({ action: "fold", changes: [] }, bad, { toolCallId: "fx" + strike }, new Set()),
      /Expected 1–8 changes/,
    );
    delays.push(controller.foldCooldownUntilStep - controller.steps);
    // Cool down to the next turn boundary.
    controller.steps = controller.foldCooldownUntilStep;
    controller.observe([...base, entry({ id: "ux" + strike, seq: 300 + strike, role: "user", text: "t", tokens: 10, turn: 40 + strike })], 29000);
  }
  // Within a turn the last rejection armed a replay; the next turn's
  // first rejection is the third consecutive strike and cools down 16
  // steps, then 24 and 32 (capped) as strikes stack.
  assert.deepEqual(delays, [-3, 0, 16, 24]);
});

test("1.2.2 the follow-up notice cannot authorize a second replay chain", async () => {
  const { controller, first } = setup();
  const granted = [...controller.grant!.spans.keys()];
  // A rejected fold arms one replay; the follow-up is a new grant with
  // no retry, and its own rejection pauses the turn instead of replaying.
  const firstCall = [...first, ...step(6, "fc", { open: true })];
  request(controller, firstCall);
  await assert.rejects(
    controller.execute({ action: "fold", changes: [] }, firstCall, { toolCallId: "fc" }, new Set()),
    /Expected 1–8 changes/,
  );
  assert.equal(controller.grant!.retry!.retryStep, firstCall.length);
  const closed = [...first, ...step(6, "fc")];
  assert.ok(controller.notice(closed, new Set())?.includes("r000001..r000003"));
  assert.deepEqual([...controller.grant!.spans.keys()], granted);
  assert.equal(controller.grant!.retry?.retryStep ?? null, null);
  const secondCall = [...closed, ...step(8, "fd", { open: true })];
  request(controller, secondCall);
  await assert.rejects(
    controller.execute({ action: "fold", changes: [] }, secondCall, { toolCallId: "fd" }, new Set()),
    /Expected 1–8 changes/,
  );
  assert.equal(controller.turnFoldRejections, 2);
  assert.equal(controller.foldPausedForTurn, true);
  assert.equal(controller.grant, null);
  assert.equal(controller.notice([...closed, ...step(8, "fd")], new Set()), undefined);
});
