import assert from "node:assert/strict";
import test from "node:test";

// Penro preset policy differences (dsh-live-compact 1.3.0):
// latest / paper-v1 / experimental estimators, archive-miss feedback,
// quiet recovery and the Pi SPINE_PENRO_PRESET runtime selector.
import {
  POLICY_PRIORS,
  PolicyController,
  SessionEstimators,
  policySettings,
  resolvePreset,
  runtimePreset,
} from "../extensions/penro.ts";

const rates: [number, number, number] = [2.5, 0.25, 15];
import { PenroController, VaultStore } from "../extensions/penro-host.ts";

test("preset switch replaces the running policy and clears stale observations", t => {
  const old = process.env.SPINE_PENRO_PRESET;
  t.after(() => {
    if (old === undefined) delete process.env.SPINE_PENRO_PRESET;
    else process.env.SPINE_PENRO_PRESET = old;
  });
  const c = new PenroController({ vault: new VaultStore(), foldCards: new Map() });
  process.env.SPINE_PENRO_PRESET = "experimental";
  c.configure(undefined);
  assert.equal(c.policy?.settings.preset, "experimental");
  c.pending.set("old", 1);
  process.env.SPINE_PENRO_PRESET = "paper-v1";
  c.configure(undefined);
  assert.equal(c.policy?.settings.preset, "paper-v1");
  assert.equal(c.tier?.fidelityContract, false);
  assert.equal(c.pending.size, 0);
});

test("runtimePreset reads SPINE_PENRO_PRESET and falls back to latest", () => {
  assert.equal(runtimePreset({}), "latest");
  assert.equal(runtimePreset({ SPINE_PENRO_PRESET: "" }), "latest");
  assert.equal(runtimePreset({ SPINE_PENRO_PRESET: "bogus" }), "latest");
  assert.equal(runtimePreset({ SPINE_PENRO_PRESET: "latest" }), "latest");
  assert.equal(runtimePreset({ SPINE_PENRO_PRESET: "vnext" }), "latest");
  assert.equal(runtimePreset({ SPINE_PENRO_PRESET: "paper-v1" }), "paper-v1");
  assert.equal(runtimePreset({ SPINE_PENRO_PRESET: "experimental" }), "experimental");
  // The strict upstream resolver is unchanged.
  assert.throws(() => resolvePreset("bogus"));
  assert.equal(resolvePreset("vnext"), "latest");
});

test("paper-v1 pins lambda 1 and ignores conservatism overrides", () => {
  assert.deepEqual(policySettings({ preset: "paper-v1", lambda: 2, activeWorkHysteresis: 9 }), {
    preset: "paper-v1",
    lambda: 1,
    activeWorkHysteresis: 2,
    rentCost: undefined,
  });
  assert.equal(policySettings({ preset: "experimental", lambda: 1.65 }).lambda, 1.65);
  for (const e of [new SessionEstimators("paper-v1"), new SessionEstimators("latest"), new SessionEstimators("experimental")])
    e.observeCompaction({ kind: "fold", pool: "done", removedTokens: 4000, removedSummaryTokens: 2000, summaryTokens: 3600 });
  const ePaper = new SessionEstimators("paper-v1");
  const eLatest = new SessionEstimators("latest");
  // Pure folds: both learn the 0.9 ratio (clamped at 2 in latest, 0.7 in paper-v1),
  // starting from the 0.4 prior -> paper-v1 0.49, latest 0.55.
  for (const e of [ePaper, eLatest])
    e.observeCompaction({ kind: "fold", pool: "done", removedTokens: 4000, removedSummaryTokens: 4000, summaryTokens: 3600 });
  assert.equal(ePaper.getFoldRatio(), 0.49);
  assert.equal(eLatest.getFoldRatio(), 0.55);
  // Mixed piggyback folds: latest learns from the incremental output; paper-v1 clamps.
  for (const e of [ePaper, eLatest]) {
    for (let i = 0; i < 9; i++)
      e.observeCompaction({ kind: "fold", pool: "done", removedTokens: 4000, removedSummaryTokens: 2000, summaryTokens: 3200 });
  }
  assert.ok(eLatest.expectedFoldOut(2000, true) > ePaper.expectedFoldOut(2000));
  assert.ok(ePaper.getFoldRatio() > 0.55 && ePaper.getFoldRatio() <= POLICY_PRIORS.FOLD_RATIO_MAX);
  assert.ok(eLatest.getSummaryRatio() === POLICY_PRIORS.INIT_SUMMARY_RATIO);
  // Fold compactions feed compact-out in paper-v1 (paper skips no fold output);
  // latest drops fold output, so its compact-out stays at the prior.
  const fPaper = new SessionEstimators("paper-v1");
  const fLatest = new SessionEstimators("latest");
  fPaper.observeCompaction({ kind: "fold", pool: "fold", removedTokens: 100, summaryTokens: 5000 });
  fLatest.observeCompaction({ kind: "fold", pool: "fold", removedTokens: 100, summaryTokens: 5000 });
  assert.equal(fPaper.getCompactOut(), 2050);
  assert.equal(fLatest.getCompactOut(), 1000);
});

test("archive miss raises tau for latest but is ignored after the first per turn in experimental", () => {
  const latest = new SessionEstimators("latest");
  const experimental = new SessionEstimators("experimental");
  for (const e of [latest, experimental]) {
    e.observeReuse(10, true);
    e.observeReuse(10, true);
  }
  assert.equal(latest.archiveMisses, 2);
  assert.equal(experimental.archiveMisses, 1);
  assert.ok(latest.getTau() > POLICY_PRIORS.INIT_REUSE_TAU);
  assert.ok(experimental.getTau() > POLICY_PRIORS.INIT_REUSE_TAU);
  // Done miss rate: latest caps the denominator at 4, experimental uses raw done count.
  assert.equal(latest.getDoneMissRate(), 2);
  assert.equal(experimental.getDoneMissRate(), 1);
  const lSmall = new SessionEstimators("latest");
  lSmall.doneCompactions = 0.5;
  lSmall.observeReuse(10, true);
  const eFour = new SessionEstimators("experimental");
  eFour.doneCompactions = 5;
  eFour.observeReuse(10, true);
  assert.ok(Math.abs(eFour.getDoneMissRate() - 1 / 5) < 1e-9);
  const lFour = new SessionEstimators("latest");
  lFour.doneCompactions = 5;
  lFour.observeReuse(10, true);
  assert.equal(lFour.getDoneMissRate(), 0.25);
  const e2 = new SessionEstimators("experimental");
  for (let i = 0; i < 5; i++) e2.observeReuse(0, true);
  assert.equal(e2.archiveMisses, 1);
  // A new turn re-arms the per-turn gate; the prior miss is carried by decay.
  e2.onUserTurn();
  const carried = e2.archiveMisses;
  assert.ok(carried > 0 && carried <= 1);
  e2.observeReuse(0, true);
  assert.ok(e2.archiveMisses > carried);
});

test("experimental offload register/reread discounts late successes in place", () => {
  const e = new SessionEstimators("experimental");
  const prior = e.getOffloadPrior();
  for (let i = 0; i < 3; i++) e.registerOffload(); // 1+9+3 = 13
  e.observeOffload(true); // 14
  for (let i = 0; i < 6; i++) e.registerOffload(); // 20
  assert.equal(e.offloadDiscounts, 0);
  e.registerOffload(); // 21st trial: discount 1 applies (scale 19/20)
  assert.equal(e.offloadDiscounts, 1);
  const afterDiscount = e.getOffloadPrior();
  const betaBefore = e.offloadBeta;
  assert.ok(e.archiveMisses === 0);
  e.registerReread(0); // registered at discount 0, one discount intervened
  assert.ok(e.getOffloadPrior() > afterDiscount);
  assert.ok(e.offloadBeta < betaBefore);
  assert.ok(e.offloadAlpha > 2);
  assert.ok(e.getOffloadPrior() > prior / 2);
  // Latest ignores register/reread.
  const l = new SessionEstimators("latest");
  assert.equal(l.registerOffload(), undefined);
  l.registerOffload();
  assert.equal(l.getOffloadPrior(), 0.1);
  assert.equal(l.offloadDiscounts, 0);
});

test("experimental carry steps adapt from compaction intervals and stay bounded", () => {
  const p = new PolicyController({ usableWindow: 1000000, rates, preset: "experimental" });
  assert.equal(p.getCarrySteps(), 10);
  for (let i = 0; i < 40; i++) p.est.observeStep(10000 + i, 12000);
  p.onCompacted({ kind: "fold", pool: "fold", removedTokens: 100, summaryTokens: 10 });
  assert.ok(p.getCarrySteps() > 10);
  p.est.observeCompaction({ kind: "fold", pool: "done", removedTokens: 100, summaryTokens: 10 });
  for (let i = 0; i < 50; i++) {
    for (let j = 0; j < 200; j++) p.est.observeStep(1000 + j, 12000);
    p.est.observeCompaction({ kind: "fold", pool: "done", removedTokens: 100, summaryTokens: 10 });
  }
  assert.ok(p.getCarrySteps() <= POLICY_PRIORS.MAX_CARRY_STEPS);
  // latest carry steps follow tau directly.
  const l = new PolicyController({ usableWindow: 1000000, rates, preset: "latest" });
  assert.equal(l.getCarrySteps(), Math.round(POLICY_PRIORS.INIT_REUSE_TAU));
});

test("experimental misses decay each turn; quiet turns recover tau", () => {
  const e = new SessionEstimators("experimental");
  e.observeReuse(10, true);
  const peak = e.getTau();
  e.onUserTurn();
  assert.equal(e.getTau(), peak);
  assert.equal(e.archiveMisses, POLICY_PRIORS.ARCHIVE_FEEDBACK_DECAY);
  e.onUserTurn();
  assert.ok(e.getTau() < peak);
});
