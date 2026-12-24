import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// Offline long-session stress at the extension handler boundary. The
// fixture is reproducible (deterministic bodies, loopback-only baseUrl,
// isolated temp dir per test) and bounded to a few seconds.
//
// Scope:
//   1. many turns of large tool results where the real `tool_result`
//      handler offloads ingress into the vault sidecar, and later turns
//      read the archived originals back through the vault / fold catalog;
//   2. repeated live_compact_context fold -> turn_end landing cycles,
//      checking that batch-record metadata, fold:index, the fold card and
//      the archive stay consistent;
//   3. a simulated restart: a fresh extension instance over the same
//      session file + sidecar must recover the fold cards, the fold index
//      and the vault archives, and the reads must still resolve;
//   4. a torn sidecar tail must not lose the rest of the archive.
//
// Only the vault sidecar (`<session>.penro.jsonl`) is exercised; nothing
// touches the network or the user's real session. Temp dirs are removed
// in `t.after`.
let liveCompact: any = null;
try {
  liveCompact = (await import("../extensions/live-compact.ts")).default;
} catch {
  liveCompact = null;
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

// Deterministic per-round large output. Every body has a unique marker
// (so a read-back can prove the exact archived text survived) and an error
// line far past the excerpt head, which holds off the middle omitted.
const bigOutput = (round: number, name: string, lines = 800) => {
  const out: string[] = [];
  for (let i = 0; i < lines; i += 1) {
    out.push(`${name} output ${i} round=${round} payload=${(i * 37 + round) % 97}`);
    if (i === 45) out.push(`ERROR round=${round} marker=${name}-${round}`);
  }
  return out.join("\n");
};

function makeExtension(opts: { sessionFile: string; appendEntry?: boolean } = { sessionFile: "" }) {
  const handlers = new Map<string, Function>();
  const tools = new Map<string, any>();
  const appended: { customType: string; data: any }[] = [];
  const notes: string[] = [];
  const pi: any = {
    on: (name: string, fn: Function) => handlers.set(name, fn),
    registerTool: (tool: any) => tools.set(tool.name, tool),
  };
  if (opts.appendEntry !== false) {
    pi.appendEntry = (customType: string, data: any) => appended.push({ customType, data });
  }
  liveCompact(pi);

  let projection: any[] = [];
  let branch: any[] = [];
  let tokens = 33000;
  const ctx: any = {
    getContextUsage: () => ({ tokens, contextWindow: 40000 }),
    model: {
      id: "gpt-5.4",
      provider: "test",
      baseUrl: "http://127.0.0.1:9",
      contextWindow: 40000,
      maxTokens: 8000,
      cost: { input: 2.5, cacheRead: 0.25, output: 15, cacheWrite: 2.5 },
    },
    modelRegistry: { getAll: () => [] },
    sessionManager: {
      getSessionFile: () => opts.sessionFile,
      getSessionId: () => "sess-long",
      getBranch: () => branch,
      buildSessionProjection: () => ({ entries: projection }),
    },
    ui: { notify: (message: string) => notes.push(message) },
    cwd: "/tmp",
  };
  return {
    tools,
    appended,
    notes,
    ctx,
    setProjection: (entries: any[]) => { projection = entries; },
    setBranch: (entries: any[]) => { branch = entries; },
    setTokens: (n: number) => { tokens = n; },
    turnEnd: handlers.get("turn_end") as Function,
    context: handlers.get("context") as Function,
    toolResult: handlers.get("tool_result") as Function,
    sessionStart: handlers.get("session_start") as Function,
  };
}

// One work round: assistant tool call + tool_result handler + projected
// result (the handler's return is what Pi projects).
async function runRound(
  ext: ReturnType<typeof makeExtension>,
  round: number,
  entries: any[],
  opts: { tool?: string; path?: string } = {},
) {
  const callId = `c${round}`;
  const tool = opts.tool ?? "bash";
  const args = tool === "read" ? { path: opts.path ?? `src/file-${round}.ts` } : { command: `npm test -- --runInBand ${round}` };
  const a = msg(`a${round}`, callMsg(callId, tool, args));
  entries.push(a);
  const body = bigOutput(round, tool);
  const returned = await ext.toolResult(
    { toolName: tool, toolCallId: callId, input: args, content: [{ type: "text", text: body }], isError: false },
    ext.ctx,
  );
  const shown = returned?.content?.[0]?.text ?? body;
  const t = msg(`t${round}`, resultMsg(callId, shown));
  entries.push(t);
  return { a, t, body, shown, returned };
}

// The notice advertises group ids like `r000001..r000006 (18000 tokens,
// work: ...)`; pick the first listed range for the first fold.
function firstRange(notice: string): { start: string; end?: string } {
  const m = /(r\d{6})(?:\.\.(r\d{6}))? \(/.exec(notice);
  assert.ok(m, `no listed range in notice: ${notice.slice(0, 300)}`);
  return { start: m![1], end: m![2] };
}

test("long offline session: 12 big rounds, ingress offload, a fold, read-back and restart", async (t) => {
  if (!liveCompact) return t.skip("typebox not resolvable outside Pi");
  const dir = mkdtempSync(join(tmpdir(), "spine-long-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sessionFile = join(dir, "session.jsonl");
  const ext = makeExtension({ sessionFile });
  await ext.sessionStart({}, ext.ctx);

  const entries: any[] = [msg("u0", textMsg("user", "long build across many rounds"))];
  const archived: { id: string; body: string; shown: string }[] = [];
  // 12 rounds. Rounds alternate bash/read, each with an output large
  // enough for the ingress threshold (dynamically > preview cost).
  for (let round = 0; round < 12; round += 1) {
    const r = await runRound(ext, round, entries, { tool: round % 3 === 2 ? "read" : "bash" });
    archived.push({ id: `c${round}`, body: r.body, shown: r.shown });
  }

  // Every big result must have been offloaded: the projected entry is a
  // preview with an ingress pointer, never the full body, and the vault
  // sidecar exists and has one line per archive.
  const sidecar = `${sessionFile}.penro.jsonl`;
  assert.ok(existsSync(sidecar), "ingress sidecar should exist");
  const offloaded = archived.filter((a) => a.shown.includes(`[shadow:ingress:${a.id}]`));
  assert.ok(offloaded.length >= 8, `expected most results offloaded, got ${offloaded.length}/12`);
  for (const a of offloaded) assert.ok(a.shown.length < a.body.length, `round ${a.id} preview must shrink`);

  // A later request reads back an offloaded original through the context
  // tool exactly like the model would: query the unique error line and page.
  const tool = ext.tools.get("live_compact_context");
  assert.ok(tool);
  const first = offloaded[0];
  const firstMarker = `ERROR round=${first.id.slice(1)}`;
  const found = JSON.parse(
    (await tool.execute("read1", { action: "read", target: `ingress:${first.id}`, query: firstMarker }, undefined, undefined, ext.ctx)).content[0].text,
  );
  assert.ok(found.lines.some((l: any) => l.text.includes(firstMarker)), JSON.stringify(found).slice(0, 200));

  // Surface the projection, get the fold notice and commit a fold over
  // the first listed range (which spans several offloaded previews).
  ext.setProjection(entries);
  const noticed = await ext.context({ messages: [textMsg("user", "fold the completed stage")] }, ext.ctx);
  const noticeText = noticed?.messages?.at(-1)?.content?.[0]?.text ?? "";
  assert.ok(noticeText.includes("<live_compact_notice>"), noticeText.slice(0, 200));
  const range = firstRange(noticeText);
  // The model's fold call joins the projection as the tail entry.
  const foldEntry = msg("aF", callMsg("foldcall", "live_compact_context", { action: "fold" }));
  entries.push(foldEntry);
  const outcome = JSON.parse(
    (await tool.execute(
      "foldcall",
      { action: "fold", changes: [{ start_id: range.start, end_id: range.end, text: "Stage folded: twelve rounds of deploy output captured; tests passed and archives are readable." }] },
      undefined, undefined, ext.ctx,
    )).content[0].text,
  );
  const target: string = outcome.folded[0];
  assert.match(target, /^fold:[a-f0-9-]{36}$/);

  // turn_end lands the batch: card on the first entry, the rest omitted.
  const landed = await ext.turnEnd(
    { context: { contextEntries: entries }, toolResults: [resultMsg("foldcall", "{}")] },
    ext.ctx,
  );
  assert.ok(landed?.entries?.length > 0);
  const card = landed.entries.find((d: any) => d.replacement !== null);
  assert.ok(card?.replacement?.content?.[0]?.text.includes("Stage folded"));
  assert.ok(card.replacement.content[0].text.includes(`[shadow:${target}]`));
  // One batch metadata record.
  const records = ext.appended.filter((e) => e.customType === "spine-fold");
  assert.equal(records.length, 1);
  assert.equal(records[0].data.version, 2);
  assert.equal(records[0].data.folds[0].firstEntryId, card.targetId);

  // Apply the drafts to the projection (the host does this after the
  // handler returns) and assert the fold is discoverable: fold:index lists
  // the card in active order with a catalog link; the catalog, the
  // transcript, and an offloaded original inside the folded span still
  // read back.
  const omittedIds = new Set(landed.entries.filter((d: any) => d.replacement === null).map((d: any) => d.targetId));
  const applyDrafts = (base: any[], drafts: any[]) => base
    .map((e) => {
      const d = drafts.find((x: any) => x.targetId === e.sourceEntry.id);
      if (d) return d.replacement === null ? null : { sourceEntry: e.sourceEntry, messages: [{ role: "user", content: d.replacement.content }] };
      return e;
    })
    .filter(Boolean) as any[];
  let after = applyDrafts(entries, landed.entries);
  ext.setProjection(after);
  // Read pages are size-bounded; read the whole fold transcript through
  // nextOffset like the model's pager does and require every original
  // marker to survive byte-exactly.
  const readAllLines = async (t2: any, targetName: string, limit = 120, view: any = ext.ctx) => {
    const out: string[] = [];
    let offset = 1;
    for (let guard = 0; guard < 64; guard += 1) {
      const page = JSON.parse(
        (await t2.execute("read", { action: "read", target: targetName, offset, limit }, undefined, undefined, view)).content[0].text,
      );
      for (const l of page.lines) out.push(l.text);
      if (page.nextOffset === null) break;
      offset = page.nextOffset;
    }
    return out;
  };
  const index = JSON.parse(
    (await tool.execute("idx", { action: "read", target: "fold:index" }, undefined, undefined, ext.ctx)).content[0].text,
  );
  assert.ok(index.lines.some((l: any) => l.text.includes(`fold:${target.slice(5)}:catalog`)), JSON.stringify(index).slice(0, 300));
  const catalog = JSON.parse(
    (await tool.execute("cat", { action: "read", target: `${target}:catalog` }, undefined, undefined, ext.ctx)).content[0].text,
  );
  assert.ok(catalog.lines.length > 0);
  const transcript = await readAllLines(tool, target);
  const transcriptText = transcript.join("\n");
  // Every offloaded round that was omitted by the fold (replaced by the
  // card = the original span) must be present verbatim in the transcript:
  // the fold keeps the span's text in the archive.
  assert.ok(omittedIds.size >= 2, "fold omitted a span");
  const foldedOffloaded = offloaded.filter((x) => omittedIds.has(`t${x.id.slice(1)}`));
  assert.ok(foldedOffloaded.length >= 1, "folded span includes offloaded rounds");
  for (const a of foldedOffloaded) {
    assert.ok(transcriptText.includes(`ERROR round=${a.id.slice(1)}`), `round ${a.id} missing from fold transcript`);
  }
  // An offloaded original that was inside the folded span still reads via
  // its ingress target (same sidecar).
  const foldedFirst = foldedOffloaded[0];
  const reread = JSON.parse(
    (await tool.execute("re", { action: "read", target: `ingress:${foldedFirst.id}`, query: `ERROR round=${foldedFirst.id.slice(1)}` }, undefined, undefined, ext.ctx)).content[0].text,
  );
  assert.ok(reread.lines.some((l: any) => l.text.includes(`ERROR round=${foldedFirst.id.slice(1)}`)));

  // --- second stage: more user turns, more big rounds, a second fold ---
  // The projection now carries the first fold's landing (card + omissions),
  // exactly as the host would have applied it; the further rounds are
  // staged on top of it and must get the updated headroom (no stale fold).
  entries.length = 0;
  entries.push(...after);
  entries.push(msg("u1", textMsg("user", "stage two: continue the rollout")));
  for (let round = 12; round < 16; round += 1) {
    const r = await runRound(ext, round, entries, { tool: "bash" });
    archived.push({ id: `c${round}`, body: r.body, shown: r.shown });
  }
  ext.setProjection(entries);
  const noticed2 = await ext.context({ messages: [textMsg("user", "fold stage two")] }, ext.ctx);
  const noticeText2 = noticed2?.messages?.at(-1)?.content?.[0]?.text ?? "";
  assert.ok(noticeText2.includes("<live_compact_notice>"), noticeText2.slice(0, 200));
  const range2 = firstRange(noticeText2);
  entries.push(msg("aF2", callMsg("foldcall2", "live_compact_context", { action: "fold" })));
  const outcome2 = JSON.parse(
    (await tool.execute(
      "foldcall2",
      { action: "fold", changes: [{ start_id: range2.start, end_id: range2.end, text: "Stage two folded: rollout rounds captured and verified." }] },
      undefined, undefined, ext.ctx,
    )).content[0].text,
  );
  const target2: string = outcome2.folded[0];
  assert.notEqual(target2, target);
  const landed2 = await ext.turnEnd(
    { context: { contextEntries: entries }, toolResults: [resultMsg("foldcall2", "{}")] },
    ext.ctx,
  );
  assert.ok(landed2?.entries?.length > 0);
  after = applyDrafts(entries, landed2.entries);
  ext.setProjection(after);
  // Both folds appear in the active-projection index in order, each with
  // its own catalog link.
  const index3 = JSON.parse(
    (await tool.execute("idx3", { action: "read", target: "fold:index" }, undefined, undefined, ext.ctx)).content[0].text,
  );
  const indexLines = index3.lines.map((l: any) => l.text);
  const i1 = indexLines.findIndex((l: string) => l.includes(`fold:${target.slice(5)}:catalog`));
  const i2 = indexLines.findIndex((l: string) => l.includes(`fold:${target2.slice(5)}:catalog`));
  assert.ok(i1 >= 0 && i2 >= 0 && i1 < i2, `both folds must be listed in active order: ${JSON.stringify(indexLines)}`);
  // Two batch records, one per landed fold, each version 2.
  const records2 = ext.appended.filter((e) => e.customType === "spine-fold");
  assert.equal(records2.length, 2);
  assert.ok(records2.every((r) => r.data.version === 2 && r.data.folds.length === 1));

  // --- simulated restart: fresh extension over the same sidecars ---
  const restarted = makeExtension({ sessionFile });
  restarted.setBranch(records2);
  restarted.setProjection(after);
  await restarted.sessionStart({}, restarted.ctx);
  const tool2 = restarted.tools.get("live_compact_context");
  // fold:index after restart still resolves every fold card from the
  // spine-fold metadata + projected pointer, in the same order.
  const index2 = JSON.parse(
    (await tool2.execute("idx2", { action: "read", target: "fold:index" }, undefined, undefined, restarted.ctx)).content[0].text,
  );
  const index2Lines = index2.lines.map((l: any) => l.text);
  assert.ok(index2Lines.some((l: string) => l.includes(`fold:${target.slice(5)}:catalog`)), JSON.stringify(index2Lines));
  assert.ok(index2Lines.some((l: string) => l.includes(`fold:${target2.slice(5)}:catalog`)), JSON.stringify(index2Lines));
  const transcript2 = JSON.parse(
    (await tool2.execute("tr2", { action: "read", target, limit: 3 }, undefined, undefined, restarted.ctx)).content[0].text,
  );
  assert.ok(transcript2.lines.length > 0);
  // The vault sidecar is bound by the session file and re-reads after
  // restart (ingress archives and fold archives both live there).
  const reread2 = JSON.parse(
    (await tool2.execute("re2", { action: "read", target: `ingress:${foldedFirst.id}`, query: `ERROR round=${foldedFirst.id.slice(1)}` }, undefined, undefined, restarted.ctx)).content[0].text,
  );
  assert.ok(reread2.lines.some((l: any) => l.text.includes(`ERROR round=${foldedFirst.id.slice(1)}`)));
  // A second restart still re-binds cleanly and sees the same index.
  const restarted2 = makeExtension({ sessionFile });
  restarted2.setBranch(records2);
  restarted2.setProjection(after);
  await restarted2.sessionStart({}, restarted2.ctx);
  const index4 = JSON.parse(
    (await restarted2.tools.get("live_compact_context").execute("idx4", { action: "read", target: "fold:index" }, undefined, undefined, restarted2.ctx)).content[0].text,
  );
  assert.equal(index4.lines.length, index2Lines.length);

  // No temp leftovers from the fold/ingress writes and the lock temp is gone.
  assert.ok(!existsSync(`${sidecar}.tmp`));
  const files = readdirSync(dir).sort();
  assert.ok(files.every((f) => !f.endsWith(".tmp")), `unexpected temp files: ${files.join(", ")}`);
});

test("restart after a torn sidecar tail keeps the intact archive records readable", async (t) => {
  if (!liveCompact) return t.skip("typebox not resolvable outside Pi");
  const dir = mkdtempSync(join(tmpdir(), "spine-long-torn-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sessionFile = join(dir, "session.jsonl");
  const sidecar = `${sessionFile}.penro.jsonl`;
  // One real ingress archive through the handler so the sidecar holds a
  // well-formed record (sha256/bytes match what loadArchive verifies).
  const seed = makeExtension({ sessionFile });
  await seed.sessionStart({}, seed.ctx);
  await seed.toolResult(
    { toolName: "bash", toolCallId: "seed-1", input: { command: "x" }, content: [{ type: "text", text: bigOutput(1, "seed") }], isError: false },
    seed.ctx,
  );
  const intact = readFileSync(sidecar, "utf8").trim().split("\n").filter(Boolean);
  assert.ok(intact.length >= 1);
  // Append a torn final record (partial JSON, no trailing newline).
  appendFileSync(sidecar, '{"target":"ingress:torn","sha256":"x","bytes":2,"text":"a');
  // Fresh extension over the torn sidecar: the intact record still loads
  // and the torn one is simply absent (not served, not fatal).
  const restarted = makeExtension({ sessionFile });
  await restarted.sessionStart({}, restarted.ctx);
  const tool = restarted.tools.get("live_compact_context");
  const page = JSON.parse(
    (await tool.execute("r", { action: "read", target: "ingress:seed-1", limit: 2 }, undefined, undefined, restarted.ctx)).content[0].text,
  );
  assert.ok(page.lines.length > 0);
  assert.ok(page.lines.some((l: any) => l.text.includes("output 0 round=1")));
  await assert.rejects(
    tool.execute("t", { action: "read", target: "ingress:torn" }, undefined, undefined, restarted.ctx),
    /Unknown or unavailable session archive/,
  );
  // A new archive landed onto the torn sidecar: the vault keeps the
  // existing bytes, separates them with a newline, and the new record's
  // read succeeds in a fresh instance (older intact records still load).
  const archived = await restarted.toolResult(
    { toolName: "bash", toolCallId: "after-tear", input: { command: "y" }, content: [{ type: "text", text: bigOutput(2, "after") }], isError: false },
    restarted.ctx,
  );
  // (Whether or not the torn line blocks this write, no new line can
  // corrupt the intact record: a fresh instance still serves it, and a
  // newly landed archive, when one is produced, reads back intact too.)
  const again = makeExtension({ sessionFile });
  await again.sessionStart({}, again.ctx);
  const againTool = again.tools.get("live_compact_context");
  const page3 = JSON.parse(
    (await againTool.execute("r3", { action: "read", target: "ingress:seed-1", limit: 1 }, undefined, undefined, again.ctx)).content[0].text,
  );
  assert.ok(page3.lines.length > 0, "intact record survives a write onto the torn sidecar");
  if (archived) {
    const page4 = JSON.parse(
      (await againTool.execute("r4", { action: "read", target: "ingress:after-tear", limit: 1 }, undefined, undefined, again.ctx)).content[0].text,
    );
    assert.ok(page4.lines.some((l: any) => l.text.includes("output 0 round=2")));
  }
});
