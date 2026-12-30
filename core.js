import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const DEFAULT_OPTIONS = Object.freeze({
  files: ['.mcp.json'],
  searchParents: true,
  defaultToolLoading: 'on-demand',
  eagerServers: [],
  watchDebounceMs: 300,
  rescanIntervalMs: 10000,
  failedRetryMs: 60000,
  conflictPolicy: 'skip',
  conflictPrefix: 'proj',
  catalogDescriptionMaxLength: 0,
  toolCallTimeoutMs: 0,
  idleReleaseMs: 10 * 60 * 1000,
});

/** Merge user row config with defaults and sanitize types. */
export function resolveOptions(raw = {}) {
  const cfg = { ...DEFAULT_OPTIONS, ...(raw && typeof raw === 'object' ? raw : {}) };
  cfg.files = Array.isArray(cfg.files) && cfg.files.length > 0
    ? cfg.files.filter((f) => typeof f === 'string' && f.trim()).map((f) => f.trim())
    : ['.mcp.json'];
  if (cfg.files.length === 0) cfg.files = ['.mcp.json'];
  cfg.searchParents = cfg.searchParents !== false;
  cfg.defaultToolLoading = cfg.defaultToolLoading === 'eager' ? 'eager' : 'on-demand';
  cfg.eagerServers = Array.isArray(cfg.eagerServers) ? cfg.eagerServers.filter((s) => typeof s === 'string') : [];
  cfg.watchDebounceMs = Number.isFinite(cfg.watchDebounceMs) ? Math.max(50, cfg.watchDebounceMs) : 300;
  cfg.rescanIntervalMs = Number.isFinite(cfg.rescanIntervalMs) ? Math.max(1000, cfg.rescanIntervalMs) : 10000;
  cfg.failedRetryMs = Number.isFinite(cfg.failedRetryMs) ? Math.max(5000, cfg.failedRetryMs) : 60000;
  cfg.conflictPolicy = cfg.conflictPolicy === 'prefix' ? 'prefix' : 'skip';
  cfg.conflictPrefix = typeof cfg.conflictPrefix === 'string' && cfg.conflictPrefix ? cfg.conflictPrefix : 'proj';
  cfg.catalogDescriptionMaxLength = Number.isFinite(cfg.catalogDescriptionMaxLength) && cfg.catalogDescriptionMaxLength >= 4
    ? Math.floor(cfg.catalogDescriptionMaxLength) : 0;
  cfg.toolCallTimeoutMs = Number.isFinite(cfg.toolCallTimeoutMs) && cfg.toolCallTimeoutMs > 0
    ? Math.floor(cfg.toolCallTimeoutMs) : 0;
  cfg.idleReleaseMs = Number.isFinite(cfg.idleReleaseMs)
    ? (cfg.idleReleaseMs <= 0 ? 0 : Math.max(10000, Math.floor(cfg.idleReleaseMs)))
    : 10 * 60 * 1000;
  return cfg;
}

/** Deterministic JSON stringification (sorted object keys). */
export function stableStringify(value) {
  return JSON.stringify(sortValue(value));
}

/** Mask tokens, bearer credentials, and secret flags from strings shown in UI or logs. */
export function redactSecretText(text) {
  return String(text ?? '')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1***')
    .replace(/((?:--)?[A-Za-z_-]*(?:token|secret|password|api[_-]?key|pat)\b[A-Za-z_-]*=)([^\s&"']+)/gi, '$1***')
    .replace(/\b(?:pat_|ghp_|gho_|sk-)[A-Za-z0-9_-]{8,}/g, '***');
}

/**
 * Human-readable, secret-free target summary for a raw .mcp.json entry.
 * HTTP URLs drop query/hash; stdio args mask secret flag values.
 */
export function summarizeTarget(entry, maxLength = 180) {
  if (!entry || typeof entry !== 'object') return '';
  const rawUrl = entry.url || entry.serverUrl || entry.httpUrl;
  if (typeof rawUrl === 'string' && rawUrl.trim() && entry.type !== 'stdio') {
    const base = rawUrl.trim().split(/[?#]/)[0];
    return redactSecretText(base.length > maxLength ? base.slice(0, maxLength - 1) + '…' : base);
  }
  if (typeof entry.command !== 'string') return '';
  const parts = [entry.command.trim()];
  if (Array.isArray(entry.args)) {
    let maskNext = false;
    for (const raw of entry.args) {
      if (raw === undefined || raw === null) continue;
      const a = String(raw);
      if (maskNext) { parts.push('***'); maskNext = false; continue; }
      if (/^--?[A-Za-z_-]*(token|secret|password|api[-_]?key|pat)\b[A-Za-z_-]*$/i.test(a)) {
        parts.push(a);
        maskNext = true;
        continue;
      }
      parts.push(redactSecretText(a));
    }
  }
  const joined = parts.join(' ');
  return joined.length > maxLength ? joined.slice(0, maxLength - 1) + '…' : joined;
}

function sortValue(v) {
  if (Array.isArray(v)) return v.map(sortValue);
  if (v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) {
    const out = {};
    for (const k of Object.keys(v).sort()) out[k] = sortValue(v[k]);
    return out;
  }
  return v;
}

function shortHash(s) {
  return createHash('sha256').update(String(s)).digest('hex').slice(0, 6);
}

/** Convert a raw server key into a valid [A-Za-z0-9_-]{1,32} serverName. */
export function normalizeServerName(rawKey, takenRawByName) {
  let base = String(rawKey).trim().replace(/[^A-Za-z0-9_-]/g, '-').replace(/^-+|-+$/g, '');
  if (!/[A-Za-z0-9]/.test(base)) base = `mcp-${base}`.replace(/-+$/, '');
  let candidate = base.slice(0, 32);
  if (takenRawByName) {
    if (candidate.length > 32 || (takenRawByName.has(candidate) && takenRawByName.get(candidate) !== rawKey)) {
      candidate = `${base.slice(0, 25)}-${shortHash(rawKey)}`;
    }
    while (takenRawByName.has(candidate) && takenRawByName.get(candidate) !== rawKey) {
      candidate = `${candidate.slice(0, 25)}-${shortHash(candidate)}`;
    }
    takenRawByName.set(candidate, rawKey);
  }
  return candidate.slice(0, 32);
}

/**
 * Wrap Windows non-.exe commands (wechatide, npx, uvx, .cmd/.bat) so bare spawn()
 * in official StdioClientTransport can execute them without shell resolution.
 */
export function wrapWindowsCommand(command, args, platform = process.platform, comSpec = process.env.ComSpec) {
  const list = Array.isArray(args) ? args.map((a) => String(a)) : [];
  if (platform !== 'win32') return { command, args: list };
  if (/\.exe$/i.test(command)) return { command, args: list };
  return {
    command: comSpec || 'cmd.exe',
    args: ['/d', '/s', '/c', command, ...list],
  };
}

function toStringRecord(obj) {
  const out = {};
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') out[k] = String(v);
  }
  return out;
}

/**
 * Extract the server table from parsed JSON. Accepts { mcpServers: {...} },
 * { servers: {...} }, or a bare map of { name: entry }.
 */
export function extractServerTable(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return {};
  if (doc.mcpServers && typeof doc.mcpServers === 'object' && !Array.isArray(doc.mcpServers)) return doc.mcpServers;
  if (doc.servers && typeof doc.servers === 'object' && !Array.isArray(doc.servers)) return doc.servers;
  const out = {};
  for (const [k, v] of Object.entries(doc)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && (v.command || v.url || v.serverUrl || v.httpUrl || v.type)) {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Build candidate config for one entry (before McpClientHost.validate).
 * Returns null when the entry is disabled or unrecognized.
 */
export function buildServerInput(rawKey, entry, configDir, options, serverName) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  if (entry.disabled === true || entry.enabled === false) return null;

  const rawUrl = entry.url || entry.serverUrl || entry.httpUrl;
  const httpTypes = new Set(['http', 'streamable-http', 'streamableHttp']);
  const isHttp = entry.type !== 'stdio' && (httpTypes.has(entry.type) || (typeof rawUrl === 'string' && rawUrl));

  const loading = options.eagerServers.includes(rawKey) || options.eagerServers.includes(serverName)
    ? 'eager'
    : options.defaultToolLoading;

  if (isHttp) {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
    const input = {
      serverName,
      transport: 'streamable-http',
      url: rawUrl.trim(),
      headers: toStringRecord(entry.headers),
      toolLoading: loading,
      failOnStartupError: false,
    };
    if (options.catalogDescriptionMaxLength) input.catalogDescriptionMaxLength = options.catalogDescriptionMaxLength;
    if (options.toolCallTimeoutMs) input.toolCallTimeoutMs = options.toolCallTimeoutMs;
    return input;
  }

  if (typeof entry.command !== 'string' || !entry.command.trim()) return null;
  const rawArgs = Array.isArray(entry.args) ? entry.args.filter((a) => a !== undefined && a !== null).map(String) : [];
  const wrapped = wrapWindowsCommand(entry.command.trim(), rawArgs);
  let cwd = configDir;
  if (typeof entry.cwd === 'string' && entry.cwd.trim()) {
    cwd = path.isAbsolute(entry.cwd.trim()) ? entry.cwd.trim() : path.resolve(configDir, entry.cwd.trim());
  }
  const input = {
    serverName,
    transport: 'stdio',
    command: wrapped.command,
    args: wrapped.args,
    env: toStringRecord(entry.env),
    cwd,
    toolLoading: loading,
    failOnStartupError: false,
  };
  if (options.catalogDescriptionMaxLength) input.catalogDescriptionMaxLength = options.catalogDescriptionMaxLength;
  if (options.toolCallTimeoutMs) input.toolCallTimeoutMs = options.toolCallTimeoutMs;
  return input;
}

/**
 * Find nearest matching config files for each name in fileNames (ordered by
 * priority of fileNames). Walks upward only when searchParents is true, stopping
 * at the nearest git root (a directory containing .git) or filesystem root.
 */
export function findConfigFiles(startDir, fileNames, searchParents = true, exists = fs.existsSync, stat = fs.statSync) {
  if (typeof startDir !== 'string' || !startDir.trim()) return [];
  const resolvedStart = path.resolve(startDir);
  if (!exists(resolvedStart)) return [];
  try { if (!stat(resolvedStart).isDirectory()) return []; } catch { return []; }

  let stopDir = resolvedStart;
  if (searchParents) {
    let cur = resolvedStart;
    for (;;) {
      if (exists(path.join(cur, '.git'))) { stopDir = cur; break; }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }

  const results = [];
  for (const rel of fileNames) {
    let cur = resolvedStart;
    for (;;) {
      const candidate = path.resolve(cur, rel);
      if (exists(candidate)) {
        try { if (stat(candidate).isFile()) { results.push({ rel, path: candidate, dir: path.dirname(candidate) }); break; } } catch {}
      }
      if (!searchParents || cur === stopDir) break;
      const parent = path.dirname(cur);
      if (parent === cur) break;
      const relToStop = path.relative(stopDir, parent);
      if (relToStop.startsWith('..') || path.isAbsolute(relToStop)) break;
      cur = parent;
    }
  }
  return results;
}

/**
 * Parse one config file text into raw { rawKey, entry } pairs. Throws on invalid
 * JSON so the caller keeps existing mounts instead of wiping on a torn write.
 */
export function parseConfigText(text) {
  const doc = JSON.parse(text);
  const table = extractServerTable(doc);
  return Object.entries(table).map(([rawKey, entry]) => ({ rawKey, entry }));
}

/**
 * Diff mounted vs desired signatures: unchanged entries stay untouched;
 * changed/removed entries dispose; new/changed entries mount (respecting backoff).
 */
export function planReconcile(current, desired, failed, now, failedRetryMs) {
  const toDispose = [];
  for (const [name, rec] of current) {
    const d = desired.get(name);
    if (!d || d.signature !== rec.signature) toDispose.push(name);
  }
  const toMount = [];
  for (const [name, d] of desired) {
    const live = current.get(name);
    if (live && live.signature === d.signature) continue;
    const f = failed.get(name);
    if (f && f.signature === d.signature && now - f.lastAttemptAt < failedRetryMs) continue;
    toMount.push(name);
  }
  return { toDispose, toMount };
}
