import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// Penro wiring at the handler level (1.2.0): the hybrid local-cut
// gate, the tool_result ingress offload, and the context notice ->
// live_compact_context fold -> turn_end landing chain. Like
// handler.test.ts, these skip when typebox is not resolvable (outside
// Pi); on cachyos they must run and pass.
let liveCompact: any = null;
try {
  liveCompact = (await import("../extensions/live-compact.ts")).default;
} catch {
  liveCompact = null;
}

function makeExtension(opts: { appendEntry?: boolean; notify?: (...args: any[]) => void } = {}) {
  const handlers = new Map<string, Function>();
  const tools = new Map<string, any>();
  const appended: { customType: string; data: any }[] = [];
  const pi: any = {
    on: (name: string, fn: Function) => handlers.set(name, fn),
    registerTool: (tool: any) => tools.set(tool.name, tool),
    registerCommand: (name: string, command: any) => handlers.set(name, command.handler),
  };
  if (opts.appendEntry !== false) {
    pi.appendEntry = (customType: string, data: any) => appended.push({ customType, data });
  }
  liveCompact(pi);
  const dir = mkdtempSync(join(tmpdir(), "spine-penro-"));
  const sessionFile = join(dir, "session.jsonl");
  let projection: any[] = [];
  const ctx: any = {
    getContextUsage: () => ({ tokens: 33000, contextWindow: 40000 }),
    model: {
      id: "gpt-5.4",
      provider: "test",
      baseUrl: "http://127.0.0.1:9",
      contextWindow: 40000,
      cost: { input: 2.5, cacheRead: 0.25, output: 15, cacheWrite: 2.5 },
    },
    modelRegistry: { getAll: () => [] },
    sessionManager: {
      getSessionFile: () => sessionFile,
      getSessionId: () => "sess-handler",
      getBranch: () => [],
      buildSessionProjection: () => ({ entries: projection }),
    },
    ui: { notify: opts.notify ?? (() => {}) },
    cwd: dir,
  };
  return {
    handlers,
    tools,
    appended,
    ctx,
    setProjection: (entries: any[]) => { projection = entries; },
    setBranch: (entries: any[]) => {
      ctx.sessionManager.getBranch = () => entries;
    },
    turnEnd: handlers.get("turn_end") as Function,
    context: handlers.get("context") as Function,
    toolResult: handlers.get("tool_result") as Function,
    sessionStart: handlers.get("session_start") as Function,
  };
}

const msg = (id: string, message: any) => ({ sourceEntry: { id }, messages: [message] });
const textMsg = (role: string, text: string) => ({ role, content: [{ type: "text", text }] });
const callMsg = (id: string, name: string, args: any) => ({
  role: "assistant",
  content: [{ type: "toolCall", id, name, arguments: args }],
});
const resultMsg = (callId: string, text: string) => ({
  role: "toolResult",
  toolCallId: callId,
  content: [{ type: "text", text }],
});

function stageProjection(withFoldCall: boolean) {
  const body = Array.from({ length: 900 }, (_, i) => `stage output line ${i} with detail`).join("\n");
  const entries: any[] = [
    msg("u1", textMsg("user", "build the thing")),
    msg("a1", callMsg("c1", "read", { path: "src/a.ts" })),
    msg("t1", resultMsg("c1", body)),
    msg("a2", callMsg("c2", "bash", { command: "npm test" })),
    msg("t2", resultMsg("c2", body)),
    msg("u2", textMsg("user", "next stage please")),
  ];
  if (withFoldCall) entries.push(msg("a3", callMsg("foldcall", "live_compact_context", { action: "fold" })));
  return entries;
}

test("SPINE_LOCAL_CUT=0 stands the cut passes down but keeps the turn alive (1.2.0)", async (t) => {
  if (!liveCompact) return t.skip("typebox not resolvable outside Pi");
  process.env.SPINE_LOCAL_CUT = "0";
  try {
    const ext = makeExtension();
    await ext.sessionStart({}, ext.ctx);
    const event = { context: { contextEntries: stageProjection(false) }, toolResults: [] };
    assert.equal(await ext.turnEnd(event, ext.ctx), undefined);
  } finally {
    delete process.env.SPINE_LOCAL_CUT;
  }
});

test("tool_result ingress offloads a large bash result into the vault preview (1.2.0)", async (t) => {
  if (!liveCompact) return t.skip("typebox not resolvable outside Pi");
  const ext = makeExtension();
  await ext.sessionStart({}, ext.ctx);
  const big = Array.from({ length: 4000 }, (_, i) => `output line ${i} with some text`).join("\n");
  const result = await ext.toolResult(
    { toolName: "bash", toolCallId: "call-big", input: { command: "npm test" }, content: [{ type: "text", text: big }], isError: false },
    ext.ctx,
  );
  assert.ok(result?.content?.[0]?.text.includes("[shadow:ingress:call-big]"));
  const small = await ext.toolResult(
    { toolName: "bash", toolCallId: "call-small", input: { command: "true" }, content: [{ type: "text", text: "ok" }], isError: false },
    ext.ctx,
  );
  assert.equal(small, undefined);
});

test("controls replay per branch, block new folds and ingress, and leave archive reads live", async t => {
  if (!liveCompact) return t.skip("typebox not resolvable outside Pi");
  const messages: string[] = [];
  const ext = makeExtension({ notify: s => messages.push(s) });
  const command = (args: string) => ext.handlers.get("live-compact")!(args, ext.ctx);
  await ext.sessionStart({}, ext.ctx);
  await command("preset experimental");
  const event = { toolName: "bash", toolCallId: "big", input: { command: "npm test" }, content: [{ type: "text", text: "a long line of output\n".repeat(4000) }] };
  assert.ok(await ext.toolResult(event, ext.ctx));
  await command("freeze");
  ext.setBranch(ext.appended.map(entry => ({ ...entry, type: "custom" })));
  await ext.sessionStart({}, ext.ctx);
  await command("status");
  assert.match(messages.at(-1)!, /"frozen":true.*experimental/);
  assert.equal(await ext.toolResult({ ...event, toolCallId: "other" }, ext.ctx), undefined);
  const run = (args: any) => ext.tools.get("live_compact_context").execute("id", args, undefined, undefined, ext.ctx);
  await assert.rejects(run({ action: "fold" }), /paused/);
  assert.ok(JSON.parse((await run({ action: "read", target: "ingress:big" })).content[0].text).lines.length);
  ext.setBranch([]);
  await ext.handlers.get("session_tree")!({}, ext.ctx);
  await command("status");
  assert.match(messages.at(-1)!, /"frozen":false/);
});

test("context notice invites the fold; the tool commits it and turn_end lands it (1.2.0)", async (t) => {
  if (!liveCompact) return t.skip("typebox not resolvable outside Pi");
  const ext = makeExtension();
  await ext.sessionStart({}, ext.ctx);
  ext.setProjection(stageProjection(false));
  const noticed = await ext.context({ messages: [textMsg("user", "build the thing")] }, ext.ctx);
  const noticeText = noticed?.messages?.at(-1)?.content?.[0]?.text ?? "";
  assert.ok(noticeText.includes("<live_compact_notice>"), noticeText);
  // The model answers with a lone fold call; its assistant entry joins
  // the projection before the tool executes.
  ext.setProjection(stageProjection(true));
  const tool = ext.tools.get("live_compact_context");
  assert.ok(tool);
  const groupIds = /r(\d+)\.\.r(\d+)/.exec(noticeText);
  assert.ok(groupIds, noticeText);
  const outcome = await tool.execute(
    "foldcall",
    { action: "fold", changes: [{ start_id: `r${groupIds[1]}`, end_id: `r${groupIds[2]}`, text: "Stage one is built and tested." }] },
    undefined, undefined, ext.ctx,
  );
  assert.ok(JSON.parse(outcome.content[0].text).folded?.[0]?.startsWith("fold:"));
  const landed = await ext.turnEnd(
    { context: { contextEntries: stageProjection(true) }, toolResults: [resultMsg("foldcall", "{}")] },
    ext.ctx,
  );
  assert.ok(landed?.entries?.length > 0);
  const first = landed.entries.find((draft: any) => draft.replacement);
  assert.ok(first?.replacement?.content?.[0]?.text.includes("Stage one is built and tested."));
  // One batch record carrying the landed plan, not one record per plan.
  const records = ext.appended.filter((entry) => entry.customType === "spine-fold");
  assert.equal(records.length, 1);
  assert.equal(records[0].data.version, 2);
  assert.equal(records[0].data.folds.length, 1);
  assert.equal(records[0].data.folds[0].firstEntryId, first.targetId);
  assert.ok(records[0].data.folds[0].entryIds.includes("t1"));
});

async function foldOnce(opts: { appendEntry?: boolean; notify?: (...args: any[]) => void } = {}, text: string | null = "Stage one is built and tested.") {
  const ext = makeExtension(opts);
  await ext.sessionStart({}, ext.ctx);
  ext.setProjection(stageProjection(false));
  const noticed = await ext.context({ messages: [textMsg("user", "build the thing")] }, ext.ctx);
  const noticeText = noticed?.messages?.at(-1)?.content?.[0]?.text ?? "";
  ext.setProjection(stageProjection(true));
  const tool = ext.tools.get("live_compact_context");
  const groupIds = /r(\d+)\.\.r(\d+)/.exec(noticeText);
  const outcome = await tool.execute(
    "foldcall",
    { action: "fold", changes: [{ start_id: `r${groupIds[1]}`, end_id: `r${groupIds[2]}`, text }] },
    undefined, undefined, ext.ctx,
  );
  return { ext, noticeText, outcome: JSON.parse(outcome.content[0].text) };
}

test("null fold omits the whole span and stays discoverable after session reload", async t => {
  if (!liveCompact) return t.skip("typebox not resolvable outside Pi");
  const { ext, outcome } = await foldOnce({}, null);
  const target = outcome.folded[0];
  const landed = await ext.turnEnd({ context: { contextEntries: stageProjection(true) }, toolResults: [resultMsg("foldcall", "{}")] }, ext.ctx);
  assert.ok(landed?.entries?.length);
  assert.ok(landed.entries.every((e: any) => e.replacement === null));
  assert.equal(ext.appended.filter(e => e.customType === "spine-fold").length, 0);
  ext.setProjection([]);
  await ext.sessionStart({}, ext.ctx);
  const tool = ext.tools.get("live_compact_context");
  const read = async (target: string) => JSON.parse((await tool.execute("lookup", { action: "read", target }, undefined, undefined, ext.ctx)).content[0].text);
  assert.ok(JSON.stringify(await read("fold:index")).includes(target));
  assert.ok((await read(target)).lines.length);
  assert.ok((await read(`${target}:catalog`)).lines.length);
});

test("a throwing notify never aborts a pending fold landing (metadata + drafts still land)", async (t) => {
  if (!liveCompact) return t.skip("typebox not resolvable outside Pi");
  const { ext } = await foldOnce({ notify: () => { throw new Error("notify exploded"); } });
  const landed = await ext.turnEnd(
    { context: { contextEntries: stageProjection(true) }, toolResults: [resultMsg("foldcall", "{}")] },
    ext.ctx,
  );
  assert.ok(landed?.entries?.length > 0);
  assert.ok(ext.appended.some((entry) => entry.customType === "spine-fold"));
});

test("a metadata write failure stops the commit (no drafts, no commit, no cards)", async (t) => {
  if (!liveCompact) return t.skip("typebox not resolvable outside Pi");
  const { ext } = await foldOnce({ appendEntry: false });
  const landed = await ext.turnEnd(
    { context: { contextEntries: stageProjection(true) }, toolResults: [resultMsg("foldcall", "{}")] },
    ext.ctx,
  );
  assert.equal(landed, undefined);
  assert.equal(ext.appended.length, 0);
});

test("session_start recognises only projected cards with the matching fold pointer", async (t) => {
  if (!liveCompact) return t.skip("typebox not resolvable outside Pi");
  // Two projected cards: a1 carries the f1 pointer, a2 carries another
  // fold's pointer. Only a1's f1 record may register, so the fold
  // notice lists a1 as an x-group (summary) and a2 as an r-group (work).
  const body = Array.from({ length: 900 }, (_, i) => `stage output line ${i} with detail`).join("\n");
  const ext = makeExtension();
  ext.setBranch([
    { type: "custom", customType: "spine-fold", data: { version: 2, folds: [
      { foldId: "f1", firstEntryId: "a1" },
      { foldId: "f2", firstEntryId: "a2" },
    ] } },
    { type: "custom", customType: "spine-fold", data: { foldId: "f9", firstEntryId: "not-projected" } },
  ]);
  ext.setProjection([
    msg("a1", textMsg("assistant", "Stage one\n[shadow:fold:f1]\n<penro_directory>")),
    msg("a2", textMsg("assistant", "Stage one\n[shadow:fold:other]\n<penro_directory>")),
    msg("w1", callMsg("c1", "bash", { command: "ps" })),
    msg("t1", resultMsg("c1", body)),
    msg("u2", textMsg("user", "continue")),
  ]);
  await ext.sessionStart({}, ext.ctx);
  // The recognised card (a1/f1) is a summary group (x*); the mismatched
  // pointer (a2) is plain work (r*). `find` surfaces the group ids without
  // depending on which ranges the fold authorization selects.
  const tool = ext.tools.get("live_compact_context");
  const listed = await tool.execute("i", { action: "find", queries: ["Stage"] }, undefined, undefined, ext.ctx);
  const groupIds = JSON.parse(listed.content[0].text).matches.map((m: any) => m.id);
  // a1/f1 recognised as a summary group (x000000); a2's r-group is work.
  assert.ok(groupIds.includes("x000000"), JSON.stringify(groupIds));
  assert.ok(groupIds.includes("r000001"), JSON.stringify(groupIds));
  assert.ok(!groupIds.includes("x000001"), JSON.stringify(groupIds));
});
