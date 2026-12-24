// Session controls for Pi, adapted from dsh-live-compact 1.2.1
// penro-controls.js / penro-economics.js / penro-host.js command hub.
//
// DSH persisted controls in a shadow control file keyed by session id; Pi
// has no shadow directory, so a change is recorded as a custom session
// entry ({ type: "custom", customType: CONTROLS_ENTRY_TYPE, data }) on the
// current branch and replayed by restore(). Session controls never rewrite
// history: an older branch keeps exactly the controls it was written with.
// State changes only after the write succeeds, so a failed append leaves
// the running session untouched.

import { resolvePreset, runtimePreset, type PenroPreset } from "./penro.ts";

/** Custom entry type carrying one applied control change. */
export const CONTROLS_ENTRY_TYPE = "spine-controls";

/** Default verbatim from DSH (penro-host.js); overridable per call. */
export const CONTROLS_HINT = "status | stats | economics | preset latest|paper-v1|experimental | freeze | unfreeze";

/** Preset names accepted by the command (matches DSH's command hub). */
const COMMAND_PRESETS = ["latest", "vnext", "experimental", "paper-v1"];

/** Usage error text, identical to the DSH hub. */
const usage = () => "Usage: /live-compact " + CONTROLS_HINT;

const count = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;

interface UsageBucket {
  input: number;
  read: number;
  write: number;
  output: number;
}

const isUsage = (u: unknown): u is UsageBucket => {
  if (!u || typeof u !== "object") return false;
  const b = u as Record<string, unknown>;
  if (![b.input, b.read, b.write, b.output].every(count)) return false;
  const total = (b.input as number) + (b.read as number) + (b.write as number) + (b.output as number);
  return Number.isSafeInteger(total) && total > 0;
};

interface EconomicsBucket {
  batches: number;
  cuts: number;
  paired: number;
  saved: number;
  rewrite: number;
  before: UsageBucket & { cacheHitRate?: number | null; estimatedUSD?: number | null };
  after: UsageBucket & { cacheHitRate?: number | null; estimatedUSD?: number | null };
  projection?: { breakEvenBatches: number; projectedNetUSD: number; breakEvenCalls?: number | null };
}

/**
 * Parse the DSH `economics` flags: `--prices=input,read,write,output`
 * (USD per million tokens), optional `--calls=1..1000000`, and `--json`.
 * Mirrors penro-economics.js's validation and error text.
 */
export function parseEconomicsArgs(args: readonly string[]): { rates?: number[]; calls: number; json: boolean } {
  const json = args.includes("--json");
  const options = args.filter((arg) => arg !== "--json");
  const flag = (key: string) => options.find((s) => s.startsWith(key + "="))?.slice(key.length + 1);
  const fields = flag("--prices")?.split(",");
  const rates = fields?.map(Number);
  const callsRaw = flag("--calls");
  const calls = Number(callsRaw ?? 1);
  if (
    options.length !== Number(!!rates) + Number(callsRaw !== undefined) ||
    (callsRaw !== undefined && !rates) ||
    !count(calls) ||
    !calls ||
    calls > 1000000 ||
    (rates &&
      (rates.length !== 4 ||
        fields!.some((x) => !x.trim()) ||
        rates.some((p) => !Number.isFinite(p) || p < 0 || p > 1000000)))
  )
    throw Error("Expected --prices=input,read,write,output (USD/M) [--calls=1..1000000] [--json]");
  return { rates, calls, json };
}

/**
 * Aggregate cut-usage rows (JSON lines, the `readCutUsage` format) into the
 * DSH economics report. Observations never participate in admission.
 */
export function economicsReport(rows: readonly string[], args: readonly string[]): Record<string, any> {
  const { rates, calls } = parseEconomicsArgs(args);
  const bucket = (): EconomicsBucket => ({
    batches: 0, cuts: 0, paired: 0, saved: 0, rewrite: 0,
    before: { input: 0, read: 0, write: 0, output: 0 },
    after: { input: 0, read: 0, write: 0, output: 0 },
  });
  const report: Record<string, any> = { "mid-turn": bucket(), "turn-end": bucket(), skippedRows: 0 };
  if (rates) report.scenario = { usdPerMillion: rates, calls };
  const add = (to: UsageBucket, from: UsageBucket) => {
    for (const key of ["input", "read", "write", "output"] as const) to[key] += from[key];
  };
  for (const line of rows) {
    let row: any;
    try { row = JSON.parse(line); } catch {}
    if (
      row?.v !== 1 ||
      !["mid-turn", "turn-end"].includes(row.trigger) ||
      ![row.cuts, row.saved, row.rewrite].every(count) ||
      !row.cuts ||
      !row.saved ||
      ((row.before !== undefined || row.after !== undefined) && !(isUsage(row.before) && isUsage(row.after)))
    ) {
      report.skippedRows++;
      continue;
    }
    const group: EconomicsBucket = report[row.trigger];
    group.batches++;
    group.cuts += row.cuts;
    group.saved += row.saved;
    group.rewrite += row.rewrite;
    if (row.before) {
      group.paired++;
      add(group.before, row.before);
      add(group.after, row.after);
    }
    if (rates) {
      const [input, read, write] = rates;
      // Scenario: retained tokens would have been hits; the changed suffix
      // pays the higher of miss/write once instead of a cache hit.
      const penalty = row.rewrite * Math.max(0, Math.max(input, write) - read);
      const perCall = row.saved * read;
      const scenario = (group.projection ??= { breakEvenBatches: 0, projectedNetUSD: 0 });
      if (calls * perCall >= penalty) scenario.breakEvenBatches++;
      scenario.projectedNetUSD += (calls * perCall - penalty) / 1e6;
    }
  }
  for (const group of [report["mid-turn"], report["turn-end"]] as EconomicsBucket[]) {
    if (group.projection) {
      const [input, read, write] = rates!;
      const premium = group.rewrite * Math.max(0, Math.max(input, write) - read);
      group.projection.breakEvenCalls = !premium ? 0 : read ? Math.ceil(premium / (group.saved * read)) : null;
    }
    for (const u of [group.before, group.after] as (UsageBucket & { cacheHitRate?: number | null; estimatedUSD?: number | null })[]) {
      const prompt = u.input + u.read + u.write;
      u.cacheHitRate = prompt ? u.read / prompt : null;
      if (rates)
        u.estimatedUSD = group.paired
          ? (u.input * rates[0] + u.read * rates[1] + u.write * rates[2] + u.output * rates[3]) / 1e6
          : null;
    }
  }
  return report;
}

/** Text rendering of an economics report (DSH bin/dsh-live-compact.js). */
export function formatEconomics(report: Record<string, any>): string {
  const hit = (u: { cacheHitRate?: number | null }) =>
    u.cacheHitRate == null ? "n/a" : (100 * u.cacheHitRate).toFixed(2) + "%";
  const lines: string[] = [];
  for (const key of ["mid-turn", "turn-end"]) {
    const g = report[key] as EconomicsBucket;
    lines.push(`${key}: ${g.paired}/${g.batches} paired; cache ${hit(g.before)} → ${hit(g.after)}; saved ${g.saved}, rewrite ${g.rewrite}`);
    if (g.projection) {
      if (g.paired) lines.push(`  Paired requests (estimated USD): ${g.before.estimatedUSD!.toFixed(6)} → ${g.after.estimatedUSD!.toFixed(6)}`);
      lines.push(`  Aggregate break-even calls: ${g.projection.breakEvenCalls ?? "never"}`);
      lines.push(`  Scenario over ${report.scenario.calls} calls: ${g.projection.breakEvenBatches}/${g.batches} break even, projected net USD ${g.projection.projectedNetUSD.toFixed(6)}`);
    }
  }
  lines.push(`Skipped rows: ${report.skippedRows}. Pairs are observations, not causal savings or bills.`);
  return lines.join("\n");
}

function validEntryData(data: unknown): { frozen: boolean; preset?: PenroPreset } | null {
  if (!data || typeof data !== "object") return null;
  const d = data as { frozen?: unknown; preset?: unknown };
  if (d.frozen !== undefined && typeof d.frozen !== "boolean") return null;
  try {
    const preset = d.preset === undefined ? undefined : resolvePreset(String(d.preset));
    return { frozen: d.frozen === true, preset };
  } catch {
    return null;
  }
}

export type ControlsAppend = (type: string, data: unknown) => void;

export class LiveControls {
  frozen = false;
  preset?: PenroPreset;

  private readonly cutUsage?: () => readonly string[];

  constructor(cutUsage?: () => readonly string[]) {
    this.cutUsage = cutUsage;
  }

  /**
   * Replay the controls recorded on a session branch. Entries are
   * `{ type: "custom", customType: "spine-controls", data: { frozen, preset? } }`;
   * an entry carries the whole state at that point, so the last valid one wins.
   * Unrelated or malformed entries are ignored (DSH: unreadable controls stay
   * frozen; here the branch itself is the record, so nothing to freeze).
   */
  restore(branch: readonly any[]): void {
    let frozen = false;
    let preset: PenroPreset | undefined;
    for (const entry of branch ?? []) {
      if (entry?.type !== "custom" || entry.customType !== CONTROLS_ENTRY_TYPE) continue;
      const data = validEntryData(entry.data);
      if (!data) continue;
      frozen = data.frozen;
      preset = data.preset;
    }
    this.frozen = frozen;
    this.preset = preset;
  }

  /** Full state as written to a session entry. */
  private snapshot(frozen: boolean, preset: PenroPreset | undefined): { frozen: boolean; preset?: PenroPreset } {
    const next: { frozen: boolean; preset?: PenroPreset } = { frozen };
    if (preset !== undefined) next.preset = preset;
    return next;
  }

  /** Apply `next` only if the session write succeeds (DSH: saveControls then assign). */
  private commit(next: { frozen: boolean; preset?: PenroPreset }, append: ControlsAppend): void {
    append(CONTROLS_ENTRY_TYPE, next);
    this.frozen = next.frozen;
    this.preset = next.preset;
  }

  /**
   * Parse one control command (the text after `/live-compact `) and return
   * the reply. `status | stats | economics [flags] | preset <name> | freeze |
   * unfreeze`, empty = status. Accepted preset names: latest, vnext (alias of
   * latest), experimental, paper-v1. Exceptions from append propagate
   * unchanged and leave state untouched.
   */
  command(args: string, append: ControlsAppend, stats: () => string): string {
    const words = (String(args ?? "").trim() || "status").split(/\s+/);
    const action = words[0];

    if (action === "economics") {
      try {
        if (!this.cutUsage) throw Error("Cut usage is not available in this session");
        const report = economicsReport(this.cutUsage(), words.slice(1));
        return words.includes("--json") ? JSON.stringify(report) : formatEconomics(report);
      } catch (error) {
        return "Live Compact could not read economics: " + (error instanceof Error ? error.message : String(error));
      }
    }
    if (action === "stats") {
      if (words.length > 1) return usage();
      return stats();
    }
    if (action === "status" || action === "freeze" || action === "unfreeze") {
      if (words.length > 1) return usage();
    } else if (action === "preset") {
      const [, name, extra] = words;
      if (extra || !COMMAND_PRESETS.includes(name ?? "")) return usage();
      let preset: PenroPreset;
      try { preset = resolvePreset(name); } catch { return usage(); }
      this.commit(this.snapshot(this.frozen, preset), append);
      return "Live Compact " + JSON.stringify(this.status());
    } else {
      return usage();
    }
    if (action === "freeze" || action === "unfreeze") {
      this.commit(this.snapshot(action === "freeze", this.preset), append);
      return "Live Compact " + JSON.stringify(this.status());
    }
    return "Live Compact " + JSON.stringify(this.status());
  }

  /** Status object in the DSH controlStatus shape (Pi fills the live counters). */
  status(): Record<string, unknown> {
    return { frozen: this.frozen, preset: this.preset ?? runtimePreset() };
  }
}
