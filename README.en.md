# Live Compact for Pi

[中文](./README.md) | [English](./README.en.md)

Live Compact means compacting as you go — while the session is still alive,
not after the window has filled up.

This is a port of
[dsh-live-compact](https://github.com/MerkyorLynn/dsh-live-compact)
(MerkyorLynn, MIT) to the Pi coding agent: the principles, thresholds and the
card algorithm track upstream 1.3.0 (DSH 1.3.0, the same Penro Loop v1.2.0
lineage), **but this is not a line-for-line clone** — Pi has no DSH shadow
directory, official compaction engine or settings surface. The host-mechanism
differences are listed one by one in [PORTING.md](./PORTING.md).

Pi's built-in compaction works like DSH's stock behaviour: pile up to a
threshold, then call the model once for a big summarisation. This extension
does not wait. Once the context exceeds **20,000 tokens**, at the end of every
turn it cuts the **most recently finished chunk** locally — no model call,
done in milliseconds (it also registers the `spine_recall` and `live_compact_context` tools so cut originals stay reachable and stages can fold — see the three-layer bullet below). Everything before the cut point is left
untouched, so the prefix cache keeps hitting. The cut span is replaced by an
extractive card, and the cut only goes ahead when the card can prove that no
hard line was lost. Spans whose prose share is too high are not cut and are
left to Pi's built-in compaction — the same routing as upstream's wait-80.

Semantics at 1.3.0 (synced with upstream):

- **Two engine modes**, resolved from the endpoint: a `strata` provider, or a
  loopback / LAN / Tailscale-range address, counts as **local** (cuts as
  before, always after the last user message). Anything else is **cloud**:
  ordinary turns cut nothing at all (oversized tool results are no longer
  pointerised on their own; the one exception is a long-read round, below);
  draining starts only when the total plus an
  observed next-turn growth baseline projects past the keep budget, or at
  the 48000 urgent line — turn segments are then cut one by one until the
  total is back under budget, with pointers searched only inside the
  current tail segment and spans never crossing a card or the last user
  message. `SPINE_ENGINE=local|cloud` forces the mode.
- **The newest 3 finished tool rounds stay verbatim** (not trimmed by the
  32K drain target); every cut must end before they start, drains included —
  the reservation is recomputed after each pass. Rounds holding a long read
  are exempt from the reservation (see the long-read bullet below). The
  reservation only counts rounds after the newest card (1.1.5), so rounds
  left of a card no longer fill its slots and stack with the checkpoint
  floor into a double starvation.
- **Checkpoint floor** (1.1.0): the newest card is a floor — no cut may end
  on it or to its left, so the already-cached prefix is never rewritten;
  when the reservation boundary lands exactly on the card, the cut is
  skipped entirely.
- **Long-read rounds** (1.1.1): a round containing a `read` result of at
  least 1000 tokens is tried on its own — the cut stays inside that round
  and never drags the short rounds after it along; a single result at 32K+
  inside it is pointerised. If that round cannot be cut, selection falls
  back to the ordinary rules for an earlier round; if the confined cut is
  refused by a later gate, selection retries once with long reads
  disabled (1.1.7).
- **Cloud cross-task fallback** (1.1.8): during a drain, when the newest
  segment is too small (under 1000 tokens), selection no longer gives
  up — it retreats before the latest user message and cuts an older
  segment instead. In Pi every user message is a hard boundary, so the
  fallback span is always an inter-user segment and never includes a
  user message in the card.
- **Long-read competition and low-water expansion** (1.1.9): the
  long-read candidate no longer wins unconditionally — it is computed
  alongside the ordinary candidate and the larger token span wins;
  after the pick, the start grows left again up to the 32K rail, a
  checkpoint, a user message, or an unbalanced tool pair, instead of
  cutting only the smallest span that clears the minimum.
- **Candidate fallback and hard-fact dedup** (1.1.11, generalised in
  1.1.12): when the winning ordinary candidate's card is rejected, the
  long-read candidate gets a complete second pass before the turn is
  abandoned (#60); since 1.1.12 both candidates are computed up front
  and evaluated in place, and any rejection exit of the winner —
  pointer, span bound, expansion, failure veto — falls through to the
  other candidate. Hard tool
  facts appear only once, in the block's prefix section, and no longer
  count twice against the tool budget (#61).
- **CJK estimator class** (1.1.13, #68): the dense-rate character class
  in the token estimator now covers Han, Hangul, Hiragana and Katakana,
  so kana and hangul are no longer undercounted at the Latin rate.
  Upstream applied this only to its thunder path; in Pi the same class
  is applied to the main estimator by user ruling (PORTING #44). The
  1.1.13 injected-message boundary change (#69) is not ported — Pi
  entries carry no source envelope, and every user message stays a hard
  boundary (PORTING #43).
- **Reshaped drain trigger** (1.1.16, #80): projected drain stays a
  cloud-route behaviour, but once the total reaches the urgent line
  (48K) every route drains — local routes no longer rely on ordinary
  single cuts alone. The 1.1.15 first-cut gain gate was dropped upstream
  when 1.1.16 rebased onto the 1.1.14 runtime, and the port follows by
  user ruling (PORTING #46).
- **Balanced span selection** (1.1.18, #91): selection first retreats
  the right end to a tool-pairing boundary and advances the left end
  past any unbalanced head; when trimming that head drops the candidate
  under the minimum because one indivisible tool group alone exceeds
  the 32K rail (without any single node being pointer-sized), the
  search steps left past the group and tries an older balanced span
  instead of abandoning the cut. Pointer spans likewise close forward
  over the rest of their tool pair instead of being refused when a
  parallel sibling's result lands outside the picked span.
- **Multi-window drain and card-guided right-trimming** (1.1.19): one
  selection pass now plans up to 8 windows internally, accumulating
  net savings to judge whether the keep line is reachable, and cuts
  only the oldest window (packed forward over its neighbours); later
  passes re-plan from the new state — this replaces the 1.1.12
  candidate-list mechanism. When the full span's card is vetoed (e.g.
  an unresolved decision line inside it), balanced start boundaries
  are binary-searched for the widest cardable start and the longest
  clean suffix is cut, leaving the older blocker verbatim. The
  long-read candidate preempts on net savings, and a candidate whose
  card does not shrink its span (or saves under 1% in a drain) is no
  longer selected.
- **Card usage snapshot** (1.1.18, #89, opt-in): with
  `SPINE_CARD_USAGE=1`, each non-pointer card gains one static
  post-cut estimate line after `Matched lines:` (a "context snapshot"
  line with used / window tokens and a percentage); off by default,
  and the line drops itself if it would bust the card budget.
- **Mid-turn cuts** (1.1.20, on by default): once a long turn passes
  48,000 tokens, one cut may land between a completed tool step and
  the next model request (Pi's per-step turn_end is exactly that
  point) instead of waiting for the turn to end. Mid-turn cuts are
  more conservative — long reads stay reserved, only one span is
  taken, the net saving must be at least 8,000 and cover the
  estimated cache rewrite, attempts are spaced 4 steps apart, a turn
  allows at most 6 cuts within 48 steps with cumulative rewrite
  capped at 96,000, and low totals get extra cache-prefix
  protection. Mid-turn cards fold paired tool evidence into seq
  pairs and label file operations with their relative path. Set
  `SPINE_MID_TURN=0` to keep only the turn-end maintenance.
- **Narrower decision vetoes and tighter mid-turn labels** (1.1.22, #91):
  descriptive research phrases (negated or hibernation positive
  selection, episodic diversifying selection, component selection
  unrelated to an error, including Markdown-emphasised forms) no
  longer block a cut as unresolved decisions, while a genuine action
  on the same line — or a follow-up question such as "continue, or
  wait for confirmation?" — stays protected. Mid-turn file labels
  only come from a verified paired call and only as a path relative
  to the session working directory; traversal and sensitive file
  names are never labelled. A zero mid-turn card estimate counts as
  an invalid estimate and no cut lands.
- **Mid-turn todo protection and the system floor** (1.1.23): a
  mid-turn cut no longer removes the newest successful open todo
  list — a `todo_write` result only reports counts, so cutting its
  call would revive an older or empty plan. When the span covers
  it, the cut shrinks inside its original window instead, keeping
  the whole tool batch that carries the todo call and cutting a
  side before or after it; a split cut at low totals must also
  leave one framed card of margin over the rewrite estimate or it
  is deferred. Turn-end policy is unchanged. The system floor now
  sits after the last system message: dynamic system sections
  appended mid-turn, and the whole prefix before them, are
  protected.
- **The card coverage gate**: hard lines are attributed per source — hard
  facts from user messages and from tool results (obligation keywords, plan
  labels, deployment regions) must be retained under their own source id,
  and if a decision-shaped line (matched by decision verbs) in assistant
  prose would be lost, the whole card is refused.
- **Tool evidence is labelled untrusted** (1.1.6): every tool excerpt on
  the card is prefixed as untrusted tool evidence, not a new instruction,
  and each result's hard facts are listed separately at the top of its
  block under "untrusted tool facts (not promoted to user constraints)".
- **Stand-down switch** (1.1.6): with `SPINE_STAND_DOWN=1` the extension
  yields completely — every turn_end returns at once, no cuts, no cards
  (for sessions where another compressor has taken over).
- **Official-compaction cooldown**: right after Pi's built-in compaction
  produces a fresh summary, spine yields one pass instead of rolling the
  summary into a card of its own (optional `SPINE_COOLDOWN_MS` window).
  A summary already present when a session is restored only primes the
  baseline and never yields a pass (1.1.2).
- Hard lines are claimed only from non-assistant messages, and kept lines are
  tagged with their original role. Completion claims in assistant prose do not
  count as hard lines; tool evidence records only the turn, the command, the
  exit status and the call id.
- Short tool results (≤12 lines and ≤512 chars) stay on the card verbatim.
  Failed tool results are excerpted first, and failure is recognised only from
  structural signals (non-zero exit codes, `isError`, `[stderr]` markers) —
  never from keywords.
- **Failed-tool diagnostics** (1.1.2): a failed result is kept whole while it
  fits the tool budget; past the budget, root-cause lines (`*CAUSE`,
  `TypeError`/`ValueError`, …) and the edges survive. JSON results keep both
  streams, labelled stderr/stdout, and the failed block gains an
  `[exit code: N]` line.
- **Failure-diagnostics completeness gate** (1.1.5): within the budget the
  diagnostics are kept verbatim — no line-tail shortening, and a JSON result
  keeps every field, not only the two streams; past the budget the earliest
  failure line is retained alongside the last ones. If any failed result in
  the span cannot be retained completely (truncated, squeezed out of the
  shared budget, or omitted whole), the card is refused and the span stays.
  An identified failed result is never pointerised on its own.
- **Oversized tool results** (a single result over 32K tokens, adjustable)
  are not excerpted at all in local mode or during a cloud drain: the whole
  round is replaced by a pointer card that records only "call at sequence N → result at sequence M".
- Every cut tool result leaves a **sequence pointer** on the card (its event
  number in the session log; the card states explicitly that it is not a
  backup file path). Earlier user messages inside a cut span are preserved
  verbatim as JSON lines — their requirements and constraints stay in force.
- **Cut originals stay retrievable**: the extension registers one extra tool,
  `spine_recall`. When a span is cut, its largest tool originals are archived
  to a sidecar file next to the session, and the card's archive line prints
  the recall ref (the entry id). A model that still needs the original calls
  the tool instead of re-reading the source file. (Upstream covers this with
  the host's shadow search; Pi has none, so the port supplies the tool.)
- **Three-layer hybrid with Penro Loop** (1.2.0–1.3.0): two more layers sit
  on top of the local cut, all driven by Penro's cache-economics policy
  (per-model price cards, cache-write multipliers and online-estimated
  reuse horizons / summary costs, deciding by expected value).
  **Ingress offload**: a large tool result is judged against a dynamic
  threshold before it enters the context; when it pays, the verbatim output
  is archived to a vault sidecar next to the session (`<session>.penro.jsonl`)
  and only a structured preview stays in context (keys and samples for JSON,
  head/tail plus the first error line for plain text) with a
  `[shadow:ingress:<call id>]` pointer. Reads use a 12,000-token hard cap as
  their threshold, other tools use the measured-economics inequality, and
  error results get an 8,000-token floor. **Stage fold**: when the policy
  authorizes folding completed history, each request gains a transient
  `<live_compact_notice>` invitation; the model may call
  `live_compact_context` alone with action `fold` to replace completed
  stage ranges with its own summary (with a multi-level fold directory;
  originals land in the vault and page back via `fold:<id>`, groups can be
  searched with `find`, and `cut:<id>` / ingress originals read back with
  `read`). In Pi the tool validates and archives, and the replacement lands
  as context edits at the enclosing turn_end boundary (PORTING #66).
  `live_compact_context` coexists with `spine_recall`: the former is the
  Penro layer's read/find/fold tool, the latter stays the cut cards'
  retrieval port. `SPINE_LOCAL_CUT=0` turns the local cut off for pure
  Penro mode (ingress offload and stage fold only); offload and fold can
  be disabled separately with `SPINE_INGRESS_OFFLOAD=0` and
  `SPINE_STAGE_FOLD=0`; `SPINE_INGRESS_MIN_TOKENS` (default 0, fully
  dynamic) adds a floor, and `SPINE_FOLD_CONSERVATISM` (default `auto`;
  light models automatically get lambda=2 and the fidelity contract)
  tunes folding. When a later local cut summarizes an ingress preview,
  the card carries its pointer onward (a `[shadow:cut:<id>]` line), so
  the original stays reachable.
- **Fold semantics aligned with 1.3.0**: stage folding accepts `text: null` —
  the span's original is archived first and no card is emitted, i.e. a delete
  of an obsolete summary; when two non-adjacent pure summaries are merged, the
  intervening work groups and originals stay on the surface instead of being
  swallowed. Under `latest` and `experimental`, a batch merging several pure
  summaries is priced on the **joint** net saving of the whole batch
  (`paper-v1` still checks each change separately). `override` (a single
  summary may be rewritten in place even when it does not shrink) and
  `correction` are open to `experimental` only, one summary at a time, and
  never both.
- **Experimental append-only correction**: under `experimental` the
  `live_compact_context` `changes` may carry `correction: true` — a factual
  correction is **appended** to the tail of one summary, the original stays
  untouched and no replacement is landed. The tool keeps the original and
  archives the correction; the host appends `Correction to <id>: <text>` to
  the tail of the tool result (taken once on the Pi side via the controller's
  `takeCorrection()`). A pending correction is cancelled by a new user turn,
  a preset switch or an official compaction.
- **Fold catalog and index**: `fold:index` lists the folded stages in current
  visible order (historical archives marked), each with a `fold:<id>:catalog`
  link; `fold:<id>:catalog` is the layered directory document and still pages
  back to the originals by `#L` line ranges. The directory inlines up to 800
  tokens, then degrades to a pointer.
- **Stats and economics**: `/live-compact` is the in-session control surface —
  `status | stats | economics | freeze | unfreeze | preset latest|paper-v1|experimental`
  (`preset` also accepts the `vnext` alias). `/live-compact stats --review`
  reports the batches whose suffix rewrite is large. `freeze`/`unfreeze` pauses and
  resumes cutting, `status` reports the current state; both state and preset
  persist with the session. With `SPINE_OBSERVE_CUTS=1`, the model usage
  around each cut batch is recorded to the sidecar
  `<session>.economics.jsonl` (batch kind, cut count, `saved`/`rewrite`
  estimates and numeric usage; no messages, model or prices), and `economics`
  derives cache hit rates, break-even call counts and the projected net under
  assumed prices; it accepts `--prices=input,read,write,output`,
  `--calls=1..1000000` and `--json`. Nothing is written without
  `SPINE_OBSERVE_CUTS=1`.
- **Host differences** (where this is *not* DSH, and does not pretend to be):
  DSH writes its controls to `controls-<hash>.json` in the shadow directory
  and its cut usage to `spine-cut-usage.jsonl`; Pi has no shadow directory, so
  a control change becomes **one `spine-controls` custom entry on the branch**
  (older branches keep the controls they were written with, history is never
  rewritten, and a failed write leaves the running state unchanged), and the
  economics rows go to a session sidecar. Pi also has no DSH Web composer
  capsule / floating panel and no `dsh-live-compact` `stats`/`economics`/
  `repair-v4` global CLI (the in-session `/live-compact stats|economics` cover
  the session statistics and economics view). These are host surfaces that do
  not exist in Pi rather than behavioural drift; each is recorded in PORTING.md
  #68–#71.

One natural improvement over upstream: Pi session files are append-only and
the cut entries stay on record, so upstream's append-only plaintext shadow
directory is unnecessary — sequence pointers reference the session entries
directly.

## Installation

Requires Pi `1.2.0` (extension boundary API: `turn_end` proposing
`context_edit`).

```sh
# Enable as a local package directory (example)
pi install /path/to/pi-live-compact
# Or try it for a single run
pi -e /path/to/pi-live-compact/extensions/live-compact.ts
```

After installing, run a long task: if `context_edit` entries appear in the
session file and their content starts with `Spine extract.`, the cuts are
live.

## Parameters

Same names and meanings as upstream:

| Environment variable | Default | Purpose |
|---|---|---|
| `SPINE_MIN_TOKENS` | `20000` | Total-context threshold that triggers a small cut |
| `SPINE_KEEP_ROUNDS` | `3` | Newest finished tool rounds kept verbatim before the cut |
| `SPINE_KEEP_ROUND_TOKENS` | `32000` | Drain target stop-line and cloud projected-drain threshold |
| `SPINE_ENGINE` | resolved from endpoint | Force the mode: `local` or `cloud` |
| `SPINE_STAND_DOWN` | unset (off) | When set to `1`, stand down completely: no cuts, no cards (for when another compressor owns the session) |
| `SPINE_CARD_USAGE` | unset (off) | When set to `1`, cards gain one static post-cut usage snapshot line |
| `SPINE_MID_TURN` | unset (on) | Set to `0` to disable mid-turn cuts and keep only turn-end maintenance |
| `SPINE_COOLDOWN_MS` | `0` (off) | Cooldown window (ms) after an official compaction; the identity rule (one skipped pass per new official card) is always on, this only adds a time-based backstop |
| `SPINE_POINTER_TOKENS` | `32000` | A single tool result above this is pointerised, not excerpted |
| `SPINE_CHUNK_MIN` | `1000` | Minimum gain (non-user tokens) for one cut |
| `SPINE_CHUNK_MAX` | `32000` | Maximum tokens per cut |
| `SPINE_LOCAL_CUT` | unset (on) | Set to `0` to disable the local cut (mid-turn, turn-end and capture) and enter pure Penro mode, keeping ingress offload and stage fold (1.2.0) |
| `SPINE_INGRESS_OFFLOAD` | unset (on) | Set to `0` to disable ingress offload of large tool results (1.2.0) |
| `SPINE_INGRESS_MIN_TOKENS` | `0` | Extra floor (tokens) for ingress offload; 0 means fully dynamic Penro calculation (1.2.0) |
| `SPINE_STAGE_FOLD` | unset (on) | Set to `0` to disable stage folding (the notice and the fold action) (1.2.0) |
| `SPINE_FOLD_CONSERVATISM` | `auto` | Fold conservatism: `auto` / `light` / `standard` or a positive multiplier (1.2.0) |
| `SPINE_PENRO_PRESET` | `latest` | Policy preset: `latest` (alias `vnext`), `paper-v1` (fixed λ=1), `experimental` (archive-feedback decay; `override:true` and `correction:true` are available only here, one summary per change). Switching reconfigures the policy and drops any pending correction. |
| `SPINE_ENGINE_MODE` | unset | Fallback name for `SPINE_ENGINE`; the latter wins when both are set. |
| `SPINE_TURN_END_MIN_GAIN` | `0` | When there is enough headroom, postpone a turn-end batch whose net saving is below this token value and whose rewrite costs more than it saves. |
| `SPINE_APPEND_ONLY_GUARD` | `auto` | `on` forces cuts and folds to pause, `off` disables the guard; `auto` decides from the route and reasoning blocks. |
| `SPINE_OBSERVE_CUTS` | unset (off) | When set to `1`, record the model usage adjacent to each cut batch to the session's `<session>.economics.jsonl` for `/live-compact economics` (1.2.3) |

`SPINE_CHUNK_MIN` / `SPINE_CHUNK_MAX` were adopted as environment variables
upstream in 1.0.9; the Pi port keeps the same names and defaults while
clamping `MIN <= MAX` (see PORTING.md #18).

The remaining constants match upstream's hard-coded values: an
8,000-character keep budget, 2,200 tokens of tail protection, no urgent cuts
below 48K, and spans above 650K are out of the small cuts' scope
(see PORTING.md #7).

## Tests

```sh
npm test   # node --test, 270+ cases covering the card builder, engine resolution, span selection, the recall archive, cooldown, Penro folding and handler wiring (handler cases need a resolvable "typebox" in node_modules — link Pi's bundled copy on a Pi machine)
```

## License and origin

MIT, see [LICENSE](./LICENSE). Original work © Merkyor, Pi port
© carrotciallo. The Penro Loop policy code fused in since 1.2.0 comes
from Xiangjin Xie's [penro-loop](https://github.com/muzhi-xie/penro-loop)
(Apache-2.0); see [NOTICE](./NOTICE) and [LICENSE-PENRO](./LICENSE-PENRO).
For the principles and evaluation background, see the
upstream repository and its explainer page:
https://github.com/MerkyorLynn/dsh-live-compact
