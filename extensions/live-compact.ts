// Live Compact for Pi — a faithful port of dsh-live-compact 1.2.1
// (MIT, MerkyorLynn) to Pi's extension boundary API.
//
// The DSH original hooks its host's compaction engine on agent idle and
// replaces the newest finished chunk with a locally built extractive card.
// Pi has no surface-replace compaction, but its turn_end boundary accepts
// context_edit drafts with exactly that effect: the first entry of the span
// is replaced by the card, the rest are omitted, and the raw entries stay in
// the session file (so Pi needs no shadow directory — see PORTING.md).
//
// Behaviour carried over: selection splits by engine (local endpoints
// cut like the original; cloud endpoints cut nothing on an ordinary
// turn — not even oversized-result pointers — and only drain,
// turn-segment by turn-segment, once the total plus an observed growth
// baseline projects past the keep budget, or at the urgent line).
// 1.1.0 adds the checkpoint floor: no cut may end at or left of the
// newest card, so a pass that lands a card is not followed by another
// cut reaching past it into the cached prefix. 1.1.1 adds the
// long-read exception: a round holding a `read` result of at least
// CHUNK_MIN drops out of the kept-rounds reservation and may be cut
// confined to its own round, even on an ordinary cloud turn.
// Upstream's multi-pass drain is folded into one turn_end by selecting
// against a simulated entry list and returning every pass's edits
// together. After Pi's own compaction lands a fresh summary, one pass
// yields (cooldown, PORTING.md #22); a summary already present when the
// instance starts only primes the baseline and never yields (1.1.2,
// PORTING.md #27). Failed tool results keep their exit code and the
// key causes from both output streams on the card (1.1.2, PORTING.md
// #26). 1.1.5 tightens that further (PORTING.md #30): diagnostics that
// fit are kept verbatim, and a span whose failed diagnostics cannot
// all be retained is not cut at all; identified failures are never
// pointerised. The kept-rounds reservation now restarts after the
// newest card (1.1.5, issue #36, PORTING.md #31). 1.1.6/1.1.7 add the
// stand-down switch (SPINE_STAND_DOWN=1 yields every pass, PORTING.md
// #32), mark tool evidence on the card as untrusted with its protected
// facts listed separately, reshape the protected-fact and
// assistant-decision shapes (region facts in, bare kebab ids out),
// prefer model-level provider URLs (issue #45), narrow card recognition
// to marker-at-text-start on message entries, recount kept tokens over
// the rounds right of the actual cut, and fall back to an ordinary
// selection when a long-read cut fails a later gate. 1.1.8 adds the
// cloud cross-task fallback (retreat before the latest user when the
// newest phase is too small; in Pi it never includes a user entry,
// PORTING.md #38). 1.1.9 restores low-water expansion and makes the
// long-read candidate compete with the ordinary one by span size.
// 1.1.11 retries a card-rejected ordinary pick with the long-read
// candidate forced (#60) and emits hard tool facts only once (#61).
// 1.1.12 generalises that retry to every rejection exit (#60,
// PORTING.md #42). 1.1.13/1.1.14 are host- and shadow-side only,
// except two rulings: the #69 injected-boundary change is not ported
// (Pi entries carry no source envelope, so every user entry stays a
// hard boundary, PORTING.md #43), and the #68 CJK estimator class is
// applied to plan.ts by user ruling (PORTING.md #44). 1.1.15 adds the
// opt-in first-cut gain gate (SPINE_MIN_GAIN_RATIO, issue #19,
// PORTING.md #46); everything else in it is host-side (PORTING.md #47).
// 1.1.16 is based on the 1.1.14 runtime and removes that gate again
// (dropped on Pi too, by user ruling, PORTING.md #46); its portable
// change is the reshaped drain trigger — local routes now drain at the
// urgent line too (PORTING.md #48). Its historical closed-round drain
// and the rest of #80/#77 are host-side (PORTING.md #49).
// 1.1.18 fixes the chunkMax cut landing mid tool-pair (#91: balanced
// span selection in plan.ts, pointer spans closing forward over their
// pair) and adds the opt-in card usage snapshot line
// (SPINE_CARD_USAGE=1, PORTING.md #52/#53). 1.1.19 reshapes selection:
// card-guided right-trimming recovers a suffix when the full span's
// card is vetoed, ordinary drain plans multiple windows per pass and
// returns the oldest (packed forward), the long-read preemption compares
// net savings, and bare 选择 stops matching UI nouns like 选择器
// (PORTING.md #54). 1.1.20 adds mid-turn cuts (PORTING.md #56): a
// turn_end that still carries tool results is Pi's step boundary, so
// it runs a restricted single-cut pass — long reads stay reserved, a
// per-run step/rewrite budget applies, and the card folds paired tool
// evidence with seq pointers and file targets — while the run's final
// turn_end keeps the full maintenance below. SPINE_MID_TURN=0 turns
// the mid-turn pass off. The same release reworks the 选择 noun test
// per occurrence (scientific 正选择/多样选择 are nouns, PORTING.md #57).
// 1.1.22 narrows the decision veto further (descriptive selection phrases
// and Markdown-emphasised prose are nouns; an action question with 还是
// stays a decision, PORTING.md #61), makes a zero mid-turn card estimate
// invalid instead of passable, and tightens mid-turn file labels: only a
// verified paired call's target, made relative to the session cwd, is
// printed. Its shadow-recovery retry and per-cut trigger logging are
// host-side (PORTING.md #61). 1.1.23 protects the newest successful
// open todo list in mid-turn cuts (the span shrinks inside its window
// to keep the whole todo batch live, and a split cut needs a framed
// card of margin over the rewrite estimate on a warm prompt) and
// moves the system floor to the last system entry; its DSH 0.3
// summary/preset/model-switch machinery is host-side (PORTING.md #62).
// 1.2.0/1.2.1 fuse in Penro Loop as a third layer (PORTING.md #63-#66):
// hybrid settings gate the local cut itself (SPINE_LOCAL_CUT=0 enters
// pure Penro mode), large tool results are offloaded at ingress to a
// vault sidecar with a structured preview left in place, and a
// per-request notice invites the model to fold completed stages
// through the live_compact_context tool when Penro's cache economics
// say the fold pays. The DSH-side PTC hot-upgrade, preset gate, V4
// session repair and settings UI stay host-side (PORTING.md #67).
//
// No model is called for the cuts themselves, exactly like the original's
// spine cuts. When the card gate refuses (prose-heavy span), nothing is cut
// and Pi's own compaction remains in charge, mirroring the original's
// "wait-80" route.
//
// One tool IS added, unlike the original: spine_recall hands back the
// original text of a cut tool result by the entry-id ref printed on the
// card. Upstream's host covers that need with its shadow store and search
// API; Pi has neither, so the port keeps a sidecar archive next to the
// session file and serves it through the tool (PORTING.md #19).

import {
  backgroundJobId,
  callCommand,
  checkpointPointers,
  estimateTokens,
  fallbackProviderURL,
  insertCardUsageLine,
  lookupProviderURL,
  resolveEngine,
  type EngineResolution,
} from "./plan.ts";
import { LiveControls, CONTROLS_HINT } from "./controls.ts";
import { Economics } from "./economics.ts";
import { piHybridSettings } from "./penro.ts";
import { PenroController, VaultStore, offloadIngress } from "./penro-host.ts";
import {
  FOLD_RECORD_TYPE,
  buildFoldLanding,
  foldBatchRecord,
  foldCardsFromBranch,
} from "./fold-landing.ts";
import {
  appendOnlyMode,
  appendOnlyReason,
  adapter as routeAdapter,
  guardSession,
  noteProtectedMessages,
  reportRoute,
  type AppendOnlyMode,
  type GuardSession,
  type Route,
} from "./route.ts";
import { Type } from "typebox";
import {
  createOfficialCompactionTracker,
  inCooldownWindow,
  latestOfficialCompaction,
  resolveCooldownMs,
  type ProjectedCompactionEntry,
} from "./cooldown.ts";
import { RecallStore, recallHint, recallResult, type RecallItem } from "./recall.ts";
import {
  KEEP_ROUND_TOKENS,
  MID_TURN_MAX_CUTS,
  MID_TURN_MIN_GAIN,
  MID_TURN_REWRITE_LIMIT,
  MID_TURN_STEP_GAP,
  MID_TURN_WINDOW,
  midTurnSkipReason,
  selectNewestChunk,
  URGENT_TOKENS,
  type CallInfo,
  type Chunk,
  type SpanEntry,
} from "./select.ts";

const BIG_GATE = 650000;
const MAX_TAIL = 2200;
const rawMinPressure = Number(process.env.SPINE_MIN_TOKENS);
const MIN_PRESSURE = Number.isFinite(rawMinPressure) && rawMinPressure > 0 ? rawMinPressure : 20000;
const COOLDOWN_MS = resolveCooldownMs();

type PiContentBlock =
  | { type: "text"; text: string }
  | { type: "toolCall"; id: string; name?: string; arguments?: unknown }
  | { type?: string; text?: unknown; id?: unknown; name?: unknown; arguments?: unknown };

interface PiMessage {
  role?: string;
  content?: string | PiContentBlock[];
  toolCallId?: string;
  isError?: boolean;
}

interface ProjectedEntry extends ProjectedCompactionEntry {
  sourceEntry: { id: string; type?: string; timestamp?: string };
  messages?: PiMessage[];
}

interface PiModel {
  id?: string;
  provider?: string;
  baseUrl?: string;
  contextWindow?: number;
  maxTokens?: number;
  cost?: { input?: number; cacheRead?: number; output?: number; cacheWrite?: number };
}

interface PiContext {
  getContextUsage?: () => { tokens?: number; contextWindow?: number } | undefined;
  cwd?: string;
  model?: PiModel;
  modelRegistry?: { getAll?: () => PiModel[] };
  sessionManager?: {
    getSessionFile?: () => string | undefined;
    getSessionId?: () => string | undefined;
    getBranch?: () => { type?: string; customType?: string; data?: unknown }[];
    buildSessionProjection?: () => { entries?: ProjectedEntry[] } | undefined;
  };
  ui?: { notify?: (message: string, level: string) => void };
}

interface ContextEvent {
  messages?: PiMessage[];
}

interface ToolResultEvent {
  toolName: string;
  toolCallId: string;
  input?: unknown;
  content?: PiContentBlock[];
  isError?: boolean;
}

interface TurnEndEvent {
  context?: { contextEntries?: ProjectedEntry[] };
  // Pi's real event also carries these; a non-empty toolResults marks a
  // step boundary inside a run (the loop continues), an empty one the
  // run's final turn.
  turnIndex?: number;
  toolResults?: unknown[];
}

interface ContextEditDraft {
  type: "context_edit";
  targetId: string;
  replacement: { content: { type: "text"; text: string }[] } | null;
}

interface PiExtensionAPI {
  registerCommand?(name: string, options: { description: string; handler(args: string, ctx: PiContext): Promise<void> }): void;
  on(event: "message_end" | "session_tree" | "session_shutdown", handler: (event: any, ctx: PiContext) => void): void;
  on(event: "session_start", handler: (_event: unknown, ctx: PiContext) => Promise<void>): void;
  on(
    event: "turn_end",
    handler: (event: TurnEndEvent, ctx: PiContext) => Promise<{ entries: ContextEditDraft[] } | undefined>,
  ): void;
  on(
    event: "context",
    handler: (event: ContextEvent, ctx: PiContext) => Promise<{ messages: PiMessage[] } | undefined>,
  ): void;
  on(
    event: "tool_result",
    handler: (
      event: ToolResultEvent,
      ctx: PiContext,
    ) => Promise<{ content: PiContentBlock[] } | undefined>,
  ): void;
  // 1.2.4: route observation hooks (best effort; absent on older hosts).
  on(
    event: "before_provider_request" | "before_agent_start",
    handler: (event: unknown, ctx: PiContext) => void,
  ): void;
  appendEntry?: (customType: string, data?: unknown) => void;
  registerTool(tool: {
    name: string;
    label: string;
    description: string;
    promptSnippet: string;
    promptGuidelines: string[];
    parameters: unknown;
    execute: (
      toolCallId: string,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      params: any,
      signal: unknown,
      onUpdate: unknown,
      ctx: PiContext,
    ) => Promise<{ content: [{ type: "text"; text: string }]; details: { found: boolean } }>;
  }): void;
}

function blockText(block: PiContentBlock | null | undefined): string {
  if (!block || typeof block !== "object") return "";
  if (block.type === "text" && typeof block.text === "string") return block.text;
  return "";
}

function messageText(message: PiMessage | null | undefined): string {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map(blockText).filter((part) => part.length > 0).join("\n");
}

function toolCallArgsTokens(messages: PiMessage[]): number {
  let tokens = 0;
  for (const msg of messages) {
    if (!Array.isArray(msg?.content)) continue;
    for (const block of msg.content) {
      if (block?.type !== "toolCall") continue;
      if (typeof block.name === "string" && block.name.length > 0) tokens += estimateTokens(block.name);
      const args = block.arguments;
      if (typeof args === "string") {
        tokens += estimateTokens(args);
      } else if (args && typeof args === "object") {
        try {
          tokens += estimateTokens(JSON.stringify(args));
        } catch {
          // Ignore unserializable arguments.
        }
      }
    }
  }
  return tokens;
}

function toSpanEntries(projected: readonly ProjectedEntry[]): SpanEntry[] {
  const entries: SpanEntry[] = [];
  const callIndex = new Map<string, CallInfo>();
  let turn: number | null = null;
  for (const item of projected) {
    const messages = item?.messages ?? [];
    if (messages.length === 0) continue;
    const message = messages[0];
    const role = typeof message?.role === "string" ? message.role : "custom";
    if (role === "user") turn = (turn ?? 0) + 1;
    const content = Array.isArray(message?.content) ? message.content : [];
    const toolCalls: string[] = [];
    const calls: CallInfo[] = [];
    for (const block of content) {
      if (block?.type === "toolCall" && typeof block.id === "string") {
        toolCalls.push(block.id);
        {
          const name = typeof block.name === "string" ? block.name : "";
          // 1.1.20: the structured file target of a call, projected
          // onto mid-turn cards only (select.ts gates it). Pi's file
          // tools take `path`; accept the common spellings.
          let filePath: string | undefined;
          const args = block.arguments;
          if (args && typeof args === "object") {
            const record = args as Record<string, unknown>;
            if (typeof record.path === "string") filePath = record.path;
            else if (typeof record.filePath === "string") filePath = record.filePath;
            else if (typeof record.file_path === "string") filePath = record.file_path;
          }
          // 1.1.23: a todo_write call's list, for the mid-turn todo
          // protection in select.ts. Arguments arrive as an object in
          // Pi; a JSON string form is parsed the way upstream's
          // parseToolArguments does. Anything unparsable stays
          // undefined and selection treats the update conservatively.
          let todos: unknown;
          if (name === "todo_write") {
            let parsed: unknown = block.arguments;
            if (typeof parsed === "string") {
              try { parsed = JSON.parse(parsed); } catch { parsed = undefined; }
            }
            if (parsed && typeof parsed === "object") todos = (parsed as Record<string, unknown>).todos;
          }
          // 1.1.22: a reused id replaces the index entry — a result must
          // pair with its own call (the entry pushed earlier keeps the
          // previous CallInfo object), never the first call's target.
          const info: CallInfo = {
            id: block.id,
            name,
            command: callCommand(name, block.arguments),
            args: block.arguments,
            filePath,
            seq: entries.length,
            todos,
          };
          callIndex.set(block.id, info);
          calls.push(info);
        }
      }
    }
    const text = messages.map(messageText).join("\n");
    const toolResultFor = role === "toolResult" && typeof message.toolCallId === "string" ? message.toolCallId : null;
    entries.push({
      id: item.sourceEntry.id,
      role,
      text,
      tokens: estimateTokens(text) + toolCallArgsTokens(messages),
      toolCalls,
      toolResultFor,
      isError: message?.isError === true,
      turn,
      call: toolResultFor ? callIndex.get(toolResultFor) || null : null,
      calls: calls.length > 0 ? calls : undefined,
      backgroundStart: toolResultFor ? Boolean(backgroundJobId(text)) : false,
      seq: entries.length,
    });
  }
  return entries;
}

// Engine identity from the session's model: provider name and base URL,
// with the registry as the lookup table, mirroring the host wiring in
// upstream index.js (requestHeader / requestContext / listProviders).
// Registry rows are grouped per provider, each carrying its models, so
// a model-level URL wins over the provider-level one (1.1.6, #45).

// 1.2.4 (#139): the proxy cache guard. A local address that is really a
// proxy in front of a cloud model reports cache counters in its usage;
// seeing one on a non-interrupted assistant message turns the route's
// cache economics on (projected drain and the turn-end gain floor).
// The cursor lives per session so resumed transcripts keep the evidence.
// WeakMap keys must be objects: key by the live ctx (one per session run)
// so a string route key can never be passed in by accident.
const cacheObservations = new WeakMap<object, number | true>();
function observedCache(session: object, events: readonly any[] | undefined): boolean {
  if (!session || (typeof session !== "object" && typeof session !== "function")) return false;
  if (events?.some((m) => (m?.role === "assistant" || m?.message?.role === "assistant"))) {
    // Also accept Pi content items and session entries with a wrapped message.
  }
  const list = (events ?? []).map((m: any) => (m?.message ? m.message : m));
  const seen = cacheObservations.get(session) ?? 0;
  if (seen === true) return true;
  for (let i = seen <= list.length ? seen : 0; i < list.length; i += 1) {
    const message = list[i];
    if (message?.role !== "assistant") continue;
    const usage = (message as any)?.usage;
    if (usage?.interrupted === true) continue;
    const read = usage?.cacheReadTokens ?? usage?.cacheRead;
    const write = usage?.cacheWriteTokens ?? usage?.cacheWrite;
    if ([read, write].some((n) => Number.isSafeInteger(n) && n > 0)) {
      cacheObservations.set(session, true);
      return true;
    }
  }
  cacheObservations.set(session, list.length);
  return false;
}

// 1.2.3 (#133): the turn-end batch net-gain floor (SPINE_TURN_END_MIN_GAIN,
// default 0 = off). Pi has no host pressure line, so the window limit is
// mirrored from Pi's live capacity: thresholdRatio 0.8, headroom 65536,
// output reservation from the model's maxTokens, bounded by BIG_GATE — the
// same shape as upstream's turnEndGainFloor, and it returns 0 whenever the
// capacity is unknown so a possibly-useful cut is never delayed.
const TURN_END_THRESHOLD_RATIO = 0.8;
const TURN_END_HEADROOM_TOKENS = 65536;
const TURN_END_OUTPUT_RESERVE = 8192;
function resolveTurnEndMinGain(env: Record<string, string | undefined> = process.env): number {
  const raw = env.SPINE_TURN_END_MIN_GAIN;
  if (raw === undefined || raw.trim() === "") return 0;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}
function turnEndGainFloor(
  configured: number,
  capacity: { contextWindow?: number; maxTokens?: number },
  total: number,
  growth: number,
): number {
  if (!Number.isSafeInteger(configured) || configured <= 0) return 0;
  const window = capacity.contextWindow;
  if (!Number.isSafeInteger(window) || (window as number) <= 0) return 0;
  const reserve = capacity.maxTokens;
  const safeReserve = Number.isSafeInteger(reserve) && (reserve as number) >= 0
    ? Math.min(reserve as number, TURN_END_OUTPUT_RESERVE)
    : TURN_END_OUTPUT_RESERVE;
  const limit = Math.floor(Math.min(
    (window as number) * TURN_END_THRESHOLD_RATIO,
    (window as number) - safeReserve - TURN_END_HEADROOM_TOKENS,
    BIG_GATE,
  ));
  if (!Number.isFinite(limit) || limit <= 0) return 0;
  return total + Math.max(growth, configured) < limit ? configured : 0;
}

interface DrainNote {
  kind: "cut";
  saved: number;
  afterPrefix?: number;
}

// Upstream shadow.js drainRewrite: only the first cut's suffix pays the
// rewrite, less what the following cuts in the batch save.
function drainRewrite(notes: readonly DrainNote[]): number {
  const cuts = notes.filter((note) => note?.kind === "cut" && note.saved > 0);
  if (cuts.length === 0) return 0;
  const later = cuts.slice(1).reduce((sum, note) => sum + (note.saved || 0), 0);
  return Math.max(0, (cuts[0].afterPrefix || 0) - later);
}

// Upstream index.js projectedDrain: price a batch of cuts against one
// total. At admission the actual first card replaces the planner's quote.
function projectedDrain(total: number, chunk: { tokens: number; prefix: number }, saved: number, following: readonly DrainNote[]) {
  const notes: DrainNote[] = [
    { kind: "cut", saved, afterPrefix: Math.max(0, total - saved - chunk.prefix) },
    ...following,
  ];
  return {
    plannedCuts: notes.length,
    estimatedSaved: notes.reduce((sum, note) => sum + note.saved, 0),
    estimatedRewrite: drainRewrite(notes),
  };
}

// Upstream index.js lowGainBatch: the batch is small AND costs more to
// rewrite than it saves; otherwise scheduling it is still a net win.
function lowGainBatch(batch: { estimatedSaved: number; estimatedRewrite: number }, floor: number): boolean {
  return batch.estimatedSaved < floor && batch.estimatedRewrite > batch.estimatedSaved;
}

// 1.2.4 route settings. Pi has no host config, so the environment feeds
// SPINE_ENGINE_MODE (alias read by plan.ts resolveEngine) and
// SPINE_APPEND_ONLY_GUARD (auto | on | off — see route.ts).
function engineFor(ctx: PiContext): EngineResolution {
  let provider = "";
  let baseURL = "";
  try {
    provider = typeof ctx?.model?.provider === "string" ? ctx.model.provider : "";
    baseURL = typeof ctx?.model?.baseUrl === "string" ? ctx.model.baseUrl : "";
    if (!baseURL && provider) {
      const byProvider = new Map<string, { provider: string; id: string; baseURL: string; models: { id: string; baseURL: string }[] }>();
      for (const model of ctx?.modelRegistry?.getAll?.() || []) {
        const name = typeof model?.provider === "string" ? model.provider : "";
        if (!name) continue;
        let row = byProvider.get(name);
        if (!row) {
          row = { provider: name, id: name, baseURL: "", models: [] };
          byProvider.set(name, row);
        }
        const url = typeof model?.baseUrl === "string" ? model.baseUrl : "";
        if (!row.baseURL && url) row.baseURL = url;
        if (typeof model?.id === "string" && url) row.models.push({ id: model.id, baseURL: url });
      }
      const modelId = typeof ctx?.model?.id === "string" ? ctx.model.id : "";
      baseURL = lookupProviderURL(provider, [...byProvider.values()], modelId);
    }
  } catch {
    // Resolution must never break a turn; fall through to the fallback.
  }
  if (!baseURL) baseURL = fallbackProviderURL(provider);
  // 1.2.4 (#139): an explicit local route must still surface its source
  // (address vs provider) so the proxy cache guard only fires on one.
  // resolveEngine reads SPINE_ENGINE_MODE as a fallback alias.
  return resolveEngine({ provider, baseURL, env: process.env });
}

export default function liveCompact(pi: PiExtensionAPI) {
  // Turn-growth bookkeeping for the cloud drain trigger. Reset on
  // session_start so switching sessions in one Pi process never leaks state.
  let turnBase: number | null = null;
  let maxTurnGrowth = 0;
  // 1.1.20 mid-turn budget, per run: attempts are spaced by steps and
  // each committed cut charges its rewrite against a rolling window.
  let midBudget: { nextStep: number; charges: { step: number; rewrite: number }[]; after: number | null } | null = null;
  // Cooldown tracker: restored official compactions only prime the
  // baseline; each live one yields exactly one pass (PORTING.md #27).
  let compactionTracker = createOfficialCompactionTracker();
  // 1.2.4 append-only guard: the route the guard last saw and whether it
  // is in force (see guardFor below).
  let guardReason: string | null = null;
  let guardGeneration = 0;

  // Archive of cut tool-result originals, served by spine_recall.
  const store = new RecallStore();
  let economics = new Economics();
  const controls = new LiveControls(() => economics.lines());
  const paused = () => controls.frozen || process.env.SPINE_STAND_DOWN === "1";
  const counts = () => ({ cuts: 0, saved: 0, rewrite: 0, rewriteHeavy: 0 });
  let review = counts();
  const recordCut = (trigger: string, saved: number, rewrite: number, cuts = 1) => {
    review.cuts += cuts;
    review.saved += saved;
    review.rewrite += rewrite;
    if (rewrite > saved) review.rewriteHeavy++;
    economics.record(`cut:${trigger}`, saved, rewrite, trigger, cuts);
  };
  // 1.2.0 Penro layer: vault sidecar + per-session controller, and the
  // set of projected entries that are fold cards (rebuilt from the
  // session's spine-fold records on session_start).
  const vault = new VaultStore();
  const foldCards = new Map<string, string>();
  let penro: PenroController | null = null;
  // Persist one batch record for a validated landing. Returns false (and
  // writes nothing) when no appendEntry is available or the write throws:
  // the landing block treats that as a failed commit and lands nothing.
  const persistFoldMetadata = (
    api: PiExtensionAPI,
    landed: readonly { plan: { foldId: string; target: string; entryIds: string[]; cardText: string } }[],
  ): boolean => {
    if (typeof api.appendEntry !== "function") return false;
    try {
      api.appendEntry(FOLD_RECORD_TYPE, foldBatchRecord(landed));
      return true;
    } catch {
      return false;
    }
  };
  const bindStore = (ctx: PiContext) => {
    try {
      store.bind(ctx?.sessionManager?.getSessionFile?.());
      vault.bind(ctx?.sessionManager?.getSessionFile?.(), ctx?.sessionManager?.getSessionId?.());
    } catch {
      // Archive binding must never break a turn.
    }
  };
  const ensurePenro = (ctx: PiContext): PenroController => {
    if (!penro) {
      penro = new PenroController({
        vault,
        foldCards,
        cutLookup: (id) => store.get(id)?.text,
      });
    }
    try {
      penro.configure({
        id: typeof ctx?.model?.id === "string" ? ctx.model.id : undefined,
        cost: ctx?.model?.cost,
        contextWindow: ctx?.model?.contextWindow ?? ctx?.getContextUsage?.()?.contextWindow,
        maxTokens: ctx?.model?.maxTokens,
      }, controls.preset);
    } catch {
      // Pricing configuration must never break a turn.
    }
    return penro;
  };
  // 1.2.4 append-only reasoning guard (route.ts, upstream penro-route.js).
  // Only structured assistant items count: quoted tool output and plain
  // reasoning text never raise it. The guard pauses local cuts and stage
  // folds; recall (spine_recall / live_compact_context read/find) and
  // ingress keep working, matching upstream's guard scope.
  //
  // Pi has no request header object: the live route is ctx.model (its
  // provider, id and api id) plus whatever route the host announced for
  // the prepared request (before_provider_request / before_agent_start).
  // The surface is the session projection — every message the model would
  // see, in order.
  const preparedRoutes = new Map<string, Route>();
  const routeKey = (ctx: PiContext): string => {
    try {
      return String(ctx?.sessionManager?.getSessionFile?.() ?? ctx?.sessionManager?.getSessionId?.() ?? "");
    } catch {
      return "";
    }
  };
  const routeOf = (ctx: PiContext): Route => ({
    provider: typeof ctx?.model?.provider === "string" ? ctx.model.provider : undefined,
    model: typeof ctx?.model?.id === "string" ? ctx.model.id : undefined,
    api: routeAdapter(ctx?.model),
  });
  const guardSessionFor = (ctx: PiContext, projected: readonly ProjectedEntry[]): GuardSession =>
    guardSession(routeKey(ctx), () => projected as any, () => guardGeneration, {
      api: routeAdapter(ctx?.model),
    });
  const contextMessages = (projected: readonly ProjectedEntry[]): any[] => {
    const all: any[] = [];
    for (const item of projected) {
      for (const message of item?.messages ?? []) all.push(message);
    }
    return all;
  };
  const guardFor = (ctx: PiContext, projected: readonly ProjectedEntry[], prepared?: Route): boolean => {
    const key = routeKey(ctx);
    const live = routeOf(ctx);
    const announced = prepared ?? preparedRoutes.get(key);
    // The prepared provider payload is authoritative for the request
    // being built (upstream: agent-loop request options beat the durable
    // header); the live model fills in what the payload did not state.
    const options: Route = announced
      ? { ...live, ...announced }
      : live;
    const session = guardSessionFor(ctx, projected);
    const switched = options.model !== live.model || options.provider !== live.provider;
    if (switched) guardGeneration += 1;
    const route = { ...options, api: options.api ?? live.api };
    // A prepared request builds its guarded route first: report and note
    // protection before asking (upstream appends the request options and
    // tests options.messages.some(protectedMessage) inside the reason).
    reportRoute(session, route);
    noteProtectedMessages(session, contextMessages(projected));
    const reason = appendOnlyReason(session, appendOnlyMode(undefined));
    if (reason) penro?.invalidateGrant();
    if ((guardReason ?? null) !== (reason ?? null)) {
      guardReason = reason ?? null;
      guardGeneration += 1;
    }
    return !!reason;
  };
  const appendOnlyBlock = (ctx: PiContext, projected: readonly ProjectedEntry[]): boolean => guardFor(ctx, projected);
  const onRoutePrepared = (event: unknown, ctx: PiContext): void => {
    // The payload/event shape is host-defined: read only recognizable
    // route fields, never prompt text.
    const payload = (event as any)?.payload ?? (event as any)?.headers ?? event;
    const inner = payload && typeof payload === "object" ? (payload as any) : undefined;
    const live = routeOf(ctx);
    const provider = typeof inner?.provider === "string" ? inner.provider : live.provider;
    const modelId = typeof inner?.model === "string" ? inner.model
      : inner?.model && typeof inner.model === "object" && typeof inner.model.id === "string" ? inner.model.id
      : live.model;
    const api = typeof inner?.api === "string" ? inner.api
      : inner?.api && typeof inner.api === "object" && typeof inner.api.id === "string" ? inner.api.id
      : live.api;
    if (provider || modelId || api) preparedRoutes.set(routeKey(ctx), { provider, model: modelId, api });
  };
  const compactionIdsOf = (projected: readonly ProjectedEntry[]): Set<string> =>
    new Set(
      projected
        .filter((item) => item?.sourceEntry?.type === "compaction")
        .map((item) => item.sourceEntry.id),
    );
  const projectionOf = (ctx: PiContext): ProjectedEntry[] => {
    try {
      return ctx?.sessionManager?.buildSessionProjection?.()?.entries ?? [];
    } catch {
      return [];
    }
  };
  const restore = async (_event: unknown, ctx: PiContext) => {
    economics.flushPending();
    economics = new Economics();
    review = counts();
    controls.restore([]);
    try {
      economics.bind(ctx.sessionManager?.getSessionFile?.());
      controls.restore(ctx.sessionManager?.getBranch?.() ?? []);
    } catch { controls.frozen = true; }
    turnBase = null;
    maxTurnGrowth = 0;
    midBudget = null;
    compactionTracker = createOfficialCompactionTracker();
    penro = null;
    foldCards.clear();
    guardReason = null;
    guardGeneration = 0;
    preparedRoutes.delete(routeKey(ctx));
    bindStore(ctx);
    try {
      // Rebuild the fold-card map from the session's spine-fold records
      // (batch and legacy shapes), but only for cards actually projected
      // with the matching [shadow:fold:<id>] pointer — a record whose
      // card is gone never resurrects a phantom card.
      for (const [firstEntryId, foldId] of foldCardsFromBranch(
        ctx?.sessionManager?.getBranch?.() ?? [],
        toSpanEntries(projectionOf(ctx)),
      )) {
        foldCards.set(firstEntryId, foldId);
      }
    } catch {
      // Fold recognition degrades to in-memory only, never a crash.
    }
  };
  pi.on("session_start", restore);
  pi.on("session_tree", restore);
  pi.on("session_shutdown", () => economics.flushPending());
  pi.on("message_end", ({ message }) => {
    if (message?.role !== "assistant") return;
    economics.observe("", { ...message.usage, model: message.model && `${message.provider}/${message.model}`,
      interrupted: message.usage?.interrupted || ["aborted", "error"].includes(message.stopReason) });
  });
  pi.registerCommand?.("live-compact", {
    description: CONTROLS_HINT,
    async handler(args, ctx) {
      try {
        const reply = /^stats\s+--review(?:\s+--json)?$/.test(args.trim())
          ? JSON.stringify(review)
          : controls.command(args, (type, data) => {
              if (!pi.appendEntry) throw Error("Session persistence unavailable");
              if (penro?.busy || penro?.pendingFold || penro?.pendingCorrection) throw Error("Session busy");
              pi.appendEntry(type, data);
              penro?.invalidateGrant();
              turnBase = midBudget = null;
              maxTurnGrowth = 0;
            }, () => JSON.stringify({ ...controls.status(), ...review, ...penro?.stats, guardReason }));
        ctx.ui?.notify?.(reply, "info");
      } catch (e) { ctx.ui?.notify?.(String(e), "error"); }
    },
  });
  pi.registerTool({
    name: "spine_recall",
    label: "Spine Recall",
    description:
      "取回被 Spine 卡片切掉的工具原文存档。卡片上的指针只剩摘录；需要确切原文时，用卡片「原文存档」行给出的 ref（条目 id）调用本工具，不要为了拿回被切内容而重新读取源文件。Retrieves the archived original tool output that a Spine extract card replaced, by the entry-id ref printed on the card.",
    promptSnippet: "spine_recall: get back tool output a Spine card cut, by the ref on the card",
    promptGuidelines: [
      "When a Spine extract card cut tool output you still need, call spine_recall with the ref printed on the card instead of re-reading the source file.",
    ],
    parameters: Type.Object({
      ref: Type.String({ description: "The entry id printed on the Spine card's 原文存档 line" }),
      toFile: Type.Optional(
        Type.Boolean({ description: "Write the original to a file and return its path instead of returning it inline" }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      bindStore(ctx);
      const result = recallResult(store, String(params?.ref ?? ""), params?.toFile === true);
      return { content: [{ type: "text" as const, text: result.text }], details: { found: result.found } };
    },
  });

  // 1.2.0: the Penro context tool (upstream's live_compact_context).
  // Read/find serve the vault and the group inventory; fold validates
  // against the current notice grant and lands at the enclosing
  // turn_end boundary (penro-host.ts, PORTING.md #66).
  pi.registerTool({
    name: "live_compact_context",
    label: "Live Compact Context",
    description:
      "Read exact archived lines from Live Compact shadow items (action='read', target='ingress:<id>'|'cut:<id>'|'fold:index'|'fold:<id>'|'fold:<id>:catalog'|'<toolCallId>', optional offset/limit/query), search completed context groups (action='find', queries=[...]), or fold completed multi-stage history ranges (action='fold', changes=[{start_id, end_id?, text}]) ONLY when a <live_compact_notice> is present.",
    promptSnippet: "live_compact_context: read archived context, find groups, or fold completed stages when a notice invites it",
    promptGuidelines: [
      "Call live_compact_context with action='fold' only when a <live_compact_notice> is present, and call it alone (no other tool calls in the same message).",
    ],
    parameters: Type.Object({
      action: Type.String({ description: "read | find | fold | replace" }),
      target: Type.Optional(Type.String()),
      offset: Type.Optional(Type.Integer()),
      limit: Type.Optional(Type.Integer()),
      query: Type.Optional(Type.String()),
      column: Type.Optional(Type.Integer()),
      queries: Type.Optional(Type.Array(Type.String())),
      changes: Type.Optional(
        Type.Array(
          Type.Object({
            start_id: Type.String(),
            end_id: Type.Optional(Type.String()),
            text: Type.Union([Type.String(), Type.Null()], { description: "Summary, or null to archive and omit an authorized range" }),
            correction: Type.Optional(Type.Boolean({ description: "Experimental: append a correction without replacing the summary" })),
            override: Type.Optional(Type.Boolean({ description: "Experimental: allow a single non-shrinking summary update" })),
          }, { additionalProperties: false }),
          { minItems: 1, maxItems: 8 },
        ),
      ),
    }),
    async execute(toolCallId, params, _signal, _onUpdate, ctx) {
      bindStore(ctx);
      const projected = projectionOf(ctx);
      const controller = ensurePenro(ctx);
      const entries = toSpanEntries(projected);
      // 1.2.4 append-only guard: a folded span would rewrite the signed
      // or encrypted reasoning prefix, so fold is refused while it holds
      // (read and find keep working).
      if (paused() && !["read", "find"].includes(params?.action)) throw Error("Live Compact is paused");
      if ((params?.action === "fold" || params?.action === "replace") && appendOnlyBlock(ctx, projected)) {
        throw Error("Append-only reasoning guard: fold is paused for this signed or encrypted route");
      }
      const result = await controller.execute(params ?? {}, entries, { toolCallId }, compactionIdsOf(projected));
      // Pi persists the JSON result (including correctionText) as the tool message.
      if (result && typeof result === "object" && "corrected" in result) controller.takeCorrection();
      return {
        content: [{ type: "text" as const, text: JSON.stringify(result) }],
        details: { found: true },
      };
    },
  });

  // 1.2.0 ingress: a tool result is offloaded to the vault before it
  // enters the context when Penro's measured economics say the preview
  // is cheaper than carrying the original (penro-ingress.js mapping).
  pi.on("tool_result", async (event, ctx) => {
    if (paused()) return;
    bindStore(ctx);
    const controller = ensurePenro(ctx);
    const preview = offloadIngress({
      name: event.toolName,
      callId: event.toolCallId,
      args: event.input,
      isError: event.isError === true,
      blocks: (event.content ?? []) as { type: string; text?: string }[],
      controller,
      settings: piHybridSettings(),
      vault,
    });
    if (!preview) return;
    return {
      content: [
        { type: "text" as const, text: preview },
        ...(event.content ?? []).filter((block) => block?.type !== "text"),
      ],
    };
  });

  // 1.2.0 stage fold: per request, refresh the Penro observation and,
  // when the policy's economics authorize a fold, append the transient
  // <live_compact_notice> invitation (upstream appends it to the
  // request inside its llm stream wrap; Pi's context boundary is the
  // same point).
  // 1.2.4 route observation: the prepared provider request carries the
  // model route (upstream's requestHeader). Pi announces it through the
  // before_provider_request / before_provider_headers hooks, and the
  // before_agent_start hook marks a new run's first request.
  const observePrepared: (event: unknown, ctx: PiContext) => void = (event, ctx) => {
    if (process.env.SPINE_STAND_DOWN === "1") return;
    onRoutePrepared(event, ctx);
    const projected = projectionOf(ctx);
    if (projected.length > 0) guardFor(ctx, projected);
  };
  try {
    pi.on("before_provider_request" as any, observePrepared as any);
    pi.on("before_agent_start" as any, observePrepared as any);
  } catch {
    // Older hosts without the hooks: the guard still sees the live model.
  }
  pi.on("context", async (event, ctx) => {
    if (paused()) return;
    bindStore(ctx);
    const controller = ensurePenro(ctx);
    const projected = projectionOf(ctx);
    if (projected.length === 0) return;
    const entries = toSpanEntries(projected);
    // 1.2.4: the live request carries the session's assistant usage and
    // structured reasoning blocks; collect both from the projection and
    // the event messages (whichever has them) before the guard runs.
    observedCache(ctx, [...contextMessages(projected), ...(event.messages ?? [])]);
    const usage = ctx.getContextUsage?.();
    const latest = typeof usage?.tokens === "number" ? usage.tokens : 0;
    const messages = event.messages ?? [];
    let lastOutput: number | undefined;
    for (let i = messages.length - 1; i >= 0; i--) {
      const candidate = messages[i] as PiMessage & { usage?: { output?: unknown } };
      if (candidate?.role === "assistant") {
        if (typeof candidate.usage?.output === "number") lastOutput = candidate.usage.output;
        break;
      }
    }
    controller.observe(entries, latest, lastOutput);
    // 1.2.4 append-only guard: a signed or encrypted reasoning prefix
    // pauses the stage-fold notice (read/find and ingress stay live).
    if (appendOnlyBlock(ctx, projected)) return;
    if (!piHybridSettings().stageFold) return;
    const notice = controller.notice(entries, compactionIdsOf(projected));
    if (!notice) return;
    return {
      messages: [
        ...messages,
        { role: "user", content: [{ type: "text" as const, text: notice }] } as PiMessage,
      ],
    };
  });

  pi.on("turn_end", async (event, ctx) => {
    // Stand-down (1.1.6, PORTING.md #32): read per turn, matching upstream.
    if (paused()) return;
    bindStore(ctx);
    const hybrid = piHybridSettings();
    const penroCtl = ensurePenro(ctx);
    const usage = ctx.getContextUsage?.();
    // Pi's live surface is the session projection; the event may carry the
    // same entries explicitly (tests, older hosts).
    const projected = event.context?.contextEntries ?? projectionOf(ctx);
    let work = toSpanEntries(projected);
    const hostTotal = typeof usage?.tokens === "number" ? usage.tokens : work.reduce((sum, e) => sum + e.tokens, 0);
    const settleTurnBaseline = () => {
      turnBase = hostTotal;
      maxTurnGrowth = 0;
    };
    // 1.2.4 append-only guard: while the route or its surface carries a
    // signed or encrypted reasoning prefix, the turn stands down before
    // any cut or fold landing — recall and ingress stay live. It lands
    // regardless of the other gates, matching the original's finishTurn.
    if (appendOnlyBlock(ctx, projected)) {
      if (!(Array.isArray(event.toolResults) && event.toolResults.length > 0)) settleTurnBaseline();
      return;
    }
    // 1.1.20: a turn_end still carrying tool results is a step boundary
    // inside a run — upstream's pre-step point. Mid-run passes never
    // settle the turn baseline or the growth tracker; those belong to
    // the run's final turn_end.
    const midRun = Array.isArray(event.toolResults) && event.toolResults.length > 0;
    // 1.2.0 stage fold landing: a fold the model committed through
    // live_compact_context during this run replaces its span here, at
    // the same boundary the cuts use (upstream replaces the surface
    // inside the tool call; Pi tools cannot, PORTING.md #66). A fold
    // lands regardless of the local-cut gate and the big gate.
    if (penroCtl.pendingFold) {
      const plans = penroCtl.pendingFold;
      penroCtl.pendingFold = null;
      // Notification must never decide the landing: a host ui that throws
      // still leaves the validated batch to land.
      const notifyText = (message: string, level: string) => {
        try {
          ctx.ui?.notify?.(message, level);
        } catch {
          // Notification failure is isolated from the fold.
        }
      };
      // Re-validate the WHOLE batch before any side effect (foldCards,
      // appendEntry, onFoldCommitted): every plan's full span, id order
      // and batch-wide non-overlap. Any failure lands nothing.
      const landing = buildFoldLanding(plans, work, estimateTokens);
      if (!landing.ok) {
        notifyText(`spine fold skipped (${landing.error ?? "invalid"} at plan ${landing.failedIndex ?? 0})`, "warning");
      } else if (landing.landed.length > 0) {
        // Persist the batch record BEFORE the drafts are returned: a
        // write failure stops the commit, so the surface never carries a
        // card the session file does not record (and onFoldCommitted is
        // never told about a fold that did not land).
        const cards = landing.carded;
        const persisted = !cards.length || persistFoldMetadata(pi, cards);
        if (!persisted) {
          notifyText("spine fold metadata write failed; landing skipped", "warning");
        } else {
          const drafts: ContextEditDraft[] = landing.drafts;
          const landedPlans = landing.landed.map((entry) => entry.plan);
          for (const { plan } of landing.landed) {
            for (const id of plan.entryIds) foldCards.delete(id);
            if (plan.cardText) foldCards.set(plan.entryIds[0], plan.foldId);
          }
          penroCtl.onFoldCommitted(landedPlans, landing.delta);
          if (!midRun) settleTurnBaseline();
          notifyText(`spine fold x${landedPlans.length} total=${hostTotal} -> ${Math.max(0, hostTotal + landing.delta)}`, "info");
          return { entries: drafts };
        }
      }
    }
    if (hostTotal >= BIG_GATE) {
      if (!midRun) settleTurnBaseline();
      return;
    }

    // Cooldown (1.0.9, baseline rule 1.1.2): a fresh official compaction
    // makes this pass yield once, so its summary is not rolled into a
    // spine card right away; one already present at the first pass is
    // restored history and never yields.
    const official = latestOfficialCompaction(projected);
    if (compactionTracker.observe(official)) {
      // 1.2.0: Penro hears about native compactions too (its
      // estimators treat them as a surface reset, upstream's
      // commitOfficialRegion generation check).
      penroCtl.onNativeCompacted();
      if (!midRun) settleTurnBaseline();
      return;
    }
    if (inCooldownWindow(official, COOLDOWN_MS)) {
      if (!midRun) settleTurnBaseline();
      return;
    }

    // 1.2.0 hybrid gate: SPINE_LOCAL_CUT=0 is pure Penro mode — every
    // local-cut path (turn-end, mid-turn, capture) stands down, while
    // ingress offload and stage fold above keep working.
    if (!hybrid.localCut) {
      if (!midRun) settleTurnBaseline();
      return;
    }

    // Shared card assembly for both passes: archive the span's largest
    // tool results and name their recall refs on the card (PORTING
    // #19), then the opt-in usage snapshot line (1.1.18 #89). Returns
    // null when the framed card does not shrink its span.
    const assembleCard = (entriesNow: SpanEntry[], chunk: Chunk, totalForUsage: number, isDrain: boolean) => {
      const span = entriesNow.slice(chunk.start, chunk.end + 1);
      let cardText = chunk.card.text;
      const recallItems: RecallItem[] = span
        .filter((entry) => entry.role === "toolResult" && entry.text.length > 0)
        .sort((a, b) => b.text.length - a.text.length)
        .slice(0, 3)
        .map((entry) => {
          const name = entry.call?.name || "tool";
          const cmd = entry.call?.command || "";
          return {
            id: entry.id,
            label: cmd && cmd !== name ? `${name} "${cmd}"` : name,
            text: entry.text,
          };
        });
      if (recallItems.length > 0) cardText += `\n${recallHint(recallItems)}`;
      // 1.2.0 (upstream checkpointPointers): when this cut summarizes
      // an ingress preview, carry the ingress pointer onto the card so
      // the archived original stays reachable through the cut.
      if (recallItems.length > 0 && span.some((entry) => entry.text.includes("[shadow:ingress:"))) {
        const pointers = checkpointPointers(
          span[0].id,
          span.map((entry) => ({ toolCallId: entry.toolResultFor, text: entry.text })),
        );
        if (pointers.text.includes("[shadow:ingress:")) cardText += `\n${pointers.text}`;
      }
      const cardTokens = estimateTokens(cardText);
      // 1.1.22 (#19): with no valid base cost the cut cannot be shown to
      // shrink its span — keep the original instead of passing the gate.
      if (!Number.isFinite(cardTokens) || cardTokens <= 0) return null;
      if (cardTokens >= chunk.tokens) return null;
      // The snapshot line is dropped again if it would bust the
      // card-size budget or the drain minimum-saved guard; pointer
      // cards never get it.
      if (process.env.SPINE_CARD_USAGE === "1" && chunk.pointerOnly !== true) {
        let contextWindow: number | undefined;
        try {
          const live = ctx.getContextUsage?.();
          contextWindow = typeof live?.contextWindow === "number" ? live.contextWindow : undefined;
        } catch {
          // Usage lookup must never break a turn; the line is skipped.
        }
        const usedTokens = Math.max(0, totalForUsage - chunk.tokens + cardTokens);
        const withUsage = insertCardUsageLine(cardText, { usedTokens, contextWindow });
        if (withUsage !== cardText) {
          const usageTokens = estimateTokens(withUsage);
          const bustsBudget = usageTokens >= chunk.tokens ||
            (isDrain && chunk.prefix > 0 && chunk.tokens - usageTokens < Math.ceil(chunk.tokens * 0.01));
          if (!bustsBudget) {
            return { span, cardText: withUsage, cardTokens: usageTokens, recallItems };
          }
        }
      }
      return { span, cardText, cardTokens, recallItems };
    };
    const draftsFor = (span: SpanEntry[], cardText: string): ContextEditDraft[] =>
      span.map((entry, i) => (
        i === 0
          ? { type: "context_edit" as const, targetId: entry.id, replacement: { content: [{ type: "text" as const, text: cardText }] } }
          : { type: "context_edit" as const, targetId: entry.id, replacement: null }
      ));

    if (midRun) {
      // 1.1.20 mid-turn pass (PORTING.md #56): one restricted cut at a
      // step boundary. SPINE_MID_TURN=0 restores turn-end-only cuts.
      if (process.env.SPINE_MID_TURN === "0") return;
      const step = typeof event.turnIndex === "number" && Number.isSafeInteger(event.turnIndex) && event.turnIndex >= 0
        ? event.turnIndex + 1
        : -1;
      if (step === 1) midBudget = null;
      if (step < 1) return;
      const budget = midBudget ?? (midBudget = { nextStep: 1, charges: [], after: null });
      if (step < budget.nextStep) return;
      const charges = budget.charges.filter((charge) => step - charge.step < MID_TURN_WINDOW);
      const spent = charges.reduce((sum, charge) => sum + charge.rewrite, 0);
      if (charges.length >= MID_TURN_MAX_CUTS || spent >= MID_TURN_REWRITE_LIMIT) return;
      if (budget.after !== null && hostTotal < budget.after + MID_TURN_MIN_GAIN) return;
      if (!(hostTotal >= URGENT_TOKENS && hostTotal >= MIN_PRESSURE &&
            hostTotal > KEEP_ROUND_TOKENS && hostTotal < BIG_GATE)) return;
      // The attempt itself consumes the step gap, profitable or not;
      // only a committed cut spends rewrite budget, and a failed pass
      // never touches the turn-end retry state.
      budget.charges = charges;
      budget.nextStep = step + MID_TURN_STEP_GAP;
      const { engine } = engineFor(ctx);
      const chunk = selectNewestChunk(work, { engine, totalTokens: hostTotal, drain: true, midTurn: true, cwd: typeof ctx?.cwd === "string" ? ctx.cwd : undefined });
      if (!chunk) return;
      const assembled = assembleCard(work, chunk, hostTotal, true);
      if (!assembled) return;
      if (midTurnSkipReason(chunk, hostTotal, assembled.cardTokens, spent)) return;
      if (!assembled.recallItems.every(item => store.put(item))) return;
      budget.after = Math.max(0, hostTotal - chunk.tokens + assembled.cardTokens);
      budget.charges.push({ step, rewrite: Math.max(0, budget.after - chunk.prefix) });
      recordCut("mid-turn", hostTotal - budget.after, Math.max(0, budget.after - chunk.prefix));
      // 1.2.0: Penro rent retirement for the local prune.
      penroCtl.onLocalPrune(
        { removedTokens: chunk.tokens, summaryTokens: assembled.cardTokens, chunkStart: chunk.start, chunkEnd: chunk.end },
        [...work.slice(0, chunk.start), { ...assembled.span[0], text: assembled.cardText, tokens: assembled.cardTokens }, ...work.slice(chunk.end + 1)],
        compactionIdsOf(projected),
      );
      ctx.ui?.notify?.(`spine mid-turn cut total=${hostTotal} -> ${budget.after}`, "info");
      return { entries: draftsFor(assembled.span, assembled.cardText) };
    }

    // The run is over: the mid-turn budget dies with it, and the full
    // turn-end maintenance runs as before.
    midBudget = null;
    if (hostTotal < MIN_PRESSURE) {
      settleTurnBaseline();
      return;
    }
    const resolved = engineFor(ctx);
    const engine = resolved.engine;
    const growth = Math.max(0, hostTotal - (turnBase ?? hostTotal));
    maxTurnGrowth = Math.max(maxTurnGrowth, growth);
    // 1.2.4 (#139): a local address that is really a proxy reports cache
    // counters in an assistant message's usage; that evidence turns the
    // route's cache economics on — projected drain and the gain floor are
    // then measured like cloud. Explicit local (SPINE_ENGINE_MODE=local,
    // source env) stays urgent-line only. The evidence is re-read from the
    // context messages (Pi's live assistant messages) and remembered per
    // session so resumed transcripts keep it.
    const local = resolved.engine === "local";
    const proxy = local && resolved.source === "address" && observedCache(ctx, contextMessages(projected));
    const urgentLocal = local && hostTotal >= URGENT_TOKENS && hostTotal > KEEP_ROUND_TOKENS;
    // 1.1.16 (#80): projected drain stays a cloud-route behaviour, but
    // the urgent line now drains on every route — a local route drains
    // once the total reaches URGENT_TOKENS (and is past the keep rail).
    // A proxy local route measures like cloud (projected drain too).
    const projectedOver = maxTurnGrowth > 0 && hostTotal + maxTurnGrowth > KEEP_ROUND_TOKENS;
    const drain = local
      ? urgentLocal || (proxy && projectedOver)
      : projectedOver || hostTotal >= URGENT_TOKENS;
    // 1.2.3 (#133): the turn-end batch net-gain floor (mid-turn passes
    // have their own cost gate, so the floor applies to the turn end
    // only). The first pass of the batch carries it; later passes of the
    // same accepted batch amortize the suffix and are not vetoed again.
    const configuredTurnEndMinGain = resolveTurnEndMinGain(process.env);
    const effectiveTurnEndMinGain = configuredTurnEndMinGain > 0
      ? turnEndGainFloor(configuredTurnEndMinGain, {
          contextWindow: ctx?.model?.contextWindow ?? usage?.contextWindow,
          maxTokens: ctx?.model?.maxTokens,
        }, hostTotal, maxTurnGrowth)
      : 0;
    // Upstream prices a batch by counting the legal cuts a drain would
    // make after the opening cut: the first card's suffix what stays
    // right of the opening span. The estimate quotes the opening cut.
    const planBatch = (opening: SpanEntry[], chunk: Chunk, cardTokens: number): DrainNote[] => {
      const saved = chunk.tokens - cardTokens;
      const following: DrainNote[] = [];
      let total = hostTotal - saved;
      let temp = [...work.slice(0, chunk.start), { id: opening[0].id, role: "assistant", text: "", tokens: cardTokens, toolCalls: [], toolResultFor: null, isError: false, turn: opening[0].turn ?? null, call: null, backgroundStart: false, seq: opening[0].seq } as SpanEntry, ...work.slice(chunk.end + 1)];
      let keepCard = 1;
      while (keepCard < 8) {
        if (!drain || total <= KEEP_ROUND_TOKENS) break;
        const next = selectNewestChunk(temp, { engine, totalTokens: total, drain: true });
        if (!next) break;
        const estimate = estimateTokens(next.card.text);
        if (!(estimate > 0) || estimate >= next.tokens) break;
        const nextSaved = next.tokens - estimate;
        following.push({ kind: "cut", saved: nextSaved });
        total -= nextSaved;
        temp = [...temp.slice(0, next.start), { ...temp[next.start], text: next.card.text, tokens: estimate, toolCalls: [], toolResultFor: null }, ...temp.slice(next.end + 1)];
        keepCard += 1;
      }
      return following;
    };

    let simTotal = hostTotal;
    const drafts: ContextEditDraft[] = [];
    let cuts = 0;
    let firstPrefix = hostTotal;
    for (let pass = 0; pass < 8; pass += 1) {
      if (drain && simTotal <= KEEP_ROUND_TOKENS) break;
      const chunk = selectNewestChunk(work, { engine, totalTokens: simTotal, drain });
      if (!chunk) break;
      const tailBeyondKept = chunk.after - (chunk.keptTokens || 0);
      if (!drain && tailBeyondKept > MAX_TAIL && simTotal < URGENT_TOKENS) break;
      const assembled = assembleCard(work, chunk, simTotal, drain);
      if (!assembled) break;
      const { span, cardText, cardTokens, recallItems } = assembled;
      // 1.2.3 (#133): the first pass of a turn-end batch is postponed when
      // the whole batch is small AND costs more to rewrite than it saves.
      // A later span (pass >= 1) is the amortizing part of an accepted
      // batch and is never vetoed again.
      if (!midRun && pass === 0 && effectiveTurnEndMinGain > 0) {
        const saved = chunk.tokens - cardTokens;
        if (Number.isSafeInteger(cardTokens) && cardTokens > 0 && saved > 0) {
          const following = drain ? planBatch(span, chunk, cardTokens) : [];
          const batch = projectedDrain(hostTotal, chunk, saved, following);
          if (lowGainBatch(batch, effectiveTurnEndMinGain)) {
            turnBase = hostTotal;
            return;
          }
        }
      }
      if (!recallItems.every(item => store.put(item))) break;
      drafts.push(...draftsFor(span, cardText));
      const cardEntry: SpanEntry = {
        id: span[0].id,
        role: "assistant",
        text: cardText,
        tokens: cardTokens,
        toolCalls: [],
        toolResultFor: null,
        isError: false,
        turn: span[0].turn ?? null,
        call: null,
        backgroundStart: false,
        seq: span[0].seq,
      };
      work = [...work.slice(0, chunk.start), cardEntry, ...work.slice(chunk.end + 1)];
      simTotal = Math.max(0, simTotal - (chunk.tokens - cardTokens));
      firstPrefix = Math.min(firstPrefix, chunk.prefix);
      cuts += 1;
      // 1.2.0: Penro rent retirement for the local prune.
      penroCtl.onLocalPrune(
        { removedTokens: chunk.tokens, summaryTokens: cardTokens, chunkStart: chunk.start, chunkEnd: chunk.end },
        work,
        compactionIdsOf(projected),
      );
      if (!drain) break;
    }
    turnBase = simTotal;
    if (cuts === 0) return;
    recordCut("turn-end", hostTotal - simTotal, Math.max(0, simTotal - firstPrefix), cuts);
    ctx.ui?.notify?.(`spine cut x${cuts} total=${hostTotal} -> ${simTotal}`, "info");
    return { entries: drafts };
  });
}
