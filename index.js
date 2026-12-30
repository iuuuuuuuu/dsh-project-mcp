import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import * as mcpClient from '@deepseek-ai/dsh-mcp-client';
import { defineTool } from '@deepseek-ai/dsh-tools';
import {
  resolveOptions,
  stableStringify,
  normalizeServerName,
  findConfigFiles,
  parseConfigText,
  buildServerInput,
  redactSecretText,
  summarizeTarget,
} from './core.js';

export const name = 'magpie-project-mcp';

const STATUS_API_PATH = '/magpie-project-mcp/api/status';
const MAX_PUBLIC_NAME_LENGTH = 64;
const INVALID_NAME_CHARS = /[^A-Za-z0-9_-]/g;
const HASH_LENGTH = 12;
const DEFAULT_TOOL_CALL_TIMEOUT_MS = 60000;
const STARTUP_TIMEOUT_MS = 45000;
const CLOSE_TIMEOUT_MS = 12000;

function errText(err) {
  if (!err) return 'unknown error';
  return err instanceof Error ? err.message : String(err);
}

function withTimeout(promise, ms, fallback) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((resolve) => { timer = setTimeout(() => resolve(fallback), ms); }),
  ]);
}

function withTimeoutReject(promise, ms, label) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(label || `timed out after ${ms}ms`)), ms); }),
  ]);
}

/** Public tool name using the exact same naming contract as official dsh-mcp-client. */
function publicToolName(serverName, rawName) {
  const joined = `mcp__${serverName}__${rawName}`;
  const normalized = joined.replace(INVALID_NAME_CHARS, '_');
  if (normalized === joined && normalized.length <= MAX_PUBLIC_NAME_LENGTH) return normalized;
  const hash = createHash('sha256').update(`${serverName}\0${rawName}`).digest('hex').slice(0, HASH_LENGTH);
  return `${normalized.slice(0, MAX_PUBLIC_NAME_LENGTH - HASH_LENGTH - 1)}_${hash}`;
}

/** Match official scrubbedParentEnv: keep PATH/locale/proxy vars, drop credentials & DSH_*; explicit config env merges last. */
function buildChildEnv(extra) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (/KEY|PASSWORD|SECRET|TOKEN/i.test(key)) continue;
    if (key.toUpperCase().startsWith('DSH_')) continue;
    if (key.toUpperCase() === 'ELECTRON_RUN_AS_NODE') continue;
    env[key] = value;
  }
  return { ...env, ...(extra || {}) };
}

/** Load the MCP SDK from the exact same physical node_modules package used by official dsh-mcp-client. */
let sdkPromise = null;
function getSdk() {
  if (sdkPromise) return sdkPromise;
  sdkPromise = (async () => {
    let mod = null;
    let stdioMod = null;
    let urlErr = null;
    try {
      const mcpClientUrl = import.meta.resolve('@deepseek-ai/dsh-mcp-client');
      const pkgRootUrl = new URL('../', mcpClientUrl);
      const hubUrl = new URL('../../', pkgRootUrl);
      [mod, stdioMod] = await Promise.all([
        import(new URL('@modelcontextprotocol/client/dist/index.mjs', hubUrl).href),
        import(new URL('@modelcontextprotocol/client/dist/stdio.mjs', hubUrl).href),
      ]);
    } catch (err) {
      urlErr = err;
    }
    if (!mod?.Client) {
      try {
        [mod, stdioMod] = await Promise.all([
          import('@modelcontextprotocol/client'),
          import('@modelcontextprotocol/client/stdio'),
        ]);
      } catch (bareErr) {
        throw new Error(`failed to load @modelcontextprotocol/client: ${errText(urlErr || bareErr)}`);
      }
    }
    if (!mod.Client || !mod.StreamableHTTPClientTransport || !stdioMod?.StdioClientTransport) {
      throw new Error('MCP SDK exports missing Client / StreamableHTTPClientTransport / StdioClientTransport');
    }
    return {
      Client: mod.Client,
      StreamableHTTPClientTransport: mod.StreamableHTTPClientTransport,
      StdioClientTransport: stdioMod.StdioClientTransport,
    };
  })();
  return sdkPromise;
}

export function apply(ctx, rawConfig = {}) {
  const options = resolveOptions(rawConfig);
  const states = new Map();
  /** Shared connection pools keyed by config file path + serverName + config signature. */
  const pools = new Map();
  let disposed = false;

  const safeWarn = (msg) => { try { ctx.logger.warn(msg); } catch {} };
  const safeInfo = (msg) => { try { ctx.logger.info(msg); } catch {} };

  function getToolsSvc(state) {
    return state?.agent?.ctx?.get('tools') || ctx.get('tools') || null;
  }

  function describeMaxLen() {
    return options.catalogDescriptionMaxLength > 0 ? options.catalogDescriptionMaxLength : 160;
  }

  function summarizeTool(description) {
    const [first = ''] = String(description || '').trim().split('\n', 1);
    const line = first.replaceAll(/\s+/g, ' ').trim();
    const max = describeMaxLen();
    if (line.length <= max) return line;
    return line.slice(0, Math.max(1, max - 3)) + '...';
  }

  function buildCatalogPrompt(pool, serverName, loaderPublicName) {
    const parts = [];
    if (pool.instructionsText) parts.push(pool.instructionsText);
    if (pool.tools.size > 0) {
      const lines = [...pool.tools.keys()]
        .sort()
        .map((rawName) => {
          const summary = summarizeTool(pool.tools.get(rawName).raw.description);
          return summary === '' ? `- ${rawName}` : `- ${rawName}: ${summary}`;
        });
      parts.push([
        `### On-demand tools from MCP server ${serverName}`,
        `These tools are not in your tool list. Before calling one, load it with ${loaderPublicName}.`,
        lines.join('\n'),
      ].join('\n\n'));
    } else if (pool.status !== 'connected' && pool.status !== 'sleeping') {
      parts.push(`### On-demand tools from MCP server ${serverName}\n\nTool list is not available yet (status: ${pool.status}). Call ${loaderPublicName} once to connect and load tools.`);
    }
    return parts.join('\n\n');
  }

  // ---------------------------------------------------------------------------
  // Pool connection lifecycle
  // ---------------------------------------------------------------------------

  function makePoolKey(sourceFile, serverName, signature) {
    return `${path.resolve(sourceFile || '')}::${serverName}::${signature}`;
  }

  function createPool(key, serverName, resolved, signature, meta) {
    return {
      key,
      serverName,
      resolved,
      signature,
      meta: { ...meta, transport: resolved.transport, toolLoading: resolved.toolLoading },
      client: null,
      transport: null,
      generationAbort: null,
      status: 'connecting', // connecting | connected | reconnecting | failed | sleeping
      error: null,
      attempt: 0,
      maxAttempts: 0,
      connectedAt: 0,
      sleepingAt: 0,
      tools: new Map(), // rawName -> { raw, definition }
      instructionsRaw: '',
      instructionsText: '',
      lastUsedAt: Date.now(),
      inFlight: 0,
      waking: null,
      refreshing: null,
      retryTimer: null,
      lastAutoRetryAt: 0,
      closeChain: Promise.resolve(),
      closing: false,
      retired: false,
      everConnected: false,
      subscribers: new Set(),
    };
  }

  async function closeSpecificClient(client, transport, genAbort) {
    try { genAbort?.abort(); } catch {}
    try { if (client) client.onclose = undefined; } catch {}
    try { if (client) client.onerror = undefined; } catch {}
    try {
      if (client) await withTimeout(client.close(), CLOSE_TIMEOUT_MS, null);
      else if (transport) await withTimeout(transport.close(), CLOSE_TIMEOUT_MS, null);
    } catch (err) {
      safeWarn(`magpie-project-mcp: close warning: ${errText(err)}`);
    }
  }

  /** Serialize closes per pool so a concurrent wake never overlaps a half-closed generation. */
  function closePoolConnection(pool, detachOnlyIfCurrent = null) {
    const task = (pool.closeChain || Promise.resolve()).then(async () => {
      const client = pool.client;
      const transport = pool.transport;
      const genAbort = pool.generationAbort;
      if (detachOnlyIfCurrent !== null && client !== detachOnlyIfCurrent) return;
      pool.client = null;
      pool.transport = null;
      pool.generationAbort = null;
      pool.closing = true;
      try {
        await closeSpecificClient(client, transport, genAbort);
      } finally {
        pool.closing = false;
      }
    });
    pool.closeChain = task.catch(() => {});
    return task;
  }

  async function fetchAllTools(client) {
    const all = [];
    let cursor;
    do {
      const page = await withTimeoutReject(
        cursor === undefined ? client.listTools() : client.listTools({ cursor }),
        30000,
        'tools/list timed out',
      );
      if (Array.isArray(page?.tools)) all.push(...page.tools);
      cursor = page?.nextCursor;
    } while (cursor);
    return all;
  }

  function buildToolMap(pool, rawTools) {
    const map = new Map();
    for (const tool of rawTools || []) {
      if (!tool || typeof tool.name !== 'string' || !tool.name) continue;
      // Avoid colliding with the on-demand loader tool name (official mcp-client does the same).
      if (tool.name === 'load_tools') continue;
      const publicName = publicToolName(pool.serverName, tool.name);
      try {
        const definition = mcpClient.createMcpToolDefinition(ctx, {
          name: publicName,
          rawName: tool.name,
          description: tool.description ?? '',
          inputSchema: tool.inputSchema,
          outputSchema: tool.outputSchema,
          taskRequired: tool.execution?.taskSupport === 'required',
          call: (args, execution) => poolCall(pool, tool.name, args, execution),
        });
        map.set(tool.name, { raw: tool, definition });
      } catch (err) {
        safeWarn(`magpie-project-mcp: skip tool ${pool.serverName}/${tool.name}: ${errText(err)}`);
      }
    }
    return map;
  }

  function syncAllSubscribers(pool) {
    for (const state of [...pool.subscribers]) {
      if (state.disposed) continue;
      for (const [name, entry] of state.servers) {
        if (entry.pool === pool) {
          try { syncSessionEntry(state, name, entry); } catch (err) {
            safeWarn(`magpie-project-mcp: sync session ${state.id} tools for ${name} failed: ${errText(err)}`);
          }
        }
      }
    }
  }

  function clearPoolRetryTimer(pool) {
    if (pool.retryTimer) { clearTimeout(pool.retryTimer); pool.retryTimer = null; }
  }

  function schedulePoolRetry(pool, delayMs) {
    if (pool.retired || pool.closing || disposed || pool.subscribers.size === 0) return;
    if (pool.retryTimer || pool.waking) return;
    clearPoolRetryTimer(pool);
    pool.retryTimer = setTimeout(() => {
      pool.retryTimer = null;
      if (pool.retired || pool.subscribers.size === 0 || pool.status === 'connected' || pool.status === 'sleeping') return;
      ensurePoolLive(pool).catch(() => {});
    }, Math.max(500, delayMs));
    pool.retryTimer.unref?.();
  }

  async function doOpenPool(pool) {
    if (pool.retired || pool.closing || disposed) throw new Error(`MCP pool ${pool.serverName} is closed`);
    if (pool.subscribers.size === 0) throw new Error(`MCP server ${pool.serverName} has no active session subscribers`);

    const sdk = await getSdk();
    if (pool.closeChain) await pool.closeChain.catch(() => {});
    if (pool.client || pool.transport) await closePoolConnection(pool);

    const generationAbort = new AbortController();
    pool.generationAbort = generationAbort;
    const config = pool.resolved;
    const client = new sdk.Client({ name: 'dsh-mcp-client', version: '0.0.1' }, {
      capabilities: {},
      versionNegotiation: { mode: 'auto' },
      listChanged: {
        tools: {
          autoRefresh: false,
          debounceMs: 0,
          onChanged: () => { schedulePoolToolsRefresh(pool, client); },
        },
      },
    });
    const current = client;
    client.onclose = () => {
      if (pool.closing || pool.retired || pool.client !== current || generationAbort.signal.aborted) return;
      handlePoolLost(pool, 'connection closed', current);
    };
    client.onerror = () => { /* non-fatal transport notifications are handled via reconnect/call retry */ };

    let transport;
    if (config.transport === 'streamable-http') {
      transport = new sdk.StreamableHTTPClientTransport(new URL(config.url), {
        requestInit: { headers: config.headers || {} },
      });
    } else {
      transport = new sdk.StdioClientTransport({
        command: config.command,
        args: Array.isArray(config.args) ? config.args : [],
        env: buildChildEnv(config.env),
        cwd: config.cwd || undefined,
      });
    }
    pool.client = client;
    pool.transport = transport;
    pool.status = pool.everConnected ? 'reconnecting' : 'connecting';
    pool.error = null;

    try {
      await withTimeoutReject(
        client.connect(transport, { signal: generationAbort.signal, timeout: STARTUP_TIMEOUT_MS }),
        STARTUP_TIMEOUT_MS + 5000,
        `${config.transport === 'stdio' ? 'process startup' : 'HTTP connect'} timed out`,
      );
      if (generationAbort.signal.aborted || pool.client !== client || pool.retired) {
        throw new Error('connection superseded during startup');
      }
      const rawTools = await withTimeoutReject(fetchAllTools(client), 35000, 'tools/list timed out');
      const nextMap = buildToolMap(pool, rawTools);
      const rawInstr = (client.getInstructions?.() || '').trimEnd();

      pool.tools = nextMap;
      pool.instructionsRaw = rawInstr;
      pool.instructionsText = rawInstr ? `### MCP server: ${pool.serverName}\n\n${rawInstr}` : '';
      pool.status = 'connected';
      pool.error = null;
      pool.connectedAt = Date.now();
      pool.lastUsedAt = Date.now();
      pool.everConnected = true;
      pool.sleepingAt = 0;
      pool.attempt = 0;
      clearPoolRetryTimer(pool);

      syncAllSubscribers(pool);
      safeInfo(`magpie-project-mcp: shared pool ${pool.serverName} connected (${config.transport}, ${pool.tools.size} tools, ${pool.subscribers.size} session subscriber(s))`);
      return client;
    } catch (err) {
      const cleanError = redactSecretText(errText(err));
      if (pool.client === client) {
        pool.status = 'failed';
        pool.error = cleanError;
        pool.attempt = (pool.attempt || 0) + 1;
      }
      if (pool.client === client) {
        pool.client = null;
        pool.transport = null;
        pool.generationAbort = null;
      }
      await closeSpecificClient(client, transport, generationAbort).catch(() => {});
      if (!pool.retired && pool.subscribers.size > 0 && pool.status !== 'sleeping') {
        // Backoff auto retry (max ~30s interval); on-demand calls still trigger immediate wake.
        const delay = Math.min(30000, 1000 * 2 ** Math.min(pool.attempt, 5));
        schedulePoolRetry(pool, delay);
      }
      throw new Error(cleanError);
    }
  }

  function ensurePoolLive(pool) {
    if (pool.retired || disposed) return Promise.reject(new Error(`MCP server ${pool.serverName} connection pool is closed`));
    if (pool.status === 'connected' && pool.client && !pool.client.transport?.closed) return Promise.resolve(pool.client);
    if (pool.waking) return pool.waking;
    pool.waking = doOpenPool(pool).finally(() => { pool.waking = null; });
    return pool.waking;
  }

  async function reconnectPool(pool) {
    clearPoolRetryTimer(pool);
    pool.status = 'reconnecting';
    await closePoolConnection(pool).catch(() => {});
    return ensurePoolLive(pool);
  }

  function handlePoolLost(pool, reason, clientRef) {
    if (pool.retired || pool.closing || disposed || pool.subscribers.size === 0) return;
    if (clientRef && pool.client !== clientRef) return;
    pool.status = 'reconnecting';
    pool.error = reason;
    pool.lastAutoRetryAt = Date.now();
    closePoolConnection(pool, clientRef || null)
      .catch(() => {})
      .finally(() => {
        syncAllSubscribers(pool);
        schedulePoolRetry(pool, 1000);
      });
  }

  function schedulePoolToolsRefresh(pool, client) {
    if (pool.refreshing || pool.retired || pool.closing || pool.client !== client) return;
    pool.refreshing = (async () => {
      try {
        const rawTools = await withTimeoutReject(fetchAllTools(client), 20000, 'tools/list refresh timed out');
        if (pool.client !== client || pool.retired) return;
        pool.tools = buildToolMap(pool, rawTools);
        syncAllSubscribers(pool);
        pool.lastUsedAt = Date.now();
        safeInfo(`magpie-project-mcp: refreshed shared pool ${pool.serverName} tool list (${pool.tools.size} tools)`);
      } catch (err) {
        safeWarn(`magpie-project-mcp: tool list refresh failed for ${pool.serverName}: ${errText(err)}`);
      } finally {
        pool.refreshing = null;
      }
    })();
  }

  // ---------------------------------------------------------------------------
  // Business tool invocation through the shared pool (dynamic client lookup)
  // ---------------------------------------------------------------------------

  async function rawCallOnce(pool, rawName, args, exec) {
    const client = pool.client;
    if (!client || pool.status !== 'connected') {
      throw new Error(`mcp-client(${pool.serverName}): server is disconnected (${pool.status})`);
    }
    const genSignal = pool.generationAbort?.signal;
    const signal = genSignal && exec?.signal
      ? AbortSignal.any([exec.signal, genSignal])
      : (exec?.signal || genSignal || undefined);
    return client.callTool({
      name: rawName,
      arguments: args && typeof args === 'object' ? args : {},
    }, {
      signal,
      timeout: pool.resolved.toolCallTimeoutMs || DEFAULT_TOOL_CALL_TIMEOUT_MS,
    });
  }

  async function poolCall(pool, rawName, args, exec) {
    pool.inFlight = (pool.inFlight || 0) + 1;
    pool.lastUsedAt = Date.now();
    try {
      await ensurePoolLive(pool);
      try {
        return await rawCallOnce(pool, rawName, args, exec);
      } catch (firstErr) {
        try { exec?.signal?.throwIfAborted?.(); } catch (abortErr) { throw abortErr; }
        const msg = errText(firstErr);
        // Retry once on a fresh connection when the transport/session was lost mid-flight.
        if (!/session|closed|disconnect|ECONNRESET|EPIPE|network|fetch failed|transport|socket/i.test(msg)) throw firstErr;
        safeInfo(`magpie-project-mcp: ${pool.serverName}/${rawName} hit connection/session error, reconnecting once: ${redactSecretText(msg)}`);
        await reconnectPool(pool);
        return await rawCallOnce(pool, rawName, args, exec);
      }
    } finally {
      pool.inFlight = Math.max(0, (pool.inFlight || 1) - 1);
      pool.lastUsedAt = Date.now();
    }
  }

  // ---------------------------------------------------------------------------
  // Per-session tool registration (each session owns its loader & loaded names)
  // ---------------------------------------------------------------------------

  function makeLoaderTool(state, name, pool) {
    const loaderPublicName = publicToolName(name, 'load_tools');
    return defineTool({
      name: loaderPublicName,
      description: `Add tools from MCP server ${name} to your tool list. The system prompt lists them under "On-demand tools from MCP server ${name}".`,
      guidance: {
        section: `mcp:${name}:tools`,
        order: 'MCP_SERVERS',
        text: () => buildCatalogPrompt(pool, name, loaderPublicName),
      },
      parameters: { tools: {
        type: 'array',
        required: true,
        items: { type: 'string' },
        description: 'Tool names exactly as that list shows them.',
      } },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: String(value) }],
      },
      execute: (args, exec) => handleLoadTools(state, name, pool, args, exec),
    });
  }

  /** Synchronous per-session sync of loader + registered business tools from the pool's current catalog. */
  function syncSessionEntry(state, name, entry) {
    if (state.disposed || entry.disposed) return;
    const pool = entry.pool;
    const toolsSvc = getToolsSvc(state);
    if (!toolsSvc) return;
    const isOnDemand = pool.meta.toolLoading !== 'eager';

    if (isOnDemand) {
      if (!entry.loaderDispose) {
        entry.loaderDispose = toolsSvc.register(makeLoaderTool(state, name, pool));
      }
    } else if (entry.loaderDispose) {
      try { entry.loaderDispose(); } catch {}
      entry.loaderDispose = null;
    }

    const want = new Set();
    if (isOnDemand) {
      for (const rn of entry.loadedToolNames) if (pool.tools.has(rn)) want.add(rn);
    } else {
      for (const rn of pool.tools.keys()) want.add(rn);
    }

    for (const [rn, dispose] of [...entry.toolDisposers]) {
      if (!want.has(rn)) {
        try { dispose(); } catch {}
        entry.toolDisposers.delete(rn);
      }
    }
    for (const rn of want) {
      if (entry.toolDisposers.has(rn)) continue;
      const item = pool.tools.get(rn);
      if (!item) continue;
      try {
        entry.toolDisposers.set(rn, toolsSvc.register(item.definition));
      } catch (err) {
        safeWarn(`magpie-project-mcp: could not register ${name}/${rn} in session ${state.id}: ${errText(err)}`);
      }
    }
  }

  async function handleLoadTools(state, name, pool, args, exec) {
    const requested = Array.isArray(args?.tools) ? args.tools.map((t) => String(t)) : [];
    if (requested.length === 0) throw new Error(`${pool.meta.toolLoading === 'eager' ? 'load_tools' : `mcp__${name}__load_tools`} requires at least one tool name`);

    const entry = state.servers.get(name);
    if (!entry || entry.pool !== pool || entry.disposed || state.disposed) {
      throw new Error(`MCP server ${name} is no longer configured for this session`);
    }

    pool.lastUsedAt = Date.now();
    try {
      await ensurePoolLive(pool);
    } catch (err) {
      const cleanError = redactSecretText(errText(err));
      throw new Error(`MCP server ${name} is currently unreachable (auto-reconnect failed): ${cleanError}`);
    }

    const unknown = requested.filter((n) => !pool.tools.has(n));
    if (unknown.length > 0) {
      throw new Error(`MCP server ${name} does not offer ${unknown.map((n) => `"${n}"`).join(', ')}; use names from its on-demand tool list`);
    }

    const toolsSvc = getToolsSvc(state);
    if (!toolsSvc) throw new Error('Tool registry service is unavailable in this session');

    const loaded = [];
    const present = [];
    for (const rawName of new Set(requested)) {
      const item = pool.tools.get(rawName);
      if (entry.toolDisposers.has(rawName)) {
        present.push(item.definition.name);
        continue;
      }
      try {
        entry.toolDisposers.set(rawName, toolsSvc.register(item.definition));
        entry.loadedToolNames.add(rawName);
        loaded.push(item.definition.name);
      } catch (err) {
        throw new Error(`Could not load tool ${item.definition.name}: ${errText(err)}`);
      }
    }
    pool.lastUsedAt = Date.now();
    return [
      ...(loaded.length > 0 ? [`Loaded: ${loaded.join(', ')}.`] : []),
      ...(present.length > 0 ? [`Already loaded: ${present.join(', ')}.`] : []),
    ].join('\n');
  }

  // ---------------------------------------------------------------------------
  // Session config discovery, reconciliation & pool attach/detach
  // ---------------------------------------------------------------------------

  function detachSessionEntry(state, name, entry) {
    entry.disposed = true;
    if (entry.loaderDispose) { try { entry.loaderDispose(); } catch {} entry.loaderDispose = null; }
    for (const [, dispose] of entry.toolDisposers) { try { dispose(); } catch {} }
    entry.toolDisposers.clear();
    entry.loadedToolNames.clear();

    const pool = entry.pool;
    if (pool) {
      pool.subscribers.delete(state);
      if (pool.subscribers.size === 0) retirePool(pool);
    }
    state.servers.delete(name);
  }

  function retirePool(pool) {
    pool.retired = true;
    clearPoolRetryTimer(pool);
    if (pools.get(pool.key) === pool) pools.delete(pool.key);
    pool.subscribers.clear();
    closePoolConnection(pool)
      .then(() => safeInfo(`magpie-project-mcp: released unused shared pool ${pool.serverName} (0 subscribers)`))
      .catch((err) => safeWarn(`magpie-project-mcp: retire pool error: ${errText(err)}`));
  }

  function scheduleReconcile(state, reason) {
    if (state.disposed || disposed) return;
    clearTimeout(state.debounceTimer);
    state.debounceTimer = setTimeout(() => {
      state.debounceTimer = null;
      runReconcile(state, reason);
    }, reason === 'init' ? 0 : options.watchDebounceMs);
    state.debounceTimer.unref?.();
  }

  function runReconcile(state, reason) {
    if (state.disposed || disposed) return Promise.resolve();
    state.queue = state.queue.then(
      () => reconcileOnce(state, reason),
      () => reconcileOnce(state, reason),
    ).catch((err) => {
      safeWarn(`magpie-project-mcp: reconcile error: ${errText(err)}`);
    });
    return state.queue;
  }

  function syncWatchers(state, found) {
    const wanted = new Set();
    if (state.startDir && fs.existsSync(state.startDir)) wanted.add(path.resolve(state.startDir));
    for (const f of found) wanted.add(path.resolve(f.dir));

    const baseNames = new Set(options.files.map((f) => path.basename(f).toLowerCase()));

    for (const [dir, watcher] of state.watchers) {
      if (!wanted.has(dir)) {
        try { watcher.close(); } catch {}
        state.watchers.delete(dir);
      }
    }
    for (const dir of wanted) {
      if (state.watchers.has(dir)) continue;
      try {
        const watcher = fs.watch(dir, { persistent: false }, (_event, filename) => {
          if (state.disposed || disposed) return;
          if (!filename || baseNames.has(String(filename).toLowerCase())) scheduleReconcile(state, 'watch');
        });
        watcher.on('error', (err) => {
          safeWarn(`magpie-project-mcp: watch error on ${dir}: ${errText(err)}`);
          try { watcher.close(); } catch {}
          state.watchers.delete(dir);
        });
        state.watchers.set(dir, watcher);
      } catch (err) {
        safeWarn(`magpie-project-mcp: cannot watch ${dir}: ${errText(err)}`);
      }
    }
  }

  /** Pure config read shared by live reconciliation and read-only session previews. Returns null on unreadable JSON. */
  function readDesiredServers(startDir) {
    const found = findConfigFiles(startDir, options.files, options.searchParents);
    const rawDesired = new Map();
    const takenRawByName = new Map();
    for (const item of found) {
      let entries;
      try {
        entries = parseConfigText(fs.readFileSync(item.path, 'utf8'));
      } catch (err) {
        safeWarn(`magpie-project-mcp: skip this pass, cannot parse ${item.path}: ${errText(err)}`);
        return null;
      }
      for (const { rawKey, entry } of entries) {
        if (entry?.disabled === true || entry?.enabled === false) continue;
        const serverName = normalizeServerName(rawKey, takenRawByName);
        if (rawDesired.has(serverName)) continue;
        const candidate = buildServerInput(rawKey, entry, item.dir, options, serverName);
        if (!candidate) continue;
        rawDesired.set(serverName, {
          candidate,
          meta: { rawKey, sourceFile: item.path, target: summarizeTarget(entry) },
        });
      }
    }
    const desired = new Map();
    const invalid = new Map();
    for (const [name, { candidate, meta }] of rawDesired) {
      try {
        if (candidate.transport === 'streamable-http') new URL(candidate.url);
        desired.set(name, { resolved: candidate, signature: stableStringify(candidate), meta });
      } catch (err) {
        invalid.set(name, {
          signature: stableStringify(candidate),
          lastAttemptAt: Date.now(),
          error: redactSecretText(errText(err)),
          meta,
        });
      }
    }
    return { found, desired, invalid };
  }

  async function reconcileOnce(state, reason) {
    if (state.disposed || disposed) return;

    let parsed;
    try {
      parsed = readDesiredServers(state.startDir);
    } catch (err) {
      safeWarn(`magpie-project-mcp: config discovery failed: ${errText(err)}`);
      return;
    }
    if (!parsed) return;
    const { found, desired, invalid } = parsed;
    syncWatchers(state, found);

    state.invalid.clear();
    for (const [name, v] of invalid) state.invalid.set(name, v);

    // Detach removed or changed servers from their (possibly shared) pools.
    for (const [name, entry] of [...state.servers]) {
      const d = desired.get(name);
      if (!d || d.signature !== entry.signature) {
        detachSessionEntry(state, name, entry);
        if (d) state.invalid.delete(name);
      }
    }

    // Attach new servers to the project's shared pool (creating the pool if needed).
    for (const [name, d] of desired) {
      let entry = state.servers.get(name);
      const isNew = !entry;
      if (isNew) {
        const poolKey = makePoolKey(d.meta.sourceFile, name, d.signature);
        let pool = pools.get(poolKey);
        if (!pool || pool.retired) {
          pool = createPool(poolKey, name, d.resolved, d.signature, d.meta);
          pools.set(poolKey, pool);
        }
        pool.subscribers.add(state);
        entry = {
          serverName: name,
          pool,
          signature: d.signature,
          meta: { ...d.meta, transport: d.resolved.transport, toolLoading: d.resolved.toolLoading },
          loadedToolNames: new Set(),
          loaderDispose: null,
          toolDisposers: new Map(),
          disposed: false,
        };
        state.servers.set(name, entry);
        // Register loader immediately so the entry point is present even before first connect finishes.
        try { syncSessionEntry(state, name, entry); } catch (err) {
          safeWarn(`magpie-project-mcp: initial tool registration failed for ${name}: ${errText(err)}`);
        }
        ensurePoolLive(pool).catch(() => { /* pool status & retry handle failure */ });
        safeInfo(`magpie-project-mcp: session ${state.id} subscribed to shared pool ${name} (now ${pool.subscribers.size} subscriber(s))`);
      } else {
        // Idempotent re-sync in case previous register failed or tools refreshed.
        try { syncSessionEntry(state, name, entry); } catch {}
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Pool-level idle release and failed recovery (scoped to whole shared pool)
  // ---------------------------------------------------------------------------

  async function sweepIdlePools() {
    if (options.idleReleaseMs <= 0 || disposed) return;
    for (const pool of [...pools.values()]) {
      if (pool.retired || pool.closing || pool.meta.toolLoading === 'eager') continue;
      if (pool.status !== 'connected' || pool.waking) continue;
      if ((pool.inFlight || 0) > 0) continue;
      if (Date.now() - (pool.lastUsedAt || Date.now()) < options.idleReleaseMs) continue;
      // Claim sleeping transition synchronously; closePoolConnection serializes on closeChain.
      pool.status = 'sleeping';
      pool.sleepingAt = Date.now();
      pool.error = null;
      await closePoolConnection(pool);
      if (!pool.retired && pool.client === null && pool.status === 'sleeping') {
        safeInfo(`magpie-project-mcp: idle-slept shared pool ${pool.serverName} (${pool.subscribers.size} subscriber(s)) after ${Math.round(options.idleReleaseMs / 60000)}m idle`);
      }
    }
  }

  /** Probe an HTTP MCP endpoint without credentials: any HTTP response means the port is alive. */
  async function probeHttpReachable(target) {
    if (typeof target !== 'string' || !/^https?:\/\//i.test(target)) return false;
    try {
      const res = await fetch(target, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(2500) });
      try { await res.body?.cancel(); } catch {}
      return true;
    } catch {
      return false;
    }
  }

  async function recoverFailedPools(immediate = false) {
    if (disposed) return;
    for (const pool of [...pools.values()]) {
      if (pool.retired || pool.subscribers.size === 0 || pool.waking) continue;
      if (pool.status !== 'failed' && pool.status !== 'reconnecting') continue;
      const now = Date.now();
      const minGap = immediate ? 2000 : Math.max(30000, options.failedRetryMs);
      if (now - (pool.lastAutoRetryAt || 0) < minGap) continue;
      const isHttp = pool.meta.transport === 'streamable-http' || /^https?:\/\//i.test(pool.meta.target || '');
      if (isHttp && !(await probeHttpReachable(pool.meta.target))) continue;
      pool.lastAutoRetryAt = now;
      ensurePoolLive(pool).catch(() => {});
    }
  }

  // ---------------------------------------------------------------------------
  // Visual status panel snapshot & HTTP API
  // ---------------------------------------------------------------------------

  async function buildSnapshot(state, isPreview = false) {
    let allToolDefs = [];
    if (!isPreview) {
      try {
        const toolsSvc = getToolsSvc(state);
        if (toolsSvc) {
          try { allToolDefs = [...toolsSvc.getAll(state.agent)]; }
          catch { allToolDefs = [...toolsSvc.getAll()]; }
        }
      } catch {}
    }

    const visibleNames = new Set(allToolDefs.map((t) => t?.name).filter(Boolean));
    const descByFullName = new Map(allToolDefs.map((t) => [t?.name, t?.description || '']));

    const servers = [];
    const names = new Set([...state.servers.keys(), ...state.invalid.keys()]);
    for (const name of names) {
      const entry = state.servers.get(name) || null;
      const invalid = entry ? null : state.invalid.get(name);
      const pool = entry?.pool || null;
      const meta = entry?.meta || invalid?.meta || { rawKey: name, sourceFile: '', target: '' };

      const status = invalid ? 'failed' : (pool?.status || (isPreview ? 'sleeping' : 'connecting'));
      const serverError = invalid ? invalid.error : (pool && pool.status === 'failed' ? (pool.error || null) : null);
      const prefix = `mcp__${name}__`;
      const byRaw = new Map();

      if (pool) {
        for (const [rawName, item] of pool.tools) {
          const fullName = item.definition.name;
          byRaw.set(rawName, {
            rawName,
            fullName,
            description: (descByFullName.get(fullName) || item.raw.description || '').trim(),
            loaded: visibleNames.has(fullName) || Boolean(entry.toolDisposers?.has(rawName)),
          });
        }
      }
      // Also include any loaded names not in pool.tools (e.g. while pool is sleeping with a stale catalog).
      if (entry) {
        for (const rawName of (entry.loadedToolNames || [])) {
          const fullName = publicToolName(name, rawName);
          if (byRaw.has(rawName)) continue;
          byRaw.set(rawName, {
            rawName,
            fullName,
            description: (descByFullName.get(fullName) || '').trim(),
            loaded: visibleNames.has(fullName) || Boolean(entry.toolDisposers?.has(rawName)),
          });
        }
      }

      const tools = [...byRaw.values()];
      tools.sort((a, b) => (a.loaded === b.loaded ? a.rawName.localeCompare(b.rawName) : a.loaded ? -1 : 1));
      const loadedCount = tools.filter((t) => t.loaded).length;

      servers.push({
        serverName: name,
        rawKey: meta.rawKey || name,
        target: meta.target || '',
        sourceFile: meta.sourceFile || '',
        transport: meta.transport || (String(meta.target || '').startsWith('http') ? 'streamable-http' : 'stdio'),
        status: status || 'connecting',
        error: serverError,
        attempt: pool?.attempt || 0,
        maxAttempts: pool?.maxAttempts || 0,
        nextRetryAtMs: 0,
        connectedAt: pool?.connectedAt || 0,
        sleepingSince: status === 'sleeping' ? (pool?.sleepingAt || 0) : 0,
        lastUsedAt: pool?.lastUsedAt || 0,
        idleReleaseMs: options.idleReleaseMs,
        sharedSubscribers: pool ? pool.subscribers.size : 0,
        inFlight: pool?.inFlight || 0,
        instructions: (pool?.instructionsRaw || '').trim().slice(0, 4000),
        loadingMode: meta.toolLoading || 'on-demand',
        toolCount: tools.length,
        loadedToolCount: loadedCount,
        tools,
      });
    }

    servers.sort((a, b) => a.serverName.localeCompare(b.serverName));
    const summary = {
      totalServers: servers.length,
      connectedServers: servers.filter((s) => s.status === 'connected').length,
      failedServers: servers.filter((s) => s.status === 'failed' || s.status === 'error').length,
      totalTools: servers.reduce((n, s) => n + s.toolCount, 0),
      loadedTools: servers.reduce((n, s) => n + s.loadedToolCount, 0),
    };
    return {
      sessionId: state.id,
      cwd: state.startDir,
      preview: isPreview || undefined,
      sourceFiles: [...new Set(servers.map((s) => s.sourceFile).filter(Boolean))],
      summary,
      servers,
    };
  }

  // ---------------------------------------------------------------------------
  // Read-only preview for sessions whose host Agent has not resumed yet
  // ---------------------------------------------------------------------------

  const sessionCwdCache = new Map();

  async function resolveCwdForSession(sid) {
    const liveState = states.get(sid);
    if (liveState?.startDir) return liveState.startDir;
    try {
      const ag = ctx.get('agents')?.get?.(sid);
      if (ag?.session?.header?.cwd) return ag.session.header.cwd;
    } catch {}
    try {
      const ss = ctx.get('sessions')?.get?.(sid);
      if (ss?.header?.cwd) return ss.header.cwd;
    } catch {}
    const cached = sessionCwdCache.get(sid);
    if (cached && Date.now() - cached.at < 60000) return cached.cwd;
    let cwd = '';
    try {
      const persistence = ctx.get('sessionPersistence');
      if (persistence && typeof persistence.stat === 'function') {
        const snap = await withTimeout(persistence.stat(sid), 4000, null);
        cwd = snap?.header?.cwd || '';
      }
    } catch {}
    if (cwd) sessionCwdCache.set(sid, { cwd, at: Date.now() });
    return cwd;
  }

  /** Build a snapshot for a session not yet attached, reusing existing project pools without subscribing. */
  function buildPreviewState(sid, cwd) {
    let parsed = null;
    try { parsed = readDesiredServers(cwd); } catch {}
    const serversMap = new Map();
    const invalid = parsed ? parsed.invalid : new Map();
    for (const [name, d] of (parsed ? parsed.desired : new Map())) {
      const poolKey = makePoolKey(d.meta.sourceFile, name, d.signature);
      const existingPool = pools.get(poolKey) || null;
      serversMap.set(name, {
        serverName: name,
        pool: existingPool,
        signature: d.signature,
        meta: { ...d.meta, transport: d.resolved.transport, toolLoading: d.resolved.toolLoading },
        loadedToolNames: new Set(),
        toolDisposers: new Map(),
      });
    }
    return { id: sid, startDir: cwd, agent: null, servers: serversMap, invalid };
  }

  async function buildSnapshotForSessionId(sid) {
    let st = states.get(sid);
    if (st?.disposed) st = null;

    // If host already has a live Agent that our plugin hasn't tracked yet, adopt it and sync immediately.
    if (!st) {
      try {
        const agent = ctx.get('agents')?.get?.(sid);
        if (agent?.ctx) {
          ensureAgent(agent);
          st = states.get(sid) || null;
          if (st) await withTimeout(runReconcile(st, 'status-query'), 8000, null);
        }
      } catch (err) {
        safeWarn(`magpie-project-mcp: adopt agent for status query failed: ${errText(err)}`);
      }
    }

    if (st && !st.disposed) return buildSnapshot(st, false);

    // Agent is still being resumed (or session is cold): answer with its project pool state by cwd, never an empty list.
    const cwd = await resolveCwdForSession(sid);
    if (cwd) return buildSnapshot(buildPreviewState(sid, cwd), true);

    return {
      sessionId: sid,
      cwd: '',
      preview: true,
      sourceFiles: [],
      summary: { totalServers: 0, connectedServers: 0, failedServers: 0, totalTools: 0, loadedTools: 0 },
      servers: [],
    };
  }

  function registerStatusRoute(inner) {
    const webServer = inner.webServer;
    if (!webServer || typeof webServer.register !== 'function') return;
    ctx.effect(() => webServer.register({
      kind: 'exact',
      path: STATUS_API_PATH,
      auth: 'anonymous',
      async handler(req, res) {
        const remote = req.socket?.remoteAddress || '';
        const loopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
        if (!loopback) { res.writeHead(403).end(); return; }
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.writeHead(405, { allow: 'GET, HEAD' });
          res.end();
          return;
        }
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        });
        try {
          const url = new URL(req.url || '/', 'http://127.0.0.1');
          const sid = url.searchParams.get('sessionId');
          if (url.searchParams.get('retryFailed') === '1') {
            await recoverFailedPools(true);
          }
          if (sid) {
            const snap = await withTimeout(buildSnapshotForSessionId(sid), 12000, null).catch(() => null);
            const sessions = snap ? [snap] : [];
            res.end(JSON.stringify({ ok: true, generatedAt: Date.now(), pools: pools.size, sessions }));
            return;
          }
          const allStates = [...states.values()].filter((s) => !s.disposed);
          const sessions = await Promise.all(allStates.map((s) =>
            withTimeout(buildSnapshot(s, false), 5000, null).catch(() => null),
          ));
          res.end(JSON.stringify({ ok: true, generatedAt: Date.now(), pools: pools.size, sessions: sessions.filter(Boolean) }));
        } catch (err) {
          res.end(JSON.stringify({ ok: false, error: redactSecretText(errText(err)), sessions: [] }));
        }
      },
    }), 'magpie-project-mcp:status-route');
  }

  function ensureAgent(agent) {
    if (disposed || !agent || !agent.ctx) return;
    const id = String(agent.id);
    if (states.has(id)) return;
    const startDir = agent.session?.header?.cwd || '';
    const state = {
      id,
      agent,
      startDir,
      servers: new Map(),
      invalid: new Map(),
      watchers: new Map(),
      debounceTimer: null,
      queue: Promise.resolve(),
      disposed: false,
    };
    states.set(id, state);

    try {
      agent.ctx.effect(() => () => cleanupAgent(state), 'magpie-project-mcp:session');
    } catch {}

    scheduleReconcile(state, 'init');
  }

  function cleanupAgent(state) {
    if (state.disposed) return;
    state.disposed = true;
    clearTimeout(state.debounceTimer);
    state.debounceTimer = null;
    for (const [, watcher] of state.watchers) { try { watcher.close(); } catch {} }
    state.watchers.clear();
    for (const [name, entry] of [...state.servers]) detachSessionEntry(state, name, entry);
    state.servers.clear();
    state.invalid.clear();
    states.delete(state.id);
  }

  function disposeAll() {
    if (disposed) return;
    disposed = true;
    clearInterval(rescanTimer);
    for (const state of [...states.values()]) cleanupAgent(state);
    states.clear();
    for (const pool of [...pools.values()]) {
      pool.retired = true;
      clearPoolRetryTimer(pool);
      closePoolConnection(pool).catch(() => {});
    }
    pools.clear();
    sessionCwdCache.clear();
  }

  const rescanTimer = setInterval(() => {
    if (disposed) return;
    const now = Date.now();
    for (const [k, v] of sessionCwdCache) if (now - v.at > 120000) sessionCwdCache.delete(k);
    for (const state of [...states.values()]) runReconcile(state, 'interval');
    sweepIdlePools().catch((err) => safeWarn(`magpie-project-mcp: idle sweep error: ${errText(err)}`));
    recoverFailedPools(false).catch(() => {});
  }, options.rescanIntervalMs);
  rescanTimer.unref?.();

  ctx.effect(() => () => { disposeAll(); }, 'magpie-project-mcp:lifecycle');

  ctx.inject(['webServer'], (inner) => registerStatusRoute(inner));

  ctx.inject(['agents'], (inner) => {
    ctx.on('agent/created', ({ agent }) => ensureAgent(agent));
    ctx.on('agent/disposed', ({ agent }) => {
      const state = states.get(String(agent.id));
      if (state) cleanupAgent(state);
    });
    for (const agent of inner.agents.list()) ensureAgent(agent);
    safeInfo(`magpie-project-mcp: attached to ${states.size} live agent(s) with shared project pools; watching ${options.files.join(', ')}; idleReleaseMs=${options.idleReleaseMs}`);
  });
}
