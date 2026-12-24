import assert from "node:assert/strict";
import test from "node:test";
import {
  CONTROLS_ENTRY_TYPE, LiveControls, economicsReport, formatEconomics, parseEconomicsArgs,
} from "../extensions/controls.ts";

const USAGE = "Usage: /live-compact status | stats | economics | preset latest|paper-v1|experimental | freeze | unfreeze";

function recorder() {
  const writes: { type: string; data: unknown }[] = [];
  const append = (type: string, data: unknown) => { writes.push({ type, data }); };
  return { writes, append };
}

test("freeze / unfreeze write an entry and flip state only after the write", () => {
  const c = new LiveControls();
  const { writes, append } = recorder();
  assert.equal(c.frozen, false);
  assert.equal(c.preset, undefined);
  assert.equal(c.command("freeze", append, () => "stats"), 'Live Compact {"frozen":true,"preset":"latest"}');
  assert.equal(c.frozen, true);
  assert.deepEqual(writes, [{ type: CONTROLS_ENTRY_TYPE, data: { frozen: true } }]);
  assert.equal(c.command("unfreeze", append, () => "stats"), 'Live Compact {"frozen":false,"preset":"latest"}');
  assert.equal(c.frozen, false);
  assert.deepEqual(writes[1], { type: CONTROLS_ENTRY_TYPE, data: { frozen: false } });
});

test("a failing append leaves state untouched and propagates the error", () => {
  const c = new LiveControls();
  c.command("preset experimental", () => {}, () => "");
  const fail = () => { throw Error("disk full"); };
  assert.throws(() => c.command("freeze", fail, () => ""), /disk full/);
  assert.equal(c.frozen, false);
  assert.equal(c.preset, "experimental");
  assert.throws(() => c.command("preset paper-v1", fail, () => ""), /disk full/);
  assert.equal(c.preset, "experimental");
});

test("preset accepts latest, vnext (alias), experimental and paper-v1; each is persisted with frozen", () => {
  const c = new LiveControls();
  const { writes, append } = recorder();
  c.command("freeze", append, () => "");
  assert.equal(c.command("preset paper-v1", append, () => ""), 'Live Compact {"frozen":true,"preset":"paper-v1"}');
  assert.equal(c.preset, "paper-v1");
  assert.deepEqual(writes[1], { type: CONTROLS_ENTRY_TYPE, data: { frozen: true, preset: "paper-v1" } });
  c.command("preset experimental", append, () => "");
  assert.equal(c.preset, "experimental");
  c.command("preset vnext", append, () => "");
  assert.equal(c.preset, "latest");
  c.command("preset latest", append, () => "");
  assert.equal(c.preset, "latest");
});

test("invalid commands return the DSH usage text and change nothing", () => {
  const c = new LiveControls();
  const { writes, append } = recorder();
  for (const bad of ["bogus", "status extra", "freeze now", "unfreeze x", "preset", "preset turbo", "preset latest extra", "stats extra"]) {
    assert.equal(c.command(bad, append, () => "S"), USAGE, bad);
  }
  assert.equal(c.frozen, false);
  assert.equal(c.preset, undefined);
  assert.equal(writes.length, 0);
});

test("status (and empty args) reports state without writing; stats delegates to the callback", () => {
  const c = new LiveControls();
  const { writes, append } = recorder();
  assert.equal(c.command("", append, () => "S"), 'Live Compact {"frozen":false,"preset":"latest"}');
  assert.equal(c.command("status", append, () => "S"), 'Live Compact {"frozen":false,"preset":"latest"}');
  assert.equal(c.command("stats", append, () => "cuts 3\nsaved 1200"), "cuts 3\nsaved 1200");
  assert.equal(writes.length, 0);
});

test("restore replays custom spine-controls entries on the branch; last valid wins", () => {
  const c = new LiveControls();
  c.restore([
    { type: "message", id: "m1" },
    { type: "custom", customType: "other", data: { frozen: true } },
    { type: "custom", customType: CONTROLS_ENTRY_TYPE, data: { frozen: true } },
    { type: "custom", customType: CONTROLS_ENTRY_TYPE, data: { frozen: true, preset: "paper-v1" } },
    { type: "custom", customType: CONTROLS_ENTRY_TYPE, data: { frozen: "yes" } },
    { type: "custom", customType: CONTROLS_ENTRY_TYPE, data: { frozen: false, preset: "bogus" } },
    { type: "custom", customType: CONTROLS_ENTRY_TYPE, data: { frozen: false, preset: "experimental" } },
  ]);
  assert.equal(c.frozen, false);
  assert.equal(c.preset, "experimental");
  c.restore([]);
  assert.equal(c.frozen, false);
  assert.equal(c.preset, undefined);
});

test("commands round-trip through append into restore", () => {
  const a = new LiveControls();
  const { writes, append } = recorder();
  a.command("freeze", append, () => "");
  a.command("preset paper-v1", append, () => "");
  const branch = writes.map((w) => ({ type: "custom", customType: w.type, data: w.data }));
  const b = new LiveControls();
  b.restore(branch);
  assert.equal(b.frozen, true);
  assert.equal(b.preset, "paper-v1");
  // An abandoned branch with only the first write stays frozen without preset.
  const c = new LiveControls();
  c.restore(branch.slice(0, 1));
  assert.equal(c.frozen, true);
  assert.equal(c.preset, undefined);
});

test("parseEconomicsArgs matches DSH validation", () => {
  assert.deepEqual(parseEconomicsArgs([]), { rates: undefined, calls: 1, json: false });
  assert.deepEqual(parseEconomicsArgs(["--prices=3,0.3,3.75,15", "--calls=100", "--json"]), {
    rates: [3, 0.3, 3.75, 15], calls: 100, json: true,
  });
  const bad = "Expected --prices=input,read,write,output (USD/M) [--calls=1..1000000] [--json]";
  for (const args of [
    ["--calls=5"], ["--prices=1,2,3"], ["--prices=1,2,3,x"], ["--prices=1,2,3,4", "--calls=0"],
    ["--prices=1,2,3,4", "--calls=1000001"], ["--prices=1,2,3,4", "--calls=1.5"], ["--prices=-1,2,3,4"],
    ["--prices=1,2,3,4", "--calls=2", "--calls=3"], ["--prices=1,2,3,4", "extra"],
  ]) assert.throws(() => parseEconomicsArgs(args), (e: Error) => e.message === bad, args.join(" "));
});

test("economicsReport aggregates cut usage rows and projects break-even", () => {
  const u = (input: number, read: number, write: number, output: number) => ({ input, read, write, output });
  const rows = [
    JSON.stringify({ v: 1, trigger: "mid-turn", cuts: 2, saved: 1000, rewrite: 100, before: u(100, 900, 0, 50), after: u(100, 800, 100, 50) }),
    JSON.stringify({ v: 1, trigger: "turn-end", cuts: 1, saved: 500, rewrite: 0 }),
    "{not json",
    JSON.stringify({ v: 1, trigger: "other", cuts: 1, saved: 1, rewrite: 0 }),
    JSON.stringify({ v: 1, trigger: "mid-turn", cuts: 0, saved: 1, rewrite: 0 }),
    JSON.stringify({ v: 1, trigger: "mid-turn", cuts: 1, saved: 5, rewrite: 0, before: u(0, 0, 0, 0), after: u(1, 0, 0, 1) }),
  ];
  const r = economicsReport(rows, ["--prices=3,0.3,3.75,15", "--calls=2"]);
  assert.equal(r["mid-turn"].batches, 1);
  assert.equal(r["mid-turn"].paired, 1);
  assert.equal(r["mid-turn"].saved, 1000);
  assert.equal(r["turn-end"].batches, 1);
  assert.equal(r["turn-end"].paired, 0);
  assert.equal(r.skippedRows, 4);
  // penalty = 100 * (3.75 - 0.3) = 345; perCall = 1000 * 0.3 = 300; 2 calls => 600 >= 345.
  assert.equal(r["mid-turn"].projection.breakEvenBatches, 1);
  assert.equal(r["mid-turn"].projection.projectedNetUSD, (600 - 345) / 1e6);
  assert.equal(r["mid-turn"].projection.breakEvenCalls, Math.ceil(345 / 300));
  assert.equal(r["turn-end"].projection.breakEvenCalls, 0);
  assert.equal(r["mid-turn"].before.cacheHitRate, 0.9);
  assert.equal(r["mid-turn"].after.cacheHitRate, 0.8);
  assert.equal(r["mid-turn"].before.estimatedUSD, (100 * 3 + 900 * 0.3 + 50 * 15) / 1e6);
  assert.equal(r["turn-end"].before.cacheHitRate, null);
  assert.equal(r["turn-end"].before.estimatedUSD, null);
  assert.ok(formatEconomics(r).includes("mid-turn: 1/1 paired; cache 90.00% → 80.00%; saved 1000, rewrite 100"));
});

test("economics command uses the cutUsage reader, --json and error text", () => {
  const lines = [JSON.stringify({ v: 1, trigger: "turn-end", cuts: 1, saved: 500, rewrite: 0, before: { input: 10, read: 90, write: 0, output: 5 }, after: { input: 10, read: 80, write: 10, output: 5 } })];
  const c = new LiveControls(() => lines);
  const { writes, append } = recorder();
  const json = JSON.parse(c.command("economics --json", append, () => ""));
  assert.equal(json["turn-end"].paired, 1);
  assert.equal("scenario" in json, false);
  assert.ok(c.command("economics", append, () => "").startsWith("mid-turn: 0/0 paired"));
  assert.equal(
    c.command("economics --prices=bad", append, () => ""),
    "Live Compact could not read economics: Expected --prices=input,read,write,output (USD/M) [--calls=1..1000000] [--json]",
  );
  assert.equal(writes.length, 0);
  const none = new LiveControls();
  assert.equal(none.command("economics", append, () => ""), "Live Compact could not read economics: Cut usage is not available in this session");
});
