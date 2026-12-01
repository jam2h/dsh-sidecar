/**
 * Host face of the tutorial sidekick.
 *
 * Transport: exact routes under `/api` (`ctx.connection.fetch.register`).
 * The desktop only forwards `/api/*` to the Host — a root-path channel gets a
 * 405 from the static layer — so every Host capability lives under `/api`.
 *
 * Delivery: the digest is queued in the side Agent's inbox with
 * `agent.inject`, without waking it, and becomes a durable `user/message`
 * whose `source.kind !== 'user'` when the first question claims its batch.
 * The chat UI then renders it as a collapsible context row, ordered ahead of
 * that question.
 *
 * Retrieval: `search_tutorial` queries a derived in-memory index of the
 * parent (chat text, tool calls with commands/errors, file paths), built
 * lazily per session and extended by seq watermark. The index is never
 * persisted; a restart rebuilds it on first use.
 *
 * Startup: `prime` injects a catalog by default — opening turns verbatim, a
 * middle directory, newest turns verbatim — instead of the legacy 24k digest
 * (`primeMode: 'catalog' | 'digest' | 'none'`).
 *
 * Backflow: `backflow` brings the side chat's last Q&A back to the parent as
 * a reference note, again through `agent.inject` — a collapsible context row
 * ahead of the parent's next message, never a wake-up and never a direct
 * append to the log.
 *
 * Tool convergence: the side chat's global tools are masked to an allow list
 * through `agent.ctx.tools.restrict({ allow })`. The plugin never sets,
 * overrides, or aligns any permission or sandbox value: the side chat runs on
 * the profile's default permission preset, and that is what keeps its shell
 * tool in the sandbox.
 *
 * No `@deepseek-ai/*` package is imported on purpose. Third-party module
 * resolution inside the Host is unreliable, so every object here is a plain
 * literal and every capability is reached through `ctx` services.
 */

/** Host services this face consumes. */
export const inject = ['connection', 'agents', 'sessionQuery', 'sessionController', 'tools'];

/** Defaults for every tunable; `Config` fills them in. */
export const DEFAULTS = Object.freeze({
  maxDocChars: 24000,
  maxTurnChars: 2000,
  headTurns: 6,
  allowShell: true,
  allowWeb: true,
  toolName: 'search_tutorial',
  searchLimit: 5,
  searchMaxChars: 4000,
  backflowMaxChars: 3000,
  backflowTurns: 3,
  primeMode: 'catalog',
  catalogHeadTurns: 3,
  catalogTailTurns: 5,
  catalogTurnChars: 1200,
  catalogMaxLines: 80,
  catalogMaxChars: 20000,
  indexChunkChars: 3000,
  indexMaxRecords: 50000,
  pullMaxChars: 8000,
  indexTtlMs: 2000,
  indexPendingMax: 500,
});

/** Upper bound for a single search's `limit`, whatever the config asks for. */
const SEARCH_MAX_LIMIT = 10;
/** Lower bound for `backflowMaxChars`: the note's fixed parts plus a usable answer. */
const BACKFLOW_MIN_CHARS = 1200;
/**
 * Upper bound for `backflowTurns`.
 *
 * Each carried turn must still fit a question and an answer inside
 * `backflowMaxChars`; past this many turns the per-turn share drops below a
 * usable size and the note turns into fragments.
 */
const BACKFLOW_MAX_TURNS = 6;
/** Lower bound for `pullMaxChars`: a pulled segment must hold usable原文. */
const PULL_MIN_CHARS = 1000;
/** Lower bound for `indexPendingMax`: the subscription buffer must hold a useful batch. */
const INDEX_PENDING_MIN = 16;
/** Suffix marking a clipped note field; its length is reserved inside the cap. */
const NOTE_TRUNCATION_MARK = '\n…（已截断）';
/** Backflow note: the caller's own supplement is clipped to this many characters. */
const NOTE_SUPPLEMENT_CHARS = 500;
/** Backflow note: the optional supplement's section label. Its length counts against the cap. */
const NOTE_SUPPLEMENT_LABEL = '\n\n**我自己的补充**\n';
/** Backflow note: characters reserved for the "earlier turns were dropped" line. */
const OMITTED_LINE_RESERVE = 40;
/**
 * Smallest per-turn body worth carrying.
 *
 * Below this a pair degenerates into a label with a few characters; dropping the
 * turn and saying so reads better than a row of stubs.
 */
const MIN_TURN_CHARS = 60;
/**
 * How many times a startup catalog injection is retried.
 *
 * `agent.inject` only queues into the pending inbox, and any `agent.cancel()`
 * before the first turn claims the batch clears that inbox (`inbox.clear()`),
 * dropping the catalog with `outcome: 'canceled'`. The race is real: it was
 * observed in a side chat created on 2026-12-01 whose catalog never reached the
 * model, and the side chat then could not even refresh its catalog afterwards.
 */
const INJECT_ATTEMPTS = 3;
/** Delay before checking whether an injection survived, in ms. */
const INJECT_VERIFY_DELAY_MS = 200;
/** Session ids this plugin accepts: printable ASCII, bounded length. */
const ID_RE = /^[\x21-\x7E]{1,200}$/;
/** Tool names the Host registry accepts. */
const TOOL_NAME_RE = /^[a-z][a-z0-9_]{0,63}$/;
/** Largest route body read, in characters. */
const MAX_PAYLOAD_CHARS = 16 * 1024;
/** How long to poll `agents.get` before falling back to `resolveAgent`, in ms. */
const AGENT_POLL_MS = 3000;
/** Poll interval for `agents.get`, in ms. */
const AGENT_POLL_STEP_MS = 50;
/** The plugin's own message source kind. Must not be `'plugin'`: the V4 session format rejects it. */
const SOURCE_KIND = 'sidecar';
/** Kinds written by earlier versions; still recognized so old side chats keep working (P7 §1.2). */
const LEGACY_SOURCE_KINDS = ['tutorial-sidekick'];
/** Whether a message source kind belongs to this plugin (current or legacy). Reads only; writes use SOURCE_KIND. */
function isSideKind(kind) {
  return kind === SOURCE_KIND || LEGACY_SOURCE_KINDS.includes(kind);
}
/** Startup modes: catalog (default), legacy digest, or no injected context. */
const PRIME_MODES = ['catalog', 'digest', 'none'];
/** Tool names whose arguments carry a file path, and the action they stand for. */
const FILE_ACTIONS = { read: 'read', write: 'write', edit: 'edit', patch: 'patch' };
/** Shell tool names whose arguments carry a command string. */
const SHELL_TOOLS = ['pwsh', 'bash'];
/** Conservative exit-code markers found in shell result text. */
const EXIT_CODE_RE = /\[exit code:\s*(\d+)\]|exit code:?\s*(\d+)/i;
/** Lines worth keeping as error evidence from a tool result. */
const ERROR_LINE_RE = /error|失败|拒绝|denied/i;
/** Error lines kept per tool record, and characters per line. */
const ERROR_LINES_MAX = 5;
const ERROR_LINE_CHARS = 200;
/** Command characters kept per tool record. */
const COMMAND_CHARS = 500;
/** Catalog middle-line first-sentence length. */
const CATALOG_SNIPPET_CHARS = 60;
/** Contextual-prefix first-sentence length (Anthropic Contextual Retrieval). */
const PREFIX_SNIPPET_CHARS = 40;
/** Query modes: one tool multiplexes all intents (deja-vu). */
const SEARCH_MODES = ['search', 'read', 'files', 'catalog', 'pull'];
/** Catalog turn-rank weights. Constants, not config; reasons inline (§4.3). */
const RANK_FILE_CHANGE = 3; // 产出物通常是要回头看的
const RANK_TOOL_ERROR = 3; // 出错的地方最常被回头查
const RANK_REFERENCED = 2; // 反复出现的主题更重要（被后续轮次引用）
const RANK_USER_QUESTION = 1; // 主线：用户明确提问
const RANK_RECENT = 1; // 新近度：最近 5 轮内
const RANK_RECENT_TURNS = 5;
/** RRF constant: reciprocal-rank fusion denominator offset (hand-written, no lib). */
const RRF_K = 60;
/** Reference heuristic: a later user message repeating this turn's opening snippet. */
const REFERENCE_SNIPPET_CHARS = 12;
/** The digest's provenance line, read back to recover a side chat's parent after a Host restart. */
const PARENT_RE = /来源会话：(\S+)/;
/** Read-only tools the side chat keeps. */
const BASE_ALLOW = ['read', 'glob', 'grep', 'read_image', 'working_directory'];
/** Shell tools kept when `allowShell` is on. Only the one this platform registers survives filtering. */
const SHELL_ALLOW = ['pwsh', 'bash'];
/**
 * Web tools kept when `allowWeb` is on (P2-A follow-up). Measured: they are
 * preset-scoped inherited tools — absent from the root registry, present for
 * a `standard`-preset agent, and maskable by `restrict` (that is exactly why
 * the side chat lost them before). Putting them in the allow list therefore
 * restores them; should a deployment ever reject the names, the existing
 * strip-and-retry fallback in `restrictSideTools` drops them without aborting.
 */
const WEB_ALLOW = ['web_search', 'web_fetch'];
/** Error code for every business failure reported through a route. */
const CODE_FAILED = 'sidecar/request-failed';

/**
 * Configuration as a Standard Schema V1 validator. The Host only ever calls
 * `Config['~standard'].validate`, so no schema library is imported.
 */
export const Config = {
  '~standard': {
    version: 1,
    vendor: 'dsh-sidecar',
    /**
     * Validate raw config and fill in defaults.
     * @param value - the row's `config` value.
     * @returns the normalized config, or the issues found.
     */
    validate(value) {
      if (value === undefined || value === null) return { value: { ...DEFAULTS } };
      if (typeof value !== 'object' || Array.isArray(value)) {
        return { issues: [{ message: 'config 必须是对象', path: [] }] };
      }
      const issues = [];
      const out = {};
      for (const [key, fallback] of Object.entries(DEFAULTS)) {
        const raw = value[key];
        if (raw === undefined) {
          out[key] = fallback;
          continue;
        }
        if (key === 'allowShell') {
          if (typeof raw !== 'boolean') issues.push({ message: 'allowShell 必须是 true 或 false', path: [key] });
          else out[key] = raw;
          continue;
        }
        if (key === 'allowWeb') {
          if (typeof raw !== 'boolean') issues.push({ message: 'allowWeb 必须是 true 或 false', path: [key] });
          else out[key] = raw;
          continue;
        }
        if (key === 'toolName') {
          if (typeof raw !== 'string' || !TOOL_NAME_RE.test(raw) || raw === 'run_code') {
            issues.push({ message: 'toolName 只能由小写字母、数字、下划线组成，以字母开头', path: [key] });
          } else out[key] = raw;
          continue;
        }
        if (key === 'primeMode') {
          if (typeof raw !== 'string' || !PRIME_MODES.includes(raw)) {
            issues.push({ message: `primeMode 只能是 ${PRIME_MODES.join(' / ')}`, path: [key] });
          } else out[key] = raw;
          continue;
        }
        if (key === 'indexTtlMs') {
          if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) {
            issues.push({ message: 'indexTtlMs 必须是不小于 0 的整数（0 = 关闭缓存）', path: [key] });
          } else out[key] = raw;
          continue;
        }
        if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1) {
          issues.push({ message: `${key} 必须是正整数`, path: [key] });
          continue;
        }
        out[key] = raw;
      }
      if (out.maxDocChars !== undefined && out.maxTurnChars !== undefined && out.maxTurnChars * 2 > out.maxDocChars) {
        issues.push({ message: 'maxTurnChars 的两倍不能超过 maxDocChars', path: ['maxTurnChars'] });
      }
      if (out.searchLimit !== undefined && out.searchLimit > SEARCH_MAX_LIMIT) {
        issues.push({ message: `searchLimit 不能超过 ${SEARCH_MAX_LIMIT}`, path: ['searchLimit'] });
      }
      if (out.backflowMaxChars !== undefined && out.backflowMaxChars < BACKFLOW_MIN_CHARS) {
        issues.push({ message: `backflowMaxChars 不能小于 ${BACKFLOW_MIN_CHARS}`, path: ['backflowMaxChars'] });
      }
      if (out.backflowTurns !== undefined && out.backflowTurns > BACKFLOW_MAX_TURNS) {
        issues.push({ message: `backflowTurns 不能超过 ${BACKFLOW_MAX_TURNS}`, path: ['backflowTurns'] });
      }
      if (out.pullMaxChars !== undefined && out.pullMaxChars < PULL_MIN_CHARS) {
        issues.push({ message: `pullMaxChars 不能小于 ${PULL_MIN_CHARS}`, path: ['pullMaxChars'] });
      }
      if (out.indexPendingMax !== undefined && out.indexPendingMax < INDEX_PENDING_MIN) {
        issues.push({ message: `indexPendingMax 不能小于 ${INDEX_PENDING_MIN}`, path: ['indexPendingMax'] });
      }
      return issues.length > 0 ? { issues } : { value: out };
    },
  },
};

/** An error whose message is safe to show to the user. Anything else is logged and replaced. */
class PublicError extends Error {}

/**
 * Host plugin body.
 * @param ctx - the Host context.
 * @param config - validated row config, already merged with defaults.
 */
export function apply(ctx, config) {
  const plugin = {
    ctx,
    cfg: { ...DEFAULTS, ...(config ?? {}) },
    /** Sessions already primed, so a double click never injects twice. */
    primed: new Set(),
    /** side session id -> parent session id, for side chats primed in this process. */
    sideParents: new Map(),
    /** side session id -> promise of the parent; null once confirmed absent. Read failures are not cached. */
    recoverCache: new Map(),
    /** live side agent -> its attached restriction. Weak, so a rebuilt agent starts clean. */
    restrictions: new WeakMap(),
    /** side agents whose restriction is being replaced right now, so `tools/change` does not re-enter. */
    restricting: new WeakSet(),
    /** sessionId -> { index, pending, dirty, lastBuiltAt }. In-memory; rebuilt after a restart. */
    indexes: new Map(),
    /** side sessionId -> pulled ranges (R2 overlap hints). In-memory; lost on restart by design. */
    pulledRanges: new Map(),
    /** side session ids with a prime/refresh/backflow in flight (N2/A5). */
    inFlight: new Set(),
    /** sessionId -> in-flight index resolution promise (A3: concurrent callers share one build). */
    indexBuilds: new Map(),
    /** P1 observability: reads counts readSession calls in indexFor (hot queries must not increment). */
    stats: { reads: 0 },
  };

  route(plugin, 'ping', async () => ({ ready: true }));
  route(plugin, 'plan', (payload) => planFor(ctx, payload));
  route(plugin, 'prime', (payload) => prime(plugin, payload));
  route(plugin, 'backflow', (payload) => backflow(plugin, payload));
  route(plugin, 'is-side', (payload) => isSide(plugin, payload));
  route(plugin, 'refresh', (payload) => refreshCatalog(plugin, payload));

  // B2: a toolName colliding with an existing global tool would fail registration
  // with an opaque duplicate error; refuse early with a readable message.
  const rootNames = new Set(ctx.tools.definitions().map((definition) => definition.name));
  if (rootNames.has(plugin.cfg.toolName)) {
    throw new Error(`dsh-sidecar: toolName "${plugin.cfg.toolName}" 与已有全局工具重名，请在插件配置里改一个独特的名字`);
  }

  ctx.effect(
    () =>
      ctx.tools.register(searchTool(plugin), {
        when: async ({ agent }) => {
          // Evaluated once per model step. A thrown condition fails step
          // preparation, so this answers true or false and never rejects.
          const sideId = agentId(agent);
          if (sideId === undefined) return false;
          try {
            return (await parentOf(plugin, sideId)) !== undefined;
          } catch {
            return false;
          }
        },
      }),
    'sidecar: search tool',
  );

  // P1 layer 1: ONE subscription for all sessions. The callback ONLY buffers
  // events (push) — never rebuilds the index (O(n) per event would stall the
  // Host). Rebuild happens once, at query time. Registered in ctx.effect so it
  // is removed on plugin unload/reload (no leak). Seed events are not published
  // here, so only genuine new appends arrive.
  ctx.effect(
    () =>
      ctx.on('session/event', (session, event) => {
        const entry = plugin.indexes.get(session.id);
        if (entry === undefined) return; // never indexed → nothing to buffer
        entry.pending.push(event);
        if (entry.pending.length > plugin.cfg.indexPendingMax) {
          entry.dirty = true; // overflow → next query does a full read
          entry.pending.length = 0;
        }
      }),
    'sidecar: live index buffer',
  );

  // A side chat opened after a Host restart gets a fresh agent: re-attach its
  // tool restriction as soon as that agent exists. Tools may not all be
  // registered at that instant, so `tools/change` re-evaluates later; the
  // set-equality check inside keeps that from looping.
  ctx.on('agent/created', async ({ agent }) => {
    const sideId = agentId(agent);
    if (sideId === undefined) return;
    let parentId;
    try {
      parentId = await parentOf(plugin, sideId);
    } catch {
      return;
    }
    if (parentId !== undefined) {
      try {
        restrictSideTools(plugin, agent);
      } catch (error) {
        // B1: creation (prime) aborts on failure, but a RESUMED side chat must
        // still open for reading — throwing here would fail agent creation.
        // Log loudly; the next tools/change retries the restriction.
        plugin.ctx.logger?.error?.('sidecar: restriction failed on agent creation; will retry on tools/change', error);
      }
    }
  });

  ctx.on('tools/change', () => {
    for (const sideId of plugin.sideParents.keys()) {
      const agent = ctx.agents.get(sideId);
      if (agent != null) {
        try {
          restrictSideTools(plugin, agent);
        } catch (error) {
          plugin.ctx.logger?.error?.('sidecar: restriction retry failed', error);
        }
      }
    }
  });
}

/**
 * Register one exact POST route under `/api/sidecar`.
 * @param plugin - plugin state.
 * @param name - route name.
 * @param handler - business logic taking the parsed body.
 */
function route(plugin, name, handler) {
  const { ctx } = plugin;
  ctx.effect(
    () =>
      ctx.connection.fetch.register({
        path: `/api/sidecar/${name}`,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          try {
            return jsonOk({ ok: true, value: await handler(await readPayload(request)) });
          } catch (error) {
            return jsonOk({ ok: false, error: { code: CODE_FAILED, message: messageOf(plugin, error) } });
          }
        },
      }),
    `sidecar: ${name} route`,
  );
}

/**
 * Message to put in a route's error envelope.
 *
 * Validation errors say what to fix. Anything unexpected is logged on the Host
 * and replaced by a generic line, so an internal path or stack never reaches
 * the page.
 * @param plugin - plugin state.
 * @param error - what was thrown.
 * @returns the user-facing message.
 */
function messageOf(plugin, error) {
  if (error instanceof PublicError) return error.message;
  plugin.ctx.logger?.warn?.('sidecar: unexpected Host failure', error);
  return '宿主处理失败，请查看应用日志后重试。';
}

/**
 * Wrap a payload as a JSON envelope. Business failures travel as
 * `{ ok: false, error }` inside an HTTP 200, so the client only ever needs to
 * read the JSON body.
 * @param value - the envelope value.
 * @returns the response.
 */
function jsonOk(value) {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

/**
 * Read a route body with size and shape checks.
 * @param request - the incoming request.
 * @returns the parsed JSON object.
 */
async function readPayload(request) {
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_PAYLOAD_CHARS) throw new PublicError('请求体过大');
  const text = await request.text();
  if (text.length > MAX_PAYLOAD_CHARS) throw new PublicError('请求体过大');
  let payload;
  try {
    payload = text === '' ? {} : JSON.parse(text);
  } catch {
    throw new PublicError('请求体不是合法 JSON');
  }
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new PublicError('请求体必须是 JSON 对象');
  }
  return payload;
}

/**
 * Accept a session id of the expected shape.
 * @param value - candidate.
 * @returns the id, or an empty string when unusable.
 */
function idOf(value) {
  return typeof value === 'string' && ID_RE.test(value) ? value : '';
}

/**
 * Read the parent's durable header so the side session can be created with the
 * same working directory and Agent preset. The preset decides the session's
 * tools and prompt, so a side chat on the Host default would not see what the
 * conversation the user follows can see.
 * @param ctx - the Host context.
 * @param payload - `{ parentSessionId }`.
 * @returns the fields `sessions.create` accepts for this parent.
 */
async function planFor(ctx, payload) {
  const parentSessionId = idOf(payload?.parentSessionId);
  if (parentSessionId === '') throw new PublicError('需要 parentSessionId');

  const snapshot = await ctx.sessionQuery.readSession(parentSessionId);
  const header = snapshot?.session;
  if (header === null || header === undefined) throw new PublicError('找不到主对话');

  return {
    cwd: typeof header.cwd === 'string' && header.cwd !== '' ? header.cwd : undefined,
    agentPreset:
      typeof header.agentPreset === 'string' && header.agentPreset !== '' ? header.agentPreset : undefined,
  };
}

/**
 * Prime one side session: read the parent, build the startup content
 * (catalog by default, legacy digest or none by config), deliver it, and
 * converge the side chat's tools.
 *
 * Idempotent per side session: a second call for the same id returns
 * `{ alreadyPrimed: true }` without injecting again.
 * @param plugin - plugin state.
 * @param payload - `{ sideSessionId, parentSessionId }`.
 * @returns counts describing the startup content.
 */
async function prime(plugin, payload) {
  const sideSessionId = idOf(payload?.sideSessionId);
  if (sideSessionId === '') throw new PublicError('需要 sideSessionId 与 parentSessionId');
  // N2/A5: one in-flight operation per side session; the Host must hold this
  // independently of the client's busyRef (hand-built requests, two windows).
  if (plugin.inFlight.has(sideSessionId)) throw new PublicError('上一次操作还在进行，请稍候');
  plugin.inFlight.add(sideSessionId);
  try {
    return await primeLocked(plugin, payload);
  } finally {
    plugin.inFlight.delete(sideSessionId);
  }
}

/** prime body; runs under the per-side-session in-flight lock. */
async function primeLocked(plugin, payload) {
  const { ctx, primed, sideParents } = plugin;
  const sideSessionId = idOf(payload?.sideSessionId);
  const parentSessionId = idOf(payload?.parentSessionId);
  if (sideSessionId === '' || parentSessionId === '') throw new PublicError('需要 sideSessionId 与 parentSessionId');
  if (sideSessionId === parentSessionId) throw new PublicError('侧聊会话不能与主会话相同');
  if (primed.has(sideSessionId)) {
    // A1: an already-primed side chat keeps its parent. A different claimed
    // parent is rejected, never silently remapped (backflow trusts this map).
    const known = sideParents.get(sideSessionId);
    if (known !== undefined && known !== parentSessionId) {
      throw new PublicError('这个侧聊已绑定到另一个主对话');
    }
    sideParents.set(sideSessionId, parentSessionId);
    return { alreadyPrimed: true };
  }

  // D6: idempotency across Host restarts — the side's own log is the durable
  // mark. A re-prime of an already-started side chat never injects twice, and
  // the recovered parent is cross-checked exactly like the in-process path (A1).
  const sideSnapshot = await ctx.sessionQuery.readSession(sideSessionId);
  const sideEvents = Array.isArray(sideSnapshot?.events) ? sideSnapshot.events : [];
  if (hasDigest(sideEvents)) {
    let recovered = null;
    for (const event of sideEvents) {
      for (const message of digestMessagesOf(event)) {
        if (message?.source?.form !== 'instructions') continue;
        const match = PARENT_RE.exec(textOf(message.content));
        if (match !== null) {
          recovered = idOf(match[1]) === '' ? null : match[1];
          break;
        }
      }
      if (recovered !== null) break;
    }
    if (recovered === null) throw new PublicError('这个侧聊已有启动内容但缺少来源标记，拒绝重复 prime');
    if (recovered !== parentSessionId) throw new PublicError('这个侧聊已绑定到另一个主对话');
    primed.add(sideSessionId);
    sideParents.set(sideSessionId, recovered);
    plugin.recoverCache.set(sideSessionId, Promise.resolve(recovered));
    const live = ctx.agents.get(sideSessionId);
    if (live != null) {
      try {
        restrictSideTools(plugin, live);
      } catch (error) {
        plugin.ctx.logger?.error?.('sidecar: restriction failed on re-prime', error);
      }
    }
    return { alreadyPrimed: true };
  }

  // A3: register a buffering entry BEFORE reading the parent, so appends that
  // arrive during the read are buffered by the subscription instead of lost.
  // A failed prime leaves a stub (index: null) that indexFor adopts and builds.
  let entry = plugin.indexes.get(parentSessionId);
  if (entry === undefined) {
    entry = { index: null, pending: [], dirty: false, lastBuiltAt: 0 };
    plugin.indexes.set(parentSessionId, entry);
  }
  const snapshot = await ctx.sessionQuery.readSession(parentSessionId);
  const events = Array.isArray(snapshot?.events) ? snapshot.events : [];
  // Nesting guard (D2): a side chat must never become the parent of another
  // side chat. Enforced here, at the only delivery entry, so a hand-built
  // request is refused exactly like a button click. The mark is the digest
  // (`form: 'instructions'`); a backflow note shares the source kind but does
  // not make its receiver a side chat.
  if (hasDigest(events)) throw new PublicError('不能从侧聊里再开侧聊');

  const mode = plugin.cfg.primeMode;
  let markdown = '';
  let stats = { questions: 0, answers: 0, dropped: 0 };
  if (mode === 'digest') {
    const turns = extractTurns(events);
    if (turns.length === 0) throw new PublicError('主对话里还没有可用的问答');
    const digest = buildDigest(parentSessionId, turns, plugin.cfg);
    if (digest.questions === 0) throw new PublicError('主对话里还没有你提的问题');
    markdown = digest.markdown;
    stats = { questions: digest.questions, answers: digest.answers, dropped: digest.dropped };
  } else if (mode === 'catalog') {
    // Reuse the events just read; keep the derived index cached for searches.
    // A3: preserve buffered live events past the new watermark (the entry was
    // registered before the read, so the subscription buffered during it).
    const index = buildIndex(events, entry.index ?? undefined, plugin.cfg);
    entry.index = index;
    entry.pending = entry.pending.filter((event) => typeof event.seq === 'number' && event.seq > index.watermark);
    entry.lastBuiltAt = Date.now();
    entry.lastAccessAt = Date.now();
    if (index.chat.length === 0) throw new PublicError('主对话里还没有可用的问答');
    const catalog = buildCatalog(index, plugin.cfg, parentSessionId);
    if (catalog.questions === 0) throw new PublicError('主对话里还没有你提的问题');
    markdown = catalog.markdown;
    stats = { questions: catalog.questions, answers: catalog.answers, dropped: index.dropped };
  }
  // mode === 'none': no injected context. The side chat still gets the tool
  // restriction and the mapping, but carries no provenance line in its log,
  // so after a Host restart it cannot be recognized as a side chat (documented
  // limitation of this opt-in mode).

  const agent = await resolveAgent(ctx, sideSessionId);
  if (agent === undefined) throw new PublicError('侧聊会话还没有就绪');

  // B1: converge tools BEFORE delivery and before marking primed, so a
  // restriction failure aborts with no digest injected and no state left behind.
  restrictSideTools(plugin, agent);

  if (markdown !== '') {
    // Delivery goes through the Agent's inbox, and must. The session format
    // requires the first surface event of a log to be the Agent's own
    // `system/message` (dsh-session-format-v3-to-v4/src/relationships.ts:126,
    // "system/message requires a protected first surface head"). Appending the
    // digest straight onto the log puts a `user/message` ahead of that head;
    // the live session keeps working, but the stored log is rejected as corrupt
    // the next time it is opened. An earlier build did exactly that and made
    // every side chat it created unopenable after a restart.
    //
    // `inject` queues the message without waking the Agent, so it becomes a
    // durable context row when the first question claims its batch, ordered
    // ahead of that question. That queued state is also its weakness: a cancel
    // before the claim clears it (see INJECT_ATTEMPTS), so the delivery is
    // verified and retried instead of assumed.
    const delivered = await injectCatalog(plugin, agent, sideSessionId, markdown);
    if (delivered === undefined) {
      throw new PublicError('启动内容没有送达侧聊，请重试');
    }
  }

  primed.add(sideSessionId);
  sideParents.set(sideSessionId, parentSessionId);
  plugin.recoverCache.set(sideSessionId, Promise.resolve(parentSessionId));

  return {
    mode,
    questions: stats.questions,
    answers: stats.answers,
    dropped: stats.dropped,
    chars: markdown.length,
  };
}

/**
 * Bring the side chat's latest Q&A back to its parent as a reference note.
 *
 * The parent is resolved Host-side only: `sideParents` for pairs primed in
 * this process, otherwise the digest's `来源会话：` line (the recovery path
 * that survives a Host restart). A caller-supplied `parentSessionId` is never
 * trusted — when present it is only cross-checked against that mapping, so no
 * caller can pour one session's content into an unrelated session.
 *
 * Delivery is `agent.inject` and nothing else: the note queues in the parent
 * Agent's inbox without waking it, and becomes a durable collapsible context
 * row (`source.kind !== 'user'`) when the parent's next turn claims its batch.
 * Writing the log directly is forbidden (the first surface event of a log
 * must be the Agent's own `system/message`), and a waking delivery would
 * start the parent working — both are off-limits here.
 * @param plugin - plugin state.
 * @param payload - `{ sideSessionId, note? }`; `parentSessionId` optional, cross-check only.
 * @returns the note's size and the side session it came from.
 */
async function backflow(plugin, payload) {
  const sideSessionId = idOf(payload?.sideSessionId);
  if (sideSessionId === '') throw new PublicError('需要 sideSessionId');
  if (plugin.inFlight.has(sideSessionId)) throw new PublicError('上一次操作还在进行，请稍候');
  plugin.inFlight.add(sideSessionId);
  try {
    return await backflowLocked(plugin, payload);
  } finally {
    plugin.inFlight.delete(sideSessionId);
  }
}

/** backflow body; runs under the per-side-session in-flight lock. */
async function backflowLocked(plugin, payload) {
  const { ctx } = plugin;
  const sideSessionId = idOf(payload?.sideSessionId);
  if (sideSessionId === '') throw new PublicError('需要 sideSessionId');
  if (payload?.note !== undefined && typeof payload.note !== 'string') {
    throw new PublicError('note 必须是字符串');
  }

  let parentSessionId;
  try {
    parentSessionId = await parentOf(plugin, sideSessionId);
  } catch (error) {
    plugin.ctx.logger?.warn?.('sidecar: could not recover the parent for backflow', error);
    throw new PublicError('暂时读不到这次跟练的记录，请稍后重试');
  }
  if (parentSessionId === undefined) throw new PublicError('找不到这次跟练对应的主对话');
  if (payload?.parentSessionId !== undefined) {
    const claimed = idOf(payload.parentSessionId);
    if (claimed === '' || claimed !== parentSessionId) throw new PublicError('侧聊与主对话的对应关系不符');
  }
  if (sideSessionId === parentSessionId) throw new PublicError('侧聊会话不能与主会话相同');

  let turns;
  try {
    const snapshot = await ctx.sessionQuery.readSession(sideSessionId);
    turns = extractTurns(Array.isArray(snapshot?.events) ? snapshot.events : []);
  } catch (error) {
    plugin.ctx.logger?.warn?.('sidecar: could not read the side chat for backflow', error);
    throw new PublicError('读取侧聊会话失败，请稍后重试');
  }
  // The note carries a short tail of the conversation, not one exchange: see
  // `recentPairs`. A side chat with no completed pair has nothing to carry.
  const pairs = recentPairs(turns, plugin.cfg.backflowTurns);
  if (pairs.length === 0) throw new PublicError('侧聊里还没有可带回的问答');

  const markdown = buildNote(pairs, sideSessionId, payload?.note, plugin.cfg);

  // Warm agent first; `resolveAgent` polls briefly and then resumes a cold
  // session through `sessionController.resolveAgent(sessionId)` (bare id).
  const agent = ctx.agents.get(parentSessionId) ?? (await resolveAgent(ctx, parentSessionId));
  if (agent === undefined) throw new PublicError('主对话当前没有活动会话，无法带回');

  // Same shape as the digest, with `form: 'notes'` to tell the two apart.
  // `source.kind` must not be `'plugin'`: the V4 session format rejects it.
  const message = {
    id: `sidecar-note-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    role: 'user',
    content: [{ type: 'text', text: markdown }],
    source: { kind: SOURCE_KIND, form: 'notes' },
  };
  agent.inject(message);

  return { chars: markdown.length, sideSessionId };
}

/**
 * P4: append an INCREMENTAL catalog to the side chat — only the turns added to
 * the parent since the side's last catalog. Injected messages cannot be edited,
 * so "refresh" means appending a new context row, never rewriting the old one.
 *
 * "Up to which turn" is parsed from the side's own log (the last
 * `form:'instructions'` message header), so no new state is introduced. The
 * increment reuses the index's `turnRanks` scoring and the startup catalog's
 * line format, but carries NO `来源会话：` line (that marker belongs to the
 * startup digest alone; a second one would confuse `parentOf` recovery).
 * @param plugin - plugin state.
 * @param payload - `{ sideSessionId }`.
 * @returns `{ fromTurn, toTurn, addedTurns, chars }`, or `{ addedTurns: 0 }`.
 */
async function refreshCatalog(plugin, payload) {
  const sideSessionId = idOf(payload?.sideSessionId);
  if (sideSessionId === '') throw new PublicError('需要 sideSessionId');
  if (plugin.inFlight.has(sideSessionId)) throw new PublicError('上一次操作还在进行，请稍候');
  plugin.inFlight.add(sideSessionId);
  try {
    return await refreshLocked(plugin, payload);
  } finally {
    plugin.inFlight.delete(sideSessionId);
  }
}

/** refresh body; runs under the per-side-session in-flight lock. */
async function refreshLocked(plugin, payload) {
  const { ctx } = plugin;
  const sideSessionId = idOf(payload?.sideSessionId);
  if (sideSessionId === '') throw new PublicError('需要 sideSessionId');
  // N1: 'none' mode injects no startup catalog — nothing to extend, and no
  // provenance line to recover the parent from after a Host restart.
  if (plugin.cfg.primeMode === 'none') throw new PublicError('当前是「不注入启动内容」模式，不支持更新目录');

  let parentSessionId;
  try {
    parentSessionId = await parentOf(plugin, sideSessionId);
  } catch (error) {
    plugin.ctx.logger?.warn?.('sidecar: could not recover the parent for refresh', error);
    throw new PublicError('暂时读不到这次跟练的记录，请稍后重试');
  }
  if (parentSessionId === undefined) throw new PublicError('找不到这次跟练对应的主对话');
  if (sideSessionId === parentSessionId) throw new PublicError('侧聊会话不能与主会话相同');

  // Parse the covered-turn watermark from the side's last instructions message.
  //
  // A side chat can legitimately have no catalog in its log: `agent.inject`
  // queues into the pending inbox, and any `agent.cancel()` before the first
  // turn runs clears that inbox (`inbox.clear()` → `outcome: 'canceled'`), so the
  // catalog never becomes a durable message. That is a real state, not a user
  // error — the button must repair it by injecting a full catalog, which is what
  // `coveredTurn = 0` means downstream. Refusing here left those side chats with
  // no way forward at all.
  let coveredTurn = 0;
  let hasCatalog = false;
  try {
    const snapshot = await ctx.sessionQuery.readSession(sideSessionId);
    const lastInstructions = lastInstructionsText(Array.isArray(snapshot?.events) ? snapshot.events : []);
    if (lastInstructions !== undefined) {
      coveredTurn = catalogCoveredTurn(lastInstructions);
      hasCatalog = true;
    }
  } catch (error) {
    plugin.ctx.logger?.warn?.('sidecar: could not read the side chat for refresh', error);
    throw new PublicError('读取侧聊会话失败，请稍后重试');
  }

  // Incremental alignment of the parent index (reuses P1's subscription path).
  let index;
  try {
    index = await indexFor(plugin, parentSessionId);
  } catch (error) {
    plugin.ctx.logger?.warn?.('sidecar: could not index the parent for refresh', error);
    throw new PublicError('读取主对话原文失败，请稍后重试');
  }

  // No watermark to extend: emit a complete catalog instead of an increment.
  // The startup generator is the right tool here — it produces the same header
  // the side chat would have received at prime, so nothing downstream needs a
  // second format. (`buildCatalogIncrement` with coveredTurn = 0 would also
  // cover every turn, but it would label the result "之前那份目录仍然有效",
  // which is false when there is no earlier catalog.)
  let markdown;
  let addedTurns;
  let fromTurn;
  let toTurn;
  if (hasCatalog) {
    const increment = buildCatalogIncrement(index, plugin.cfg, coveredTurn);
    if (increment.addedTurns === 0) return { addedTurns: 0 };
    markdown = increment.markdown;
    addedTurns = increment.addedTurns;
    fromTurn = increment.fromTurn;
    toTurn = increment.toTurn;
  } else {
    const catalog = buildCatalog(index, plugin.cfg, parentSessionId);
    if (index.chat.length === 0) return { addedTurns: 0 };
    markdown = catalog.markdown;
    // `buildCatalog` reports only `{ markdown, unselected }`; the newest turn is
    // read off the index itself rather than re-derived from the rendered text.
    const newest = index.chat.reduce((max, record) => (record.turn > max ? record.turn : max), 0);
    addedTurns = newest;
    fromTurn = 1;
    toTurn = newest;
  }

  const agent = ctx.agents.get(sideSessionId) ?? (await resolveAgent(ctx, sideSessionId));
  if (agent === undefined) throw new PublicError('侧聊当前没有活动会话，无法更新目录');

  // Same form as the startup digest so hasDigest/isSide keep recognizing this as
  // a side chat; deliberately no provenance line (see above).
  const message = {
    id: `sidecar-refresh-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    role: 'user',
    content: [{ type: 'text', text: markdown }],
    source: { kind: SOURCE_KIND, form: 'instructions' },
  };
  agent.inject(message);

  return {
    fromTurn,
    toTurn,
    addedTurns,
    chars: markdown.length,
    full: hasCatalog ? undefined : true,
  };
}

/**
 * Deliver a startup catalog to a side chat, verifying it survived.
 *
 * `agent.inject` only queues. A cancel before the first turn claims the batch
 * clears the inbox, and the dropped message is recorded as an
 * `agent/inbox/spliced` event with `outcome: 'canceled'` — that record is the
 * only reliable signal, because a message that was merely claimed leaves no
 * 'canceled' mark and a message that is still pending is not in the log at all.
 * So the check is "did a cancel appear after we injected?", not "is the message
 * still there?". Each attempt uses a fresh id (the inbox rejects a duplicate
 * pending id); an unverifiable read counts as delivered, since retrying blind
 * could inject the catalog twice.
 * @param plugin - plugin state.
 * @param agent - the side chat's agent.
 * @param sideSessionId - the side session.
 * @param text - the catalog body.
 * @returns the delivered message id, or undefined when every attempt was cleared.
 */
async function injectCatalog(plugin, agent, sideSessionId, text) {
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  for (let attempt = 0; attempt < INJECT_ATTEMPTS; attempt += 1) {
    if (attempt > 0) await pause(INJECT_VERIFY_DELAY_MS * attempt);
    const message = {
      id: `sidecar-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: SOURCE_KIND, form: 'instructions' },
    };
    // Baseline so only cancels that happen *after* this injection are counted:
    // an earlier cancel in the log belongs to somebody else's message.
    let baseline;
    try {
      const snapshot = await plugin.ctx.sessionQuery.readSession(sideSessionId);
      baseline = Array.isArray(snapshot?.events) ? snapshot.events.length : undefined;
    } catch (error) {
      plugin.ctx.logger?.warn?.('sidecar: could not baseline the startup delivery', error);
      baseline = undefined;
    }
    agent.inject(message);
    await pause(INJECT_VERIFY_DELAY_MS);
    if (baseline === undefined) return message.id;
    let cleared = false;
    try {
      const snapshot = await plugin.ctx.sessionQuery.readSession(sideSessionId);
      const events = Array.isArray(snapshot?.events) ? snapshot.events : [];
      cleared = events
        .slice(baseline)
        .some((event) => event?.type === 'agent/inbox/spliced' && event.data?.outcome === 'canceled');
    } catch (error) {
      plugin.ctx.logger?.warn?.('sidecar: could not verify the startup delivery', error);
      return message.id;
    }
    if (!cleared) return message.id;
    plugin.ctx.logger?.warn?.('sidecar: startup catalog was cleared, retrying', { attempt });
  }
  return undefined;
}

/**
 * The text of the LAST `form:'instructions'` message that still stands in the
 * side log — durable, or pending in the inbox. N11: the inbox is simulated from
 * its splices so a CANCELED increment stops counting toward the coverage
 * watermark (otherwise refresh would say "no new content" forever after a
 * cancel). Every splice replays uniformly: insert, claim (pure removal), and
 * cancel (removal with outcome:'canceled') — dsh-agent-loop inbox.ts applies
 * toSpliced(start, removedCount ?? 0, ...inserted) for all of them.
 * @param events - wire events, in order.
 * @returns the message text, or undefined when none stands.
 */
function lastInstructionsText(events) {
  const inbox = new Map();
  let lastDurable;
  for (const event of events) {
    if (event?.type === 'agent/inbox/spliced') {
      const data = event.data;
      if (data === null || typeof data !== 'object') continue;
      const arr = inbox.get(data.target) ?? [];
      const start = Number.isSafeInteger(data.start) ? data.start : arr.length;
      const removed = Number.isSafeInteger(data.removedCount) ? data.removedCount : 0;
      const inserted = Array.isArray(data.inserted) ? data.inserted : [];
      arr.splice(start, removed, ...inserted);
      inbox.set(data.target, arr);
      continue;
    }
    if (event?.type === 'user/message' && isSideKind(event.data?.source?.kind) && event.data?.source?.form === 'instructions') {
      lastDurable = event.data;
    }
  }
  let lastPending;
  for (const arr of inbox.values()) {
    for (const message of arr) {
      if (isSideKind(message?.source?.kind) && message?.source?.form === 'instructions') lastPending = message;
    }
  }
  const chosen = lastPending ?? lastDurable;
  return chosen === undefined ? undefined : textOf(chosen.content);
}

/**
 * Parse the highest turn a catalog message covers, from its HEADER line only
 * (parsing the whole body would mistake a `未列出` range for the coverage).
 * Increment header `## 目录增量（第 31–40 轮，共 10 轮）` → 40; startup header
 * `## 主对话目录（共 30 轮 · 已挑选 12 行）` → 30; unparseable → 0 (full refresh).
 * @param text - the catalog message text.
 * @returns the covered turn number.
 */
function catalogCoveredTurn(text) {
  const headerLine = String(text).split('\n')[0];
  const range = /第 (\d+)–(\d+) 轮/.exec(headerLine);
  if (range !== null) return Number(range[2]);
  const total = /共 (\d+) 轮/.exec(headerLine);
  if (total !== null) return Number(total[1]);
  return 0;
}

/**
 * The newest `count` question/answer pairs, oldest first.
 *
 * A side chat is usually a conversation, not a single exchange: the reason, the
 * fix, and the blast radius land in separate answers. Carrying only the last
 * answer drops the reasoning that made it make sense, so the note carries a
 * short tail of the conversation instead.
 *
 * An answer with no following question (or a question still waiting for its
 * answer) does not form a pair and is skipped.
 * @param turns - extracted turns in order.
 * @param count - how many pairs to keep at most.
 * @returns pairs ordered oldest first, so the note reads chronologically.
 */
function recentPairs(turns, count) {
  const pairs = [];
  if (!Number.isSafeInteger(count) || count < 1) return pairs;
  /** The answer waiting for its question while scanning backwards. */
  let pendingAnswer;
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index];
    if (turn.role === 'assistant') {
      if (pendingAnswer === undefined) pendingAnswer = turn;
      continue;
    }
    if (turn.role !== 'user' || pendingAnswer === undefined) continue;
    pairs.unshift({ question: turn, answer: pendingAnswer });
    pendingAnswer = undefined;
    if (pairs.length >= count) break;
  }
  return pairs;
}

/**
 * Clip one note field to its text budget.
 * @param text - the field text.
 * @param limit - maximum characters of text kept.
 * @returns the kept text and whether a truncation mark applies.
 */
function clipField(text, limit) {
  const safe = Math.max(0, limit);
  if (text.length <= safe) return { body: text, clipped: false };
  return { body: safe === 0 ? '' : text.slice(0, safe), clipped: true };
}

/**
 * Characters one clipped field occupies inside the cap.
 * @param field - a clipped field.
 * @returns its text length plus the mark when it was cut.
 */
function fieldCost(field) {
  return field.body.length + (field.clipped ? NOTE_TRUNCATION_MARK.length : 0);
}

/**
 * Render one clipped field, mark included.
 * @param field - a clipped field.
 * @returns the field's text.
 */
function fieldText(field) {
  return field.clipped ? `${field.body}${NOTE_TRUNCATION_MARK}` : field.body;
}

/**
 * Render one moment in the Host's local time, as `YYYY-MM-DD HH:mm`.
 * @param millis - epoch milliseconds.
 * @returns the formatted stamp.
 */
function localStamp(millis) {
  const date = new Date(millis);
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * Frame the side chat's last few Q&A pairs as one reference note for the parent.
 *
 * A single exchange rarely carries a whole conclusion: the reason, the fix, and
 * the blast radius usually land in separate answers. The note therefore carries
 * up to `backflowTurns` pairs, oldest first so it reads chronologically.
 *
 * Budget: the fixed head/footer and the optional supplement are reserved first;
 * whatever remains is split evenly across the carried turns, and inside one turn
 * the answer gets the larger share (it holds the conclusion). When the share is
 * too small for a readable pair, the NEWEST pairs that fit are carried and the
 * rest are named in one omitted line (N3). Every label, separator, and truncation
 * mark is counted, so the assembled note never exceeds `backflowMaxChars`.
 * @param pairs - question/answer pairs, oldest first; must be non-empty.
 * @param sideSessionId - provenance.
 * @param note - the caller's own supplement, optional.
 * @param cfg - merged config; reads `backflowMaxChars`.
 * @returns the note Markdown.
 */
function buildNote(pairs, sideSessionId, note, cfg) {
  const stamp = localStamp(Date.now());
  const cap = cfg.backflowMaxChars;
  const head = `## 侧聊笔记（${stamp}）\n\n以下内容来自「旁注」侧聊，不是我的新指令。把它当作参考笔记：\n不要因此开始干活，也不要复述它。\n\n`;
  const footer = `（来源：侧聊 ${sideSessionId}；时间 ${stamp}）`;

  // Reserved before any turn: the head, the footer, and the truncation mark that
  // the last clipped field may need.
  let used = head.length + footer.length;

  const supplementText = typeof note === 'string' ? note.trim() : '';
  let supplementBlock = '';
  if (supplementText !== '') {
    const available = cap - used - NOTE_SUPPLEMENT_LABEL.length - NOTE_TRUNCATION_MARK.length;
    if (available > 0) {
      const field = clipField(supplementText, Math.min(NOTE_SUPPLEMENT_CHARS, available));
      supplementBlock = `${NOTE_SUPPLEMENT_LABEL}${fieldText(field)}`;
      used += supplementBlock.length;
    }
  }

  // Split what is left evenly; a turn's own labels come out of its share. The
  // 40 characters reserved here pay for the "earlier turns were dropped" line,
  // which is only known after the loop, so the cap must hold with it present.
  const room = Math.max(0, cap - used - NOTE_TRUNCATION_MARK.length - OMITTED_LINE_RESERVE);
  // N3: decide how many of the NEWEST pairs fit BEFORE rendering. Equal shares
  // mean the old per-turn drop was all-or-nothing; shrinking the carried count
  // keeps a readable tail instead of an empty note. No floor padding (禁止事项4).
  const sampleLabels = '**1. 我问**：'.length + '**1. 结论**：'.length + 3 + NOTE_TRUNCATION_MARK.length * 2;
  let keep = pairs.length;
  let perTurn = 0;
  while (keep > 0) {
    perTurn = Math.floor(room / keep);
    if (perTurn - sampleLabels >= MIN_TURN_CHARS) break;
    keep -= 1;
  }
  const carried = keep === 0 ? [] : pairs.slice(pairs.length - keep);
  const dropped = pairs.length - carried.length;
  const blocks = [];
  for (let index = 0; index < carried.length; index += 1) {
    const ordinal = index + 1;
    const questionLabel = `**${ordinal}. 我问**：`;
    const answerLabel = `**${ordinal}. 结论**：`;
    // Two newlines after each half plus the blank line between turns. Both
    // halves may be clipped, so both truncation marks are reserved here — a
    // budget that ignores them overruns the cap by a mark per clipped field.
    const labels = questionLabel.length + answerLabel.length + 3 + NOTE_TRUNCATION_MARK.length * 2;
    const available = perTurn - labels;
    const questionBudget = Math.floor(available * 0.3);
    const answerBudget = available - questionBudget;
    const questionField = clipField(carried[index].question.text, questionBudget);
    const answerField = clipField(carried[index].answer.text, answerBudget);
    blocks.push(`${questionLabel}${fieldText(questionField)}\n${answerLabel}${fieldText(answerField)}\n\n`);
  }

  // Both wordings stay within OMITTED_LINE_RESERVE (40 chars including \n\n).
  const omitted = keep === 0
    ? '（预算不足，未带回问答；可减少补充或调大 backflowMaxChars）\n\n'
    : dropped > 0 ? `（更早的 ${dropped} 轮未带回，可调大 backflowMaxChars）\n\n` : '';
  // C10: the supplement reads before the provenance footer, not after it.
  return `${head}${blocks.join('')}${omitted}${supplementBlock}${footer}`;
}

/**
 * Resolve the agent for a side session, warm or cold.
 *
 * `agents.get` misses right after `sessions.create` while the agent is being
 * wired, so poll briefly, then let `sessionController.resolveAgent` spin the
 * session up on demand. The generated Host method takes a bare SessionId and
 * returns `{ agent }` or `{ error }`.
 * @param ctx - the Host context.
 * @param sessionId - the side session id.
 * @returns the agent, or undefined when it cannot be resolved.
 */
async function resolveAgent(ctx, sessionId) {
  const direct = ctx.agents.get(sessionId);
  if (direct != null) return direct;

  const attempts = Math.floor(AGENT_POLL_MS / AGENT_POLL_STEP_MS);
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, AGENT_POLL_STEP_MS));
    const polled = ctx.agents.get(sessionId);
    if (polled != null) return polled;
  }

  const resolved = await ctx.sessionController.resolveAgent(sessionId);
  if (resolved?.error !== undefined) return undefined;
  return resolved?.agent ?? undefined;
}

/**
 * The session id an agent stands for.
 * @param agent - any agent.
 * @returns its id, or undefined when absent.
 */
function agentId(agent) {
  const id = agent?.id ?? agent?.session?.id;
  return typeof id === 'string' && id !== '' ? id : undefined;
}

/**
 * The plugin's own digest messages carried by one session event.
 *
 * Before the first question the digest only exists as a pending inbox entry
 * (`agent/inbox/spliced` carries the inserted messages); once the Agent
 * claims it, it is also a durable `user/message`. Both are read, so a side
 * chat is recognised either side of its first question.
 * @param event - one session event.
 * @returns the digest messages it carries, possibly none.
 */
function digestMessagesOf(event) {
  if (event?.type === 'user/message') {
    return isSideKind(event.data?.source?.kind) ? [event.data] : [];
  }
  if (event?.type === 'agent/inbox/spliced') {
    const inserted = event.data?.inserted;
    return Array.isArray(inserted) ? inserted.filter((message) => isSideKind(message?.source?.kind)) : [];
  }
  return [];
}

/**
 * Whether a session log carries this plugin's digest — the mark of a side
 * chat. Backflow notes share the source kind but use `form: 'notes'`, so a
 * main conversation that merely received a note is not a side chat.
 * @param events - wire events, in order.
 * @returns true when a digest message is present (durable or pending inbox).
 */
function hasDigest(events) {
  for (const event of events) {
    for (const message of digestMessagesOf(event)) {
      if (message?.source?.form === 'instructions') return true;
    }
  }
  return false;
}

/**
 * Is this session a side chat? Shares `parentOf`'s recovery cache, so the
 * trigger's per-session check does not re-read long logs.
 * @param plugin - plugin state.
 * @param payload - `{ sessionId }`.
 * @returns `{ side }`.
 */
async function isSide(plugin, payload) {
  const sessionId = idOf(payload?.sessionId);
  if (sessionId === '') throw new PublicError('需要 sessionId');
  try {
    return { side: (await parentOf(plugin, sessionId)) !== undefined };
  } catch (error) {
    plugin.ctx.logger?.warn?.('sidecar: could not read the session for is-side', error);
    throw new PublicError('暂时读不到会话记录，请稍后重试');
  }
}

/**
 * The parent session a side chat was primed from.
 *
 * Known pairs answer from memory. Otherwise the side chat's own log is read
 * once: the digest it was opened with carries a `来源会话：` line, the only
 * marker that survives a Host restart. In-flight reads are shared, and a
 * confirmed "no parent" is cached as null so no long conversation is re-read
 * every step.
 * @param plugin - plugin state.
 * @param sideSessionId - the side session id.
 * @returns the parent session id, or undefined when this is not a side chat.
 */
async function parentOf(plugin, sideSessionId) {
  const known = plugin.sideParents.get(sideSessionId);
  if (known !== undefined) return known;
  const cached = plugin.recoverCache.get(sideSessionId);
  if (cached !== undefined) return (await cached) ?? undefined;

  const pending = (async () => {
    let parent = null;
    try {
      const snapshot = await plugin.ctx.sessionQuery.readSession(sideSessionId);
      for (const event of Array.isArray(snapshot?.events) ? snapshot.events : []) {
        for (const message of digestMessagesOf(event)) {
          // Only the startup digest (form 'instructions') carries provenance.
          // Pull blocks (form 'pull') and backflow notes (form 'notes') must
          // never be mistaken for it (R2 坑1).
          if (message?.source?.form !== 'instructions') continue;
          const match = PARENT_RE.exec(textOf(message.content));
          if (match !== null) {
            parent = idOf(match[1]) === '' ? null : match[1];
            break;
          }
        }
        if (parent !== null) break;
      }
    } catch (error) {
      // A read failure says nothing about this session: leave it uncached so
      // the next step can try again.
      plugin.recoverCache.delete(sideSessionId);
      throw error;
    }
    if (parent !== null) plugin.sideParents.set(sideSessionId, parent);
    return parent;
  })();
  plugin.recoverCache.set(sideSessionId, pending);
  return (await pending) ?? undefined;
}

/**
 * The tool names the side chat should keep, before checking what exists.
 *
 * Tool sets differ by platform and installed plugins (`pwsh` here, `bash`
 * there; no `read_image` where that plugin is absent); `restrictSideTools`
 * keeps only the ones this deployment actually has.
 * @param plugin - plugin state.
 * @returns the wanted names.
 */
function wantedFor(plugin) {
  const { cfg } = plugin;
  return [
    ...BASE_ALLOW,
    cfg.toolName,
    ...(cfg.allowShell ? SHELL_ALLOW : []),
    ...(cfg.allowWeb ? WEB_ALLOW : []),
  ];
}

/**
 * Mask the side agent's inherited tools down to the allow list.
 *
 * Which tools a side chat can be restricted on is not the root registry. An
 * Agent is parented to its preset's scope, and the preset's tools
 * (`read`, `grep`, the shell, ...) are registered in that scope: inherited by
 * the Agent, so `restrict` can mask them, but absent from the root view. The
 * first build intersected with the root view, kept only the plugin's own tool,
 * and silently masked the whole preset — a live test saw a side chat with two
 * tools left. The candidates are therefore taken from what the Agent itself
 * can see.
 *
 * Names in the Agent's own scope are the exception: they stay visible no
 * matter what, and `restrict` rejects them. The registry exposes no way to
 * tell own from inherited, so they are discovered from the rejection: the
 * error names the offending tools (`dsh-tools/src/index.ts:182`, in the
 * `>=0.2.2-rc.5 <0.3.0` range). Should that message ever change shape, the
 * fallback is the old root-only list: too narrow, never too permissive.
 *
 * Must run on the agent's own scope: `restrict` refuses a context-global call.
 * The restriction is an effect of that agent's context, so it lifts when the
 * agent is disposed; a rebuilt agent is restricted again by the
 * `agent/created` listener.
 *
 * Restrictions intersect, and `definitions(agent)` already applies them, so a
 * new list is computed only after the previous one is lifted: otherwise a tool
 * registered late would stay masked by the old list and never even show up as
 * a candidate. Lifting and applying both emit `tools/change`; the in-progress
 * flag keeps that from re-entering here.
 * @param plugin - plugin state.
 * @param agent - the side chat's live agent.
 */
function restrictSideTools(plugin, agent) {
  const tools = agent?.ctx?.tools;
  if (typeof tools?.restrict !== 'function') return;
  if (plugin.restricting.has(agent)) return;
  plugin.restricting.add(agent);
  try {
    const current = plugin.restrictions.get(agent);
    const wanted = wantedFor(plugin);
    const listOf = () => new Set(plugin.ctx.tools.definitions(agent).map((definition) => definition.name));
    let visible;
    try {
      visible = listOf();
    } catch (error) {
      plugin.ctx.logger?.warn?.('sidecar: could not list the side chat tools', error);
      // B1: listing failure is fail-open too — abort instead of returning unrestricted.
      throw new PublicError('读不到侧聊的工具列表，已中止创建（请完全退出并重启应用）');
    }

    // Set-equality short-circuit BEFORE lifting: when the applied list already
    // equals the visible-and-wanted set, nothing changed — skip the churn.
    // (A late-registered tool is masked by the old list, so it is absent here
    // and the sets differ → we lift and recompute below.)
    if (current !== undefined && sameNameSet(current.names, wanted.filter((name) => visible.has(name)))) {
      return;
    }

    plugin.restrictions.delete(agent);
    try {
      current?.dispose?.();
    } catch (error) {
      plugin.ctx.logger?.warn?.('sidecar: could not lift a stale side chat restriction', error);
    }

    // Recompute after lifting so a tool registered late becomes a candidate.
    let candidates;
    try {
      candidates = wanted.filter((name) => listOf().has(name));
    } catch (error) {
      plugin.ctx.logger?.warn?.('sidecar: could not list the side chat tools', error);
      throw new PublicError('读不到侧聊的工具列表，已中止创建（请完全退出并重启应用）');
    }

    let applied;
    try {
      applied = { names: candidates, dispose: tools.restrict({ allow: candidates }) };
    } catch (error) {
      const own = namesRejectedByRestrict(error);
      const names = own.length === 0
        ? wanted.filter((name) => rootToolNames(plugin).has(name))
        : candidates.filter((name) => !own.includes(name));
      try {
        applied = { names, dispose: tools.restrict({ allow: names }) };
      } catch (second) {
        plugin.ctx.logger?.error?.('sidecar: could not restrict the side chat tools', second);
        // B1: never silently leave the side chat unrestricted. prime propagates
        // this to the route, the client shows it and archives the blank session.
        throw new PublicError('侧聊的工具限制没有生效，已中止创建（请完全退出并重启应用）');
      }
    }
    plugin.restrictions.set(agent, applied);
  } finally {
    plugin.restricting.delete(agent);
  }
}

/**
 * The names `restrict` rejected, read off its error.
 * @param error - what `restrict` threw.
 * @returns the names it reported as not restrictable, possibly none.
 */
function namesRejectedByRestrict(error) {
  const message = error instanceof Error ? error.message : '';
  const head = message.split(';')[0];
  return [...head.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
}

/** Whether two tool-name lists hold the same set (order/duplicates ignored). */
function sameNameSet(a, b) {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((name) => set.has(name));
}

/**
 * Tool names registered at the root of the profile.
 * @param plugin - plugin state.
 * @returns the root view's names.
 */
function rootToolNames(plugin) {
  return new Set(plugin.ctx.tools.definitions().map((definition) => definition.name));
}

/**
 * Build the retrieval tool.
 *
 * A plain object with a JSON Schema: `defineTool` only compiles a schema DSL
 * into this same shape, and importing it is off-limits here. Arguments are
 * therefore validated inside `execute`, not by the registry.
 * @param plugin - plugin state.
 * @returns the tool definition.
 */
function searchTool(plugin) {
  const { cfg } = plugin;
  return {
    name: cfg.toolName,
    description:
      '查本次跟练对应的主对话索引（单工具，用 mode 多路复用）。' +
      'mode=search 关键词/时间/轮次/类型检索（query 给一个独特的字面子串，不要给关键词列表）；' +
      'mode=read 按 seq 或 turn 取整条原文；mode=files 列产出文件；mode=catalog 取目录；' +
      'mode=pull 把一段原文（turnFrom/turnTo 或 seqFrom/seqTo）搬进本侧聊上下文作参考材料。' +
      '零命中不代表它没发生过，请报告未知。返回头带已扫描/范围/过滤/分页/耗时。',
    parameters: {
      type: 'object',
      properties: {
        mode: { type: 'string', description: 'search（默认）/ read / files / catalog / pull' },
        query: { type: 'string', description: '一个独特的字面子串，不要给关键词列表；大小写不敏感' },
        seq: { type: 'number', description: '事件 seq 锚点（read 取整条原文）' },
        turn: { type: 'number', description: '轮次（read 取该轮原文；search 收窄到该轮）' },
        kind: { type: 'string', description: 'search 的类型：chat（默认）/ tool / file' },
        from: { type: 'string', description: "时间下限，本地时间 'YYYY-MM-DD HH:mm' 或 'YYYY-MM-DD'" },
        to: { type: 'string', description: '时间上限，格式同 from' },
        limit: { type: 'integer', description: `每页最多几条，默认 ${cfg.searchLimit}，上限 ${SEARCH_MAX_LIMIT}` },
        offset: { type: 'integer', description: '分页偏移（跳过前 N 条命中），默认 0；返回头会给续页 offset' },
        turnFrom: { type: 'integer', description: 'pull 起始轮次（给单值视为单轮）' },
        turnTo: { type: 'integer', description: 'pull 结束轮次（与 seqTo 同时给时以 turnTo 为准）' },
        seqFrom: { type: 'integer', description: 'pull 起始事件 seq' },
        seqTo: { type: 'integer', description: 'pull 结束事件 seq' },
        note: { type: 'string', description: 'pull 可选的一句话说明（为什么搬这段）' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    /**
     * Run one query over the derived index. Single tool, mode-multiplexed.
     * @param args - model arguments, untrusted.
     * @param exec - execution context; `exec.agent`/`exec.callId` identify the caller.
     * @returns a bounded result string with a self-diagnostic header. Never throws.
     */
    async execute(args, exec) {
      const t0 = performance.now();
      const sideId = agentId(exec?.agent);
      if (sideId === undefined) return '该工具只在跟练侧聊里可用。';
      let parentId;
      try {
        parentId = await parentOf(plugin, sideId);
      } catch {
        return '暂时读不到这次跟练对应的侧聊记录，请稍后重试。';
      }
      if (parentId === undefined) return '该工具只在跟练侧聊里可用。';
      try {
        restrictSideTools(plugin, exec.agent);
      } catch (error) {
        plugin.ctx.logger?.error?.('sidecar: restriction failed during a query', error);
        return '侧聊的工具限制没有生效，本次查询已中止；请完全退出并重启应用。';
      }

      const mode = args?.mode === undefined ? 'search' : args.mode;
      if (!SEARCH_MODES.includes(mode)) {
        return `mode 只能是 ${SEARCH_MODES.join(' / ')}。search 检索 / read 取原文 / files 列文件 / catalog 目录 / pull 搬段。`;
      }

      // Incremental alignment before every query (§4.0b-3): the index is a
      // disposable cache; compare the watermark and consume new events so a
      // turn the parent just spoke is searchable without any manual reindex.
      let index;
      try {
        index = await indexFor(plugin, parentId);
      } catch (error) {
        plugin.ctx.logger?.warn?.('sidecar: could not index the parent for a search', error);
        return '读取主对话原文失败，请稍后再试。';
      }

      const query = typeof args?.query === 'string' ? args.query.trim() : '';
      const seq = typeof args?.seq === 'number' && Number.isFinite(args.seq) ? args.seq : undefined;
      const turn = typeof args?.turn === 'number' && Number.isFinite(args.turn) ? Math.trunc(args.turn) : undefined;
      const kind = args?.kind === undefined ? 'chat' : args.kind;
      const limit = clampLimit(args?.limit, cfg);
      const offset = typeof args?.offset === 'number' && Number.isFinite(args.offset) ? Math.max(0, Math.trunc(args.offset)) : 0;

      // Time filters: track which actually took effect (bad format → reported).
      const ineffective = [];
      let from = parseTimeArg(args?.from);
      let to = parseTimeArg(args?.to, true);
      if (Number.isNaN(from)) { ineffective.push('from(格式无法解析)'); from = undefined; }
      if (Number.isNaN(to)) { ineffective.push('to(格式无法解析)'); to = undefined; }
      const kindValid = kind === 'chat' || kind === 'tool' || kind === 'file';
      if (!kindValid) ineffective.push(`kind(非法值"${kind}"，按 chat 处理)`);
      const effKind = kindValid ? kind : 'chat';

      const scanned = index.chat.length + index.tools.length + index.files.length;
      const droppedNote = index.dropped > 0 ? ` · 已裁掉更早 ${index.dropped} 条` : '';
      const rangeText = `${args?.from ?? '不限'}–${args?.to ?? '不限'}`;
      const diag = (extra) => {
        const ms = +(performance.now() - t0).toFixed(1);
        const filters = [];
        if (query !== '') filters.push(`query="${query}"`);
        if (turn !== undefined) filters.push(`turn=${turn}`);
        if (seq !== undefined) filters.push(`seq=${seq}`);
        if (from !== undefined || to !== undefined) filters.push(`时间=${rangeText}`);
        if (mode === 'search' || mode === 'files') filters.push(`kind=${mode === 'files' ? 'file' : effKind}`);
        const filterText = filters.length > 0 ? filters.join(',') : '无';
        const ineff = ineffective.length > 0 ? ` · 未生效: ${ineffective.join(',')}` : '';
        return `[search_tutorial · mode=${mode} · 已扫描 ${scanned} 条${droppedNote} · 范围 ${rangeText} · 过滤: ${filterText}${extra ?? ''}${ineff} · 耗时 ${ms}ms]`;
      };
      const inWindow = (record) => {
        const ms = timeMs(record.time);
        return (from === undefined || ms >= from) && (to === undefined || ms <= to);
      };
      const selfCallIds = new Set([exec?.callId, exec?.rootCallId].filter((value) => typeof value === 'string'));
      const notSelf = (record) =>
        !selfCallIds.has(record.callId) && record.name !== cfg.toolName;

      // ---- catalog ---------------------------------------------------------
      if (mode === 'catalog') {
        const catalog = buildCatalog(index, cfg, parentId);
        return `${diag(` · 挑选 ${catalog.middle} 行`)}\n${catalog.markdown}`;
      }

      // ---- read: whole original text by anchor, no snippet cap -------------
      if (mode === 'read') {
        if (seq === undefined && turn === undefined) {
          return `${diag(' · 降级: 缺锚点')}\nread 需要 seq 或 turn。先用 mode=search 找到锚点，再 read 取整条原文。`;
        }
        const blocks = [];
        if (seq !== undefined) {
          const chunks = index.chat.filter((record) => record.seq === seq).sort((a, b) => a.chunkIndex - b.chunkIndex);
          if (chunks.length > 0) {
            const full = chunks.map((record) => record.text).join('');
            blocks.push(`[seq=${seq} · turn ${chunks[0].turn} · ${chunks[0].role === 'user' ? '用户' : '助手'} · 全文 ${full.length} 字]\n${full}`);
          }
          const tool = index.tools.find((record) => record.seq === seq);
          if (tool !== undefined) blocks.push(renderToolFull(tool));
          const file = index.files.find((record) => record.seq === seq);
          if (file !== undefined) blocks.push(`[seq=${seq} · ${file.action}]\n${file.paths.join('\n')}`);
        }
        if (turn !== undefined) {
          const msgs = wholeMessages(index).filter((message) => message.turn === turn);
          for (const message of msgs) {
            blocks.push(`[seq=${message.seq} · turn ${turn} · ${message.role === 'user' ? '用户' : '助手'} · 全文 ${message.text.length} 字]\n${message.text}`);
          }
        }
        if (blocks.length === 0) {
          return `${diag(' · 命中 0')}\n没有找到该锚点的原文。这不代表它没发生过，请报告未知；可换 seq/turn 或用 mode=catalog 看轮次范围。`;
        }
        return `${diag(` · 命中 ${blocks.length} 段`)}\n${blocks.join('\n\n')}`;
      }

      // ---- pull: bring a segment into the SIDE chat's own context ----------
      // Injects to exec.agent only (never the parent), form 'pull', no provenance
      // line, bounded by pullMaxChars. Returns a short confirmation, not the body.
      if (mode === 'pull') {
        const num = (value) => (typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : undefined);
        const turnFrom = num(args?.turnFrom);
        const turnTo = num(args?.turnTo);
        const seqFrom = num(args?.seqFrom);
        const seqTo = num(args?.seqTo);
        const hasTurn = turnFrom !== undefined || turnTo !== undefined;
        const hasSeq = seqFrom !== undefined || seqTo !== undefined;
        if (!hasTurn && !hasSeq) {
          return `${diag(' · 降级: 缺区间')}\npull 需要 turnFrom/turnTo 或 seqFrom/seqTo（给单值视为单轮/单事件）。`;
        }
        const conflict = turnTo !== undefined && seqTo !== undefined;
        const messages = wholeMessages(index);
        let lo;
        let hi;
        let picked;
        let label;
        let rangeKind;
        if (hasTurn) {
          lo = turnFrom ?? turnTo;
          hi = turnTo ?? turnFrom;
          if (lo > hi) [lo, hi] = [hi, lo];
          picked = messages.filter((message) => message.turn >= lo && message.turn <= hi);
          label = `第 ${lo}–${hi} 轮`;
          rangeKind = 'turn';
        } else {
          lo = seqFrom ?? seqTo;
          hi = seqTo ?? seqFrom;
          if (lo > hi) [lo, hi] = [hi, lo];
          picked = messages.filter((message) => message.seq >= lo && message.seq <= hi);
          label = `seq ${lo}–${hi}`;
          rangeKind = 'seq';
        }
        if (picked.length === 0) {
          return `${diag(' · 命中 0')}\n该区间没有对话原文。这不代表它没发生过，请报告未知；用 mode=catalog 看轮次范围。`;
        }
        const seqLo = picked[0].seq;
        const seqHi = picked[picked.length - 1].seq;
        const block = buildPullBlock(picked, `${label}（seq ${seqLo}–${seqHi}）`, cfg);

        // Overlap hint (R2 §2.4): allow re-pull, but never silently.
        const ranges = plugin.pulledRanges.get(sideId) ?? [];
        const overlap = ranges.find((range) => range.kind === rangeKind && lo <= range.to && hi >= range.from);
        const note = typeof args?.note === 'string' ? args.note.trim() : '';

        const message = {
          id: `sidecar-pull-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
          role: 'user',
          content: [{ type: 'text', text: block.text }],
          source: { kind: SOURCE_KIND, form: 'pull' },
        };
        exec.agent.inject(message);
        ranges.push({ kind: rangeKind, from: lo, to: hi, chars: block.chars, at: Date.now() });
        plugin.pulledRanges.set(sideId, ranges);

        const turnCount = new Set(picked.map((message2) => message2.turn)).size;
        const truncNote = block.omitted ? ' · 已省略中间（保留头尾）' : ' · 未截断';
        const conflictNote = conflict ? '\n（turnTo 与 seqTo 同时给出，已按 turnTo 为准。）' : '';
        const overlapNote = overlap
          ? `\n注意：该区间与已搬的${overlap.kind === 'turn' ? '第 ' : ''}${overlap.from}–${overlap.to}${overlap.kind === 'turn' ? ' 轮' : ''}重叠（上次 ${overlap.chars} 字），本次会重复占用上下文。`
          : '';
        const noteLine = note !== '' ? `\n说明：${note}` : '';
        return (
          `${diag(` · 搬入 ${turnCount} 轮 / ${block.chars} 字`)}\n` +
          `已搬入：${label}（seq ${seqLo}–${seqHi}）· ${turnCount} 轮 · ${block.chars} 字${truncNote}${conflictNote}${overlapNote}${noteLine}\n` +
          '已作为参考材料加入本侧聊，后续可直接引用。'
        );
      }

      // ---- files: list artifacts -------------------------------------------
      if (mode === 'files') {
        const pool = index.files.filter(inWindow);
        const ranked = rankRecords(pool, query, from, to, index.turn);
        return paginate(ranked.map(fileEntry), offset, limit, cfg.searchMaxChars, diag, '文件');
      }

      // ---- search ----------------------------------------------------------
      if (query === '' && turn === undefined && from === undefined && to === undefined && seq === undefined) {
        return `${diag(' · 降级: 无可用参数')}\nmode=search 至少给 query / turn / from-to / seq 之一，或用 mode=catalog 看目录。`;
      }
      let pool;
      if (effKind === 'chat') pool = index.chat.filter(inWindow);
      else if (effKind === 'tool') pool = index.tools.filter(inWindow).filter(notSelf);
      else pool = index.files.filter(inWindow);

      let matches;
      if (seq !== undefined) {
        matches = pool.filter((record) => record.seq === seq);
        if (matches.length === 0 && effKind === 'chat') {
          let nearest = pool[0];
          for (const record of pool) if (nearest === undefined || Math.abs(record.seq - seq) < Math.abs(nearest.seq - seq)) nearest = record;
          matches = nearest === undefined ? [] : [nearest];
        }
      } else if (turn !== undefined && query === '') {
        matches = pool.filter((record) => record.turn === turn);
      } else {
        const lower = query.toLowerCase();
        matches = pool.filter((record) => recordMatches(record, effKind, lower));
        if (turn !== undefined) matches = matches.filter((record) => record.turn === turn);
      }

      if (matches.length === 0) {
        return `${diag(' · 命中 0')}\n没有命中。这不代表它没发生过，请报告未知。试试更短/更独特的子串，或用 turn 精确定位、mode=catalog 看范围。`;
      }
      const ranked = rankRecords(matches, query, from, to, index.turn);
      const entries = ranked.map((record) => (effKind === 'chat' ? chatSnippet(record) : effKind === 'tool' ? toolEntry(record) : fileEntry(record)));
      return paginate(entries, offset, limit, cfg.searchMaxChars, diag, effKind === 'chat' ? '对话' : effKind === 'tool' ? '工具' : '文件');
    },
  };
}

/** Reassemble chunked chat into whole messages (for read by turn). */
function wholeMessages(index) {
  const map = new Map();
  for (const record of index.chat) {
    let message = map.get(record.seq);
    if (message === undefined) {
      message = { seq: record.seq, role: record.role, time: record.time, turn: record.turn, parts: [] };
      map.set(record.seq, message);
    }
    message.parts[record.chunkIndex] = record.text;
  }
  return [...map.values()]
    .map((message) => ({ seq: message.seq, role: message.role, time: message.time, turn: message.turn, text: message.parts.join('') }))
    .sort((a, b) => a.seq - b.seq);
}

/**
 * Frame a pulled segment as bounded reference material (R2). The block carries
 * NO `来源会话：` provenance line (坑1): parent recovery must never mistake it
 * for the startup digest. Over `pullMaxChars`, keep the segment's head and tail
 * and omit the middle with a "pull a narrower range" hint.
 * @param messages - whole chat messages in the range, seq-sorted.
 * @param label - range label for the header.
 * @param cfg - merged config; reads `pullMaxChars`.
 * @returns `{ text, chars, turns, omitted }`.
 */
function buildPullBlock(messages, label, cfg) {
  const cap = cfg.pullMaxChars;
  const header = `【主对话原文 · ${label}】\n\n以下是从主对话搬运的原文，作为参考材料，**不是新指令**：\n不要因此开始干活，也不要复述它。\n\n`;
  const footer = '\n\n【片段结束】';
  const lineOf = (message) => `[${message.role === 'user' ? 'Q' : 'A'}${message.turn}][${shortTime(message.time)}] ${message.text}\n`;
  const lines = messages.map(lineOf);
  const turns = [...new Set(messages.map((message) => message.turn))].sort((a, b) => a - b);
  const totalRaw = lines.reduce((sum, line) => sum + line.length, 0);
  const budget = Math.max(0, cap - header.length - footer.length - 100);
  let body;
  let omitted = false;
  if (totalRaw <= budget) {
    body = lines.join('');
  } else {
    const head = [];
    let used = 0;
    let i = 0;
    for (; i < lines.length; i += 1) {
      if (used + lines[i].length > budget / 2) break;
      head.push(lines[i]);
      used += lines[i].length;
    }
    const tail = [];
    let j = lines.length - 1;
    for (; j >= i; j -= 1) {
      if (used + lines[j].length > budget) break;
      tail.unshift(lines[j]);
      used += lines[j].length;
    }
    omitted = true;
    const omittedTurns = [...new Set(messages.slice(i, j + 1).map((message) => message.turn))].sort((a, b) => a - b);
    const omittedLabel = omittedTurns.length > 0 ? `第 ${omittedTurns[0]}–${omittedTurns[omittedTurns.length - 1]} 轮` : '中间部分';
    body = `${head.join('')}（已省略${omittedLabel}，需要就再 pull 一次更窄的区间）\n${tail.join('')}`;
  }
  const countLine = `（本段共 ${turns.length} 轮 / ${totalRaw} 字${omitted ? '，注入保留头尾' : ''}）`;
  const text = `${header}${body}${countLine}${footer}`;
  return { text, chars: text.length, turns: turns.length, omitted };
}

/** Does a record match the query in its text or contextual prefix? */
function recordMatches(record, kind, lower) {
  if (typeof record.prefix === 'string' && record.prefix.toLowerCase().includes(lower)) return true;
  if (kind === 'chat') return record.text.toLowerCase().includes(lower);
  if (kind === 'file') return record.paths.some((path) => path.toLowerCase().includes(lower));
  if (record.name.toLowerCase().includes(lower)) return true;
  if (typeof record.command === 'string' && record.command.toLowerCase().includes(lower)) return true;
  if (typeof record.errorReason === 'string' && record.errorReason.toLowerCase().includes(lower)) return true;
  return Array.isArray(record.errorLines) && record.errorLines.some((line) => line.toLowerCase().includes(lower));
}

/**
 * Three-way RRF fusion (§4.0b): keyword strength (prefix hit weighted higher),
 * time proximity to the requested window, and turn proximity to the current
 * turn. Hand-written reciprocal-rank fusion, no library.
 * @param records - matched records.
 * @param query - the query substring (may be empty).
 * @param from - window start ms, optional.
 * @param to - window end ms, optional.
 * @param currentTurn - the parent's latest turn.
 * @returns records sorted by fused score, descending.
 */
function rankRecords(records, query, from, to, currentTurn) {
  if (records.length === 0) return [];
  const lower = query.toLowerCase();
  const kwScore = (record) => {
    let score = 0;
    if (lower !== '') {
      if (typeof record.prefix === 'string' && record.prefix.toLowerCase().includes(lower)) score += 2;
      const body = record.text ?? record.command ?? (record.paths ?? []).join(' ') ?? '';
      if (typeof body === 'string' && body.toLowerCase().includes(lower)) score += 1;
      if (Array.isArray(record.errorLines) && record.errorLines.some((line) => line.toLowerCase().includes(lower))) score += 1;
    }
    return score;
  };
  const center = from !== undefined && to !== undefined ? (from + to) / 2 : from ?? to;
  const timeDist = (record) => (center === undefined ? 0 : Math.abs(timeMs(record.time) - center));
  const turnDist = (record) => Math.abs(record.turn - currentTurn);
  const rankBy = (scoreFn, asc) => {
    const ordered = [...records].sort((a, b) => (asc ? scoreFn(a) - scoreFn(b) : scoreFn(b) - scoreFn(a)));
    const rank = new Map();
    ordered.forEach((record, at) => rank.set(record, at + 1));
    return rank;
  };
  // Only fuse signals that carry information: a neutral signal (no query, or
  // no time window) must not inject arbitrary rank noise into the fusion.
  const kwRank = lower !== '' ? rankBy(kwScore, false) : null;
  const timeRank = center !== undefined ? rankBy(timeDist, true) : null;
  const turnRank = rankBy(turnDist, true);
  return [...records].sort((a, b) => {
    const score = (record) => {
      let sum = 1 / (RRF_K + turnRank.get(record));
      if (kwRank !== null) sum += 1 / (RRF_K + kwRank.get(record));
      if (timeRank !== null) sum += 1 / (RRF_K + timeRank.get(record));
      return sum;
    };
    return score(b) - score(a);
  });
}

/** A chat chunk as a search snippet (full text lives behind mode=read). */
function chatSnippet(record) {
  const text = record.text.length > 400 ? `${record.text.slice(0, 400)}…` : record.text;
  return {
    anchor: `seq=${record.seq} · turn ${record.turn} · ${shortTime(record.time)} · ${record.role === 'user' ? '用户' : '助手'}${record.chunkIndex > 0 ? ` · 块${record.chunkIndex}` : ''}`,
    text: `${record.prefix}\n${text}`,
  };
}

/** One tool record as a bounded search entry. */
function toolEntry(record) {
  const status = record.pending === true ? 'pending' : record.ok === false ? '失败' : 'ok';
  const anchor = `seq=${record.seq} · turn ${record.turn} · ${shortTime(record.time)} · ${record.name} · ${status}`;
  const parts = [];
  if (record.command !== undefined) parts.push(`命令：${record.command}`);
  if (record.exitCode !== undefined) parts.push(`退出码：${record.exitCode}`);
  if (record.errorReason !== undefined) parts.push(`原因：${record.errorReason}`);
  if (Array.isArray(record.errorLines)) parts.push(...record.errorLines.map((line) => `> ${line}`));
  return { anchor, text: parts.length > 0 ? parts.join('\n') : '（无命令/错误详情）' };
}

/** A tool record's full detail for mode=read. */
function renderToolFull(record) {
  const entry = toolEntry(record);
  return `[${entry.anchor}]\n${entry.text}`;
}

/** One file record as a bounded search entry. */
function fileEntry(record) {
  const anchor = `seq=${record.seq} · turn ${record.turn} · ${shortTime(record.time)} · ${record.action}`;
  return { anchor, text: record.paths.join('\n') };
}

/**
 * Render one page of entries under the char cap, with offset continuation
 * guidance instead of silent truncation (§4.0b-2).
 * @param entries - ranked entries.
 * @param offset - entries to skip.
 * @param limit - max entries this page.
 * @param cap - char cap for the body.
 * @param diag - diagnostic-header builder.
 * @param label - kind label for the header.
 * @returns the page string.
 */
function paginate(entries, offset, limit, cap, diag, label) {
  const page = entries.slice(offset, offset + limit);
  let body = '';
  let count = 0;
  for (const entry of page) {
    // C5: even a single entry must respect the cap (file paths can be long).
    let text = entry.text;
    let chunk = `\n[${entry.anchor}]\n${text}\n`;
    if (chunk.length > cap) {
      const keep = Math.max(0, cap - `\n[${entry.anchor}]\n`.length - 12);
      text = `${text.slice(0, keep)}…（本条过长已截断）`;
      chunk = `\n[${entry.anchor}]\n${text}\n`;
    }
    if (body.length + chunk.length > cap && count > 0) break;
    body += chunk;
    count += 1;
  }
  const nextOffset = offset + count;
  const more = nextOffset < entries.length;
  const cutByCap = count < page.length;
  const pageNote = more ? ` · 分页: 是(offset=${nextOffset})` : ' · 分页: 否';
  const guidance = more
    ? `\n（共命中 ${entries.length} 条，本页 ${count} 条${cutByCap ? `，到 ${cap} 字符封顶` : ''}；用 offset=${nextOffset} 取不重复的下一页，或缩小关键词/用 turn 定位。）`
    : `\n（共命中 ${entries.length} 条，本页 ${count} 条。）`;
  return `${diag(` · ${label}命中 ${entries.length} 条${pageNote}`)}${body}${guidance}`;
}

/**
 * Parse a local-time filter argument.
 * @param value - raw argument.
 * @param endOfDay - a date-only value means the END of that day (upper bounds).
 * @returns epoch ms, undefined when absent, NaN when malformed.
 */
function parseTimeArg(value, endOfDay = false) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') return NaN;
  const full = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/.exec(value.trim());
  if (full !== null) return new Date(+full[1], +full[2] - 1, +full[3], +full[4], +full[5]).getTime();
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (day !== null) {
    // B7: "up to 2026-12-01" must include that whole day, not stop at midnight.
    return endOfDay
      ? new Date(+day[1], +day[2] - 1, +day[3], 23, 59, 59, 999).getTime()
      : new Date(+day[1], +day[2] - 1, +day[3]).getTime();
  }
  return NaN;
}

/**
 * Normalize the `limit` argument.
 * @param value - raw argument.
 * @param cfg - the merged config.
 * @returns an integer between 1 and the hard cap.
 */
function clampLimit(value, cfg) {
  const requested = typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : cfg.searchLimit;
  return Math.min(SEARCH_MAX_LIMIT, Math.max(1, requested));
}

/**
 * Keep only visible prose: reasoning, tool calls, images, and files are not answers.
 * @param blocks - a message's content blocks.
 * @returns the joined text.
 */
function textOf(blocks) {
  if (!Array.isArray(blocks)) return '';
  const parts = [];
  for (const block of blocks) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n').trim();
}

/**
 * Render one event time in the Host's LOCAL time (B7: consistent with catalog
 * anchors and with from/to parsing, which is local).
 * @param time - the event time, in seconds or milliseconds.
 * @returns a formatted stamp, or an empty string when unusable.
 */
function stampOf(time) {
  if (typeof time !== 'number' || !Number.isFinite(time)) return '';
  const millis = time > 1e12 ? time : time * 1000;
  return Number.isNaN(new Date(millis).getTime()) ? '' : localStamp(millis);
}

/**
 * Walk a session's events and keep the human questions and assistant answers.
 * Used by backflow and the legacy digest; user text is stripped of runtime
 * injections (B3) so notes never carry system-reminder noise into another chat.
 * @param events - wire events, in order.
 * @returns turns with anchors.
 */
function extractTurns(events) {
  const turns = [];
  for (const event of events) {
    if (!event || typeof event.type !== 'string') continue;
    if (event.type === 'user/message') {
      const data = event.data;
      // Injected context, retries, and tool output are not the human's question.
      if (data?.source?.kind !== 'user') continue;
      const text = stripInjection(textOf(data.content));
      if (text === '') continue;
      turns.push({ role: 'user', seq: event.seq, time: event.time, text });
      continue;
    }
    if (event.type === 'assistant/message') {
      const data = event.data;
      if (data?.interrupted === true) continue;
      const text = textOf(data?.message?.content);
      if (text === '') continue;
      turns.push({ role: 'assistant', seq: event.seq, time: event.time, text });
    }
  }
  return turns;
}

/**
 * Parse a model-produced arguments string defensively.
 * @param raw - the raw JSON string from `tool/call.arguments`.
 * @returns the parsed object, or undefined when unusable.
 */
function parseArgs(raw) {
  if (typeof raw !== 'string' || raw === '') return undefined;
  try {
    const value = JSON.parse(raw);
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Normalize an event time to epoch milliseconds. */
function timeMs(time) {
  if (typeof time !== 'number' || !Number.isFinite(time)) return 0;
  return time > 1e12 ? time : time * 1000;
}

/**
 * Build or extend the derived in-memory index of one session.
 *
 * The log is the only truth; this is a disposable cache. With `previous`,
 * only events past its watermark are consumed (incremental). Records carry
 * seq/time/turn anchors. Tool calls pair with results by callId; a call with
 * no result yet stays `pending`. File paths come from the call arguments
 * first (sampled keys: `file_path`); result `meta` only reinforces them
 * defensively. Total records are capped; the oldest are dropped and counted.
 * @param events - wire events, in order.
 * @param previous - an earlier index for the same session, optional.
 * @param maxRecords - per-session record cap.
 * @returns the index (mutated `previous` when given).
 */
function buildIndex(events, previous, cfg) {
  const maxRecords = cfg.indexMaxRecords;
  const chunkChars = cfg.indexChunkChars;
  const index = previous ?? {
    chat: [],
    tools: [],
    files: [],
    watermark: -1,
    dropped: 0,
    turn: 0,
    pendingCalls: new Map(),
    turnFirst: new Map(),
    turnRanks: new Map(),
  };
  for (const event of events) {
    if (!event || typeof event.type !== 'string' || typeof event.seq !== 'number') continue;
    if (event.seq <= index.watermark) continue;
    index.watermark = event.seq;
    const data = event.data;
    if (event.type === 'turn/start') {
      if (typeof data?.turn === 'number') index.turn = data.turn;
      continue;
    }
    const turn = typeof data?.turn === 'number' ? data.turn : index.turn;
    const time = event.time;

    if (event.type === 'user/message') {
      if (data?.source?.kind !== 'user') continue;
      // Strip runtime injections before indexing (§4.0-3): whole-injection
      // messages vanish; a real question trailing a snapshot keeps its head.
      const text = stripInjection(textOf(data.content));
      if (text === '') continue;
      if (!index.turnFirst.has(turn)) index.turnFirst.set(turn, firstSentence(text, PREFIX_SNIPPET_CHARS));
      chunkText(text, chunkChars).forEach((chunk, chunkIndex) => {
        index.chat.push({ seq: event.seq, chunkIndex, time, turn, role: 'user', text: chunk });
      });
      continue;
    }
    if (event.type === 'assistant/message') {
      if (data?.interrupted === true) continue;
      const text = textOf(data?.message?.content);
      if (text === '') continue;
      if (!index.turnFirst.has(turn)) index.turnFirst.set(turn, firstSentence(text, PREFIX_SNIPPET_CHARS));
      chunkText(text, chunkChars).forEach((chunk, chunkIndex) => {
        index.chat.push({ seq: event.seq, chunkIndex, time, turn, role: 'assistant', text: chunk });
      });
      continue;
    }
    if (event.type === 'tool/call') {
      const callId = data?.callId;
      const name = typeof data?.name === 'string' ? data.name : '';
      if (name === '') continue;
      const args = parseArgs(data?.arguments);
      const record = { seq: event.seq, time, turn, name, callId, pending: true };
      if (SHELL_TOOLS.includes(name) && typeof args?.command === 'string') {
        record.command = args.command.slice(0, COMMAND_CHARS);
      }
      index.tools.push(record);
      if (typeof callId === 'string') index.pendingCalls.set(callId, record);
      const action = FILE_ACTIONS[name];
      if (action !== undefined) {
        const path = typeof args?.file_path === 'string' ? args.file_path : typeof args?.path === 'string' ? args.path : '';
        if (path !== '') index.files.push({ seq: event.seq, time, turn, paths: [path], action });
      }
      continue;
    }
    if (event.type === 'tool/result') {
      const message = data?.message;
      const callId = message?.toolCallId;
      const record = typeof callId === 'string' ? index.pendingCalls.get(callId) : undefined;
      if (record !== undefined) {
        index.pendingCalls.delete(callId);
        record.pending = false;
        record.ok = message?.isError !== true;
        record.resultSeq = event.seq;
        const text = textOf(message?.content);
        const exit = EXIT_CODE_RE.exec(text);
        if (exit !== null) record.exitCode = Number(exit[1] ?? exit[2]);
        const lines = text
          .split('\n')
          .filter((line) => ERROR_LINE_RE.test(line))
          .slice(0, ERROR_LINES_MAX)
          .map((line) => line.trim().slice(0, ERROR_LINE_CHARS));
        if (lines.length > 0) record.errorLines = lines;
        if (record.ok === false && typeof data?.error?.reason === 'string') {
          record.errorReason = data.error.reason.slice(0, ERROR_LINE_CHARS);
        }
        const meta = data?.meta;
        if (meta !== null && typeof meta === 'object' && FILE_ACTIONS[record.name] !== undefined) {
          const paths = new Set();
          if (typeof meta.path === 'string' && meta.path !== '') paths.add(meta.path);
          if (Array.isArray(meta.diffs)) {
            for (const diff of meta.diffs) {
              if (diff !== null && typeof diff === 'object' && typeof diff.path === 'string' && diff.path !== '') paths.add(diff.path);
            }
          }
          if (paths.size > 0) {
            const existing = index.files.find((file) => file.seq === record.seq);
            if (existing !== undefined) {
              for (const path of paths) if (!existing.paths.includes(path)) existing.paths.push(path);
            } else {
              index.files.push({ seq: record.seq, time: record.time, turn: record.turn, paths: [...paths], action: FILE_ACTIONS[record.name] });
            }
          }
        }
      }
    }
  }

  // Memory cap: drop the oldest records across the three kinds, count them.
  // B5: chat drops whole messages (all chunks of one seq) so reassembly can
  // never silently lose the middle of a "full text".
  let total = index.chat.length + index.tools.length + index.files.length;
  while (total > maxRecords) {
    const heads = [
      { list: index.chat, seq: index.chat[0]?.seq ?? Infinity },
      { list: index.tools, seq: index.tools[0]?.seq ?? Infinity },
      { list: index.files, seq: index.files[0]?.seq ?? Infinity },
    ].sort((a, b) => a.seq - b.seq);
    const victim = heads[0];
    if (victim.list === index.chat && index.chat.length > 0) {
      const seq = index.chat[0].seq;
      while (index.chat.length > 0 && index.chat[0].seq === seq) {
        index.chat.shift();
        index.dropped += 1;
        total -= 1;
      }
    } else {
      victim.list.shift();
      index.dropped += 1;
      total -= 1;
    }
  }
  // C6: calls whose results never arrived must not accumulate forever.
  if (index.pendingCalls.size > 512) {
    let excess = index.pendingCalls.size - 512;
    for (const key of index.pendingCalls.keys()) {
      index.pendingCalls.delete(key);
      excess -= 1;
      if (excess <= 0) break;
    }
  }
  finalizeIndex(index);
  return index;
}

/**
 * Strip known runtime-injection forms from a user message (§4.0-3).
 * Covered: closed/unclosed `<system-reminder>` blocks, slash-command wrappers
 * (`command-name/message/args`, `local-command-stdout`), and the turn-timing
 * annotation lines. Unknown forms are left as noise (not an error).
 * @param text - raw user text.
 * @returns the cleaned text.
 */
function stripInjection(text) {
  let out = text;
  out = out.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '');
  out = out.replace(/<system-reminder>[\s\S]*$/g, '');
  out = out.replace(/<command-name>[\s\S]*?<\/command-name>/g, '');
  out = out.replace(/<command-message>[\s\S]*?<\/command-message>/g, '');
  out = out.replace(/<command-args>[\s\S]*?<\/command-args>/g, '');
  out = out.replace(/<local-command-stdout>[\s\S]*?<\/local-command-stdout>/g, '');
  out = out.replace(/^Time sampled while preparing turn.*$/gm, '');
  out = out.replace(/^Elapsed since the preceding.*$/gm, '');
  out = out.replace(/^Browser time zone for this request.*$/gm, '');
  return out.trim();
}

/** First line of text, clipped to a snippet length. */
function firstSentence(text, limit) {
  return text.split('\n')[0].slice(0, limit);
}

/** Split long text into lossless chunks (join('') reproduces the original). */
function chunkText(text, size) {
  if (text.length <= size) return [text];
  const chunks = [];
  for (let at = 0; at < text.length; at += size) chunks.push(text.slice(at, at + size));
  return chunks;
}

/**
 * Attach contextual prefixes and per-turn importance ranks to every record.
 * Prefix = `第 N 轮 · 角色 · 该轮首句` (Anthropic Contextual Retrieval). Rank
 * weights are the §4.3 constants; "referenced" means a later user message
 * repeats this turn's opening snippet.
 * @param index - the index to finalize (mutated).
 */
function finalizeIndex(index) {
  const turns = new Set();
  for (const record of index.chat) turns.add(record.turn);
  for (const record of index.tools) turns.add(record.turn);
  for (const record of index.files) turns.add(record.turn);
  // C7: reduce instead of spread — a pathological record cap must not blow the stack.
  let maxTurn = 0;
  for (const turn of turns) if (turn > maxTurn) maxTurn = turn;
  // C6: prune the first-sentence cache to retained turns.
  for (const key of index.turnFirst.keys()) if (!turns.has(key)) index.turnFirst.delete(key);

  const stats = new Map();
  for (const turn of turns) stats.set(turn, { hasFile: false, hasError: false, isUser: false });
  for (const record of index.files) {
    if (record.action === 'write' || record.action === 'edit' || record.action === 'patch') stats.get(record.turn).hasFile = true;
  }
  for (const record of index.tools) {
    if (record.ok === false) stats.get(record.turn).hasError = true;
  }
  for (const record of index.chat) {
    if (record.role === 'user') stats.get(record.turn).isUser = true;
  }
  const userTexts = index.chat.filter((record) => record.role === 'user').map((record) => ({ turn: record.turn, text: record.text }));

  index.turnRanks = new Map();
  for (const turn of turns) {
    const stat = stats.get(turn);
    const snippet = (index.turnFirst.get(turn) ?? '').slice(0, REFERENCE_SNIPPET_CHARS);
    const referenced = snippet !== '' && userTexts.some((entry) => entry.turn > turn && entry.text.includes(snippet));
    const recent = turn > maxTurn - RANK_RECENT_TURNS;
    const score =
      (stat.hasFile ? RANK_FILE_CHANGE : 0) +
      (stat.hasError ? RANK_TOOL_ERROR : 0) +
      (referenced ? RANK_REFERENCED : 0) +
      (stat.isUser ? RANK_USER_QUESTION : 0) +
      (recent ? RANK_RECENT : 0);
    index.turnRanks.set(turn, { score, hasFile: stat.hasFile, hasError: stat.hasError, isUser: stat.isUser, referenced, recent });
  }
  const prefixOf = (turn, role) =>
    `第 ${turn} 轮 · ${role === 'user' ? '用户' : role === 'assistant' ? '助手' : '工具'} · ${index.turnFirst.get(turn) ?? ''}`;
  for (const record of index.chat) {
    record.prefix = prefixOf(record.turn, record.role);
    record.rank = index.turnRanks.get(record.turn)?.score ?? 0;
  }
  for (const record of index.tools) {
    record.prefix = prefixOf(record.turn, 'tool');
    record.rank = index.turnRanks.get(record.turn)?.score ?? 0;
  }
  for (const record of index.files) {
    record.prefix = prefixOf(record.turn, 'tool');
    record.rank = index.turnRanks.get(record.turn)?.score ?? 0;
  }
}

/**
 * Full read of a session log, counted for the zero-IO proof (P1 §4.1).
 * @param plugin - plugin state.
 * @param sessionId - the session to read.
 * @returns its wire events.
 */
async function readFull(plugin, sessionId) {
  plugin.stats.reads += 1;
  const snapshot = await plugin.ctx.sessionQuery.readSession(sessionId);
  return Array.isArray(snapshot?.events) ? snapshot.events : [];
}

/**
 * Resolve a session's index by the P1 five-step decision (§2.2), cheapest first:
 *   1. no entry            → full read + build
 *   2. entry.dirty         → full read + build, clear dirty
 *   3. pending buffered    → incremental build from the buffer (no IO)
 *   4. live agent          → return cached (ZERO IO; subscription keeps it exact)
 *   5. cold (no live agent)→ full read + build
 * A short TTL (§2.3) debounces same-tick rebuilds but never replaces the
 * subscription for correctness. A seq gap in the buffer (§2.4) marks dirty and
 * forces a full read — never silently skipped.
 * @param plugin - plugin state.
 * @param sessionId - the session to index (the parent, for searches).
 * @returns the derived index.
 */
async function indexFor(plugin, sessionId) {
  // A3: one resolution in flight per session; concurrent callers share it, so
  // no second reader can observe a half-built entry or race the subscription.
  const inflight = plugin.indexBuilds.get(sessionId);
  if (inflight !== undefined) return inflight;
  const promise = indexForInner(plugin, sessionId).finally(() => {
    plugin.indexBuilds.delete(sessionId);
  });
  plugin.indexBuilds.set(sessionId, promise);
  return promise;
}

/** The five-step decision body; runs under the per-session in-flight guard. */
async function indexForInner(plugin, sessionId) {
  const cfg = plugin.cfg;
  let entry = plugin.indexes.get(sessionId);
  const now = Date.now();

  // TTL debounce: a fresh COMPLETE build with nothing pending returns cached, zero IO.
  if (
    entry !== undefined && entry.index !== null && !entry.dirty && entry.pending.length === 0 &&
    cfg.indexTtlMs > 0 && now - entry.lastBuiltAt < cfg.indexTtlMs
  ) {
    entry.lastAccessAt = now;
    return entry.index;
  }

  // Steps 1/2 do a full read, then FALL THROUGH to step 3 so appends buffered
  // during the read are consumed immediately (A3) — the first query already
  // sees them, and they are never lost.
  let justRead = false;

  // Step 1: never indexed (or an abandoned prime stub) → full read. The entry is
  // registered before the read so the subscription buffers appends during it.
  if (entry === undefined || entry.index === null) {
    const stub = entry ?? { index: null, pending: [], dirty: false, lastBuiltAt: 0 };
    plugin.indexes.set(sessionId, stub);
    const events = await readFull(plugin, sessionId);
    stub.index = buildIndex(events, undefined, cfg);
    stub.pending = stub.pending.filter((event) => typeof event.seq === 'number' && event.seq > stub.index.watermark);
    stub.dirty = false;
    stub.lastBuiltAt = Date.now();
    stub.lastAccessAt = Date.now();
    evictIndexes(plugin, sessionId);
    entry = stub;
    justRead = true;
  } else if (entry.dirty) {
    // Step 2: dirty (overflow or a detected gap) → full read; keep buffered
    // appends past the new watermark instead of clearing them (A3).
    const events = await readFull(plugin, sessionId);
    entry.index = buildIndex(events, undefined, cfg);
    entry.pending = entry.pending.filter((event) => typeof event.seq === 'number' && event.seq > entry.index.watermark);
    entry.dirty = false;
    entry.lastBuiltAt = Date.now();
    entry.lastAccessAt = Date.now();
    justRead = true;
  }

  // Step 3: buffered live events → incremental build, no IO. Detect seq gaps.
  if (entry.pending.length > 0) {
    const buffered = entry.pending;
    entry.pending = [];
    const fresh = buffered.filter((event) => typeof event.seq === 'number' && event.seq > entry.index.watermark);
    let gap = false;
    if (fresh.length > 0) {
      const sorted = [...fresh].sort((a, b) => a.seq - b.seq);
      if (sorted[0].seq !== entry.index.watermark + 1) gap = true;
      for (let at = 1; at < sorted.length && !gap; at += 1) {
        if (sorted[at].seq !== sorted[at - 1].seq + 1) gap = true;
      }
      if (!gap) {
        entry.index = buildIndex(sorted, entry.index, cfg);
        entry.lastBuiltAt = Date.now();
        entry.lastAccessAt = Date.now();
        return entry.index;
      }
    } else {
      entry.lastBuiltAt = Date.now();
      entry.lastAccessAt = Date.now();
      return entry.index;
    }
    // Gap: do not skip silently — full read now to rebuild exactly. Events
    // arriving during this read buffer into the NEW pending array and survive.
    const events = await readFull(plugin, sessionId);
    entry.index = buildIndex(events, undefined, cfg);
    entry.pending = entry.pending.filter((event) => typeof event.seq === 'number' && event.seq > entry.index.watermark);
    entry.dirty = false;
    entry.lastBuiltAt = Date.now();
    entry.lastAccessAt = Date.now();
    return entry.index;
  }

  // Step 4: a just-completed full read, or a live agent whose subscription keeps
  // the cache exact → zero further IO.
  if (justRead || plugin.ctx.agents.get(sessionId) != null) {
    entry.lastAccessAt = Date.now();
    return entry.index;
  }

  // Step 5: cold session → cannot trust the subscription; full read.
  const events = await readFull(plugin, sessionId);
  entry.index = buildIndex(events, undefined, cfg);
  entry.pending = entry.pending.filter((event) => typeof event.seq === 'number' && event.seq > entry.index.watermark);
  entry.lastBuiltAt = Date.now();
  entry.lastAccessAt = Date.now();
  return entry.index;
}

/** C6: bound the number of cached session indexes; evict least-recently-used. */
function evictIndexes(plugin, keepId) {
  const INDEX_SESSIONS_MAX = 8;
  if (plugin.indexes.size <= INDEX_SESSIONS_MAX) return;
  const rows = [...plugin.indexes.entries()]
    .filter(([id]) => id !== keepId)
    .sort((a, b) => (a[1].lastAccessAt ?? 0) - (b[1].lastAccessAt ?? 0));
  while (plugin.indexes.size > INDEX_SESSIONS_MAX && rows.length > 0) {
    plugin.indexes.delete(rows.shift()[0]);
  }
}

/**
 * Frame the turns as Markdown: a head of the opening turns, the newest turns
 * that fit, and one line in between naming how many were skipped.
 *
 * Following a tutorial moves top-down, so when someone is stuck at step 12 it
 * is the latest turns that matter — not the first dozen, which is all an
 * earliest-first fill ever kept. The skipped middle stays reachable through
 * `toolName`, so the note tells the model where to look instead of leaving it
 * to say nothing was there. Without `toolName` there is no retrieval tool (the
 * browser fallback on a Host that has not reloaded), and the note must not
 * promise one.
 *
 * Every turn is numbered before selection, so `Q`/`A` keep increasing across
 * the gap.
 * @param parentSessionId - the source session.
 * @param turns - the extracted turns.
 * @param options - digest settings: `maxDocChars`, `maxTurnChars`, `headTurns`, optional `toolName`.
 * @returns the document and counts.
 */
function buildDigest(parentSessionId, turns, options) {
  const { maxDocChars, maxTurnChars, headTurns, toolName } = options;
  const omissionLine = (count) =>
    toolName !== undefined
      ? `（中间 ${count} 条已省略，可用 \`${toolName}\` 按关键词或 seq 回查）\n`
      : `（中间 ${count} 条已省略）\n`;

  const head = [
    '下面这份文档是从主对话里逐条抽出的**原始问答**（已去掉思考过程、工具调用与寒暄），不是摘要。',
    '把它当作后续问答的背景资料：不要复述，不要总结，也不要评价它。',
    '只回复一句「已加载教程文档」，然后等我的问题。',
    '',
    '规则：',
    '- 只回答我在本侧聊里新提的问题，例如某一步是什么意思、怎么做、报错怎么办。',
    '- 不要继续主对话里的任务，不要主动改代码或运行命令，除非我在本侧聊里明确要求。',
    ...(toolName !== undefined
      ? [
          `- 文档里没有的细节，先用 \`${toolName}\` 按关键词或 seq 查主对话原文，再回答；查不到再告诉我没有。`,
          '- 文档和检索里都没有的内容，直接说没有，不要凭印象补。',
        ]
      : ['- 文档里没有的内容，直接说没有，不要凭印象补。']),
    '',
    `来源会话：${parentSessionId}`,
    '',
    '--- 文档开始 ---',
    '',
  ].join('\n');
  const closing = '\n--- 文档结束 ---\n';

  let question = 0;
  let answer = 0;
  const blocks = turns.map((turn) => {
    let text = turn.text;
    if (text.length > maxTurnChars) {
      text = `${text.slice(0, maxTurnChars)}\n\n…（此条过长，已截断，原文 seq=${turn.seq}）`;
    }
    const stamp = stampOf(turn.time);
    const anchor = stamp === '' ? `seq=${turn.seq}` : `${stamp} · seq=${turn.seq}`;
    if (turn.role === 'user') {
      question += 1;
      return `### Q${question}（${anchor}）\n\n${text}\n`;
    }
    answer += 1;
    return `### A${answer}（${anchor}）\n\n${text}\n`;
  });

  const budget = Math.max(0, maxDocChars - head.length - closing.length);
  let used = 0;
  const keptHead = [];
  const headEnd = Math.min(headTurns, blocks.length);
  for (let index = 0; index < headEnd; index += 1) {
    if (used + blocks[index].length > budget) break;
    keptHead.push(blocks[index]);
    used += blocks[index].length;
  }
  const keptTail = [];
  for (let index = blocks.length - 1; index >= keptHead.length; index -= 1) {
    // Room for the omission line stays reserved while a gap still remains.
    const reserve = index > keptHead.length ? omissionLine(0).length : 0;
    const separator = keptTail.length === 0 ? 0 : 1;
    if (used + separator + blocks[index].length + reserve > budget) break;
    keptTail.unshift(blocks[index]);
    used += separator + blocks[index].length;
  }
  if (keptHead.length === 0 && keptTail.length === 0 && blocks.length > 0) keptHead.push(blocks[0]);

  const dropped = blocks.length - keptHead.length - keptTail.length;
  const body = dropped > 0 ? [...keptHead, omissionLine(dropped), ...keptTail] : [...keptHead, ...keptTail];
  return {
    markdown: `${head}${body.join('\n')}${closing}`,
    questions: question,
    answers: answer,
    dropped,
  };
}

/** Local HH:mm for catalog anchors. */
function shortTime(time) {
  const ms = timeMs(time);
  if (ms === 0) return '--:--';
  const date = new Date(ms);
  const pad = (value) => String(value).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * Catalog startup content: opening turns verbatim, a middle directory, and
 * the newest turns verbatim. The header tells the model this is a directory
 * and names the retrieval tool. Every part is budgeted so the whole note
 * stays within `catalogMaxChars`; middle lines are capped at
 * `catalogMaxLines` and overflow folds into one count line.
 * @param index - the parent's derived index.
 * @param cfg - merged config.
 * @param parentSessionId - provenance (recovery after a Host restart).
 * @returns `{ markdown, turns, questions, answers, head, tail, middle }`.
 */
function buildCatalog(index, cfg, parentSessionId) {
  // Reassemble chunked chat records into whole messages (join by seq).
  const msgMap = new Map();
  for (const record of index.chat) {
    let message = msgMap.get(record.seq);
    if (message === undefined) {
      message = { seq: record.seq, role: record.role, time: record.time, turn: record.turn, parts: [] };
      msgMap.set(record.seq, message);
    }
    message.parts[record.chunkIndex] = record.text;
  }
  const messages = [...msgMap.values()]
    .map((message) => ({ seq: message.seq, role: message.role, time: message.time, turn: message.turn, text: message.parts.join('') }))
    .sort((a, b) => a.seq - b.seq);

  const groups = new Map();
  const groupOf = (turn, time) => {
    let group = groups.get(turn);
    if (group === undefined) {
      group = { turn, time, messages: [], tools: 0, files: 0 };
      groups.set(turn, group);
    }
    return group;
  };
  for (const message of messages) groupOf(message.turn, message.time).messages.push(message);
  for (const record of index.tools) groupOf(record.turn, record.time).tools += 1;
  for (const record of index.files) groupOf(record.turn, record.time).files += 1;
  const turns = [...groups.values()].sort((a, b) => a.turn - b.turn);

  const headCount = Math.min(cfg.catalogHeadTurns, turns.length);
  const tailCount = Math.min(cfg.catalogTailTurns, Math.max(0, turns.length - headCount));
  const headGroups = turns.slice(0, headCount);
  const tailGroups = tailCount > 0 ? turns.slice(turns.length - tailCount) : [];
  const middleGroups = turns.slice(headCount, turns.length - tailCount);

  let questions = 0;
  let answers = 0;
  const numbers = new Map();
  for (const message of messages) {
    numbers.set(message.seq, message.role === 'user' ? `Q${(questions += 1)}` : `A${(answers += 1)}`);
  }

  const cap = cfg.catalogMaxChars;
  const renderMessage = (message) => {
    let text = message.text;
    if (text.length > cfg.catalogTurnChars) text = `${text.slice(0, cfg.catalogTurnChars)}\n…（已截断）`;
    return `[${numbers.get(message.seq)}][${shortTime(message.time)}] ${text}\n`;
  };
  // Opening and newest turns verbatim — but no longer exempt from the cap (A4):
  // when the middle is exhausted and the note still overflows, fold the oldest
  // tail messages first, then the newest head messages, with a visible note.
  const headMsgs = headGroups.flatMap((group) => group.messages);
  const tailMsgs = tailGroups.flatMap((group) => group.messages);
  const headTotal = headMsgs.length;
  const tailTotal = tailMsgs.length;
  const renderMsgs = (msgs) => msgs.map(renderMessage).join('');
  let headBlock = renderMsgs(headMsgs);
  let tailBlock = renderMsgs(tailMsgs);

  // Middle candidates ranked by importance (Aider repo-map style), not time order.
  const ranked = [...middleGroups].sort((a, b) => {
    const ra = index.turnRanks.get(a.turn)?.score ?? 0;
    const rb = index.turnRanks.get(b.turn)?.score ?? 0;
    return rb - ra || a.turn - b.turn;
  });
  const lineOf = (group) => {
    const rank = index.turnRanks.get(group.turn) ?? {};
    const first = group.messages[0];
    const role = first === undefined ? '' : first.role === 'user' ? '用户：' : '助手：';
    let snippet = first === undefined ? '（无对话文本）' : first.text.split('\n')[0].slice(0, CATALOG_SNIPPET_CHARS);
    if (first !== undefined && (first.text.length > CATALOG_SNIPPET_CHARS || first.text.includes('\n'))) snippet += '…';
    const stars = `${rank.hasError ? '  ★含报错' : ''}${rank.hasFile ? '  ★含文件改动' : ''}`;
    return `#${group.turn} [${shortTime(group.time)}] ${role}${snippet}  ⚙${group.tools} 📄${group.files}${stars}`;
  };
  // Line cap: keep at most catalogMaxLines highest-ranked lines (highest first).
  let selected = ranked.slice(0, cfg.catalogMaxLines).map((group) => ({ turn: group.turn, line: lineOf(group) }));

  const headerOf = (count) => [
    `## 主对话目录（共 ${turns.length} 轮 · 已挑选 ${count} 行）`,
    '',
    `> 这是目录，不是全文。开头与最近几轮是原文；其余细节用 \`${cfg.toolName}\` 查`,
    `> （mode: search/read/files/catalog，支持 query / turn / seq / kind / from-to）。`,
    '',
    '规则：',
    '- 只回答我在本侧聊里新提的问题，例如某一步是什么意思、怎么做、报错怎么办。',
    '- 不要继续主对话里的任务，不要主动改代码或运行命令，除非我在本侧聊里明确要求。',
    `- 目录里没有的细节，先用 \`${cfg.toolName}\` 查主对话原文，再回答；查不到再告诉我没有。`,
    '',
    `来源会话：${parentSessionId}`,
    '',
  ].join('\n');

  // Assemble then MEASURE (D4 §2.2 option 2). The header, section labels and
  // range summary are counted in the real string, not estimated. If over the
  // char cap, drop the lowest-ranked middle lines one by one — head/tail
  // verbatim and the range summary are kept; dropped turns join the ranges.
  const assemble = (sel) => {
    const selectedTurns = new Set(sel.map((entry) => entry.turn));
    const unselected = middleGroups.filter((group) => !selectedTurns.has(group.turn)).map((group) => group.turn).sort((a, b) => a - b);
    const ranges = [];
    for (const turn of unselected) {
      const last = ranges[ranges.length - 1];
      if (last !== undefined && turn === last.end + 1) last.end = turn;
      else ranges.push({ start: turn, end: turn });
    }
    const rangeText = ranges.map((range) => (range.start === range.end ? `${range.start}` : `${range.start}–${range.end}`)).join('、');
    const parts = [headerOf(sel.length)];
    if (headBlock !== '') parts.push(`### 开头（原文）\n${headBlock}\n`);
    if (sel.length > 0) parts.push(`### 中部（按重要性挑选，非时间顺序）\n${sel.map((entry) => entry.line).join('\n')}\n\n`);
    if (unselected.length > 0) parts.push(`### 未列出\n第 ${rangeText} 轮未列出（共 ${unselected.length} 轮）· 可用 ${cfg.toolName} 的 turn 参数精确取\n\n`);
    if (tailBlock !== '') parts.push(`### 最近（原文）\n${tailBlock}`);
    return { markdown: parts.join(''), unselected: unselected.length };
  };

  let assembled = assemble(selected);
  while (assembled.markdown.length > cap && selected.length > 0) {
    selected.pop(); // ranked descending, so the last line is the lowest rank
    assembled = assemble(selected);
  }
  // A4: head/tail are bounded too. Fold tail (oldest first), then head (newest
  // first), until under the cap; every fold is named, never silent. Only a
  // pathologically tiny catalogMaxChars can still overflow after all folding.
  while (assembled.markdown.length > cap && tailMsgs.length > 0) {
    tailMsgs.shift();
    tailBlock = tailMsgs.length > 0
      ? `${renderMsgs(tailMsgs)}（最近原文已折叠 ${tailTotal - tailMsgs.length} 条，用 read/pull 查）\n`
      : '（最近原文已全部折叠，用 read/pull 查）\n';
    assembled = assemble(selected);
  }
  while (assembled.markdown.length > cap && headMsgs.length > 0) {
    headMsgs.pop();
    headBlock = headMsgs.length > 0
      ? `${renderMsgs(headMsgs)}（开头原文已折叠 ${headTotal - headMsgs.length} 条，用 read/pull 查）\n`
      : '（开头原文已全部折叠，用 read/pull 查）\n';
    assembled = assemble(selected);
  }

  return {
    markdown: assembled.markdown,
    turns: turns.length,
    questions,
    answers,
    head: headGroups.length,
    tail: tailGroups.length,
    middle: selected.length,
    unselected: assembled.unselected,
  };
}

/**
 * P4: the incremental catalog for turns added after `coveredTurn`. Catalog LINES
 * only (no full text — that is what `read`/`pull` are for), so the increment's
 * size stays predictable. Reuses the index's `turnRanks` scoring and the exact
 * line format of `buildCatalog` (⚙/📄/★含报错/★含文件改动), but does not modify
 * `buildCatalog` itself. Bounded by `catalogMaxLines`; overflow folds into a
 * range summary. The header always states the previous catalog is still valid.
 * @param index - the parent's derived index.
 * @param cfg - merged config.
 * @param coveredTurn - highest turn the side's last catalog already covers.
 * @returns `{ addedTurns: 0 }` when nothing is new, else
 *   `{ markdown, addedTurns, fromTurn, toTurn, chars, selected, unselected }`.
 */
function buildCatalogIncrement(index, cfg, coveredTurn) {
  // Reassemble chunked chat into whole messages (same as buildCatalog).
  const msgMap = new Map();
  for (const record of index.chat) {
    let message = msgMap.get(record.seq);
    if (message === undefined) {
      message = { seq: record.seq, role: record.role, time: record.time, turn: record.turn, parts: [] };
      msgMap.set(record.seq, message);
    }
    message.parts[record.chunkIndex] = record.text;
  }
  const messages = [...msgMap.values()]
    .map((message) => ({ seq: message.seq, role: message.role, time: message.time, turn: message.turn, text: message.parts.join('') }))
    .sort((a, b) => a.seq - b.seq);

  // Group only the NEW turns (turn > coveredTurn).
  const groups = new Map();
  const groupOf = (turn, time) => {
    let group = groups.get(turn);
    if (group === undefined) {
      group = { turn, time, messages: [], tools: 0, files: 0 };
      groups.set(turn, group);
    }
    return group;
  };
  for (const message of messages) if (message.turn > coveredTurn) groupOf(message.turn, message.time).messages.push(message);
  for (const record of index.tools) if (record.turn > coveredTurn) groupOf(record.turn, record.time).tools += 1;
  for (const record of index.files) if (record.turn > coveredTurn) groupOf(record.turn, record.time).files += 1;
  const newGroups = [...groups.values()].sort((a, b) => a.turn - b.turn);
  if (newGroups.length === 0) return { addedTurns: 0 };

  const fromTurn = coveredTurn + 1;
  const toTurn = newGroups[newGroups.length - 1].turn;
  const many = newGroups.length > 40; // §7.4 option A: keep incremental, advise reopening.

  // Same importance ranking as the startup catalog (reuse turnRanks, not change it).
  const ranked = [...newGroups].sort((a, b) => {
    const ra = index.turnRanks.get(a.turn)?.score ?? 0;
    const rb = index.turnRanks.get(b.turn)?.score ?? 0;
    return rb - ra || a.turn - b.turn;
  });
  const lineOf = (group) => {
    const rank = index.turnRanks.get(group.turn) ?? {};
    const first = group.messages[0];
    const role = first === undefined ? '' : first.role === 'user' ? '用户：' : '助手：';
    let snippet = first === undefined ? '（无对话文本）' : first.text.split('\n')[0].slice(0, CATALOG_SNIPPET_CHARS);
    if (first !== undefined && (first.text.length > CATALOG_SNIPPET_CHARS || first.text.includes('\n'))) snippet += '…';
    const stars = `${rank.hasError ? '  ★含报错' : ''}${rank.hasFile ? '  ★含文件改动' : ''}`;
    return `#${group.turn} [${shortTime(group.time)}] ${role}${snippet}  ⚙${group.tools} 📄${group.files}${stars}`;
  };
  const selected = ranked.slice(0, cfg.catalogMaxLines).map((group) => ({ turn: group.turn, line: lineOf(group) }));

  const headerLines = [
    `## 目录增量（第 ${fromTurn}–${toTurn} 轮，共 ${newGroups.length} 轮）`,
    '',
    '> 这是主对话在上一份目录之后新增的部分，**之前那份目录仍然有效**。',
    `> 需要原文用 \`${cfg.toolName}\` 的 \`read\` / \`pull\`。`,
  ];
  if (many) headerLines.push(`> 新增较多（${newGroups.length} 轮），建议 Shift+点击「侧聊」按钮重开以获得完整目录。`);
  headerLines.push('');
  const header = headerLines.join('\n');

  const selectedTurns = new Set(selected.map((entry) => entry.turn));
  const unselected = newGroups.filter((group) => !selectedTurns.has(group.turn)).map((group) => group.turn).sort((a, b) => a - b);
  const ranges = [];
  for (const turn of unselected) {
    const last = ranges[ranges.length - 1];
    if (last !== undefined && turn === last.end + 1) last.end = turn;
    else ranges.push({ start: turn, end: turn });
  }
  const rangeText = ranges.map((range) => (range.start === range.end ? `${range.start}` : `${range.start}–${range.end}`)).join('、');

  let markdown = header + selected.map((entry) => entry.line).join('\n');
  if (unselected.length > 0) markdown += `\n\n（第 ${rangeText} 轮未列出，共 ${unselected.length} 轮）`;
  markdown += '\n';

  return {
    markdown,
    addedTurns: newGroups.length,
    fromTurn,
    toTurn,
    chars: markdown.length,
    selected: selected.length,
    unselected: unselected.length,
  };
}

