import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Economics } from "../extensions/economics.ts";
import { LiveControls } from "../extensions/controls.ts";

test("command reads paired batch costs without consuming pending usage", t => {
  const old = process.env.SPINE_OBSERVE_CUTS;
  t.after(() => { if (old === undefined) delete process.env.SPINE_OBSERVE_CUTS; else process.env.SPINE_OBSERVE_CUTS = old; });
  process.env.SPINE_OBSERVE_CUTS = "1";
  const e = new Economics();
  const controls = new LiveControls(() => e.lines());
  const snapshot = () => JSON.parse(controls.command("economics --prices=3,1,3,10 --json", () => {}, () => ""))["turn-end"];
  const sample = { input: 100, cacheRead: 100, cacheWrite: 0, output: 10, model: "test" };
  e.observe("a", sample);
  e.record("cut:turn-end", 100, 200, "turn-end", 2);
  assert.equal(snapshot().paired, 0);
  e.observe("b", sample);
  assert.equal(snapshot().paired, 1);
  assert.equal(snapshot().cuts, 2);
  assert.equal(snapshot().projection.breakEvenCalls, 4);
});

const tmp = () => fs.mkdtempSync(join(tmpdir(), "pi-econ-"));
const before = { input: 120, cacheRead: 880, output: 10, model: "m" };
const after = { input: 200, cacheRead: 600, cacheWrite: 200, output: 20, model: "m" };

function withFlag(t: any, value: string | undefined) {
  const old = process.env.SPINE_OBSERVE_CUTS;
  t.after(() => { if (old === undefined) delete process.env.SPINE_OBSERVE_CUTS; else process.env.SPINE_OBSERVE_CUTS = old; });
  if (value === undefined) delete process.env.SPINE_OBSERVE_CUTS; else process.env.SPINE_OBSERVE_CUTS = value;
}

test("off by default; paired usage gives cache hit rates; bind isolates sessions", (t) => {
  withFlag(t, undefined);
  const dir = tmp(), file = join(dir, "session.jsonl"), side = `${file}.economics.jsonl`;
  const e = new Economics();
  e.bind(file);
  e.observe("m1", before);
  e.record("cut", 300, 600, "turn-end");
  e.observe("m2", after);
  assert.equal(fs.existsSync(side), false);
  assert.match(e.report(), /rows=0/);
  process.env.SPINE_OBSERVE_CUTS = "1";
  e.observe("m3", before);
  e.record("cut", 300, 600, "turn-end");
  e.observe("m4", after);
  e.record("cut:mid-turn", 50, 10, "mid-turn");
  e.observe("m5", after);
  e.record("ingress", 999, 0);
  const raw = fs.readFileSync(side, "utf8");
  assert.ok(!raw.includes("session"));
  assert.ok(!raw.includes("m\""));
  assert.equal(raw.trim().split("\n").length, 2);
  const text = e.report();
  assert.match(text, /rows=3 skipped=0/);
  assert.match(text, /cut \(all kinds\): batches=2 cuts=2 paired=2 saved=350 rewrite=610 hit=74\.0%->60\.0%/);
  assert.match(text, /  cut:mid-turn: batches=1 cuts=1 paired=1 saved=50 rewrite=10 hit=60\.0%->60\.0%/);
  // non-cut kinds are logged but never counted, like upstream's filter
  assert.match(text, /rows=3 skipped=0/);
  assert.doesNotMatch(text, /ingress/);
  // a second session file starts empty; the pending row stays with the first
  const file2 = join(dir, "other.jsonl");
  e.record("cut", 77, 7);
  e.bind(file2);
  e.observe("m5", after);
  assert.match(e.report(), /rows=0/);
  assert.equal(fs.existsSync(`${file2}.economics.jsonl`), false);
  assert.equal(fs.readFileSync(side, "utf8").trim().split("\n").length, 4);
  e.bind(file);
  assert.match(e.report(), /rows=4/);
  // memory mode keeps rows in memory without a file
  e.record("cut", 10, 1);
  e.observe("m9", after);
  e.bind(undefined);
  e.record("cut", 10, 1);
  assert.match(e.report(), /memory rows=1/);
  e.bind(file);
  e.bind(undefined);
  assert.match(e.report(), /memory rows=0/);
});

test("missing counters, interrupted or switched models, retries, overlapping batches, corrupt rows", (t) => {
  withFlag(t, "1");
  const dir = tmp(), file = join(dir, "s.jsonl");
  const e = new Economics();
  e.bind(file);
  const bad = [
    { input: 200, output: 10 },
    { ...after, totalTokens: 999 },
    { ...after, model: "switched" },
    { ...after, interrupted: true },
    { input: 0, cacheRead: 0, cacheWrite: 0, output: 5 },
    { input: 1, cacheRead: 1, cacheWrite: 1, output: 1, total: 4 },
  ];
  for (const sample of bad) {
    e.observe("b", before);
    e.record("cut", 100, 50);
    e.observe("a", sample);
  }
  // retry: the attempt after a cut consumes the batch even when it is no
  // sample, so the later response can never pair with an earlier cut
  e.observe("b", before);
  e.record("cut", 100, 50);
  e.observe("retry", { ...before, interrupted: true });
  e.observe("late", after);
  // two batches before the next response: only the first keeps "before"
  e.observe("b", before);
  e.record("cut", 100, 50);
  e.record("cut", 100, 50);
  e.observe("a", after);
  fs.appendFileSync(`${file}.economics.jsonl`, "bad\n{}\n{\"v\":2\n{\"v\":2,\"kind\":\"cut\",\"cut\":true,\"cuts\":1,\"saved\":5,\"rewrite\":0");
  const r = e.report();
  assert.match(r, /rows=12 skipped=3/);
  assert.match(r, /cut \(all kinds\): batches=9 cuts=9 paired=1 saved=900 rewrite=450 hit=88\.0%->60\.0%/);
});
