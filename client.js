/**
 * Browser face: a right-Sidebar tab that hosts a real second conversation,
 * started from a Host-built catalog of the parent instead of a copy of its
 * history.
 *
 * The startup content is built on the Host side and queued in the side Agent's
 * inbox through an exact `/api` route, so it lands as a collapsible context row
 * (source.kind !== 'user') when the first question is claimed, instead of a
 * long user bubble. The browser talks to that route with a plain `fetch` — the
 * transport layer has already done trust and auth by the time the route's
 * `fetch` runs, so no token is needed.
 *
 * D4: there is no client-side fallback. If `prime` returns 404 (Host
 * half-updated), the blank session is archived and the user is told to restart;
 * the browser never builds its own digest or writes a second kind of side chat.
 *
 * The conversation is the platform's shared content factory
 * (`conversation.content`) rendered below a `SessionProvider`; this plugin
 * draws no message list, composer, or stream.
 *
 * Backflow: a "带回主对话" button in the composer tool row (left of the model
 * selector, P6) asks the Host `backflow` route to bring the side chat's recent
 * Q&A pairs into the parent as a reference note. The Host resolves the parent
 * itself; the client only ever sends `sideSessionId`.
 *
 * D2 guards: the trigger never renders inside a side chat (Host `is-side`
 * check, cached per session), `startSidekick` re-checks before creating any
 * session, failed primes archive through the `workspaces` service face and
 * verify the archive against the Host-confirmed set, every Host call carries
 * a 20s timeout, and hidden tab bodies are not kept mounted.
 *
 * C (reuse): one main conversation keeps one side chat. A plain trigger click
 * reopens the last side chat from a localStorage registry without creating or
 * re-priming; Shift+click forces a fresh one and updates the registry. Stale
 * entries (deleted sessions) are cleared on click and fall back to creating
 * one new side chat, with a notice beside the button.
 */
window.__ModuleLoader__.load({
  id: '@jam2h/dsh-sidecar',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    /** Resource protocol (also the tab kind): `dsh-resource://<protocol>/session/<id>`. */
    const PROTOCOL = 'sidecar';
    /** The tab kind this plugin owns; `openResource` is called with it. */
    const KIND = 'sidecar';
    /** This implementation's identity in the tab system: the body's slot key. */
    const ID = 'dsh-sidecar';
    /** The session-scoped child slot that instantiates the shared Conversation. */
    const SLOT = 'sidecar.conversation';
    const ADDRESS_BASE = `dsh-resource://${PROTOCOL}/session/`;

    /**
     * Build this plugin's resource address for one side session.
     * @param sessionId - the side session id.
     * @returns the resource address.
     */
    function addressOf(sessionId) {
      return ADDRESS_BASE + encodeURIComponent(sessionId);
    }

    /**
     * P5: side-chat title = the parent's label plus a fixed suffix, so several
     * side chats are distinguishable in the ungrouped bucket. The parent title is
     * clipped BEFORE the suffix is appended: the Host caps session titles (~80
     * bytes) and a clipped middle would read worse than a clipped head. An empty
     * parent title falls back to just the suffix (never "undefined · 旁注").
     * @param ctx - Client context carrying the session list.
     * @param parentSessionId - the main conversation.
     * @returns the title to assign.
     */
    function sideChatTitle(ctx, parentSessionId) {
      const raw = ctx.sessions.list.getSnapshot().byId?.[parentSessionId]?.displayTitle;
      const label = typeof raw === 'string' ? raw.trim().replace(/\s+/g, ' ') : '';
      if (label === '') return '旁注';
      const clipped = label.length > 20 ? `${label.slice(0, 20)}…` : label;
      return `${clipped} · 旁注`;
    }

    /**
     * Parse a resource address back into its session id.
     * @param value - a candidate address.
     * @returns the session id, or undefined when the address is not ours.
     */
    function parseAddress(value) {
      let url;
      try {
        url = new URL(value);
      } catch (_invalidUrl) {
        return undefined;
      }
      if (url.protocol !== 'dsh-resource:' || url.hostname.toLowerCase() !== PROTOCOL) return undefined;
      const parts = url.pathname.split('/').filter(Boolean);
      if (parts.length !== 2 || parts[0] !== 'session') return undefined;
      try {
        return decodeURIComponent(parts[1]);
      } catch (_badEncoding) {
        return undefined;
      }
    }

    /**
     * Resolve when the tab's abort signal fires.
     * @param signal - the resource lifetime signal.
     * @returns a promise that never rejects.
     */
    function waitForAbort(signal) {
      return new Promise((resolve) => {
        if (signal.aborted) {
          resolve();
          return;
        }
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
    }

    /** Fixed Chat selection used by the embedded Conversation occurrence. */
    function FixedChatConversationView(props) {
      return h(React.Fragment, null, props.renderSlot('conversation.session', { view: 'chat' }));
    }

    /**
     * Render the shared Conversation content for the side session in scope.
     *
     * The "choose a workspace" hero is never shown here: a side chat always has
     * a working directory. Before the first question the digest is still a
     * pending inbox entry on the Host, so the transcript is legitimately empty
     * at that point; the tab shows an empty conversation with a live composer
     * instead of the home page, and the digest lands as the first context row
     * when the first question is claimed.
     */
    function ConversationPanel({ sessionId, useSession, useConversation, useSessions, renderFactorySlot }) {
      const session = useSession((value) => value);
      const summaryBlank = useSessions((state) => state.byId[sessionId]?.blank);
      const settling =
        useConversation((value) => value).activeTargets.size === 0 &&
        session.blank &&
        !session.running &&
        session.openState === 'loading' &&
        summaryBlank !== true;
      return renderFactorySlot(
        'conversation.content',
        { variant: 'embedded', phase: settling ? 'settling' : 'active', hero: false },
        { slots: { views: FixedChatConversationView } },
      );
    }

    const loadingStyle = {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      height: '100%',
      fontSize: '13px',
      color: 'var(--dsw-alias-text-secondary, #6b7280)',
    };

    /**
     * Call a Host route under `/api/sidecar`.
     *
     * Routes answer HTTP 200 with a JSON envelope; business failures live
     * inside `{ ok: false, error }`, so only the body matters here. The
     * transport has already done trust and auth by the time the route's
     * `fetch` runs, so a plain `fetch` carries no token.
     * @param endpoint - route name below `/api/sidecar`.
     * @param payload - the JSON request body.
     * @returns the envelope value, or undefined when the route is absent (404).
     */
    async function callHost(endpoint, payload) {
      let response;
      try {
        response = await fetch(`/api/sidecar/${endpoint}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
          // D2: a Host that never answers must not hang the button forever.
          // Applies to every route call (ping / plan / prime / backflow / is-side / refresh).
          signal: AbortSignal.timeout(20000),
        });
      } catch (networkError) {
        if (networkError?.name === 'TimeoutError' || networkError?.name === 'AbortError') {
          throw new Error('宿主响应超时，请检查应用是否卡住后重试');
        }
        throw new Error('无法连接宿主，请完全退出并重启应用');
      }
      if (response.status === 404) return undefined; // route missing → fall back
      if (!response.ok) throw new Error(`宿主返回异常（HTTP ${response.status}），请完全退出并重启应用`);
      let body;
      try {
        body = await response.json();
      } catch (_parseError) {
        throw new Error('宿主响应不是合法 JSON，请完全退出并重启应用');
      }
      if (body?.ok !== true) throw new Error(body?.error?.message ?? `${endpoint} 失败`);
      return body.value;
    }

    /** Backflow button labels; the error state shows the failure text instead. */
    const BACKFLOW_LABELS = { idle: '带回主对话', busy: '带回中…', done: '已带回' };

    /**
     * "Bring back to the main conversation" button (P6: rendered in the composer
     * tool row via SidechatInputActions, no longer self-positioned).
     *
     * Only `sideSessionId` is sent. The Host resolves the parent from its own
     * side→parent mapping (or the digest's provenance line after a restart),
     * so the client never holds — and cannot forge — a `parentSessionId`.
     *
     * A missing route (old Host) shows the restart hint; there is deliberately
     * no fallback that writes the session log directly.
     */
    function BackflowButton({ sideSessionId }) {
      const [stage, setStage] = React.useState('idle');
      const [failure, setFailure] = React.useState('');
      // Synchronous re-entry lock, same pattern as SidekickTrigger: React
      // state updates are async, so rapid clicks within one tick would
      // otherwise each start a request.
      const busyRef = React.useRef(false);
      const timerRef = React.useRef(undefined);
      React.useEffect(
        () => () => {
          if (timerRef.current !== undefined) window.clearTimeout(timerRef.current);
        },
        [],
      );
      function armTimer(fn, ms) {
        if (timerRef.current !== undefined) window.clearTimeout(timerRef.current);
        timerRef.current = window.setTimeout(() => {
          timerRef.current = undefined;
          fn();
        }, ms);
      }
      // Disabled while in flight and during the 3s "已带回" window, so an
      // eager second click cannot add a duplicate note; after that, each
      // click is deliberately one more note (no idempotency by design).
      const busy = stage === 'busy' || stage === 'done';
      async function onClick() {
        if (busyRef.current) return;
        // A pending done/failure timer must not flip the stage mid-request.
        if (timerRef.current !== undefined) {
          window.clearTimeout(timerRef.current);
          timerRef.current = undefined;
        }
        busyRef.current = true;
        setFailure('');
        setStage('busy');
        try {
          const result = await callHost('backflow', { sideSessionId });
          if (result === undefined) {
            throw new Error('宿主面未就绪，请完全退出并重启应用');
          }
          setStage('done');
          armTimer(() => setStage((current) => (current === 'done' ? 'idle' : current)), 3000);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          setStage('idle');
          setFailure(message);
          armTimer(() => setFailure(''), 8000);
        } finally {
          busyRef.current = false;
        }
      }
      const button = h(
        'button',
        {
          type: 'button',
          onClick,
          disabled: busy,
          'aria-busy': stage === 'busy',
          title:
            failure === ''
              ? '把侧聊最近几轮问答作为参考笔记带回主对话（侧聊里先要有问答）。笔记会在主对话下一条消息之前出现，不会立即显示，也不唤醒主对话'
              : failure,
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            height: '28px',
            padding: '0 10px',
            borderRadius: '999px',
            border: '1px solid var(--dsw-alias-border-default, rgba(127,127,127,0.35))',
            background: 'transparent',
            color:
              failure === ''
                ? 'var(--dsw-alias-label-secondary, #6b7280)'
                : 'var(--dsw-alias-danger-default, #c0392b)',
            // P6: official tool-row font (PermissionSelect .trigger: 13px / 20px / 500);
            // longhands only, never the `font` shorthand.
            fontFamily: 'var(--dsw-font-family)',
            fontSize: '13px',
            lineHeight: '20px',
            fontWeight: 500,
            cursor: busy ? 'default' : 'pointer',
            opacity: busy ? 0.55 : 1,
            whiteSpace: 'nowrap',
          },
        },
        failure !== '' ? '重试' : (BACKFLOW_LABELS[stage] ?? BACKFLOW_LABELS.idle),
      );
      // P6: a plain flex child (error + button); SidechatInputActions owns the
      // placement inside the composer tool row.
      return h(
        'div',
        {
          'data-sidecar-backflow': true,
          role: 'status',
          'aria-live': 'polite',
          style: { display: 'flex', alignItems: 'center', gap: '8px' },
        },
        failure === ''
          ? null
          : h(
              'span',
              {
                title: failure,
                style: {
                  maxWidth: '260px',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  fontFamily: 'var(--dsw-font-family)',
                  fontSize: '13px',
                  lineHeight: '20px',
                  color: 'var(--dsw-alias-danger-default, #c0392b)',
                },
              },
              failure,
            ),
        button,
      );
    }

    /**
     * P4: "更新目录" — append an incremental catalog of the parent's new turns.
     * Calls the Host `refresh` route with only `sideSessionId`; the Host parses
     * the side's last catalog watermark and injects the increment into the side
     * chat itself (never the parent). Success shows "已更新 +N 轮", no-new shows
     * "没有新内容"; both revert after 3s. Failure shows red text for 8s.
     */
    function CatalogRefreshButton({ sideSessionId }) {
      const [stage, setStage] = React.useState('idle'); // idle | busy | done
      const [doneText, setDoneText] = React.useState('');
      const [failure, setFailure] = React.useState('');
      const busyRef = React.useRef(false);
      const timerRef = React.useRef(undefined);
      React.useEffect(
        () => () => {
          if (timerRef.current !== undefined) window.clearTimeout(timerRef.current);
        },
        [],
      );
      function armTimer(fn, ms) {
        if (timerRef.current !== undefined) window.clearTimeout(timerRef.current);
        timerRef.current = window.setTimeout(() => {
          timerRef.current = undefined;
          fn();
        }, ms);
      }
      const busy = stage === 'busy' || stage === 'done';
      async function onClick() {
        if (busyRef.current) return;
        if (timerRef.current !== undefined) {
          window.clearTimeout(timerRef.current);
          timerRef.current = undefined;
        }
        busyRef.current = true;
        setFailure('');
        setStage('busy');
        try {
          const result = await callHost('refresh', { sideSessionId });
          if (result === undefined) {
            throw new Error('宿主面未就绪，请完全退出并重启应用');
          }
          const added = typeof result?.addedTurns === 'number' ? result.addedTurns : 0;
          setDoneText(added > 0 ? `已更新 +${added} 轮` : '没有新内容');
          setStage('done');
          armTimer(() => setStage((current) => (current === 'done' ? 'idle' : current)), 3000);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          setStage('idle');
          setFailure(message);
          armTimer(() => setFailure(''), 8000);
        } finally {
          busyRef.current = false;
        }
      }
      const label = failure !== '' ? '重试' : stage === 'done' ? doneText : stage === 'busy' ? '更新中…' : '更新目录';
      const button = h(
        'button',
        {
          type: 'button',
          onClick,
          disabled: busy,
          'aria-busy': stage === 'busy',
          title:
            failure === ''
              ? '把主对话在上一份目录之后新增的轮次补进来；旧目录仍然有效'
              : failure,
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            height: '28px',
            padding: '0 10px',
            borderRadius: '999px',
            border: '1px solid var(--dsw-alias-border-default, rgba(127,127,127,0.35))',
            background: 'transparent',
            color:
              failure === ''
                ? 'var(--dsw-alias-label-secondary, #6b7280)'
                : 'var(--dsw-alias-danger-default, #c0392b)',
            // P6: official tool-row font (PermissionSelect .trigger: 13px / 20px / 500);
            // longhands only, never the `font` shorthand.
            fontFamily: 'var(--dsw-font-family)',
            fontSize: '13px',
            lineHeight: '20px',
            fontWeight: 500,
            cursor: busy ? 'default' : 'pointer',
            opacity: busy ? 0.55 : 1,
            whiteSpace: 'nowrap',
          },
        },
        label,
      );
      return h(
        'div',
        {
          'data-sidecar-refresh': true,
          role: 'status',
          'aria-live': 'polite',
          style: { display: 'flex', alignItems: 'center', gap: '8px' },
        },
        failure === ''
          ? null
          : h(
              'span',
              {
                title: failure,
                style: {
                  maxWidth: '260px',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  fontFamily: 'var(--dsw-font-family)',
                  fontSize: '13px',
                  lineHeight: '20px',
                  color: 'var(--dsw-alias-danger-default, #c0392b)',
                },
              },
              failure,
            ),
        button,
      );
    }

    /** The tab body: retain the addressed session, then render the Conversation. */
    function TabBody({ useResource, useTabInfo, SessionProvider, renderSlot }) {
      const tab = useTabInfo().tab;
      const resource = useResource(tab.contentId);
      if (resource.value === undefined) {
        return h('div', { 'data-sidecar': true, style: loadingStyle }, '正在打开侧聊…');
      }
      const conversation = renderSlot(SLOT, {});
      return h(
        'div',
        {
          'data-sidecar': true,
          // P6: the refresh/backflow buttons now render inside the composer tool
          // row (conversation.input.right), so no floating container is needed.
          // The flex row itself is unchanged (no column, no overflow:hidden).
          style: { display: 'flex', width: '100%', height: '100%', minWidth: 0, minHeight: 0 },
        },
        h(SessionProvider, { session: resource.value.reference, children: conversation }),
      );
    }

    return {
      inject: ['slots', 'sidebarRightTabs', 'sidebarRight', 'sessions', 'workspaces', 'resources', 'remote', 'remote.session'],
      apply(ctx) {
        /** Resource provider: bind one side session's lifetime to one tab. */
        const resourceProvider = {
          protocol: PROTOCOL,
          async *open(resourceAddress, { signal }) {
            const sideSessionId = parseAddress(resourceAddress);
            if (sideSessionId === undefined) {
              throw new Error(`dsh-sidecar: invalid resource address "${resourceAddress}"`);
            }
            if (signal.aborted) return;
            const reference = ctx.sessions.retain(sideSessionId, { source: 'sidecar', signal });
            try {
              yield { ok: true, value: { sideSessionId, reference } };
              await waitForAbort(signal);
            } finally {
              reference.release();
            }
          },
        };

        ctx.inject(['resources', 'sidebarRightTabs'], (scope) => {
          scope.effect(() => scope.resources.register(resourceProvider), 'sidecar: resources');

          scope.effect(
            () =>
              scope.sidebarRightTabs.register({
                id: ID,
                kind: KIND,
                patterns: [`${ADDRESS_BASE}**`],
                priority: 'extension',
                // D2: do not keep hidden tab bodies mounted. Each body is a
                // whole embedded Conversation holding session subscriptions;
                // keeping every visited side chat alive multiplied renderer
                // load (a suspect in the reported freeze). Switching back
                // remounts and reopens history from the Host instead.
                keepMounted: false,
                canOpen: (address) => parseAddress(address) !== undefined,
                title: (address) => {
                  const sideSessionId = parseAddress(address);
                  if (sideSessionId === undefined) return '旁注';
                  const summary = ctx.sessions.list.getSnapshot().byId?.[sideSessionId];
                  return summary?.displayTitle ?? summary?.projectionValues?.title ?? '旁注';
                },
              }),
            'sidecar: tab type',
          );

          scope.effect(
            () =>
              scope.slots.inject('sidebar.right.pane.tab', () =>
                scope.slots.register(
                  {
                    name: 'sidebar.right.pane.tab',
                    key: ID,
                    children: { [SLOT]: { kind: 'single', scope: 'session' } },
                    inject: () => ({}),
                  },
                  TabBody,
                ),
              ),
            'sidecar: tab body',
          );

          scope.effect(
            () => scope.slots.inject(SLOT, () => scope.slots.register({ name: SLOT }, ConversationPanel)),
            'sidecar: conversation',
          );
        });

        /**
         * sessionId -> whether it is a side chat. Checked once per session
         * through the Host `is-side` route (reliable across restarts, shares
         * the Host's recovery cache). Errors are not cached, so a transient
         * failure is retried on the next mount; a 404 (old Host) caches false
         * and keeps the legacy behavior.
         */
        const sideFlags = new Map();
        async function isSideChat(sessionId) {
          const cached = sideFlags.get(sessionId);
          if (cached !== undefined) return cached;
          let value;
          try {
            value = await callHost('is-side', { sessionId });
          } catch (error) {
            ctx.logger?.warn?.('sidecar: is-side check failed', error);
            return false;
          }
          const side = value?.side === true;
          sideFlags.set(sessionId, side);
          return side;
        }

        /**
         * Archive a session that was created but never handed its digest.
         *
         * D2: the old call went through an optional-chained remote workspace
         * namespace this plugin never injected — the chain silently did
         * nothing and every failed prime left an orphan session. The
         * service face (`ctx.workspaces`, declared in `inject`) is the real
         * path, and success is verified against the Host-confirmed archive set
         * rather than "the call did not throw".
         * @param sessionId - the unused side session.
         * @param parentSessionId - the main conversation; on a confirmed archive its
         *   registry entry is dropped (P3) so a later click never reopens this dead
         *   session. Optional: callers without a parent in scope may omit it.
         */
        async function archiveSideSession(sessionId, parentSessionId) {
          async function attempt() {
            try {
              await ctx.workspaces.archiveSession(sessionId, { stopActivity: true });
            } catch (archiveError) {
              ctx.logger?.warn?.('sidecar: archive call failed', archiveError);
            }
            const archived = ctx.workspaces.list.getSnapshot().archivedSessionIds;
            return Array.isArray(archived) && archived.includes(sessionId);
          }
          const confirmed = (await attempt()) || (await attempt());
          if (confirmed) {
            // P3/N4: drop the registry pointer ONLY when it names this archived
            // session. A Shift+click failure must not erase the pointer to the
            // previous, still-live side chat.
            if (typeof parentSessionId === 'string' && parentSessionId !== '') {
              const entry = registryRead().byParent[parentSessionId];
              if (entry?.sideSessionId === sessionId) registryDelete(parentSessionId);
            }
            return;
          }
          // Never silent: an unarchived session is exactly the orphan bug.
          ctx.logger?.error?.('sidecar: session could not be archived', sessionId);
          console.error('[sidecar] 归档未生效，会话可能残留在列表里：', sessionId);
        }

        /**
         * Create a blank side session, hand it the digest, then open it.
         *
         * A blank session — never a fork — is what keeps the side chat off the
         * parent's history: the catalog is its entire starting context. The
         * catalog is injected Host-side as a context row; when that route is
         * missing (404), the blank session is archived and the user is told to
         * restart — there is no client-side fallback (D4).
         * @param parentSessionId - the session the side chat belongs to.
         * @param onStage - progress reporter for the trigger label.
         * @param notice - per-click notice sink (N10: no shared closure state).
         * @returns the created side session id.
         */
        async function startSidekick(parentSessionId, onStage, notice) {
          onStage('reading');
          let ping;
          try {
            ping = await callHost('ping', {});
          } catch (_pingError) {
            ping = undefined;
          }
          if (ping === undefined || ping?.ready !== true) {
            throw new Error('宿主面未就绪，请完全退出并重启应用');
          }

          // D2 nesting guard, before any session is created: a side chat must
          // not spawn another side chat, so a click from inside a side chat
          // leaves no new session on disk. The Host `prime` enforces the same
          // rule independently (defense in depth against hand-built requests).
          if (await isSideChat(parentSessionId)) {
            throw new Error('不能从侧聊里再开侧聊');
          }

          // The side session's working directory and Agent preset. `SessionSummary`
          // carries `cwd` but not `agentPreset`, so the preset is read from the
          // parent's durable header through the Host `plan` route when available.
          const summary = ctx.sessions.list.getSnapshot().byId?.[parentSessionId];
          const createOptions = {};
          let hostPlan;
          try {
            hostPlan = await callHost('plan', { parentSessionId });
          } catch (planError) {
            ctx.logger?.warn?.('sidecar: plan failed, using the list summary', planError);
            hostPlan = undefined;
          }
          const planCwd = typeof hostPlan?.cwd === 'string' && hostPlan.cwd !== '' ? hostPlan.cwd : undefined;
          const summaryCwd = typeof summary?.cwd === 'string' && summary.cwd !== '' ? summary.cwd : undefined;
          const cwd = planCwd ?? summaryCwd;
          // P5: the side chat lives in the ungrouped bucket on purpose. Passing a
          // workspaceId would force cwd = workspace.path (commands.ts:133) and the
          // side chat would lose sight of the parent project's files; cwd alone keeps
          // the tools working while leaving the session unattached to any workspace.
          if (cwd !== undefined) createOptions.cwd = cwd;
          // cwd === undefined (parent opened from the home screen): pass nothing and
          // let the Host fall back to its default cwd — still ungrouped.
          if (typeof hostPlan?.agentPreset === 'string' && hostPlan.agentPreset !== '') {
            createOptions.agentPreset = hostPlan.agentPreset;
          }

          onStage('opening');
          const sideSessionId = await ctx.sessions.create(createOptions);

          onStage('building');
          let result;
          try {
            result = await callHost('prime', { sideSessionId, parentSessionId });
          } catch (error) {
            // Do not leave a blank row behind when the handoff fails.
            await archiveSideSession(sideSessionId, parentSessionId);
            throw error;
          }
          if (result === undefined) {
            // prime 404 while ping passed: the Host is half-updated. There is no
            // fallback digest anymore (D4) — archive the blank session first,
            // then tell the user to restart. Never leave a blank row and never
            // build a second, different kind of side chat.
            await archiveSideSession(sideSessionId, parentSessionId);
            throw new Error('宿主面未就绪，请完全退出并重启应用');
          }

          try {
            await ctx.remote.session.rename({ sessionId: sideSessionId, title: sideChatTitle(ctx, parentSessionId) });
          } catch (error) {
            ctx.logger?.warn?.('sidecar: rename failed', error);
          }

          onStage('opening');
          const address = addressOf(sideSessionId);
          let opened = false;
          try {
            ctx.sidebarRight.openResource(address, { kind: KIND });
            opened = true;
          } catch (error) {
            // Slightly later so the surface can mint; a fullscreen panel refuses here.
            ctx.logger?.warn?.('sidecar: openResource threw, retrying', error);
            window.setTimeout(() => {
              try {
                ctx.sidebarRight.openResource(address, { kind: KIND });
              } catch (retryError) {
                ctx.logger?.warn?.('sidecar: openResource retry failed', retryError);
              }
            }, 350);
          }
          // C/P3: only remember the side chat when the synchronous open succeeded.
          // The delayed retry above deliberately does not touch the registry (no
          // state machine). If the open failed, drop any stale pointer and tell the
          // user to retry, so the registry never points at a tab that never opened.
          if (opened) {
            registrySet(parentSessionId, sideSessionId);
          } else {
            // N4 (sibling path): same guard — the entry usually still names the
            // previous live side chat, which must survive this failure.
            const entry = registryRead().byParent[parentSessionId];
            if (entry?.sideSessionId === sideSessionId) registryDelete(parentSessionId);
            notice.openFailed = '打开失败，请重试';
          }
          return sideSessionId;
        }

        /**
         * localStorage key of the parent → side-chat registry (C). Kept
         * client-side by design: "the side chat I opened last" is browser
         * session state; Host state would have to be rebuilt after a restart,
         * while localStorage already survives one. Same approach as the
         * `dsh-chat-assistant` registry.
         */
        const REGISTRY_KEY = 'dsh.sidecar.registry.v1';
        /** P7: the pre-rename registry key, migrated once (see below). */
        const LEGACY_REGISTRY_KEY = 'dsh.tutorial-sidekick.registry.v1';

        // P7: one-time migration of the pre-rename registry. The key changed with
        // the package name; without this every parent would forget its last side
        // chat once (and acceptance 4.1.3 "reuse the old side chat" could not hold).
        // Session logs are NOT touched — this is browser-side pointer state only.
        try {
          if (window.localStorage.getItem(REGISTRY_KEY) === null) {
            const legacy = window.localStorage.getItem(LEGACY_REGISTRY_KEY);
            if (legacy !== null) window.localStorage.setItem(REGISTRY_KEY, legacy);
          }
          window.localStorage.removeItem(LEGACY_REGISTRY_KEY);
        } catch (error) {
          ctx.logger?.warn?.('sidecar: could not migrate the legacy registry', error);
        }

        // N10: per-click notice state travels in a `notice` object created by
        // onClick — never in shared closure variables, so two trigger instances
        // (two windows/occurrences) cannot consume each other's notices.

        /** Read the registry; corrupt or absent storage degrades to empty. */
        function registryRead() {
          try {
            const raw = window.localStorage.getItem(REGISTRY_KEY);
            const parsed = raw === null || raw === undefined ? undefined : JSON.parse(raw);
            if (parsed === null || typeof parsed !== 'object' || parsed.byParent === null || typeof parsed.byParent !== 'object') {
              return { byParent: {} };
            }
            // C6: prune entries older than 90 days so the registry cannot grow forever.
            const cutoff = Date.now() - 90 * 24 * 3600 * 1000;
            for (const [key, value] of Object.entries(parsed.byParent)) {
              if (value === null || typeof value !== 'object' || typeof value.createdAt !== 'number' || value.createdAt < cutoff) {
                delete parsed.byParent[key];
              }
            }
            return parsed;
          } catch (_error) {
            return { byParent: {} };
          }
        }

        /** Record one parent's current side chat (replaces any older entry). */
        function registrySet(parentSessionId, sideSessionId) {
          try {
            const registry = registryRead();
            registry.byParent[parentSessionId] = { sideSessionId, createdAt: Date.now(), title: sideChatTitle(ctx, parentSessionId) };
            window.localStorage.setItem(REGISTRY_KEY, JSON.stringify(registry));
          } catch (error) {
            // Private-mode storage can throw; reuse then simply degrades to "always new".
            ctx.logger?.warn?.('sidecar: could not save the side chat registry', error);
          }
        }

        /** Drop one parent's registry entry (stale or unopenable side chat). */
        function registryDelete(parentSessionId) {
          try {
            const registry = registryRead();
            delete registry.byParent[parentSessionId];
            window.localStorage.setItem(REGISTRY_KEY, JSON.stringify(registry));
          } catch (error) {
            ctx.logger?.warn?.('sidecar: could not clear the side chat registry', error);
          }
        }

        /**
         * C: reopen the parent's last side chat without creating or priming
         * anything — the catalog/digest it was opened with is already in its
         * log, and re-priming would inject a second one (the Host's in-process
         * idempotency does not survive restarts, see D6).
         *
         * Deliberately no delayed openResource retry here: when the immediate
         * open throws the entry is treated as stale and the caller creates one
         * fresh side chat, so a late retry could open two tabs.
         * @param parentSessionId - the main conversation.
         * @returns 'opened' | 'stale' (entry existed but is gone/unopenable,
         *   already cleared) | 'none' (no entry).
         */
        function reuseSidekick(parentSessionId, notice) {
          const entry = registryRead().byParent[parentSessionId];
          if (entry === undefined || typeof entry?.sideSessionId !== 'string' || entry.sideSessionId === '') return 'none';
          // Deleted behind our back: the list snapshot is the cheap existence check.
          if (ctx.sessions.list.getSnapshot().byId?.[entry.sideSessionId] === undefined) {
            registryDelete(parentSessionId);
            notice.reuseReason = 'gone';
            return 'stale';
          }
          // P3: archived sessions still appear in `byId` (archiving only hides them
          // from the list), so existence alone is NOT enough. An archived side chat
          // had its agent stopped (`stopActivity: true`); reopening it yields a tab
          // that accepts input but never answers. Judge by `archivedSessionIds`.
          const archived = ctx.workspaces.list.getSnapshot().archivedSessionIds;
          if (Array.isArray(archived) && archived.includes(entry.sideSessionId)) {
            registryDelete(parentSessionId);
            notice.reuseReason = 'archived';
            return 'stale';
          }
          try {
            ctx.sidebarRight.openResource(addressOf(entry.sideSessionId), { kind: KIND });
            return 'opened';
          } catch (error) {
            ctx.logger?.warn?.('sidecar: could not reopen the last side chat', error);
            registryDelete(parentSessionId);
            notice.reuseReason = 'gone';
            return 'stale';
          }
        }

        const STAGE_LABELS = {
          idle: '侧聊',
          reading: '读主对话…',
          building: '整理问答…',
          opening: '打开中…',
          error: '重试',
        };

        /** Composer-dock trigger, so the tab has a visible entry point. */
        function SidekickTrigger(props) {
          // D2: the composer dock renders per session, side chats included.
          // Ask the Host once per sessionId whether this conversation is a
          // side chat and hide the trigger there. Until the answer arrives
          // nothing renders, so the button never flashes inside a side chat.
          const fromProps = typeof props.sessionId === 'string' && props.sessionId !== '' ? props.sessionId : undefined;
          const currentId = fromProps ?? ctx.sidebarRight.mounted.getSnapshot();
          const [side, setSide] = React.useState(() => (currentId === undefined ? false : sideFlags.get(currentId) ?? false));
          const [checked, setChecked] = React.useState(() => currentId !== undefined && sideFlags.has(currentId));
          React.useEffect(() => {
            if (currentId === undefined) return undefined;
            if (sideFlags.has(currentId)) {
              setSide(sideFlags.get(currentId));
              setChecked(true);
              return undefined;
            }
            let alive = true;
            void isSideChat(currentId).then((value) => {
              if (alive) {
                setSide(value);
                setChecked(true);
              }
            });
            return () => {
              alive = false;
            };
          }, [currentId]);
          const [stage, setStage] = React.useState('idle');
          const [failure, setFailure] = React.useState('');
          // Synchronous re-entry lock: React state updates are async, so a
          // double click within one tick still reads `stage === 'idle'` and
          // would otherwise start two side sessions.
          const busyRef = React.useRef(false);
          // C8: one tracked timer, cleared on unmount (no setState-after-unmount).
          const timerRef = React.useRef(undefined);
          React.useEffect(
            () => () => {
              if (timerRef.current !== undefined) window.clearTimeout(timerRef.current);
            },
            [],
          );
          function armTimer(fn, ms) {
            if (timerRef.current !== undefined) window.clearTimeout(timerRef.current);
            timerRef.current = window.setTimeout(() => {
              timerRef.current = undefined;
              fn();
            }, ms);
          }
          const busy = stage !== 'idle' && stage !== 'error';
          if (currentId !== undefined && (!checked || side)) return null;
          async function onClick(event) {
            if (busyRef.current) return;
            busyRef.current = true;
            try {
              const parentSessionId = currentId;
              if (parentSessionId === undefined) {
                setFailure('当前没有打开的对话');
                armTimer(() => setFailure(''), 4000);
                return;
              }
              setFailure('');
              // C: plain click reopens this parent's last side chat (no create,
              // no re-prime); Shift+click forces a fresh one.
              const notice = {};
              const reuse = event?.shiftKey === true ? 'none' : reuseSidekick(parentSessionId, notice);
              if (reuse === 'opened') return;
              try {
                await startSidekick(parentSessionId, setStage, notice);
                setStage('idle');
                if (notice.openFailed !== undefined) {
                  // Created + primed, but the tab could not be opened synchronously.
                  setFailure(notice.openFailed);
                  armTimer(() => setFailure(''), 8000);
                } else if (reuse === 'stale') {
                  // Old entry was archived/gone/unopenable; we just made a new one.
                  setFailure(notice.reuseReason === 'archived' ? '上次的侧聊已归档，已新开一个' : '上次的侧聊已不存在，已新开一个');
                  armTimer(() => setFailure(''), 8000);
                }
              } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                ctx.logger?.error?.('sidecar: side session failed', error);
                console.error('[sidecar]', message);
                setStage('error');
                setFailure(message);
                armTimer(() => {
                  setStage('idle');
                  setFailure('');
                }, 8000);
              }
            } finally {
              busyRef.current = false;
            }
          }
          const button = h(
            'button',
            {
              type: 'button',
              onClick,
              disabled: busy,
              title: failure === '' ? '在右侧开一个侧聊：点击继续上次的侧聊，Shift+点击新开一个；只带主对话的问答摘录，不带完整历史' : failure,
              style: {
                display: 'inline-flex',
                alignItems: 'center',
                gap: '5px',
                height: '26px',
                padding: '0 10px',
                borderRadius: '999px',
                border: '1px solid var(--dsw-alias-border-default, rgba(127,127,127,0.35))',
                background: 'transparent',
                color: failure === '' ? 'var(--dsw-alias-text-secondary, #6b7280)' : 'var(--dsw-alias-danger-default, #c0392b)',
                // P6: match the official tool-row controls (PermissionSelect .trigger:
                // 13px / 20px / 500). Set each longhand — never the `font` shorthand,
                // which fontSize/lineHeight would override.
                fontFamily: 'var(--dsw-font-family)',
                fontSize: '13px',
                lineHeight: '20px',
                fontWeight: 500,
                cursor: busy ? 'default' : 'pointer',
                opacity: busy ? 0.55 : 1,
                whiteSpace: 'nowrap',
              },
            },
            STAGE_LABELS[stage] ?? '侧聊',
          );
          if (failure === '') return button;
          return h(
            React.Fragment,
            null,
            button,
            h(
              'span',
              {
                title: failure,
                style: {
                  marginLeft: '8px',
                  maxWidth: '260px',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  fontFamily: 'var(--dsw-font-family)',
                  fontSize: '13px',
                  lineHeight: '20px',
                  color: 'var(--dsw-alias-danger-default, #c0392b)',
                },
              },
              failure,
            ),
          );
        }

        /**
         * P6: the refresh + backflow buttons, rendered inside the composer tool
         * row (`conversation.input.right`) to the LEFT of the model selector.
         * This slot also renders in the MAIN conversation, so the buttons must
         * appear only when the current session is a side chat (isSideChat, cached);
         * otherwise return null so the main conversation's model name stays clean.
         * Both buttons share one registration (one list id) to control their gap.
         */
        function SidechatInputActions(props) {
          const sessionId = typeof props.sessionId === 'string' && props.sessionId !== '' ? props.sessionId : undefined;
          const [side, setSide] = React.useState(() => (sessionId === undefined ? false : sideFlags.get(sessionId) ?? false));
          const [checked, setChecked] = React.useState(() => sessionId !== undefined && sideFlags.has(sessionId));
          React.useEffect(() => {
            if (sessionId === undefined) return undefined;
            if (sideFlags.has(sessionId)) {
              setSide(sideFlags.get(sessionId));
              setChecked(true);
              return undefined;
            }
            let alive = true;
            void isSideChat(sessionId).then((value) => {
              if (alive) {
                setSide(value);
                setChecked(true);
              }
            });
            return () => {
              alive = false;
            };
          }, [sessionId]);
          // Only side chats get these buttons; never the main conversation, and
          // nothing until the side-check resolves (no flash in the main composer).
          if (sessionId === undefined || !checked || !side) return null;
          return h(
            'div',
            {
              'data-sidecar-input-actions': true,
              style: { display: 'inline-flex', alignItems: 'center', gap: '8px', minWidth: 0 },
            },
            h(CatalogRefreshButton, { sideSessionId: sessionId }),
            h(BackflowButton, { sideSessionId: sessionId }),
          );
        }

        ctx.effect(
          () =>
            ctx.slots.inject('conversation.input.right', () =>
              ctx.slots.register(
                { name: 'conversation.input.right', id: 'sidecar-input-actions', order: 10 },
                SidechatInputActions,
              ),
            ),
          'sidecar: input actions',
        );

        ctx.effect(
          () =>
            ctx.slots.inject('conversation.composer.dock', () =>
              ctx.slots.register(
                { name: 'conversation.composer.dock', id: 'sidecar-open', order: 40 },
                SidekickTrigger,
              ),
            ),
          'sidecar: composer trigger',
        );
      },
    };
  },
});
