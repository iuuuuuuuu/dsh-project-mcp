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
const BACKOFF_MS = [2000, 4000, 8000, 16000, 30000];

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
  const watchers = new Map(); // directory -> one watcher with all interested sessions
  const baseNames = new Set(options.files.map((file) => path.basename(file).toLowerCase()));
  const pendingAgents = new Set();
  let initTimer;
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

  function createPool(key, serverName, resolved, meta) {
    return {
      key,
      serverName,
      resolved,
      meta: { ...meta, transport: resolved.transport, toolLoading: resolved.toolLoading },
      client: null,
      transport: null,
      generationAbort: null,
      status: 'connecting', // connecting | connected | reconnecting | failed | sleeping
      error: null,
      attempt: 0,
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
      nextRetryAtMs: 0,
      lastAutoRetryAt: 0,
      lastManualRetryAt: 0,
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
      const entry = state.servers.get(pool.serverName);
      if (entry?.pool !== pool) continue;
      try { syncSessionEntry(state, pool.serverName, entry); } catch (err) {
        safeWarn(`magpie-project-mcp: sync session ${state.id} tools for ${pool.serverName} failed: ${errText(err)}`);
      }
    }
  }

  function clearPoolRetryTimer(pool) {
    clearTimeout(pool.retryTimer);
    pool.retryTimer = null;
    pool.nextRetryAtMs = 0;
  }

  function schedulePoolRetry(pool, delayMs) {
    if (pool.retired || pool.closing || disposed || pool.subscribers.size === 0) return;
    if (pool.retryTimer || pool.waking || !delayMs) return;
    pool.nextRetryAtMs = Date.now() + delayMs;
    pool.retryTimer = setTimeout(() => {
      clearPoolRetryTimer(pool);
      if (pool.status === 'failed' || pool.status === 'reconnecting') startBackgroundConnect(pool);
    }, delayMs);
    pool.retryTimer.unref?.();
  }

  async function doOpenPool(pool) {
    const sdk = await getSdk();
    await pool.closeChain;
    if (pool.client || pool.transport) await closePoolConnection(pool);
    if (pool.retired || disposed || !pool.subscribers.size) {
      throw new Error(`MCP pool ${pool.serverName} is closed`);
    }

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
      if (pool.status !== 'connected' || pool.retired || pool.client !== current || generationAbort.signal.aborted) return;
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
      if (generationAbort.signal.aborted || pool.client !== client || pool.retired) {
        throw new Error('connection superseded during tool discovery');
      }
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
      if (pool.client === client) await closePoolConnection(pool, client);
      throw err;
    }
  }

  function ensurePoolLive(pool) {
    if (pool.retired || disposed) return Promise.reject(new Error(`MCP server ${pool.serverName} connection pool is closed`));
    if (pool.status === 'connected' && pool.client && !pool.client.transport?.closed) return Promise.resolve(pool.client);
    if (pool.waking) return pool.waking;
    clearPoolRetryTimer(pool);
    pool.status = pool.everConnected ? 'reconnecting' : 'connecting';
    pool.error = null;
    pool.waking = doOpenPool(pool).catch((err) => {
      const reason = redactSecretText(errText(err));
      if (!pool.retired && !disposed) {
        pool.status = 'failed';
        pool.error = reason;
        pool.attempt++;
        pool.lastAutoRetryAt = Date.now();
      }
      throw new Error(reason);
    }).finally(() => {
      pool.waking = null;
      if (pool.status === 'failed') schedulePoolRetry(pool, BACKOFF_MS[pool.attempt - 1]);
    });
    return pool.waking;
  }

  function startBackgroundConnect(pool) {
    ensurePoolLive(pool).catch((err) => {
      if (!pool.retired && !disposed) safeWarn(`magpie-project-mcp: ${pool.serverName} connection failed: ${errText(err)}`);
    });
  }

  function handlePoolLost(pool, reason, clientRef) {
    if (pool.retired || disposed || pool.status !== 'connected' || pool.client !== clientRef) return;
    pool.status = 'reconnecting';
    pool.error = reason;
    pool.lastAutoRetryAt = Date.now();
    closePoolConnection(pool, clientRef).then(() => {
      if (pool.status === 'reconnecting') schedulePoolRetry(pool, 1000);
    }).catch((err) => safeWarn(`magpie-project-mcp: disconnect failed: ${errText(err)}`));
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
      const client = await ensurePoolLive(pool);
      exec?.signal?.throwIfAborted?.();
      try {
        return await rawCallOnce(pool, rawName, args, exec);
      } catch (err) {
        exec?.signal?.throwIfAborted?.();
        const msg = errText(err);
        const rejected = pool.transport?.sessionId && (err?.status === 404 ||
          (err?.status === 400 && /session|not initialized/i.test(err?.data?.text)));
        if (pool.client === client && !rejected &&
            !/session (?:expired|not found|closed)|connection (?:closed|lost)|disconnected|ECONNRESET|EPIPE|fetch failed|socket hang up/i.test(msg)) throw err;
        // A dropped reply does not mean the server did not commit the operation.
        handlePoolLost(pool, 'connection lost during call', client);
        throw new Error(`MCP ${pool.serverName}/${rawName}: outcome unknown after disconnect; check the result before retrying (${redactSecretText(msg)})`);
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
    entry.needsSync = true;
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
    entry.needsSync = entry.toolDisposers.size !== want.size;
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
    if (state.disposed || entry.disposed || state.servers.get(name) !== entry) {
      throw new Error(`MCP server ${name} is no longer configured for this session`);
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

  function flushInitialScans() {
    clearTimeout(initTimer);
    initTimer = null;
    const batch = [...pendingAgents];
    pendingAgents.clear();
    reconcileBatch(batch);
  }

  function scheduleInitialScan(state) {
    pendingAgents.add(state);
    if (initTimer) return;
    initTimer = setTimeout(flushInitialScans, 0);
    initTimer.unref?.();
  }

  function stopWatching(dir, record) {
    if (watchers.get(dir) !== record) return;
    watchers.delete(dir);
    clearTimeout(record.timer);
    for (const state of record.sessions) state.watchedDirs.delete(dir);
    record.sessions.clear();
    record.watcher.close();
  }

  function syncWatchers(state, wanted) {
    for (const dir of state.watchedDirs) {
      if (wanted.has(dir)) continue;
      state.watchedDirs.delete(dir);
      const record = watchers.get(dir);
      record.sessions.delete(state);
      if (!record.sessions.size) stopWatching(dir, record);
    }
    for (const dir of wanted) {
      if (state.watchedDirs.has(dir)) continue;
      let record = watchers.get(dir);
      if (!record) {
        record = { sessions: new Set(), watcher: null, timer: null };
        try {
          record.watcher = fs.watch(dir, { persistent: false }, (_event, filename) => {
            if (watchers.get(dir) !== record || disposed) return;
            if (filename && !baseNames.has(String(filename).toLowerCase())) return;
            clearTimeout(record.timer);
            record.timer = setTimeout(() => reconcileBatch([...record.sessions]), options.watchDebounceMs);
            record.timer.unref?.();
          });
          record.watcher.on('error', (err) => {
            safeWarn(`magpie-project-mcp: watch error on ${dir}: ${errText(err)}`);
            stopWatching(dir, record);
          });
          watchers.set(dir, record);
        } catch (err) {
          safeWarn(`magpie-project-mcp: cannot watch ${dir}: ${errText(err)}`);
          continue;
        }
      }
      record.sessions.add(state);
      state.watchedDirs.add(dir);
    }
  }

  function discover(startDir) {
    return findConfigFiles(startDir, options.files, options.searchParents);
  }

  // Only a single synchronous pass shares discovery and parse results. A later
  // pass always sees a replacement file, even if its mtime and size are unchanged.
  function reconcileBatch(batch) {
    const byCwd = new Map();
    const bySources = new Map();
    for (const state of batch) {
      if (disposed || state.disposed) continue;
      const { startDir } = state;
      try {
        if (!byCwd.has(startDir)) {
          const found = discover(startDir);
          const dirs = new Set(found.map((file) => file.dir));
          if (startDir && fs.existsSync(startDir)) dirs.add(path.resolve(startDir));
          const key = JSON.stringify(found.map((file) => file.path));
          if (!bySources.has(key)) bySources.set(key, readDesiredServers(found));
          byCwd.set(startDir, { dirs, parsed: bySources.get(key) });
        }
        const { dirs, parsed } = byCwd.get(startDir);
        syncWatchers(state, dirs);
        if (parsed) reconcileOnce(state, parsed);
      } catch (err) {
        safeWarn(`magpie-project-mcp: reconcile error: ${errText(err)}`);
      }
    }
  }

  /** Return null on torn writes so no subscriber loses its working tools. */
  function readDesiredServers(found) {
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
        const key = makePoolKey(meta.sourceFile, name, stableStringify(candidate));
        desired.set(name, { resolved: candidate, key, meta });
      } catch (err) {
        invalid.set(name, {
          signature: stableStringify(candidate),
          lastAttemptAt: Date.now(),
          error: redactSecretText(errText(err)),
          meta,
        });
      }
    }
    return { desired, invalid };
  }

  function reconcileOnce(state, { desired, invalid }) {
    // Read-only after parsing; disposing one subscriber must not mutate the shared map.
    state.invalid = invalid;

    // Detach removed or changed servers from their (possibly shared) pools.
    for (const [name, entry] of [...state.servers]) {
      const d = desired.get(name);
      if (!d || d.key !== entry.pool.key) {
        detachSessionEntry(state, name, entry);
      }
    }

    // Attach new servers to the project's shared pool (creating the pool if needed).
    for (const [name, d] of desired) {
      let entry = state.servers.get(name);
      if (!entry) {
        let pool = pools.get(d.key);
        const newPool = !pool || pool.retired;
        if (newPool) {
          pool = createPool(d.key, name, d.resolved, d.meta);
          pools.set(d.key, pool);
        }
        pool.subscribers.add(state);
        entry = {
          serverName: name,
          pool,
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
        if (newPool) startBackgroundConnect(pool);
        safeInfo(`magpie-project-mcp: session ${state.id} subscribed to shared pool ${name} (now ${pool.subscribers.size} subscriber(s))`);
      } else if (entry.needsSync) {
        // Catalogue changes sync subscribers directly. Only retry incomplete registrations.
        try { syncSessionEntry(state, name, entry); } catch (err) {
          safeWarn(`magpie-project-mcp: tool sync failed for ${name}: ${errText(err)}`);
        }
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

  function retryFailed(scope) {
    const now = Date.now();
    for (const pool of scope) {
      if (pool.retired || pool.waking || !pool.subscribers.size) continue;
      if (pool.status !== 'failed' && pool.status !== 'reconnecting') continue;
      if (now - pool.lastManualRetryAt < 2000) continue;
      pool.lastManualRetryAt = now;
      startBackgroundConnect(pool);
    }
  }

  // Only exhausted pools use the slow recovery path. Never race a pending retry.
  async function recoverFailedPools() {
    for (const pool of pools.values()) {
      if (disposed || pool.retired || pool.waking || pool.retryTimer || pool.status !== 'failed') continue;
      const now = Date.now();
      if (now - pool.lastAutoRetryAt < Math.max(30000, options.failedRetryMs)) continue;
      pool.lastAutoRetryAt = now;
      if (pool.meta.transport === 'streamable-http' && !(await probeHttpReachable(pool.meta.target))) continue;
      if (pool.status === 'failed' && !pool.retired && !pool.waking && !pool.retryTimer && pool.lastAutoRetryAt === now) {
        startBackgroundConnect(pool);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Visual status panel snapshot & HTTP API
  // ---------------------------------------------------------------------------

  function buildSnapshot(state, summaryOnly) {
    const isPreview = !state.agent;
    const summary = {
      totalServers: state.servers.size + state.invalid.size,
      connectedServers: 0,
      reconnectingServers: 0,
      failedServers: state.invalid.size,
    };
    for (const { pool } of state.servers.values()) {
      if (pool?.status === 'connected') summary.connectedServers++;
      if (pool?.status === 'reconnecting') summary.reconnectingServers++;
      if (pool?.status === 'failed' || pool?.status === 'error') summary.failedServers++;
    }
    const base = { sessionId: state.id, preview: isPreview || undefined, summary };
    // A collapsed header needs connection counts, not tool scopes or descriptions.
    if (summaryOnly) return base;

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
        maxAttempts: pool?.retryTimer ? BACKOFF_MS.length : 0,
        nextRetryAtMs: pool?.nextRetryAtMs || 0,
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
    summary.totalTools = servers.reduce((n, s) => n + s.toolCount, 0);
    summary.loadedTools = servers.reduce((n, s) => n + s.loadedToolCount, 0);
    return {
      ...base,
      cwd: state.startDir,
      sourceFiles: [...new Set(servers.map((s) => s.sourceFile).filter(Boolean))],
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
    const persistence = ctx.get('sessionPersistence');
    if (typeof persistence?.stat !== 'function') return '';
    const snap = await withTimeoutReject(persistence.stat(sid), 4000, 'session lookup timed out');
    const cwd = snap?.header?.cwd || '';
    if (cwd) sessionCwdCache.set(sid, { cwd, at: Date.now() });
    return cwd;
  }

  /** Build a snapshot for a session not yet attached, reusing existing project pools without subscribing. */
  function buildPreviewState(sid, cwd) {
    const parsed = readDesiredServers(discover(cwd));
    if (!parsed) throw new Error('Unable to read project MCP configuration');
    const serversMap = new Map();
    const { invalid, desired } = parsed;
    for (const [name, d] of desired) {
      serversMap.set(name, {
        serverName: name,
        pool: pools.get(d.key) || null,
        meta: { ...d.meta, transport: d.resolved.transport, toolLoading: d.resolved.toolLoading },
        loadedToolNames: new Set(),
        toolDisposers: new Map(),
      });
    }
    return { id: sid, startDir: cwd, agent: null, servers: serversMap, invalid };
  }

  async function stateForSessionId(sid) {
    let st = states.get(sid);
    if (st?.disposed) st = null;

    // If host already has a live Agent that our plugin hasn't tracked yet, adopt it and sync immediately.
    if (!st) {
      try {
        const agent = ctx.get('agents')?.get?.(sid);
        if (agent?.ctx) {
          ensureAgent(agent);
          st = states.get(sid) || null;
        }
      } catch (err) {
        safeWarn(`magpie-project-mcp: adopt agent for status query failed: ${errText(err)}`);
      }
    }

    if (st && !st.disposed) {
      if (pendingAgents.has(st)) flushInitialScans();
      return st;
    }

    // A cold session can only reference pools from its own configuration.
    const cwd = await resolveCwdForSession(sid);
    return buildPreviewState(sid, cwd || '');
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
        if (req.method === 'HEAD') { res.end(); return; }
        try {
          const url = new URL(req.url || '/', 'http://127.0.0.1');
          const sid = url.searchParams.get('sessionId');
          const summaryOnly = url.searchParams.get('summary') === '1';
          if (!sid && pendingAgents.size) flushInitialScans();
          const selected = sid
            ? [await withTimeoutReject(stateForSessionId(sid), 12000, 'session lookup timed out')]
            : [...states.values()].filter((s) => !s.disposed);
          if (url.searchParams.get('retryFailed') === '1') {
            const scope = sid
              ? [...selected[0].servers.values()].map((entry) => entry.pool).filter(Boolean)
              : pools.values();
            retryFailed(scope);
          }
          const sessions = selected.map((s) => buildSnapshot(s, summaryOnly));
          res.end(JSON.stringify({ ok: true, generatedAt: Date.now(), pools: pools.size, sessions }));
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
      watchedDirs: new Set(),
      disposed: false,
    };
    states.set(id, state);

    try {
      agent.ctx.effect(() => () => cleanupAgent(state), 'magpie-project-mcp:session');
    } catch {}

    scheduleInitialScan(state);
  }

  function cleanupAgent(state) {
    if (state.disposed) return;
    state.disposed = true;
    pendingAgents.delete(state);
    syncWatchers(state, new Set());
    for (const [name, entry] of [...state.servers]) detachSessionEntry(state, name, entry);
    state.servers.clear();
    state.invalid = new Map();
    states.delete(state.id);
  }

  function disposeAll() {
    if (disposed) return;
    disposed = true;
    clearInterval(rescanTimer);
    clearTimeout(initTimer);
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
    reconcileBatch(states.values());
    sweepIdlePools().catch((err) => safeWarn(`magpie-project-mcp: idle sweep error: ${errText(err)}`));
    recoverFailedPools().catch((err) => safeWarn(`magpie-project-mcp: recovery failed: ${errText(err)}`));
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
