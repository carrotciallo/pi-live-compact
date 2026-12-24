// Penro Loop policy core, ported from dsh-live-compact 1.2.0/1.2.1/1.3.0
// (penro-presets.js / penro-rates.js / penro-estimators.js /
// penro-policy.js, plus hybridSettings from settings.js).
//
// The Penro strategy code itself is derived from Penro Loop v1.1.0 by
// Xiangjin Xie (muzhi-xie/penro-loop), Apache-2.0 — see upstream's
// NOTICE and LICENSE-PENRO. This file is a line-by-line TypeScript
// transcription of the upstream modules; the only Pi-side change is
// that hybridSettings reads its config layer from the environment
// (Pi extensions have no host config object — see PORTING.md #63).

// ---------------------------------------------------------------------------
// penro-presets.js
// ---------------------------------------------------------------------------

export const DEFAULT_ACTIVE_WORK_HYSTERESIS = 2;

export const lightModel = { preset: "latest", lambda: 2, fidelityContract: true };

export const fidelityContract = [
  "Preserve the latest request and all binding constraints.",
  "Keep exact names, numbers, units and source references.",
  "Distinguish observations from assumptions and proposals.",
  "Record unresolved questions, failures and next actions.",
  "Check original evidence before correcting a fact.",
].join("\n");

export type PenroPreset = "latest" | "paper-v1" | "experimental";

export function resolvePreset(value: string | undefined = process.env.PENRO_PRESET ?? "latest"): PenroPreset {
  if (value === "vnext") return "latest";
  if (value === "latest" || value === "paper-v1" || value === "experimental") return value;
  throw Error("Unknown preset. Choose latest, vnext, experimental or paper-v1.");
}

/** Pi runtime preset selector: reads SPINE_PENRO_PRESET, falling back to latest on unset/blank/unknown values. */
export function runtimePreset(env: Record<string, string | undefined> = process.env): PenroPreset {
  try {
    return resolvePreset(env.SPINE_PENRO_PRESET ?? "latest");
  } catch {
    return "latest";
  }
}

export interface PolicySettings {
  preset: PenroPreset;
  lambda: number;
  activeWorkHysteresis: number;
  rentCost?: RentCostFn;
}

export type RentCostFn = (input: {
  pool: string;
  inputTokens: number;
  savedTokens: number;
  usableWindow: number;
}) => number;

export function policySettings(options: {
  preset?: string;
  lambda?: number;
  conservatism?: number;
  rentCost?: RentCostFn;
  activeWorkHysteresis?: number;
}): PolicySettings {
  const preset = resolvePreset(options.preset);
  if (preset === "paper-v1")
    return { preset, lambda: 1, activeWorkHysteresis: DEFAULT_ACTIVE_WORK_HYSTERESIS, rentCost: undefined };
  const { lambda, conservatism, rentCost, activeWorkHysteresis = DEFAULT_ACTIVE_WORK_HYSTERESIS } = options;
  if (!Number.isFinite(activeWorkHysteresis) || activeWorkHysteresis <= 0)
    throw Error("Invalid activeWorkHysteresis: expected a positive finite number");
  if (lambda !== undefined && conservatism !== undefined && lambda !== conservatism)
    throw Error("Conflicting conservatism and lambda");
  const multiplier = conservatism ?? lambda ?? 1;
  if (!Number.isFinite(multiplier) || multiplier <= 0) throw Error("Invalid conservatism");
  if (rentCost !== undefined && typeof rentCost !== "function") throw Error("Invalid rentCost");
  return { preset, lambda: multiplier, activeWorkHysteresis, rentCost };
}

// ---------------------------------------------------------------------------
// penro-rates.js — [uncachedIn, cachedIn, output] per 1M
// ---------------------------------------------------------------------------

/** Built-in reference cards: standard USD per million text tokens [input, cache read, output].
 * Host-supplied priceRates or cost always take precedence.
 * DeepSeek uses off-peak rates. Pass actual host prices for unlisted models or other tiers. */
const MODEL_CATALOG: Record<string, { rates: [number, number, number]; pricingCliffTokens?: number }> = {
  "gpt-5.4": { rates: [2.5, 0.25, 15], pricingCliffTokens: 272000 },
  // DSH bundled pi-ai reference cards (zai, opencode-go, openrouter).
  "glm-5.3": { rates: [1.4, 0.26, 4.4] },
  "glm-5.3-flash": { rates: [0.15, 0.03, 0.5] },
  "qwen3.8-flash": { rates: [0.15, 0.016, 0.47] },
  hy3: { rates: [0.14, 0.035, 0.58] },
  "hy4-preview": { rates: [0.834, 0.042, 2.501] },
  "step-3.7-flash": { rates: [0.2, 0.04, 1.15] },
  "claude-opus-4-6": { rates: [5, 0.5, 25] },
  "claude-opus-4-7": { rates: [5, 0.5, 25] },
  "gpt-5.4-mini": { rates: [0.75, 0.075, 4.5] },
  "gpt-4.1-mini": { rates: [0.4, 0.1, 1.6] },
  "gpt-4o": { rates: [2.5, 1.25, 10] },
  "claude-sonnet-4-5": { rates: [3, 0.3, 15] },
  "claude-sonnet-4-6": { rates: [3, 0.3, 15] },
  "gemini-2.5-flash-lite": { rates: [0.1, 0.01, 0.4] },
  "gemini-2.5-flash": { rates: [0.3, 0.03, 2.5] },
  "gemini-2.5-pro": { rates: [1.25, 0.125, 10], pricingCliffTokens: 200000 },
  "deepseek-flash": { rates: [0.15, 0.003, 0.6] },
  "deepseek-v4-flash": { rates: [0.15, 0.003, 0.6] },
  "deepseek-v4.1-flash": { rates: [0.15, 0.003, 0.6] },
  "deepseek-v4-pro": { rates: [0.66, 0.022, 1.98] },
};

// Strict calendar/preview snapshot suffixes: YYYY-MM-DD, YYYYMMDD, preview/exp-MM-DD, or MMDD.
const SNAPSHOT_SUFFIX =
  /-(?:20\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])|20\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])|(?:preview|exp)-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])|(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01]))$/;

export function normalizeModelId(model: string | undefined | null): string {
  const bare = model?.toLowerCase().split("/").at(-1) ?? "";
  if (!bare || Object.hasOwn(MODEL_CATALOG, bare)) return bare;
  return bare.replace(SNAPSHOT_SUFFIX, "");
}

export function resolvePricingCliff(model: string | undefined | null): number | undefined {
  const key = normalizeModelId(model);
  return Object.hasOwn(MODEL_CATALOG, key) ? MODEL_CATALOG[key].pricingCliffTokens : undefined;
}

export interface HostCost {
  input?: number;
  cacheRead?: number;
  output?: number;
  cacheWrite?: number;
}

export function resolvePriceRates(
  model: string | undefined | null,
  explicit?: number[] | null,
  cost?: HostCost | null,
): [number, number, number] {
  const valid = (p: number[]) => p.length === 3 && p.every((n) => Number.isFinite(n) && n >= 0) && p[1] > 0 && p[0] >= p[1];
  if (explicit) {
    if (!valid(explicit)) throw Error("Invalid priceRates");
    return [...explicit] as [number, number, number];
  }
  if (cost) {
    const host = [cost.input, cost.cacheRead, cost.output] as number[];
    if (valid(host)) return host as [number, number, number];
  }
  const key = normalizeModelId(model);

  // Only for models lacking exact cards. These are family estimates for
  // decisions, never billed rates. Explicit and host prices take precedence.
  const proxy = /^step-5\b/.test(key)
    ? "step-3.7-flash"
    : /^(?:tencent-)?hy4\b/.test(key)
      ? "hy4-preview"
      : undefined;
  const card = Object.hasOwn(MODEL_CATALOG, key) ? MODEL_CATALOG[key] : proxy ? MODEL_CATALOG[proxy] : undefined;
  return card ? [...card.rates] as [number, number, number] : [10, 1, 50];
}

// ---------------------------------------------------------------------------
// settings.js — hybrid (Penro) settings layer
// ---------------------------------------------------------------------------

export const HYBRID_DEFAULTS = Object.freeze({
  localCut: true, ingressOffload: true, ingressMinTokens: 0, stageFold: true, foldConservatism: "auto" as string | number,
});

const plain = (value: unknown): unknown =>
  value && typeof value === "object" && typeof (value as { get?: unknown }).get === "function"
    ? (value as { get: () => unknown }).get()
    : value;

const finite = (value: unknown): number | undefined => {
  const source = plain(value);
  if (typeof source !== "number" && typeof source !== "string") return undefined;
  if (typeof source === "string" && !source.trim()) return undefined;
  const number = Number(source);
  return Number.isFinite(number) ? number : undefined;
};

function bool(cfgVal: unknown, envVal: string | undefined, fallback: boolean): boolean {
  const value = plain(cfgVal);
  if (typeof value === "boolean") return value;
  if (typeof envVal === "string") {
    if (/^(?:0|false|off|no)$/i.test(envVal.trim())) return false;
    if (/^(?:1|true|on|yes)$/i.test(envVal.trim())) return true;
  }
  return fallback;
}

export interface HybridSettings {
  localCut: boolean;
  ingressOffload: boolean;
  ingressMinTokens: number;
  stageFold: boolean;
  foldConservatism: string | number;
}

export function hybridSettings(
  config: Record<string, unknown> = {},
  env: Record<string, string | undefined> = process.env,
): HybridSettings {
  const floor = finite(config.ingressMinTokens) ?? finite(env?.SPINE_INGRESS_MIN_TOKENS);
  const mode = plain(config.foldConservatism) as string | number;
  return {
    localCut: bool(config.localCut, env?.SPINE_LOCAL_CUT, true),
    ingressOffload: bool(config.ingressOffload, env?.SPINE_INGRESS_OFFLOAD, true),
    ingressMinTokens: Number.isSafeInteger(floor) && (floor as number) >= 0 ? (floor as number) : HYBRID_DEFAULTS.ingressMinTokens,
    stageFold: bool(config.stageFold, env?.SPINE_STAGE_FOLD, true),
    foldConservatism: ["light", "standard"].includes(mode as string) || (Number.isFinite(mode) && (mode as number) > 0) ? mode : "auto",
  };
}

// Pi has no host config object: the config layer of hybridSettings is fed
// from the environment, so SPINE_FOLD_CONSERVATISM carries the one
// upstream setting that otherwise only exists as a config key.
export function piHybridSettings(env: Record<string, string | undefined> = process.env): HybridSettings {
  const raw = env?.SPINE_FOLD_CONSERVATISM;
  const mode = raw !== undefined && raw.trim() !== "" && Number.isFinite(Number(raw)) && Number(raw) > 0 ? Number(raw) : raw;
  return hybridSettings(mode === undefined ? {} : { foldConservatism: mode }, env);
}

// ---------------------------------------------------------------------------
// penro-estimators.js — Bounded Cold-Start & Online-Adaptive Estimators
// (empirical cold-start priors, online smoothing, Winsorization, and
// strict [min, max] anti-oscillation clamps, away from decision logic)
// ---------------------------------------------------------------------------

export const POLICY_PRIORS = {
  // --- [Empirical Cold-Start Prior & Anti-Oscillation Bounds] ---
  INIT_REUSE_TAU: 10, // cold-start reuse horizon in steps (p50=6-7 => exp(-7/10)=0.5)
  TAU_MIN: 4, // lower bound on reuse horizon (prevents collapsing on tiny bursts)
  TAU_MAX: 40, // upper bound on reuse horizon (prevents outlier lockup)
  TAU_MAX_STEP_DELTA: 8, // max single-update step change in tau (anti-oscillation damping)
  EWMA_TAU_ALPHA: 0.25, // smooth online adaptation rate for tau
  ARCHIVE_FEEDBACK_DECAY: 0.9,
  ARCHIVE_MISS_BOOST: 1.35, // upward tau nudge when model reads back a compressed archive entry
  MAX_CARRY_STEPS: 128, // upper bound on experimental carrySteps (1.3.0)

  INIT_STEP_DELTAS: [480, 915, 1584, 2024], // measured p50/p75/p90/p95 step sizes
  DELTA_WINDOW_LEN: 20, // sliding window size for online step-size quantiles

  INIT_OFFLOAD_ALPHA: 1, // Beta-Binomial cold-start alpha (q0 = 1/(1+9) = 0.10; measured Coding 1.2%, Conversation-Discount 14.6%)
  INIT_OFFLOAD_BETA: 9, // Beta-Binomial cold-start beta
  OFFLOAD_MAX_EFFECTIVE_N: 20, // sliding effective sample cap (prevents late-session freeze)
  DEFAULT_PREVIEW_TOKENS: 650,
  PREVIEW_METADATA_FLOOR_TOKENS: 90,
  DEFAULT_RELOAD_SLICE_TOKENS: 1000,
  MIN_PAYBACK_CALLS: 20,
  PAYBACK_TAU_MULT: 3,
  ERROR_INGRESS_FLOOR_TOKENS: 8000,
  OFFLOAD_Q_MAX: 0.85, // upper bound on offload re-read probability

  INIT_COMPACT_OUT: 1000, // cold-start compaction output tokens
  COMPACT_OUT_MIN: 300, // lower bound on expected compaction output
  COMPACT_OUT_MAX: 4500, // upper bound on expected compaction output
  INIT_SUMMARY_RATIO: 0.08, // cold-start summary compression ratio
  SUMMARY_RATIO_MIN: 0.03, // lower bound (pure-delete never pulls ratio to 0)
  SUMMARY_RATIO_MAX: 0.35, // upper bound on summary retention ratio
  INIT_FOLD_RATIO: 0.4, // cold-start summary fold retention ratio
  FOLD_RATIO_MIN: 0.15, // lower bound on fold retention ratio
  FOLD_RATIO_MAX: 0.7, // upper bound on fold retention ratio
  EWMA_RATIO_ALPHA: 0.3, // online adaptation rate for compaction output/ratios

  // --- [Exact Price Accounting] ---
  ACTIVE_SKI_RENTAL_MULT: DEFAULT_ACTIVE_WORK_HYSTERESIS, // mid-stage cost multiplier (paired with forward-payoff sliver filter)
  DEFAULT_CLIFF_MULT: 2, // default pricing-cliff multiplier (2x above cliff)
  ROUNDTRIP_IN_TOKENS: 400, // tool-call input overhead for one re-read round trip
  ROUNDTRIP_OUT_TOKENS: 350, // tool-call output+reasoning overhead (measured median 262-611 across Coding/Conversation)
  SUFFIX_TEXT_TOKENS: 600, // post-compaction assistant text rewrite overhead
  USER_TURN_PADDING: 400, // user-turn token arrival padding for physical braking

  // --- [Physical Engineering Cap] ---
  DEFAULT_READ_HARD_CAP: 12000, // single max tool-read physical cap
  MAX_BRAKING_READS: 2, // braking margin ceiling = 2 * readHardCap (24K) even under anomalies
  MAX_BRAKING_FRACTION: 0.35, // physical cap so braking margin never exceeds 35% of tiny windows
  BRAKING_P90_MULT: 2, // 2x high-quantile burst step for physical braking
  FOLD_OUTPUT_CAP: 4500, // max single merged summary output tokens
};

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

export interface CompactionObservation {
  kind?: string;
  pool?: string;
  removedTokens: number;
  summaryTokens: number;
  compactionOutputTokens?: number;
  removedSummaryTokens?: number;
}

/**
 * Self-contained online estimator bank with strict [min, max] bounds and Winsorization.
 * Zero knowledge of policy rules or deletion guards.
 */
export class SessionEstimators {
  tau = POLICY_PRIORS.INIT_REUSE_TAU;
  baseTau = POLICY_PRIORS.INIT_REUSE_TAU;
  deltas: number[] = [...POLICY_PRIORS.INIT_STEP_DELTAS];
  offloadAlpha = POLICY_PRIORS.INIT_OFFLOAD_ALPHA;
  offloadBeta = POLICY_PRIORS.INIT_OFFLOAD_BETA;
  ewmaCompactOut = POLICY_PRIORS.INIT_COMPACT_OUT;
  ewmaSummaryRatio = POLICY_PRIORS.INIT_SUMMARY_RATIO;
  ewmaFoldRatio = POLICY_PRIORS.INIT_FOLD_RATIO;
  prevLatest: number | undefined;
  stageCalls = 0;
  doneCompactions = 0;
  archiveMisses = 0;

  paper: boolean;
  experimental: boolean;
  missedThisTurn = false;
  mixedRatio = POLICY_PRIORS.INIT_FOLD_RATIO;
  carrySteps = 10;
  intervalSteps = 0;
  offloadDiscounts = 0;

  constructor(preset?: string) {
    const resolved = resolvePreset(preset);
    this.paper = resolved === "paper-v1";
    this.experimental = resolved === "experimental";
  }

  getCarrySteps(): number {
    return Math.round(this.experimental ? this.carrySteps : this.tau);
  }

  // Each offload contributes one trial. A late success changes its outcome in place.
  registerOffload(): number | undefined {
    if (!this.experimental) return undefined;
    this.observeOffload(false);
    return this.offloadDiscounts;
  }
  registerReread(registeredAt: number = this.offloadDiscounts): void {
    if (!this.experimental) return;
    // Transfer only the original trial's remaining weight after intervening discounts.
    const cap = POLICY_PRIORS.OFFLOAD_MAX_EFFECTIVE_N;
    if (!Number.isFinite(registeredAt) || registeredAt > this.offloadDiscounts) return;
    const weight = Math.min(this.offloadBeta, ((cap - 1) / cap) ** (this.offloadDiscounts - registeredAt));
    this.offloadBeta -= weight;
    this.offloadAlpha += weight;
  }

  getTau(): number {
    return this.tau;
  }
  getDonePaybackTau(): number {
    return this.baseTau;
  }
  getCompactOut(): number {
    return this.ewmaCompactOut;
  }
  getSummaryRatio(): number {
    return this.ewmaSummaryRatio;
  }
  getFoldRatio(): number {
    return this.ewmaFoldRatio;
  }
  getDoneMissRate(): number {
    if (this.experimental) return Math.min(3.0, this.archiveMisses / Math.max(1, this.doneCompactions));
    return this.archiveMisses === 0
      ? 0
      : Math.min(3.0, this.archiveMisses / Math.min(4, Math.max(1, this.doneCompactions)));
  }

  getOffloadPrior(): number {
    const total = this.offloadAlpha + this.offloadBeta;
    const raw = this.offloadAlpha / total;
    const uncertaintyFloor = 1 / (Math.min(POLICY_PRIORS.OFFLOAD_MAX_EFFECTIVE_N, total) + 2);
    return clamp(Math.max(raw, uncertaintyFloor), uncertaintyFloor, POLICY_PRIORS.OFFLOAD_Q_MAX);
  }

  onUserTurn(): void {
    this.stageCalls = 0;
    if (this.experimental) {
      if (!this.missedThisTurn)
        this.tau = this.baseTau + (this.tau - this.baseTau) * POLICY_PRIORS.ARCHIVE_FEEDBACK_DECAY;
      this.decayFeedback();
    }
    this.missedThisTurn = false;
  }

  decayFeedback(): void {
    // Half-life of about seven turns or completed-work compactions.
    this.archiveMisses *= POLICY_PRIORS.ARCHIVE_FEEDBACK_DECAY;
    this.doneCompactions *= POLICY_PRIORS.ARCHIVE_FEEDBACK_DECAY;
  }

  resetStepBaseline(): void {
    this.prevLatest = undefined;
  }

  onSurfaceDelta(deltaTokens: number): void {
    if (this.prevLatest !== undefined) this.prevLatest = Math.max(0, this.prevLatest + deltaTokens);
  }

  observeStep(latestTokens: number, readHardCap: number): void {
    this.intervalSteps++;
    this.stageCalls += 1;
    if (this.prevLatest !== undefined) {
      const delta = latestTokens - this.prevLatest;
      if (delta > 0) {
        // Winsorize single-step outlier at readHardCap
        this.deltas.push(Math.min(readHardCap, delta));
        if (this.deltas.length > POLICY_PRIORS.DELTA_WINDOW_LEN) this.deltas.shift();
      }
    }
    this.prevLatest = latestTokens;
  }

  /** Online adaptation of reuse horizon tau with Winsorization, rate damping, and [TAU_MIN, TAU_MAX] clamp. */
  observeReuse(distanceSteps: number, isArchiveMiss = false): void {
    if (isArchiveMiss) {
      if (this.experimental && this.missedThisTurn) return;
      this.missedThisTurn = true;
      this.archiveMisses++;
    }
    if (distanceSteps <= 0) return;
    const stageBounded =
      !isArchiveMiss && this.stageCalls > 0 ? Math.min(distanceSteps, this.stageCalls) : distanceSteps;
    // Winsorize single-sample outlier before mapping to tau
    const winsorized = Math.min(POLICY_PRIORS.TAU_MAX, stageBounded);
    const mapped = winsorized / Math.LN2;
    const target = isArchiveMiss ? this.tau * POLICY_PRIORS.ARCHIVE_MISS_BOOST : mapped;
    const rawNext = POLICY_PRIORS.EWMA_TAU_ALPHA * target + (1 - POLICY_PRIORS.EWMA_TAU_ALPHA) * this.tau;
    const dampedDelta = clamp(
      rawNext - this.tau,
      -POLICY_PRIORS.TAU_MAX_STEP_DELTA,
      POLICY_PRIORS.TAU_MAX_STEP_DELTA,
    );
    this.tau = clamp(this.tau + dampedDelta, POLICY_PRIORS.TAU_MIN, POLICY_PRIORS.TAU_MAX);
    if (!isArchiveMiss) {
      const rawBase = POLICY_PRIORS.EWMA_TAU_ALPHA * mapped + (1 - POLICY_PRIORS.EWMA_TAU_ALPHA) * this.baseTau;
      const baseDelta = clamp(
        rawBase - this.baseTau,
        -POLICY_PRIORS.TAU_MAX_STEP_DELTA,
        POLICY_PRIORS.TAU_MAX_STEP_DELTA,
      );
      this.baseTau = clamp(this.baseTau + baseDelta, POLICY_PRIORS.TAU_MIN, POLICY_PRIORS.TAU_MAX);
    }
  }

  /** Beta-Binomial update with strict effective sample cap <= OFFLOAD_MAX_EFFECTIVE_N (20). */
  observeOffload(reread: boolean): void {
    const total = this.offloadAlpha + this.offloadBeta;
    if (total + 1 > POLICY_PRIORS.OFFLOAD_MAX_EFFECTIVE_N) {
      const scale = (POLICY_PRIORS.OFFLOAD_MAX_EFFECTIVE_N - 1) / total;
      if (this.experimental) this.offloadDiscounts++;
      this.offloadAlpha *= scale;
      this.offloadBeta *= scale;
    }
    if (reread) this.offloadAlpha += 1;
    else this.offloadBeta += 1;
  }

  /** Updates compaction output & ratios; ignores pure-delete (summaryTokens=0) so ratios never collapse to 0. */
  observeCompaction(obs: CompactionObservation): void {
    if (this.experimental && this.intervalSteps > 0) {
      this.carrySteps = 0.7 * this.carrySteps + 0.3 * Math.min(POLICY_PRIORS.MAX_CARRY_STEPS, this.intervalSteps);
      this.intervalSteps = 0;
    }
    if (
      (obs.removedTokens !== 0 || obs.summaryTokens !== 0) &&
      (obs.pool === "done" || (obs.kind === "append" && !obs.pool))
    ) {
      if (this.experimental) this.decayFeedback();
      this.doneCompactions++;
    }
    const outTok = obs.compactionOutputTokens ?? obs.summaryTokens;
    if (obs.kind !== "delete" && outTok > 0 && !(!this.paper && obs.kind === "fold")) {
      const clampedOut = clamp(outTok, POLICY_PRIORS.COMPACT_OUT_MIN, POLICY_PRIORS.COMPACT_OUT_MAX);
      this.ewmaCompactOut = clamp(
        POLICY_PRIORS.EWMA_RATIO_ALPHA * clampedOut + (1 - POLICY_PRIORS.EWMA_RATIO_ALPHA) * this.ewmaCompactOut,
        POLICY_PRIORS.COMPACT_OUT_MIN,
        POLICY_PRIORS.COMPACT_OUT_MAX,
      );
    }
    if (obs.kind !== "delete" && obs.removedTokens > 0 && obs.summaryTokens > 0) {
      const ratio = obs.summaryTokens / obs.removedTokens;
      if (obs.kind === "fold") {
        // Attribute only output beyond the raw-work prediction to a piggyback fold.
        // Hosts without component counts can still distinguish mixed work by pool.
        const mixed = obs.pool === "active" || obs.pool === "done";
        const summaries = obs.removedSummaryTokens ?? (mixed ? obs.removedTokens / 2 : obs.removedTokens);
        if (!this.paper && summaries > 0 && summaries < obs.removedTokens) {
          const incremental = obs.summaryTokens - this.expectedSummaryOut(obs.removedTokens - summaries);
          const alpha = POLICY_PRIORS.EWMA_RATIO_ALPHA;
          this.mixedRatio += alpha * (clamp(incremental / summaries, 0, 2) - this.mixedRatio);
          return;
        }
        const upper = !this.paper ? 2 : POLICY_PRIORS.FOLD_RATIO_MAX;
        const clamped = clamp(ratio, POLICY_PRIORS.FOLD_RATIO_MIN, upper);
        this.ewmaFoldRatio = clamp(
          POLICY_PRIORS.EWMA_RATIO_ALPHA * clamped + (1 - POLICY_PRIORS.EWMA_RATIO_ALPHA) * this.ewmaFoldRatio,
          POLICY_PRIORS.FOLD_RATIO_MIN,
          upper,
        );
      } else {
        const clamped = clamp(ratio, POLICY_PRIORS.SUMMARY_RATIO_MIN, POLICY_PRIORS.SUMMARY_RATIO_MAX);
        this.ewmaSummaryRatio = clamp(
          POLICY_PRIORS.EWMA_RATIO_ALPHA * clamped + (1 - POLICY_PRIORS.EWMA_RATIO_ALPHA) * this.ewmaSummaryRatio,
          POLICY_PRIORS.SUMMARY_RATIO_MIN,
          POLICY_PRIORS.SUMMARY_RATIO_MAX,
        );
      }
    }
  }

  getStepStats(): { gMean: number; gP90: number; gMax: number } {
    const sorted = [...this.deltas].sort((a, b) => a - b);
    const n = sorted.length;
    return {
      gMean: sorted.reduce((s, v) => s + v, 0) / n,
      gP90: sorted[Math.min(n - 1, Math.floor(0.9 * n))],
      gMax: sorted[n - 1],
    };
  }

  /** Strictly bounded braking margin: [min(readHardCap, 0.35*W), min(2*readHardCap, 0.35*W)]. */
  getBrakingMargin(usableWindow: number, readHardCap: number): number {
    const { gP90, gMax } = this.getStepStats();
    const winCap = Math.round(POLICY_PRIORS.MAX_BRAKING_FRACTION * usableWindow);
    const upperCap = Math.min(winCap, POLICY_PRIORS.MAX_BRAKING_READS * readHardCap);
    const lowerFloor = Math.min(upperCap, readHardCap);
    const raw =
      Math.max(Math.round(POLICY_PRIORS.BRAKING_P90_MULT * gP90), gMax) + POLICY_PRIORS.USER_TURN_PADDING;
    return clamp(raw, lowerFloor, upperCap);
  }

  expectedSummaryOut(removedTokens: number): number {
    return Math.min(POLICY_PRIORS.COMPACT_OUT_MAX, Math.round(removedTokens * this.ewmaSummaryRatio));
  }

  expectedFoldOut(summaryTokens: number, mixed = false): number {
    const ratio = mixed && !this.paper ? this.mixedRatio : this.ewmaFoldRatio;
    return Math.min(POLICY_PRIORS.FOLD_OUTPUT_CAP, Math.round(summaryTokens * ratio));
  }
}

// ---------------------------------------------------------------------------
// penro-policy.js — Unified Expected-Value Context Policy Core
// Layer 1: pure objective topology partition. Layer 2: expected-value
// economics + physical safety valve. Layer 3: obedient view & guard.
// ---------------------------------------------------------------------------

/** [Exact Price Accounting] Cache-equivalent cost of 1 compaction turn + suffix KV cache rewrite. */
export function computeFixedCompactionCost(
  rates: number[],
  cacheWriteMultiplier: number,
  inputAfter: number,
  compactOutputTokens: number,
  suffixRewriteTokens: number,
): number {
  const [rIn, rCached, rOut] = rates;
  const rC = Math.max(1e-9, rCached);
  const kOut = rOut / rC;
  const kRewrite = Math.max(0, (rIn * cacheWriteMultiplier - rCached) / rC);
  return Math.max(
    1,
    Math.round(Math.max(0, inputAfter) + kOut * compactOutputTokens + kRewrite * suffixRewriteTokens),
  );
}

/** [Exact Price Accounting] Cache-equivalent cost of 1 re-read round trip (plus reloading itemTokens). */
export function computeReworkCost(
  rates: number[],
  cacheWriteMultiplier: number,
  latestTokens: number,
  itemTokens = 0,
): number {
  const [rIn, rCached, rOut] = rates;
  const rC = Math.max(1e-9, rCached);
  const kOut = rOut / rC;
  const kIn = (rIn * cacheWriteMultiplier) / rC;
  const kRewrite = Math.max(0, kIn - 1);
  return Math.max(
    1,
    Math.round(
      Math.max(0, latestTokens) +
        kOut * POLICY_PRIORS.ROUNDTRIP_OUT_TOKENS +
        kRewrite * POLICY_PRIORS.ROUNDTRIP_IN_TOKENS +
        kIn * Math.max(0, itemTokens),
    ),
  );
}

export function measuredPreviewFloorBase(actualPreviewTokens: number, contentPreviewTokens?: number): number {
  return contentPreviewTokens !== undefined
    ? Math.max(actualPreviewTokens, contentPreviewTokens + POLICY_PRIORS.PREVIEW_METADATA_FLOOR_TOKENS)
    : actualPreviewTokens;
}

/** [Exact Price Accounting] Optimal bash ingress offload threshold with exact carryFactor = rIn*cw/rC + carryCalls. */
export function shouldOffloadMeasuredIngress(
  rates: number[],
  cacheWriteMultiplier: number,
  latestTokens: number,
  carryCalls: number,
  totalTokens: number,
  actualPreviewTokens: number,
  qOffload: number,
  readHardCap: number,
  contentPreviewTokens?: number,
): boolean {
  const D = totalTokens - actualPreviewTokens;
  if (D <= 0) return false;
  const floorBase = measuredPreviewFloorBase(actualPreviewTokens, contentPreviewTokens);
  if (totalTokens < 2 * floorBase) return false;
  const kRt = computeReworkCost(rates, cacheWriteMultiplier, latestTokens, Math.min(totalTokens, readHardCap));
  const rC = Math.max(1e-9, rates[1]);
  const carryFactor = (rates[0] * cacheWriteMultiplier) / rC + Math.max(0, carryCalls);
  return D * carryFactor > Math.max(0, Math.min(1, qOffload)) * kRt;
}

export function computeBashIngressThreshold(
  rates: number[],
  cacheWriteMultiplier: number,
  latestTokens: number,
  carryCalls: number,
  previewTokens: number,
  qOffload: number = POLICY_PRIORS.INIT_OFFLOAD_ALPHA /
    (POLICY_PRIORS.INIT_OFFLOAD_ALPHA + POLICY_PRIORS.INIT_OFFLOAD_BETA),
  readHardCap: number = POLICY_PRIORS.DEFAULT_READ_HARD_CAP,
): number {
  const [rIn, rCached] = rates;
  const rC = Math.max(1e-9, rCached);
  const kRt = computeReworkCost(
    rates,
    cacheWriteMultiplier,
    latestTokens,
    POLICY_PRIORS.DEFAULT_RELOAD_SLICE_TOKENS,
  );
  const carryFactor = (rIn * cacheWriteMultiplier) / rC + Math.max(0, carryCalls);
  const raw = previewTokens + (Math.max(0, Math.min(1, qOffload)) * kRt) / Math.max(1e-9, carryFactor);
  return Math.min(readHardCap, Math.max(2 * previewTokens, Math.round(raw)));
}

// ============================================================================
// LAYER 1: PURE OBJECTIVE INVENTORY (zero thresholds, zero tail cutoffs)
// ============================================================================

export interface PenroNode {
  id: string;
  kind: "user" | "work" | "summary";
  complete: boolean;
  tokens: number;
}

export interface Inventory {
  completedNodes: PenroNode[];
  activeWorkNodes: PenroNode[];
  summaryNodes: PenroNode[];
  completedTokens: number;
  activeTotalTokens: number;
  summaryTokens: number;
  summaryCount: number;
  postDoneNonWorkTokens: number;
  postSummarySuffixTokens: number;
}

export function inventoryContext(nodes: PenroNode[]): Inventory {
  let activeUserIdx = -1;
  for (let i = nodes.length - 1; i >= 0; i--) {
    if (nodes[i].kind === "user") {
      activeUserIdx = i;
      break;
    }
  }

  const completedNodes: PenroNode[] = [];
  const activeWorkNodes: PenroNode[] = [];
  const summaryNodes: PenroNode[] = [];
  let firstSummaryIdx = -1;
  let firstCompletedIdx = -1;

  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (!n.complete) continue;
    if (n.kind === "summary") {
      summaryNodes.push(n);
      if (firstSummaryIdx < 0) firstSummaryIdx = i;
    } else if (n.kind === "work") {
      if (activeUserIdx >= 0 && i < activeUserIdx) {
        completedNodes.push(n);
        if (firstCompletedIdx < 0) firstCompletedIdx = i;
      } else {
        activeWorkNodes.push(n);
      }
    }
  }

  let postSummarySuffixTokens = 0;
  if (firstSummaryIdx >= 0) {
    for (let i = firstSummaryIdx + 1; i < nodes.length; i++) {
      if (nodes[i].kind !== "summary") postSummarySuffixTokens += nodes[i].tokens;
    }
  }

  // Kept non-work tokens (prior/active users, receipts, summaries) sitting after completedNodes[0]
  let postDoneNonWorkTokens = 0;
  const startNonWork = firstCompletedIdx >= 0 ? firstCompletedIdx + 1 : Math.max(0, activeUserIdx);
  for (let i = startNonWork; i < nodes.length; i++) {
    if (nodes[i].kind !== "work") postDoneNonWorkTokens += nodes[i].tokens;
  }

  return {
    completedNodes,
    activeWorkNodes,
    summaryNodes,
    completedTokens: completedNodes.reduce((s, n) => s + n.tokens, 0),
    activeTotalTokens: activeWorkNodes.reduce((s, n) => s + n.tokens, 0),
    summaryTokens: summaryNodes.reduce((s, n) => s + n.tokens, 0),
    summaryCount: summaryNodes.length,
    postDoneNonWorkTokens,
    postSummarySuffixTokens,
  };
}

// ============================================================================
// LAYER 2: UNIFIED EXPECTED-VALUE DECISION CORE
// ============================================================================

export interface PolicyConfig {
  usableWindow: number;
  rates: number[];
  cliff?: number;
  cliffMultiplier?: number;
  readHardCapTokens?: number;
  cacheWriteMultiplier?: number;
  preset?: string;
  lambda?: number;
  conservatism?: number;
  rentCost?: RentCostFn;
  activeWorkHysteresis?: number;
}

export interface CompactedEvent extends CompactionObservation {
  kind: string;
  removedSummaryCount?: number;
}

export interface Decision {
  shouldNotify: boolean;
  mode: string;
  urgent: boolean;
  piggybackFold: boolean;
  emergencyTailRelaxed: boolean;
  tauSteps: number;
  brakingMargin: number;
  protectedCount: number;
  protectedTokens: number;
  activeOlderTokens: number;
  inventory: Inventory;
  removableTokens: number;
  candidateIds: string[];
  authorizedIds: string[];
  authorizedWorkIds: string[];
  authorizedSummaryIds: string[];
  foldOnlyAuthorized: boolean;
  allowedUpToId?: string;
  protectedTailStartId?: string;
  notice: string;
}

export class PolicyController {
  cfg: PolicyConfig;
  est: SessionEstimators;
  settings: PolicySettings;
  rentDone = 0;
  rentActive = 0;
  rentSummary = 0;
  rentMixed = 0;
  justCompacted = false;
  lastUrgentHeadroom: number | undefined;
  lastCliffHeadroom: number | undefined;
  activeSplitUnlocked = false;
  foldAuthorized = false;
  foldOnlyLatch = false;
  emergencyTailStartId: string | undefined;

  constructor(cfg: PolicyConfig) {
    this.cfg = cfg;
    this.settings = policySettings(cfg);
    this.est = new SessionEstimators(this.settings.preset);
  }

  getCarrySteps(): number {
    return this.est.getCarrySteps();
  }
  registerOffload(): number | undefined {
    return this.est.registerOffload();
  }
  registerReread(registeredAt?: number): void {
    this.est.registerReread(registeredAt);
  }

  updateConfig(cfg: PolicyConfig): void {
    const settings = policySettings({ ...cfg, preset: cfg.preset ?? this.settings.preset });
    if (settings.preset !== this.settings.preset) throw Error("Create a new controller to switch presets");
    this.settings = settings;
    if (cfg.usableWindow !== this.cfg.usableWindow) this.lastUrgentHeadroom = undefined;
    if (cfg.cliff !== this.cfg.cliff) this.lastCliffHeadroom = undefined;
    this.cfg = cfg;
  }

  updateRates(rates: number[]): void {
    this.cfg = { ...this.cfg, rates };
  }

  getCompactOut(): number {
    return this.est.getCompactOut();
  }
  getActiveRent(): number {
    return this.rentActive;
  }
  getReuseTau(): number {
    return this.est.getTau();
  }
  getOffloadPrior(): number {
    return this.est.getOffloadPrior();
  }
  getSummaryRatio(): number {
    return this.est.getSummaryRatio();
  }

  onUserTurn(): void {
    this.est.onUserTurn();
    this.foldOnlyLatch = false;
    this.rentActive = 0;
    this.activeSplitUnlocked = false;
    this.emergencyTailStartId = undefined;
    this.lastCliffHeadroom = undefined;
  }

  onReuseObserved(distanceSteps: number, isArchiveMiss = false): void {
    return this.est.observeReuse(distanceSteps, isArchiveMiss);
  }

  onOffloadOutcome(reread: boolean): void {
    this.est.observeOffload(reread);
  }

  resetStepBaseline(): void {
    this.est.resetStepBaseline();
  }

  onSurfaceDelta(deltaTokens: number): void {
    this.est.onSurfaceDelta(deltaTokens);
  }

  // A deterministic extract retires only the rent carried by the removed work.
  onLocalWorkPruned(pool: string, remainingTokens: number, removedTokens: number): void {
    const priorTokens = remainingTokens + Math.max(0, removedTokens);
    const fraction = Math.min(1, Math.max(0, remainingTokens / Math.max(1, priorTokens)));
    if (pool === "done") this.rentDone *= fraction;
    else this.rentActive *= fraction;
  }

  onCompacted(ev: CompactedEvent): void {
    this.justCompacted = true;
    const reset =
      ev.kind === "native" || (ev.kind === "append" && ev.removedTokens === 0 && ev.summaryTokens === 0);
    if (ev.kind !== "native") this.est.observeCompaction(ev);
    else this.est.observeCompaction({ kind: "append", removedTokens: 0, summaryTokens: 0 });
    if (reset || (ev.removedSummaryCount ?? 0) > 0 || ev.kind === "fold" || ev.pool === "fold") {
      this.rentSummary = this.rentMixed = 0;
      this.foldAuthorized = false;
      this.foldOnlyLatch = false;
    }
    if (ev.pool !== "fold" && !(ev.kind === "fold" && !ev.pool)) {
      if (ev.pool === "done") {
        this.rentDone = 0;
      } else {
        this.rentDone = 0;
        this.rentActive = 0;
        this.activeSplitUnlocked = false;
        this.emergencyTailStartId = undefined;
      }
    }
    this.lastUrgentHeadroom = undefined;
    this.lastCliffHeadroom = undefined;
  }

  decide(nodes: PenroNode[], latestTokens: number): Decision {
    const postCompactionCooldown = this.justCompacted;
    this.justCompacted = false;
    const readHardCap = this.cfg.readHardCapTokens ?? POLICY_PRIORS.DEFAULT_READ_HARD_CAP;
    const cw = this.cfg.cacheWriteMultiplier ?? 1;
    this.est.observeStep(latestTokens, readHardCap);

    const inv = inventoryContext(nodes);
    const tau = this.est.getTau();
    const { gMean, gP90, gMax } = this.est.getStepStats();
    const brakingMargin = this.est.getBrakingMargin(this.cfg.usableWindow, readHardCap);

    // --- 1. Emergent Protection via Global Prefix Optimum k* = argmax(tau*D(k) - E_rework(k)) ---
    const [rInRate, rCachedRate, rOutRate] = this.cfg.rates;
    const rCEff = Math.max(1e-9, rCachedRate);
    const kInReload = (rInRate * cw) / rCEff;
    const kRewriteRate = Math.max(0, kInReload - 1);

    const nAct = inv.activeWorkNodes.length;
    let bestK = 0;
    let bestVal = 0;
    let expectedReworkActive = 0;
    let cumD = 0;
    let cumQ = 0;
    let cumReload = 0;
    for (let k = 1; k <= nAct - 1; k++) {
      const node = inv.activeWorkNodes[k - 1];
      const stepsAgo = nAct - k; // 1 for immediately preceding step
      const q = Math.exp(-stepsAgo / tau);
      const reloadTok = Math.min(node.tokens, readHardCap);
      cumD += node.tokens;
      cumQ += q;
      cumReload += q * reloadTok;
      const kRtBase = computeReworkCost(this.cfg.rates, cw, Math.max(0, latestTokens - cumD), 0);
      const eRework = Math.min(1, cumQ) * kRtBase + (kInReload + tau) * cumReload;
      const netCumD = cumD * (1 - this.est.getSummaryRatio());
      const val = tau * netCumD - eRework;
      if (val > bestVal) {
        bestVal = val;
        bestK = k;
        expectedReworkActive = eRework;
      }
    }
    const activeOlderNodes = inv.activeWorkNodes.slice(0, bestK);
    const protectedNodes = inv.activeWorkNodes.slice(bestK);
    const activeOlderTokens = activeOlderNodes.reduce((s, n) => s + n.tokens, 0);
    const protectedTokens = protectedNodes.reduce((s, n) => s + n.tokens, 0);

    // --- 2. Pure Expected-Value Economic Triggers ---
    const netDone = Math.max(0, inv.completedTokens - this.est.expectedSummaryOut(inv.completedTokens));
    const netActiveOnly = Math.max(0, activeOlderTokens - this.est.expectedSummaryOut(activeOlderTokens));
    const doneAndOlderTokens = inv.completedTokens + activeOlderTokens;
    const netDoneAndOlder = Math.max(0, doneAndOlderTokens - this.est.expectedSummaryOut(doneAndOlderTokens));
    const foldOut = this.est.expectedFoldOut(inv.summaryTokens);
    const { preset, lambda, rentCost } = this.settings;
    const netFold = inv.summaryTokens - foldOut;
    const incrementalOut =
      preset !== "paper-v1"
        ? this.est.expectedFoldOut(inv.summaryTokens, true)
        : Math.max(0, foldOut - this.est.getCompactOut());
    const mixedNet = preset !== "paper-v1" ? inv.summaryTokens - incrementalOut : netFold;
    const rent = (pool: string, savedTokens: number): number => {
      if (savedTokens <= 0) return 0;
      if (!rentCost) return savedTokens;
      const value = rentCost({
        pool,
        inputTokens: latestTokens,
        savedTokens,
        usableWindow: this.cfg.usableWindow,
      });
      if (!Number.isFinite(value) || value < 0) throw Error("Invalid rentCost result");
      return value;
    };
    const doneRent = rent("done", netDone);
    const activeRent = rent("active", netActiveOnly);
    const foldRent = rent("fold", netFold);
    const mixedRent = mixedNet === netFold ? foldRent : rent("fold", mixedNet);

    this.rentDone += doneRent;
    this.rentActive += activeRent;
    if (inv.summaryCount >= 2) {
      this.rentSummary += foldRent;
      this.rentMixed += mixedRent;
    } else {
      this.rentSummary = this.rentMixed = 0;
      this.foldAuthorized = false;
      this.foldOnlyLatch = false;
    }

    const compactOut = this.est.getCompactOut();
    const suffixDone = POLICY_PRIORS.SUFFIX_TEXT_TOKENS + inv.postDoneNonWorkTokens + inv.activeTotalTokens;
    const suffixActive = POLICY_PRIORS.SUFFIX_TEXT_TOKENS + protectedTokens;
    const cFixDone = computeFixedCompactionCost(this.cfg.rates, cw, latestTokens, compactOut, suffixDone);
    const cFixActiveAll = computeFixedCompactionCost(this.cfg.rates, cw, latestTokens, compactOut, suffixActive);
    const cFixFold =
      lambda *
      computeFixedCompactionCost(
        this.cfg.rates,
        cw,
        latestTokens,
        foldOut,
        POLICY_PRIORS.SUFFIX_TEXT_TOKENS + inv.postSummarySuffixTokens,
      );

    const maxPaybackCalls = Math.max(
      POLICY_PRIORS.MIN_PAYBACK_CALLS,
      Math.round(POLICY_PRIORS.PAYBACK_TAU_MULT * tau),
    );
    const activeTotalCost = lambda * (cFixActiveAll + Math.round(expectedReworkActive));
    const doneMissRate = this.est.getDoneMissRate();
    const expectedReworkDone =
      doneMissRate > 0
        ? Math.round(
            doneMissRate *
              computeReworkCost(
                this.cfg.rates,
                cw,
                Math.max(0, latestTokens - inv.completedTokens),
                POLICY_PRIORS.DEFAULT_RELOAD_SLICE_TOKENS,
              ),
          )
        : 0;
    const doneTotalCost = lambda * (cFixDone + expectedReworkDone);
    const donePaybackCalls = Math.max(
      POLICY_PRIORS.MIN_PAYBACK_CALLS,
      Math.round(POLICY_PRIORS.PAYBACK_TAU_MULT * this.est.getDonePaybackTau()),
    );
    const combinedRent = rentCost ? activeRent + doneRent : netDoneAndOlder;
    const doneDue =
      !postCompactionCooldown &&
      netDone > 0 &&
      this.rentDone >= doneTotalCost &&
      doneRent * donePaybackCalls >= doneTotalCost;
    const activeDue =
      !postCompactionCooldown &&
      activeOlderTokens > 0 &&
      netDoneAndOlder > 0 &&
      this.rentActive >= this.settings.activeWorkHysteresis * activeTotalCost &&
      combinedRent * maxPaybackCalls >= activeTotalCost;
    const foldDue =
      !postCompactionCooldown &&
      inv.summaryCount >= 2 &&
      netFold > 0 &&
      this.rentSummary >= cFixFold &&
      foldRent * maxPaybackCalls >= cFixFold;

    const canPiggyback = (deletedWorkTokens: number, workSuffixWithText: number): boolean => {
      if (inv.summaryCount < 2 || mixedNet <= 0) return false;
      const workNodeSuffix = Math.max(0, workSuffixWithText - POLICY_PRIORS.SUFFIX_TEXT_TOKENS);
      const extraRewrite = Math.max(0, inv.postSummarySuffixTokens - deletedWorkTokens - workNodeSuffix);
      const deltaCost = Math.round((rOutRate / rCEff) * incrementalOut + kRewriteRate * extraRewrite);
      return this.rentMixed >= lambda * Math.max(1, deltaCost);
    };

    // --- 3. Physical Hard-Window Valve vs Economic Pricing-Cliff Valve ---
    const hardHeadroom = this.cfg.usableWindow - latestTokens;
    const hardUrgent =
      hardHeadroom <= brakingMargin &&
      (this.lastUrgentHeadroom === undefined ||
        hardHeadroom <= this.lastUrgentHeadroom - Math.max(POLICY_PRIORS.USER_TURN_PADDING, Math.round(gP90)) ||
        hardHeadroom <= gMax + POLICY_PRIORS.USER_TURN_PADDING);

    const cliff = this.cfg.cliff;
    const cliffMult = this.cfg.cliffMultiplier ?? POLICY_PRIORS.DEFAULT_CLIFF_MULT;
    const cliffHeadroom = cliff !== undefined ? cliff - latestTokens : Infinity;
    const cliffEligible =
      cliff !== undefined &&
      cliff < this.cfg.usableWindow &&
      cliffMult > 1 &&
      cliffHeadroom <= brakingMargin &&
      (this.lastCliffHeadroom === undefined ||
        cliffHeadroom <= this.lastCliffHeadroom - Math.max(POLICY_PRIORS.USER_TURN_PADDING, Math.round(gP90)));

    let mode = "none";
    let selected: PenroNode[] = [];
    let protectedTailStartId: string | undefined = protectedNodes[0]?.id;
    let piggybackFold = false;
    let emergencyTailRelaxed = false;

    if (hardUrgent) {
      const neededRelief = Math.max(
        gP90,
        latestTokens - (this.cfg.usableWindow - brakingMargin) + POLICY_PRIORS.USER_TURN_PADDING,
      );
      if (netDone >= neededRelief) {
        mode = "urgent";
        selected = inv.completedNodes;
        protectedTailStartId = activeOlderNodes[0]?.id ?? protectedNodes[0]?.id;
        this.rentDone = 0;
      } else if (netDoneAndOlder >= neededRelief) {
        mode = "urgent";
        this.activeSplitUnlocked = true;
        selected = [...inv.completedNodes, ...activeOlderNodes];
        protectedTailStartId = protectedNodes[0]?.id;
        this.rentDone = 0;
        this.rentActive = 0;
      } else if (netDoneAndOlder > 0 && inv.summaryCount >= 2 && netDoneAndOlder + mixedNet >= neededRelief) {
        // Combine unprotected work + summary fold BEFORE relaxing working-memory protection!
        mode = "urgent";
        if (activeOlderTokens > 0) this.activeSplitUnlocked = true;
        selected = [...inv.completedNodes, ...activeOlderNodes];
        protectedTailStartId = protectedNodes[0]?.id;
        piggybackFold = true;
        this.foldAuthorized = true;
        this.foldOnlyLatch = false;
        this.rentDone = 0;
        this.rentActive = 0;
        this.rentSummary = this.rentMixed = 0;
      } else {
        let emergencyPool: PenroNode[] | undefined;
        let emergencyTailStart: string | undefined;
        let emergencyNet = 0;
        if (protectedNodes.length > 1) {
          const pool = [...inv.completedNodes, ...activeOlderNodes];
          let gross = doneAndOlderTokens;
          let peel = 0;
          while (peel < protectedNodes.length - 1 && gross - this.est.expectedSummaryOut(gross) < neededRelief) {
            pool.push(protectedNodes[peel]);
            gross += protectedNodes[peel].tokens;
            peel++;
          }
          const net = Math.max(0, gross - this.est.expectedSummaryOut(gross));
          if (net > 0) {
            emergencyPool = pool;
            emergencyTailStart = protectedNodes[peel]?.id;
            emergencyNet = net;
          }
        }
        if (
          inv.summaryCount >= 2 &&
          netFold >= neededRelief &&
          netFold > Math.max(emergencyNet, netDoneAndOlder)
        ) {
          mode = "fold";
          selected = inv.summaryNodes;
          this.foldAuthorized = true;
          this.rentSummary = this.rentMixed = 0;
        } else if (emergencyPool && emergencyNet > netDoneAndOlder) {
          mode = "urgent";
          emergencyTailRelaxed = true;
          this.activeSplitUnlocked = true;
          this.emergencyTailStartId = emergencyTailStart;
          selected = emergencyPool;
          protectedTailStartId = emergencyTailStart;
          this.rentDone = 0;
          this.rentActive = 0;
          if (emergencyNet < neededRelief && inv.summaryCount >= 2 && mixedNet > 0) {
            piggybackFold = true;
            this.foldAuthorized = true;
            this.rentSummary = this.rentMixed = 0;
          }
        } else if (netDoneAndOlder > 0) {
          mode = "urgent";
          if (activeOlderTokens > 0) this.activeSplitUnlocked = true;
          selected = [...inv.completedNodes, ...activeOlderNodes];
          protectedTailStartId = protectedNodes[0]?.id;
          this.rentDone = 0;
          this.rentActive = 0;
          if (netDoneAndOlder < neededRelief && inv.summaryCount >= 2 && mixedNet > 0) {
            piggybackFold = true;
            this.foldAuthorized = true;
            this.rentSummary = this.rentMixed = 0;
          }
        } else if (inv.summaryCount >= 2 && netFold > 0) {
          mode = "fold";
          selected = inv.summaryNodes;
          this.foldAuthorized = true;
          this.rentSummary = this.rentMixed = 0;
        }
      }
      if (mode !== "none") this.lastUrgentHeadroom = hardHeadroom;
    }

    if (mode === "none" && cliffEligible && cliff !== undefined) {
      const cliffDeltaPerTurn = latestTokens * (cliffMult - 1);
      const tryCliff = (net: number, cost: number): boolean => {
        if (net <= 0) return false;
        const subCliffSaved = Math.max(0, Math.min(net, cliff - (latestTokens - net)));
        return subCliffSaved > 0 && (subCliffSaved / Math.max(1, gMean)) * cliffDeltaPerTurn >= cost;
      };
      if (tryCliff(netDone, lambda * cFixDone)) {
        mode = "cliff";
        selected = inv.completedNodes;
        protectedTailStartId = activeOlderNodes[0]?.id ?? protectedNodes[0]?.id;
        this.rentDone = 0;
      } else if (tryCliff(netDoneAndOlder, activeTotalCost)) {
        mode = "cliff";
        this.activeSplitUnlocked = true;
        selected = [...inv.completedNodes, ...activeOlderNodes];
        protectedTailStartId = protectedNodes[0]?.id;
        this.rentDone = 0;
        this.rentActive = 0;
      } else if (inv.summaryCount >= 2 && tryCliff(netFold, cFixFold)) {
        mode = "fold";
        selected = inv.summaryNodes;
        this.foldAuthorized = true;
        this.rentSummary = this.rentMixed = 0;
      }
      if (mode !== "none") this.lastCliffHeadroom = cliffHeadroom;
    }

    if (mode === "none") {
      if (doneDue) {
        mode = "done";
        selected = inv.completedNodes;
        protectedTailStartId = activeOlderNodes[0]?.id ?? protectedNodes[0]?.id;
        this.rentDone = 0;
        if (canPiggyback(inv.completedTokens, suffixDone)) {
          piggybackFold = true;
          this.foldAuthorized = true;
          this.rentSummary = this.rentMixed = 0;
        }
      } else if (
        activeDue ||
        (this.activeSplitUnlocked &&
          !postCompactionCooldown &&
          activeOlderTokens > 0 &&
          netDoneAndOlder > 0 &&
          this.rentActive >= activeTotalCost &&
          combinedRent * maxPaybackCalls >= activeTotalCost)
      ) {
        mode = "active";
        this.activeSplitUnlocked = true;
        selected = [...inv.completedNodes, ...activeOlderNodes];
        protectedTailStartId = protectedNodes[0]?.id;
        this.rentDone = 0;
        this.rentActive = 0;
        if (canPiggyback(doneAndOlderTokens, suffixActive)) {
          piggybackFold = true;
          this.foldAuthorized = true;
          this.rentSummary = this.rentMixed = 0;
        }
      } else if (foldDue) {
        mode = "fold";
        selected = inv.summaryNodes;
        this.foldAuthorized = true;
        this.rentSummary = this.rentMixed = 0;
      }
    }

    const removableTokens = selected.reduce((s, n) => s + n.tokens, 0);
    const shouldNotify = mode !== "none" && selected.length > 0 && removableTokens > 0;
    const candidateIds = shouldNotify ? selected.map((n) => n.id) : [];

    const stateTailStartId = this.activeSplitUnlocked
      ? (this.emergencyTailStartId ?? protectedNodes[0]?.id)
      : (activeOlderNodes[0]?.id ?? protectedNodes[0]?.id);
    const effectiveTailStartId = shouldNotify && mode !== "fold" ? protectedTailStartId : stateTailStartId;
    const authorizedWorkNodes = this.activeSplitUnlocked
      ? [
          ...inv.completedNodes,
          ...activeOlderNodes,
          ...(this.emergencyTailStartId
            ? protectedNodes.slice(
                0,
                Math.max(
                  0,
                  protectedNodes.findIndex((n) => n.id === this.emergencyTailStartId),
                ),
              )
            : []),
        ]
      : inv.completedNodes;
    if (mode === "fold") this.foldOnlyLatch = true;
    else if (mode !== "none") this.foldOnlyLatch = false;

    const authorizedWorkIds = this.foldOnlyLatch ? [] : authorizedWorkNodes.map((n) => n.id);
    const authorizedSummaryIds =
      this.foldAuthorized && inv.summaryCount >= 2 ? inv.summaryNodes.map((n) => n.id) : [];
    const authorizedIds =
      mode === "fold" || this.foldOnlyLatch
        ? authorizedSummaryIds
        : [...authorizedSummaryIds, ...authorizedWorkIds];
    const allowedUpToId = shouldNotify
      ? candidateIds[candidateIds.length - 1]
      : authorizedIds[authorizedIds.length - 1];

    const decision: Decision = {
      shouldNotify,
      mode: shouldNotify ? mode : "none",
      urgent: shouldNotify && hardUrgent,
      piggybackFold: shouldNotify && piggybackFold,
      emergencyTailRelaxed,
      tauSteps: +tau.toFixed(2),
      brakingMargin,
      protectedCount: protectedNodes.length,
      protectedTokens,
      activeOlderTokens,
      inventory: inv,
      removableTokens: shouldNotify ? removableTokens : 0,
      candidateIds,
      authorizedIds,
      authorizedWorkIds,
      authorizedSummaryIds,
      foldOnlyAuthorized: mode === "fold" || this.foldOnlyLatch,
      allowedUpToId,
      protectedTailStartId: effectiveTailStartId,
      notice: "",
    };
    decision.notice = renderDecisionNotice(decision);
    return decision;
  }
}

// ============================================================================
// LAYER 3: PURE OBEDIENT VIEW & MULTI-SPAN CONTIGUOUS GUARD
// ============================================================================

export function renderDecisionNotice(decision: Decision): string {
  if (!decision.shouldNotify) return "";
  const k = (decision.removableTokens / 1000).toFixed(1);
  if (decision.mode === "fold") {
    return `[Penro Loop] ${decision.inventory.summaryCount} summaries (${k}K) eligible to fold.`;
  }
  const extra = decision.piggybackFold ? ` (+ piggyback fold ${decision.inventory.summaryCount} summaries)` : "";
  return `[Penro Loop] ${decision.mode}: ${decision.candidateIds.length} nodes (${k}K) eligible up to ${decision.allowedUpToId}${extra}.`;
}

function isContiguousSubsequence(allowed: string[], requested: string[]): boolean {
  if (requested.length === 0) return true;
  const indexOf = new Map(allowed.map((id, i) => [id, i]));
  const indices: number[] = [];
  for (const id of requested) {
    const idx = indexOf.get(id);
    if (idx === undefined) return false;
    indices.push(idx);
  }
  indices.sort((a, b) => a - b);
  for (let i = 1; i < indices.length; i++) {
    if (indices[i] !== indices[i - 1] + 1) return false;
  }
  return true;
}

/** Validates contiguous work slice, contiguous summary slice, or valid piggyback (summary slice + work slice). */
export function validateDeletionBoundary(decision: Decision, requestedIds: string[]): boolean {
  if (requestedIds.length === 0 || decision.authorizedIds.length === 0) return false;
  const allowedSummary = decision.authorizedSummaryIds;
  const allowedWork = decision.mode === "fold" || decision.foldOnlyAuthorized ? [] : decision.authorizedWorkIds;
  const sumSet = new Set(allowedSummary);
  const workSet = new Set(allowedWork);
  const reqSum: string[] = [];
  const reqWork: string[] = [];
  for (const id of requestedIds) {
    if (sumSet.has(id)) reqSum.push(id);
    else if (workSet.has(id)) reqWork.push(id);
    else return false;
  }
  return isContiguousSubsequence(allowedSummary, reqSum) && isContiguousSubsequence(allowedWork, reqWork);
}

export function resolveModelConservatism(
  model: string | undefined | null,
  override: string | number = "auto",
): { lambda: number; activeWorkHysteresis: number; fidelityContract: boolean } {
  const light =
    override === "light" ||
    (override === "auto" && /\b(?:flash|lite|mini|haiku|nano|small|step-5)\b/i.test(model ?? ""));
  const lambda = Number.isFinite(override) && (override as number) > 0 ? (override as number) : light ? 2 : 1;
  return {
    lambda,
    activeWorkHysteresis: DEFAULT_ACTIVE_WORK_HYSTERESIS,
    fidelityContract: light || lambda >= 2,
  };
}
