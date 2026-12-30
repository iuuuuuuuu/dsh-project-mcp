window.__ModuleLoader__.load({
  id: 'magpie-project-mcp',
  factory(require) {
    const React = require('react');
    const { createPortal } = require('react-dom');
    const h = React.createElement;

    const NS = 'magpie-project-mcp-ui';
    const API = '/magpie-project-mcp/api/status';

    const zh = {
      'section.title': 'MCP 服务',
      'button.tooltip': '查看项目 MCP 加载状态、工具与描述',
      'modal.title': 'MCP 服务状态与工具',
      'scope.current': '当前会话',
      'scope.all': '全部会话',
      'refresh': '刷新',
      'close': '关闭',
      'openFull': '打开完整面板',
      'summary.servers': '服务',
      'summary.connected': '已连接',
      'summary.tools': '工具总数',
      'summary.loaded': '当前已加载',
      'search.placeholder': '筛选服务或工具名称、描述…',
      'filter.all': '全部',
      'filter.connected': '已连接',
      'filter.abnormal': '异常/重连中',
      'empty.session': '当前会话未挂载项目 MCP 服务（工作目录下未找到 .mcp.json，或服务未启用）。',
      'empty.filter': '没有匹配的服务或工具。',
      'loading': '正在读取 MCP 状态…',
      'loadTimeout': '读取 MCP 状态超时，请刷新重试。',
      'loadUnavailable': '暂时无法读取 MCP 状态，请稍后重试。',
      'loadNetwork': '无法连接到 MCP 状态服务，请检查连接。',
      'stale': '当前显示上次读取的结果。',
      'empty.all': '暂无会话状态。',
      'status.connected': '已连接',
      'status.connecting': '连接中',
      'status.reconnecting': '重连中',
      'status.failed': '连接失败',
      'status.error': '异常',
      'status.sleeping': '闲置休眠',
      'hint.sleeping': '项目内共享池已闲置自动释放（连接/子进程），直接调用已加载工具或 load_tools 会自动唤醒',
      'loadingMode.on-demand': '按需加载',
      'loadingMode.eager': '全量挂载',
      'loadingMode.loaded-all': '已全量加载',
      'tool.loaded': '已加载',
      'tool.onDemand': '按需待载',
      'label.source': '配置文件',
      'label.target': '连接目标',
      'label.instructions': '服务说明',
      'label.retryPending': '等待重试',
      'label.retryLater': '等待下次检查',
      'session.cwd': '工作目录',
      'noDesc': '（无描述）',
      'empty.tools': '该服务暂未列出工具（可能仍在连接或等待重连）。',
      'expand': '展开详情',
      'collapse': '收起详情',
      'sessions.mounted': '个会话已挂载项目 MCP',
    };

    const en = {
      'section.title': 'MCP Servers',
      'button.tooltip': 'View project MCP status, tools and descriptions',
      'modal.title': 'MCP Status & Tools',
      'scope.current': 'Current session',
      'scope.all': 'All sessions',
      'refresh': 'Refresh',
      'close': 'Close',
      'openFull': 'Open full panel',
      'summary.servers': 'Servers',
      'summary.connected': 'Connected',
      'summary.tools': 'Tools',
      'summary.loaded': 'Loaded now',
      'search.placeholder': 'Filter servers or tools by name, description…',
      'filter.all': 'All',
      'filter.connected': 'Connected',
      'filter.abnormal': 'Issues / reconnecting',
      'empty.session': 'No project MCP servers mounted for this session (no .mcp.json found or none enabled).',
      'empty.filter': 'No matching servers or tools.',
      'loading': 'Loading MCP status…',
      'loadTimeout': 'MCP status timed out. Refresh to try again.',
      'loadUnavailable': 'MCP status is unavailable. Try again shortly.',
      'loadNetwork': 'Cannot reach the MCP status service. Check your connection.',
      'stale': 'Showing the last known status.',
      'empty.all': 'No session status available.',
      'status.connected': 'Connected',
      'status.connecting': 'Connecting',
      'status.reconnecting': 'Reconnecting',
      'status.failed': 'Failed',
      'status.error': 'Error',
      'status.sleeping': 'Idle sleep',
      'hint.sleeping': 'Project shared pool released on idle; calling any loaded tool or load_tools wakes it',
      'loadingMode.on-demand': 'On-demand',
      'loadingMode.eager': 'Eager',
      'loadingMode.loaded-all': 'All loaded',
      'tool.loaded': 'Loaded',
      'tool.onDemand': 'On-demand',
      'label.source': 'Config',
      'label.target': 'Target',
      'label.instructions': 'Instructions',
      'label.retryPending': 'Retry scheduled',
      'label.retryLater': 'Waiting for next check',
      'session.cwd': 'Working directory',
      'noDesc': '(no description)',
      'empty.tools': 'No tools listed yet (still connecting or waiting to reconnect).',
      'expand': 'Expand',
      'collapse': 'Collapse',
      'sessions.mounted': 'session(s) with project MCP',
    };

    const C = {
      bg1: 'var(--dsw-alias-bg-layer-1, #ffffff)',
      bg2: 'var(--dsw-alias-bg-layer-2, #f5f6f8)',
      border: 'var(--dsw-alias-border-l1, rgba(127,127,127,0.25))',
      border2: 'var(--dsw-alias-border-l2, rgba(127,127,127,0.4))',
      text: 'var(--dsw-alias-label-primary, inherit)',
      muted: 'var(--dsw-alias-label-secondary, #7a7f87)',
      brand: 'var(--dsw-alias-brand-primary, #2563eb)',
      ok: 'var(--dsw-alias-state-success-primary, #22c55e)',
      warn: 'var(--dsw-alias-state-warn-primary, #f59e0b)',
      err: 'var(--dsw-alias-state-error-primary, #ef4444)',
      idle: 'var(--dsw-alias-state-idle-primary, #9ca3af)',
    };

    function statusColor(status) {
      if (status === 'connected') return C.ok;
      if (status === 'sleeping') return C.brand;
      if (status === 'connecting' || status === 'reconnecting') return C.warn;
      if (status === 'failed' || status === 'error') return C.err;
      return C.idle;
    }

    function statusKey(status) {
      if (status === 'connected') return 'status.connected';
      if (status === 'sleeping') return 'status.sleeping';
      if (status === 'connecting') return 'status.connecting';
      if (status === 'reconnecting') return 'status.reconnecting';
      if (status === 'failed') return 'status.failed';
      if (status === 'error') return 'status.error';
      return 'status.connecting';
    }

    async function fetchStatus(sessionId, signal, retryFailed, summaryOnly) {
      let url = sessionId ? API + '?sessionId=' + encodeURIComponent(sessionId) : API;
      if (retryFailed) url += (url.includes('?') ? '&' : '?') + 'retryFailed=1';
      if (summaryOnly) url += (url.includes('?') ? '&' : '?') + 'summary=1';
      const response = await fetch(url, { cache: 'no-store', credentials: 'same-origin', signal });
      return response.ok ? response.json() : null;
    }

    // Share one request and one schedule per session (empty key = all sessions).
    function createStatusPoller(request, page) {
      const groups = new Map();
      const isHeader = (intervalMs) => intervalMs === 5000;

      function createGroup(key) {
        const listeners = new Map();
        const initial = { key, data: null, error: null, loading: true };
        let state = initial;
        let summaryData = false;
        let completedAt = null;
        let timer, deadline, controller;
        let manual = false;
        let queued = false;

        // Only the 5 s header subscriber can use compact snapshots.
        const headerOnly = () => isHeader(Math.min(...listeners.values()));
        function snapshot(intervalMs) {
          if (!summaryData || isHeader(intervalMs)) return state;
          return state.error ? { ...state, data: null } : initial;
        }

        function schedule() {
          clearTimeout(timer);
          if (controller || !listeners.size || page.hidden) return;
          if (completedAt === null) return load(false);
          const interval = Math.min(...listeners.values());
          const delay = Math.max(0, completedAt + interval - Date.now());
          timer = setTimeout(() => load(false), delay);
        }

        async function load(retry) {
          clearTimeout(timer);
          if (!listeners.size || (page.hidden && !retry)) return;
          if (controller) {
            if (retry && !manual) queued = true;
            return;
          }
          manual = retry;
          const summaryOnly = headerOnly();
          controller = new AbortController();
          const { signal } = controller;
          let timedOut = false;
          deadline = setTimeout(() => { timedOut = true; controller.abort(); }, retry ? 20000 : 15000);
          let data;
          let error = null;
          try {
            const json = await request(key, signal, retry, summaryOnly);
            if (json?.ok === true && Array.isArray(json.sessions)) data = json;
            else error = 'loadUnavailable';
          } catch (err) {
            error = err instanceof SyntaxError ? 'loadUnavailable' : 'loadNetwork';
          } finally {
            clearTimeout(deadline);
            controller = null;
          }
          if (!listeners.size) return;
          if (!signal.aborted || timedOut) {
            completedAt = summaryOnly && !headerOnly() ? null : Date.now();
            if (timedOut) error = 'loadTimeout';
            if (!error) summaryData = summaryOnly;
            state = { key, data: error ? state.data : data, error, loading: false };
            for (const [publish, ms] of listeners) publish(snapshot(ms));
          }
          if (queued) {
            queued = false;
            return load(true);
          }
          schedule();
        }

        function onVisibility() {
          clearTimeout(timer);
          completedAt = null;
          if (!page.hidden) return load(false);
          if (!manual) {
            clearTimeout(deadline);
            controller?.abort();
          }
        }

        page.addEventListener('visibilitychange', onVisibility);
        return {
          refresh: () => load(true),
          subscribe(intervalMs, listener) {
            if (!isHeader(intervalMs) && headerOnly()) completedAt = null;
            listeners.set(listener, intervalMs);
            listener(snapshot(intervalMs));
            // Let a panel mounting in the same commit upgrade the first request.
            if (isHeader(intervalMs) && listeners.size === 1) Promise.resolve().then(schedule);
            else schedule();
            return () => {
              if (!listeners.delete(listener)) return;
              if (listeners.size) {
                schedule();
                return;
              }
              groups.delete(key);
              page.removeEventListener('visibilitychange', onVisibility);
              clearTimeout(timer);
              clearTimeout(deadline);
              controller?.abort();
            };
          },
        };
      }

      return {
        subscribe(key, intervalMs, listener) {
          if (!groups.has(key)) groups.set(key, createGroup(key));
          return groups.get(key).subscribe(intervalMs, listener);
        },
        refresh: (key) => groups.get(key)?.refresh(),
      };
    }

    const statusPoller = createStatusPoller(fetchStatus, document);

    function useMcpStatus(sessionId, intervalMs) {
      const key = sessionId || '';
      const [state, setState] = React.useState(null);
      React.useEffect(() => statusPoller.subscribe(key, intervalMs, setState), [key, intervalMs]);
      return {
        ...(state?.key === key ? state : { data: null, error: null, loading: true }),
        refresh: () => statusPoller.refresh(key),
      };
    }

    function Badge({ text, color, title }) {
      return h('span', {
        title,
        style: {
          display: 'inline-flex', alignItems: 'center', gap: 4,
          padding: '1px 7px', borderRadius: 999, fontSize: 11, lineHeight: '17px',
          color: color || C.muted,
          background: 'color-mix(in srgb, ' + (color || C.muted) + ' 11%, transparent)',
          border: '1px solid color-mix(in srgb, ' + (color || C.muted) + ' 24%, transparent)',
          whiteSpace: 'nowrap', flexShrink: 0,
        },
      }, text);
    }

    function StatusDot({ color, size = 8 }) {
      return h('span', {
        'aria-hidden': true,
        style: { width: size, height: size, borderRadius: '50%', background: color, display: 'inline-block', flexShrink: 0 },
      });
    }

    function ServerCard({ server, t, defaultOpen, compact }) {
      const [open, setOpen] = React.useState(!!defaultOpen);
      const [q, setQ] = React.useState('');
      const color = statusColor(server.status);

      const tools = React.useMemo(() => {
        const list = server.tools || [];
        const needle = q.trim().toLowerCase();
        if (!needle) return list;
        return list.filter((x) => (x.rawName || '').toLowerCase().includes(needle) || (x.description || '').toLowerCase().includes(needle));
      }, [server.tools, q]);

      return h('div', {
        style: {
          border: '1px solid ' + C.border, borderRadius: 8, background: C.bg1,
          marginBottom: 8, overflow: 'hidden',
        },
      },
        h('button', {
          type: 'button',
          onClick: () => setOpen((v) => !v),
          'aria-expanded': open,
          title: open ? t('collapse') : t('expand'),
          style: {
            width: '100%', textAlign: 'left', background: 'transparent', border: 'none', cursor: 'pointer',
            padding: compact ? '8px 10px 6px' : '10px 12px 8px', color: C.text, font: 'inherit', display: 'block',
          },
        },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
            h(StatusDot, { color }),
            h('span', { style: { fontWeight: 600, fontSize: compact ? 12.5 : 13.5, wordBreak: 'break-all' } }, server.rawKey || server.serverName),
            h(Badge, { text: t(statusKey(server.status)), color }),
            h(Badge, {
              text: t('loadingMode.' + (server.loadingMode || 'on-demand')),
              color: server.loadingMode === 'on-demand' ? C.muted : C.brand,
            }),
            h('span', { style: { marginLeft: 'auto', fontSize: 11.5, color: C.muted, whiteSpace: 'nowrap' } },
              server.loadedToolCount + '/' + server.toolCount + ' · ' + (open ? '▾' : '▸')),
          ),
          server.target
            ? h('div', {
                title: server.target,
                style: {
                  marginTop: 5, fontSize: 11, color: C.muted, fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace',
                  overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                },
              }, server.target)
            : null,
          !open && server.error
            ? h('div', {
                title: server.error,
                style: {
                  marginTop: 4, fontSize: 11, color: C.err,
                  overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                },
              }, server.error)
            : null,
          !open && server.status === 'sleeping'
            ? h('div', {
                style: { marginTop: 4, fontSize: 11, color: C.muted },
              }, t('hint.sleeping'))
            : null,
        ),
        open
          ? h('div', { style: { padding: '0 ' + (compact ? '10px' : '12px') + ' 10px', borderTop: '1px dashed ' + C.border } },
              h('div', { style: { marginTop: 8, display: 'grid', gap: 4, fontSize: 11.5 } },
                h('div', { style: { color: C.muted, display: 'flex', gap: 6, flexWrap: 'wrap' } },
                  h('span', null, t('label.target') + ': ' + (server.transport || 'stdio')),
                  server.nextRetryAtMs || (server.status === 'failed' && server.attempt > 0)
                    ? h('span', { style: { color: C.warn } },
                        server.nextRetryAtMs ? t('label.retryPending') : t('label.retryLater'))
                    : null,
                ),
                server.sourceFile
                  ? h('div', { title: server.sourceFile, style: { color: C.muted, wordBreak: 'break-all' } },
                      t('label.source') + ': ' + server.sourceFile)
                  : null,
              ),
              server.instructions
                ? h('div', {
                    style: {
                      marginTop: 8, padding: '6px 8px', borderRadius: 6, background: C.bg2,
                      fontSize: 11.5, lineHeight: 1.55, color: C.text, whiteSpace: 'pre-wrap', wordBreak: 'break-word',
                      maxHeight: 150, overflowY: 'auto',
                    },
                  },
                    h('div', { style: { fontSize: 10.5, fontWeight: 600, color: C.muted, marginBottom: 3 } }, t('label.instructions')),
                    server.instructions,
                  )
                : null,
              server.error
                ? h('div', {
                    style: {
                      marginTop: 8, padding: '6px 8px', borderRadius: 6,
                      background: 'color-mix(in srgb, ' + C.err + ' 10%, transparent)',
                      border: '1px solid color-mix(in srgb, ' + C.err + ' 28%, transparent)',
                      color: C.err, fontSize: 11.5, lineHeight: 1.5, whiteSpace: 'pre-wrap', wordBreak: 'break-word',
                    },
                  }, server.error)
                : null,
              (server.tools || []).length > 6 || q
                ? h('input', {
                    type: 'search',
                    value: q,
                    onChange: (e) => setQ(e.target.value),
                    placeholder: t('search.placeholder'),
                    style: {
                      marginTop: 8, width: '100%', boxSizing: 'border-box', padding: '5px 8px', fontSize: 11.5,
                      borderRadius: 6, border: '1px solid ' + C.border, background: C.bg1, color: C.text, outline: 'none',
                    },
                  })
                : null,
              h('div', { style: { marginTop: 8, maxHeight: compact ? 220 : 340, overflowY: 'auto', display: 'grid', gap: 6, paddingRight: 2 } },
                tools.length === 0
                  ? h('div', { style: { fontSize: 11.5, color: C.muted, padding: '4px 0' } }, server.toolCount === 0 ? t('empty.tools') : t('empty.filter'))
                  : tools.map((tool) => h('div', {
                      key: tool.fullName,
                      style: {
                        padding: '5px 7px', borderRadius: 6, background: C.bg2,
                        display: 'grid', gap: 3,
                      },
                    },
                      h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
                        h('code', { style: { fontSize: 11.5, fontWeight: 600, color: C.text, fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace', wordBreak: 'break-all' } }, tool.rawName),
                        h(Badge, {
                          text: tool.loaded ? t('tool.loaded') : t('tool.onDemand'),
                          color: tool.loaded ? C.ok : C.muted,
                        }),
                      ),
                      h('div', {
                        style: { fontSize: 11, color: C.muted, lineHeight: 1.5, whiteSpace: 'pre-wrap', wordBreak: 'break-word' },
                      }, tool.description || t('noDesc')),
                    )),
              ),
            )
          : null,
      );
    }

    function SummaryPills({ sessions, t }) {
      const agg = (sessions || []).reduce((acc, s) => ({
        servers: acc.servers + (s.summary?.totalServers || 0),
        connected: acc.connected + (s.summary?.connectedServers || 0),
        tools: acc.tools + (s.summary?.totalTools || 0),
        loaded: acc.loaded + (s.summary?.loadedTools || 0),
      }), { servers: 0, connected: 0, tools: 0, loaded: 0 });

      return h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
        h(Badge, { text: t('summary.servers') + ' ' + agg.servers, color: C.text }),
        h(Badge, { text: t('summary.connected') + ' ' + agg.connected, color: agg.connected > 0 ? C.ok : C.muted }),
        h(Badge, { text: t('summary.tools') + ' ' + agg.tools, color: C.muted }),
        h(Badge, { text: t('summary.loaded') + ' ' + agg.loaded, color: C.brand }),
      );
    }

    function StatusBody({ propsSessionId, t, compact, onRequestClose }) {
      const [scopeAll, setScopeAll] = React.useState(!propsSessionId);
      const [search, setSearch] = React.useState('');
      const [filter, setFilter] = React.useState('all');

      const effectiveId = !scopeAll && propsSessionId ? propsSessionId : undefined;
      const { data, error, loading, refresh } = useMcpStatus(effectiveId, 3000);

      const sessions = data?.sessions || [];
      const visibleSessions = sessions;
      const needle = search.trim().toLowerCase();

      const sessionBlocks = visibleSessions.map((sess, idx) => {
        const allServers = sess.servers || [];
        const servers = allServers.filter((s) => {
          if (filter === 'connected' && s.status !== 'connected') return false;
          if (filter === 'abnormal' && !(s.status === 'failed' || s.status === 'error' || s.status === 'reconnecting')) return false;
          if (!needle) return true;
          const hitServer = (s.rawKey || s.serverName).toLowerCase().includes(needle) || (s.instructions || '').toLowerCase().includes(needle) || (s.target || '').toLowerCase().includes(needle);
          const hitTool = (s.tools || []).some((x) => (x.rawName || '').toLowerCase().includes(needle) || (x.description || '').toLowerCase().includes(needle));
          return hitServer || hitTool;
        });

        return h('div', { key: sess.sessionId || String(idx), style: { marginBottom: 12 } },
          scopeAll
            ? h('div', {
                title: sess.cwd || '',
                style: {
                  fontSize: 11.5, fontWeight: 600, color: C.muted, margin: '4px 0 6px',
                  overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                },
              }, (sess.cwd || sess.sessionId || '') + ' · ' + (sess.summary?.connectedServers || 0) + '/' + (sess.summary?.totalServers || 0) + ' ' + t('status.connected'))
            : null,
          servers.length === 0
            ? h('div', {
                style: {
                  fontSize: 12, color: C.muted, padding: '10px 12px', border: '1px dashed ' + C.border, borderRadius: 8, lineHeight: 1.6,
                },
              }, allServers.length === 0 ? t('empty.session') : t('empty.filter'))
            : servers.map((s, i) => h(ServerCard, {
                key: s.serverName,
                server: s,
                t,
                compact,
                defaultOpen: compact ? false : (servers.length <= 2 && i < 2 && !search && filter !== 'all'),
              })),
        );
      });

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8, minHeight: 0, flex: 1 } },
        !compact
          ? h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' } },
              propsSessionId
                ? h('div', { style: { display: 'inline-flex', border: '1px solid ' + C.border, borderRadius: 7, overflow: 'hidden' } },
                    h('button', {
                      type: 'button', onClick: () => setScopeAll(false),
                      style: segBtnStyle(!scopeAll, C),
                    }, t('scope.current')),
                    h('button', {
                      type: 'button', onClick: () => setScopeAll(true),
                      style: segBtnStyle(scopeAll, C),
                    }, t('scope.all')),
                  )
                : null,
              h('div', { style: { display: 'inline-flex', border: '1px solid ' + C.border, borderRadius: 7, overflow: 'hidden' } },
                ['all', 'connected', 'abnormal'].map((f) => h('button', {
                  key: f, type: 'button', onClick: () => setFilter(f),
                  style: segBtnStyle(filter === f, C),
                }, t('filter.' + f))),
              ),
              h('button', {
                type: 'button', onClick: refresh,
                style: { ...btnStyle(C), marginLeft: 'auto' },
              }, t('refresh')),
            )
          : h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' } },
              h('span', { style: { fontSize: 11.5, color: C.muted } },
                sessions.length > 0
                  ? (sessions[0].summary?.connectedServers || 0) + '/' + (sessions[0].summary?.totalServers || 0) + ' ' + t('status.connected') + ' · ' + (sessions[0].summary?.loadedTools || 0) + ' ' + t('summary.loaded')
                  : null),
              h('button', { type: 'button', onClick: refresh, style: { ...btnStyle(C), padding: '2px 8px', fontSize: 11 } }, t('refresh')),
            ),
        !compact && sessions.length > 0
          ? h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
              h(SummaryPills, { sessions: visibleSessions, t }),
            )
          : null,
        !compact
          ? h('input', {
              type: 'search', value: search, onChange: (e) => setSearch(e.target.value),
              placeholder: t('search.placeholder'),
              style: {
                width: '100%', boxSizing: 'border-box', padding: '7px 10px', fontSize: 12.5,
                borderRadius: 7, border: '1px solid ' + C.border, background: C.bg2, color: C.text, outline: 'none',
              },
            })
          : null,
        error
          ? h('div', { role: 'status', style: { fontSize: 11.5, color: C.err } }, t(error), data ? ' ' + t('stale') : null)
          : null,
        loading || (!error && !sessions.length)
          ? h('div', { style: { fontSize: 12, color: C.muted, padding: 8 } }, t(loading ? 'loading' : scopeAll ? 'empty.all' : 'empty.session'))
          : h('div', { style: compact ? undefined : { overflowY: 'auto', minHeight: 0, paddingRight: 2, flex: 1 } }, sessionBlocks),
      );
    }

    function btnStyle(Cx) {
      return {
        fontFamily: 'inherit',
        padding: '4px 10px', borderRadius: 7, border: '1px solid ' + Cx.border,
        background: Cx.bg2, color: Cx.text, fontSize: 12, cursor: 'pointer',
      };
    }

    function segBtnStyle(active, Cx) {
      return {
        fontFamily: 'inherit',
        padding: '4px 9px', border: 'none', fontSize: 11.5, cursor: 'pointer',
        background: active ? Cx.bg2 : 'transparent',
        color: active ? Cx.text : Cx.muted,
        fontWeight: active ? 600 : 400,
      };
    }

    function McpModal({ onClose, sessionId, t }) {
      const closeRef = React.useRef(null);
      React.useEffect(() => {
        const prevOverflow = document.body.style.overflow;
        document.body.style.overflow = 'hidden';
        const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } };
        window.addEventListener('keydown', onKey, true);
        try { closeRef.current?.focus(); } catch {}
        return () => {
          document.body.style.overflow = prevOverflow;
          window.removeEventListener('keydown', onKey, true);
        };
      }, [onClose]);

      return createPortal(
        h('div', {
          onClick: (e) => { if (e.target === e.currentTarget) onClose(); },
          style: {
            position: 'fixed', inset: 0, zIndex: 2147483000,
            background: 'rgba(0,0,0,0.42)', display: 'flex', alignItems: 'center', justifyContent: 'center',
            padding: 20,
          },
        },
          h('div', {
            role: 'dialog', 'aria-modal': 'true', 'aria-label': t('modal.title'),
            style: {
              width: 'min(860px, 94vw)', height: 'min(82vh, 860px)',
              background: C.bg1, color: C.text, borderRadius: 12,
              border: '1px solid ' + C.border2, boxShadow: '0 20px 60px rgba(0,0,0,0.3)',
              display: 'flex', flexDirection: 'column', overflow: 'hidden',
            },
          },
            h('div', {
              style: {
                display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12,
                padding: '12px 16px', borderBottom: '1px solid ' + C.border,
              },
            },
              h('div', { style: { fontSize: 14, fontWeight: 700 } }, t('modal.title')),
              h('button', {
                ref: closeRef, type: 'button', onClick: onClose,
                'aria-label': t('close'), title: t('close'),
                style: { ...btnStyle(C), padding: '3px 10px' },
              }, '✕'),
            ),
            h('div', { style: { padding: 14, display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 } },
              h(StatusBody, { key: sessionId, propsSessionId: sessionId, t, compact: false }),
            ),
          ),
        ),
        document.body,
      );
    }

    function HeaderButton(props) {
      const t = props.t || fallbackT;
      const sessionId = props.sessionId;
      const { data, error } = useMcpStatus(sessionId, 5000);
      const [open, setOpen] = React.useState(false);
      const onClose = React.useCallback(() => setOpen(false), []);

      const sessions = data?.sessions || [];
      const sum = sessions.reduce((acc, s) => ({
        total: acc.total + (s.summary?.totalServers || 0),
        connected: acc.connected + (s.summary?.connectedServers || 0),
        abnormal: acc.abnormal + (s.summary?.failedServers || 0) + (s.summary?.reconnectingServers ?? (s.servers || []).filter((x) => x.status === 'reconnecting').length),
      }), { total: 0, connected: 0, abnormal: 0 });
      const dotColor = error || sum.abnormal > 0 ? C.warn : sum.connected > 0 ? C.ok : C.idle;

      return h(React.Fragment, null,
        h('button', {
          type: 'button',
          title: error ? t(error) : t('button.tooltip'),
          'aria-label': t('section.title'),
          onClick: () => setOpen(true),
          style: {
            display: 'inline-flex', alignItems: 'center', gap: 5, height: 26, padding: '0 9px',
            borderRadius: 999, border: '1px solid ' + C.border, background: C.bg2,
            color: C.text, fontSize: 11.5, fontWeight: 500, cursor: 'pointer', whiteSpace: 'nowrap',
          },
        },
          h(StatusDot, { color: dotColor, size: 7 }),
          h('span', null, 'MCP'),
          sum.total > 0 ? h('span', { style: { fontSize: 10.5, color: C.muted } }, String(sum.total)) : null,
        ),
        open ? h(McpModal, { onClose, sessionId, t }) : null,
      );
    }

    function PanelSection(props) {
      const t = props.t || fallbackT;
      const [modalOpen, setModalOpen] = React.useState(false);
      const onClose = React.useCallback(() => setModalOpen(false), []);
      return h('div', { style: { padding: '2px 0 4px' } },
        h(StatusBody, { key: props.sessionId, propsSessionId: props.sessionId, t, compact: true }),
        h('div', { style: { marginTop: 2, display: 'flex', justifyContent: 'flex-end' } },
          h('button', {
            type: 'button', onClick: () => setModalOpen(true),
            style: { ...btnStyle(C), fontSize: 11, padding: '3px 8px' },
          }, t('openFull')),
        ),
        modalOpen ? h(McpModal, { onClose, sessionId: props.sessionId, t }) : null,
      );
    }

    let fallbackT = (k) => zh[k] || k;

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => {
          return ctx.locale.register(NS, {
            zh,
            'zh-CN': zh,
            en,
            'en-US': en,
          });
        }, 'magpie-project-mcp-ui:dicts');

        fallbackT = ctx.locale.bind(NS);

        ctx.slots.inject('conversation.session.header.actions', () =>
          ctx.slots.register({
            name: 'conversation.session.header.actions',
            id: 'magpie-mcp-status',
            order: 20,
            locale: NS,
          }, HeaderButton),
        );

        ctx.slots.inject('conversation.session.panel.section', () =>
          ctx.slots.register({
            name: 'conversation.session.panel.section',
            id: 'magpie-mcp',
            order: 20,
            label: () => fallbackT('section.title'),
            locale: NS,
          }, PanelSection),
        );
      },
    };
  },
});
