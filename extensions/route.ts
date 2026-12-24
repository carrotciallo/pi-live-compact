// Upstream 1.2.4 route helpers (dsh-live-compact penro-route.js), adapted
// to Pi's data. Only structured assistant items are inspected: quoted
// tool output and ordinary reasoning text are never evidence of a signed
// or encrypted prefix.
//
// Upstream reads its host's request header, provider layers and durable
// surface nodes. Pi has none of those: the route is the model object
// (ctx.model) plus any per-request route the host announced, and the live
// surface is the session projection — every message the model would see,
// in order.

export type AppendOnlyMode = "auto" | "on" | "off";

function present(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

export function protectedMessage(message: any): boolean {
  if (message?.role !== "assistant" || !Array.isArray(message.content)) return false;
  return message.content.some((block: any) => {
    if (block?.type === "redacted_thinking") return true;
    // Anthropic thinking blocks sign with `signature`; Pi's unified
    // thinking block carries `thinkingSignature`.
    if (block?.type === "thinking") return present(block.signature) || present(block.thinkingSignature);
    return block?.type === "reasoning" && (present(block.encrypted_content) ||
      present(block.encryptedContent) || present(block.signature) || present(block.thinkingSignature));
  });
}

// Validated tri-state: SPINE_APPEND_ONLY_GUARD=on|off, anything else auto
// (upstream routeSettings). A plain value wins over the environment.
export function appendOnlyMode(value: unknown, env: Record<string, string | undefined> = process.env): AppendOnlyMode {
  const plainValue = value && typeof value === "object" && typeof (value as { get?: unknown }).get === "function"
    ? (value as { get: () => unknown }).get()
    : value;
  const raw = typeof plainValue === "string" ? plainValue.trim().toLowerCase() : undefined;
  if (raw === "on" || raw === "off") return raw;
  const guard = env?.SPINE_APPEND_ONLY_GUARD?.trim().toLowerCase();
  return guard === "on" || guard === "off" ? guard : "auto";
}

export function reasoningModel(model: unknown): boolean {
  const name = String(model ?? "").split("/").at(-1) ?? "";
  if (/^o[34](?:\b|[-_])/i.test(name)) return true;
  const match = /^gpt-(\d+)(?:\.(\d+))?/i.exec(name);
  return !!match && (+match[1]! > 6 || (+match[1] === 6 && +match[2]! >= 2));
}

export function adapter(route: any): string | undefined {
  // Pi's model objects may carry an api id; DSH's route shape is kept so
  // a route written by the host (or a test) reads the same.
  return route?.api ?? route?.adapter?.id ?? route?.adapter ?? route?.apiType;
}

export interface Route {
  provider?: string;
  model?: string;
  api?: string;
}

interface SurfaceSession {
  projection?: () => any[];
  generation?: () => number | string | undefined;
}

interface RouteState {
  request?: Route & { generation?: number | string; protected: boolean };
  checked?: { generation?: number | string; count: number; protected: boolean };
}

const states = new WeakMap<object, RouteState>();

function stateOf(session: object): RouteState {
  let state = states.get(session);
  if (!state) {
    state = {};
    states.set(session, state);
  }
  return state;
}

export function protectedSurface(state: RouteState, session: SurfaceSession): boolean {
  const items = session.projection?.() ?? [];
  if (!Array.isArray(items) || items.length === 0) return false;
  const generation = session.generation?.();
  const cached = state.checked;
  const continuing = generation != null && cached?.generation === generation && cached.count <= items.length;
  if (continuing && cached?.protected) return true;
  let found = false;
  for (let i = continuing ? cached!.count : 0; i < items.length; i++) {
    const item: any = items[i];
    const messages: any[] = Array.isArray(item?.messages) ? item.messages : item ? [item] : [];
    if (messages.some(protectedMessage)) {
      found = true;
      break;
    }
  }
  state.checked = { generation, count: items.length, protected: found };
  return found;
}

export interface GuardSession extends SurfaceSession {
  id: string;
  profile?: { api?: string; adapter?: unknown };
  engine?: { providerLayers?: () => any[]; listedProviders?: () => any[] };
}

// The live surface session for one Pi session: keyed by the host's
// session identity (file path or session id) so the per-session route
// record survives across hook invocations.
export function guardSession(
  id: string,
  projection: () => any[],
  generation: () => number | string | undefined,
  profile?: { api?: string; adapter?: unknown; engine?: GuardSession["engine"] },
): GuardSession {
  return {
    id: id || "session",
    projection,
    generation,
    profile: profile ? { api: profile.api, adapter: profile.adapter } : undefined,
    engine: profile?.engine,
  };
}

// Mirrors appendOnlyReason() from upstream penro-route.js. `options` is
// the prepared request route (provider/model/api) for this call; when
// absent the last recorded route for the session is reused. Returns one
// of "forced" | "protected-replay" | "responses" | null.
export function appendOnlyReason(
  session: GuardSession,
  mode: AppendOnlyMode = "auto",
  options?: Route,
  selected?: Route,
): string | null {
  if (mode === "on") return "forced";
  if (mode === "off") return null;
  const state = stateOf(session);
  const header: Route = selected ?? {};
  const generation = session.generation?.();
  let request = state.request;
  if (options) {
    request = {
      provider: options.provider ?? header.provider,
      model: options.model ?? header.model,
      api: adapter(options),
      generation,
      protected: false,
    };
    state.request = request;
  } else if (request && generation != null && request.generation !== generation) {
    state.request = undefined;
    request = undefined;
  }
  const current: Route = options ?? selected ?? request ?? header;
  const provider = current.provider ?? header.provider;
  const model = current.model ?? header.model;
  const matches = (route: Route | undefined) => route != null && route.model === model && route.provider === provider;
  if (options && request?.protected) return "protected-replay";
  if ((matches(request) && request!.protected) || protectedSurface(state, session)) return "protected-replay";
  if (!reasoningModel(model)) return null;
  const api = adapter(current) ?? adapter(session.profile) ?? (matches(request) ? request!.api : undefined) ??
    configuredAdapter(provider, model, session.engine) ?? provider;
  return /^(?:openai-|magpie-)?responses$/i.test(String(api ?? "")) ? "responses" : null;
}

// Pi's provider table: the model registry rows carry the api id the
// provider adapter will use. Upstream reads providerLayers()/listedProviders().
function configuredAdapter(provider: string | undefined, model: string | undefined, engine?: GuardSession["engine"]): string | undefined {
  for (const layer of engine?.providerLayers?.() ?? []) {
    for (const config of [layer?.override, layer?.inherited]) {
      const entries = config?.providers ?? config?.config?.providers;
      const entry = Array.isArray(entries)
        ? entries.find((p: any) => (p?.id ?? p?.provider ?? p?.name) === provider)
        : entries?.[provider as string];
      const models = entry?.models;
      const specific = Array.isArray(models) ? models.find((m: any) => m?.id === model) : models?.[model as string];
      const api = adapter(specific) ?? adapter(entry);
      if (api) return api;
    }
  }
  const listed = engine?.listedProviders?.() ?? [];
  const entry = Array.isArray(listed) ? listed.find((p: any) => (p?.id ?? p?.provider) === provider) : undefined;
  return adapter(entry);
}

// Pi-side glue: remember the route the handler prepared for the next
// request (the live model and its api id), or clear it.
export function reportRoute(session: GuardSession, route: Route | undefined): void {
  const state = stateOf(session);
  if (!route) {
    state.request = undefined;
    return;
  }
  state.request = {
    provider: route.provider,
    model: route.model,
    api: adapter(route) ?? adapter(session.profile),
    generation: session.generation?.(),
    protected: false,
  };
}

// Mark whether the prepared request carries a signed or encrypted
// reasoning item (upstream's `options.messages.some(protectedMessage)`).
export function noteProtectedMessages(session: GuardSession, messages: readonly any[] | undefined): boolean {
  const state = stateOf(session);
  const protectedNow = Array.isArray(messages) && messages.some(protectedMessage);
  if (state.request) state.request.protected = protectedNow;
  return protectedNow;
}

export function forgetRoute(session: GuardSession): void {
  states.delete(session);
}
