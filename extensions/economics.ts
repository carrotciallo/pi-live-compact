// Cut economics for Pi, ported from dsh-live-compact 1.2.1
// (penro-economics.js, MIT). Observations never participate in admission,
// retry, or pressure decisions; this module only measures.
//
// Host mapping: upstream pairs a cut batch with the next assistant
// response's usage in shadow/spine-cut-usage.jsonl and reports over
// those rows with `economics`. Pi has no shadow directory or content
// generation, so each instance binds to a Pi session file and keeps its
// rows in the sidecar `<sessionFile>.economics.jsonl` (the
// spine_recall / vault sidecar pattern). Opt-in: nothing is recorded or
// written unless SPINE_OBSERVE_CUTS=1 at record()/observe() time.
// Without a session file rows stay in memory.
//
// Row shape (upstream `v: 1` batch rows, one record() per row):
//   { v: 2, kind, cut, cuts: 1, saved, rewrite, before?, after?, reason? }
// No prompt, model, provider or session identifier is stored. `cut` is
// true for kind "cut" / "cut:*"; like upstream, only cut rows count in
// the report. A row is paired with the next valid usage sample only
// when no other batch intervened and the sample is for the same model
// (when both carry one), so a later response can never be borrowed.

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

const USAGE_KEYS = ["input", "read", "write", "output"] as const;
interface Tokens { input: number; read: number; write: number; output: number; }
interface UsageSample { tokens: Tokens; model: string; }
interface Bucket {
  batches: number; cuts: number; paired: number; saved: number; rewrite: number;
  before: Tokens; after: Tokens;
}
interface Row {
  v: 2; kind: string; cut: boolean; cuts: number; saved: number; rewrite: number;
  before?: Tokens; after?: Tokens; reason?: string;
}
interface PendingRow { row: Row; before: UsageSample | undefined; }

const isCount = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;
const validTokens = (u: any): u is Tokens =>
  !!u && USAGE_KEYS.every((k) => isCount(u[k])) &&
  isCount(u.input + u.read + u.write + u.output) && u.input + u.read + u.write > 0;
const emptyUsage = (): Tokens => ({ input: 0, read: 0, write: 0, output: 0 });
const emptyBucket = (): Bucket => ({
  batches: 0, cuts: 0, paired: 0, saved: 0, rewrite: 0, before: emptyUsage(), after: emptyUsage(),
});
const hitRate = (u: Tokens): number | null => {
  const prompt = u.input + u.read + u.write;
  return prompt ? u.read / prompt : null;
};
const pct = (r: number | null) => (r === null ? "n/a" : `${(r * 100).toFixed(1)}%`);
const isCut = (kind: string) => kind === "cut" || kind.startsWith("cut:");

export class Economics {
  private file: string | null = null;
  private pending: PendingRow | null = null;
  private lastUsage: UsageSample | undefined;
  // Memory-mode rows (no session file bound). A file-bound target is
  // read back from its sidecar, so nothing needs to be held here.
  private rows: Row[] = [];

  // Bind or unbind a Pi session file. A different target flushes the
  // pending batch to the previous target and starts fresh: remembered
  // usage and rows never cross a bind, so a new session's first response
  // can never pair with the previous session's cut.
  bind(sessionFile?: string): void {
    const next = sessionFile ? `${sessionFile}.economics.jsonl` : null;
    if (next === this.file) return;
    this.flushPending();
    this.file = next;
    this.rows = [];
    this.lastUsage = undefined;
  }

  // Feed one Pi assistant usage (usage.input / cacheRead / cacheWrite /
  // output, or the *Tokens names upstream uses). Invalid, interrupted or
  // unreconciled samples are ignored: an absent cache-read counter with
  // no reconciling total is unknown, not an observed miss. cost is
  // accepted for callers holding a cost snapshot; cost never enters the
  // log and the report derives USD only from supplied prices.
  observe(id: string, usage: any, cost?: any): void {
    void id;
    void cost;
    const current = this.sample(usage);
    const pending = this.pending;
    this.lastUsage = undefined;
    if (!pending) { this.lastUsage = current; return; }
    // The next assistant sample consumes the pending batch, valid or
    // not — a retry or an interrupted attempt cannot leave the batch
    // open to be paired with a later response.
    this.pending = null;
    const before = pending.before;
    const row = { ...pending.row };
    if (before && current && before.model && current.model && before.model === current.model) {
      row.before = before.tokens;
      row.after = current.tokens;
    }
    this.emit(row);
    this.lastUsage = current;
  }

  // Record one cut: saved is the retained-prefix token estimate, rewrite
  // the changed-suffix estimate. saved <= 0 is not an observation (like
  // upstream's notes filter). A batch still pending is flushed unpaired,
  // because two batches before the next response cannot both claim it.
  // A no-op unless SPINE_OBSERVE_CUTS=1.
  record(kind: string, saved: number, rewrite: number, reason?: string, cuts = 1): void {
    if (process.env.SPINE_OBSERVE_CUTS !== "1") return;
    if (typeof kind !== "string" || !kind || !isCount(saved) || saved <= 0) return;
    const safeRewrite = Number.isFinite(rewrite) && rewrite > 0 ? Math.floor(rewrite) : 0;
    this.flushPending();
    const row: Row = { v: 2, kind, cut: isCut(kind), cuts, saved, rewrite: safeRewrite };
    if (typeof reason === "string" && reason) row.reason = reason;
    this.pending = { row, before: this.lastUsage };
  }

  // Human-readable summary of the bound target. Pending rows count as
  // unpaired; corrupt rows are skipped and counted, never guessed at.
  report(): string {
    this.flushPending();
    const rows = this.allRows();
    const all = emptyBucket();
    // Per-kind buckets for non-"cut" kinds; "cut" rows add to `all` only.
    const kinds = new Map<string, Bucket>();
    let skipped = 0;
    for (const row of rows) {
      if (!this.validRow(row)) { skipped += 1; continue; }
      if (!row.cut) continue;
      const bucket = row.kind === "cut" ? all : kinds.get(row.kind) ?? kinds.set(row.kind, emptyBucket()).get(row.kind)!;
      for (const g of bucket === all ? [all] : [all, bucket]) {
        g.batches += 1;
        g.cuts += row.cuts;
        g.saved += row.saved;
        g.rewrite += row.rewrite;
        if (row.before) {
          g.paired += 1;
          for (const key of USAGE_KEYS) {
            g.before[key] += row.before[key];
            g.after[key] += row.after![key];
          }
        }
      }
    }
    const line = (label: string, g: Bucket) =>
      `  ${label}: batches=${g.batches} cuts=${g.cuts} paired=${g.paired} saved=${g.saved} rewrite=${g.rewrite}` +
      ` hit=${g.paired ? `${pct(hitRate(g.before))}->${pct(hitRate(g.after))}` : "n/a"}`;
    const lines = [
      `economics: ${this.file ? `file=${this.file}` : "memory"} rows=${rows.length} skipped=${skipped}`,
      line("cut (all kinds)", all),
    ];
    for (const [kind, g] of kinds) lines.push(line(kind, g));
    return lines.join("\n");
  }

  private sample(usage: any): UsageSample | undefined {
    if (!usage || typeof usage !== "object" || usage.interrupted === true) return undefined;
    const absent = (n: unknown) => n === undefined || n === null;
    const read = absent(usage.cacheRead) ? usage.cacheReadTokens : usage.cacheRead;
    const write = absent(usage.cacheWrite) ? usage.cacheWriteTokens : usage.cacheWrite;
    const tokens: Tokens = {
      input: absent(usage.input) ? usage.inputTokens : usage.input,
      read: absent(read) ? 0 : read,
      write: absent(write) ? 0 : write,
      output: absent(usage.output) ? usage.outputTokens : usage.output,
    };
    if (!validTokens(tokens)) return undefined;
    const total = tokens.input + tokens.read + tokens.write + tokens.output;
    const reported = absent(usage.totalTokens) ? usage.total : usage.totalTokens;
    // Some adapters omit zero counters. Without a reconciling total, an
    // absent cache-read counter is unknown, not an observed miss.
    if ((!absent(reported) || absent(read)) && reported !== total) return undefined;
    const model = typeof usage.model === "string" ? usage.model : "";
    return { tokens, model };
  }

  private validRow(row: any): row is Row {
    return !!row && row.v === 2 && typeof row.kind === "string" && !!row.kind &&
      typeof row.cut === "boolean" && isCount(row.cuts) && row.cuts > 0 &&
      isCount(row.saved) && row.saved > 0 && isCount(row.rewrite) &&
      (row.before === undefined && row.after === undefined ||
        validTokens(row.before) && validTokens(row.after));
  }

  // Snapshot without consuming the next assistant's pairing opportunity.
  lines(): string[] {
    const rows = this.allRows();
    if (this.pending) rows.push(this.pending.row);
    return rows.filter(row => !this.validRow(row) || row.cut).map(row =>
      this.validRow(row) ? JSON.stringify({ ...row, v: 1, trigger: row.reason }) : JSON.stringify(row));
  }

  flushPending(): void {
    const pending = this.pending;
    if (!pending) return;
    this.pending = null;
    this.emit({ ...pending.row });
  }

  private emit(row: Row): void {
    if (!this.file) { this.rows.push(row); return; }
    try {
      if (!existsSync(dirname(this.file))) mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
      appendFileSync(this.file, JSON.stringify(row) + "\n", { mode: 0o600 });
    } catch { /* Best effort; a metrics failure must never stop a turn. */ }
  }

  // The file is the record once bound (a failed append is lost, like
  // upstream's best-effort log); memory mode reports the in-memory rows.
  // Newline-terminated lines only: a torn final line is ignored.
  private allRows(): any[] {
    const rows: any[] = [];
    if (!this.file) return [...this.rows];
    if (!existsSync(this.file)) return rows;
    let text = "";
    try { text = readFileSync(this.file, "utf8"); } catch { return rows; }
    const lines = text.split("\n");
    lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      try { rows.push(JSON.parse(line)); } catch { rows.push(null); }
    }
    return rows;
  }
}
