import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { apply } from '../index.js';

const fixture = fileURLToPath(new URL('./fixtures/counter.mjs', import.meta.url));
const config = (dir) => path.join(dir, '.mcp.json');
const counter = (dir, mode = 'normal') => ({ command: process.execPath, args: [fixture, mode], cwd: dir });
function writeConfig(dir, entry) {
  fs.writeFileSync(config(dir), JSON.stringify({ mcpServers: { example: entry } }));
}

async function until(check, label, timeout = 8000) {
  const end = Date.now() + timeout;
  do {
    const value = await check();
    if (value) return value;
    await delay(20);
  } while (Date.now() < end);
  assert.fail(`Timed out waiting for ${label}`);
}

function project(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-project-test-'));
  fs.mkdirSync(path.join(dir, '.git'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function session(id, cwd, effect, onScan = () => {}) {
  const definitions = new Map();
  const tools = {
    register(def) {
      assert.ok(!definitions.has(def.name));
      definitions.set(def.name, def);
      return () => definitions.delete(def.name);
    },
    getAll() { onScan(); return definitions.values(); },
  };
  return { id, definitions, session: { header: { cwd } }, ctx: { effect, get: (name) => name === 'tools' ? tools : undefined } };
}

// Only the DSH session/event boundary is supplied here. The package, filesystem,
// transport, child process, tool definitions and registered status handler are real.
function mount(t, dirs, options = {}) {
  const cleanups = [], events = {}, warnings = [];
  let route, scans = 0;
  const effect = (fn) => cleanups.push(fn());
  const agents = dirs.map((cwd, i) => session(String(i), cwd, effect, () => { scans++; }));
  const services = {
    agents: { list: () => agents },
    webServer: { register(def) { route = def; return () => { route = null; }; } },
    sessionPersistence: { stat: async () => ({ header: { cwd: dirs[0] } }) },
  };
  const released = new Set();
  const ctx = {
    effect, get: (name) => services[name], inject: (_, fn) => fn(services),
    on(name, handler) { events[name] = handler; },
    logger: {
      warn: (msg) => warnings.push(msg),
      info(msg) { if (msg.includes('released unused shared pool')) released.add(msg); },
    },
  };
  apply(ctx, { watchDebounceMs: 50, ...options });
  const dispose = (i) => events['agent/disposed']({ agent: agents[i] });
  async function status(query = '', method = 'GET') {
    let body;
    await route.handler({ method, socket: { remoteAddress: '127.0.0.1' }, url: route.path + query }, {
      writeHead(code) { assert.equal(code, 200); return this; },
      end(value) { if (value) body = JSON.parse(value); },
    });
    return body;
  }
  const server = async (id = 0) => (await status(`?sessionId=${id}`)).sessions[0]?.servers[0];
  const wait = (state, id = 0) => until(async () => {
    const current = await server(id);
    if (current?.status === state) return current;
  }, `${id}: ${state}`);
  t.after(() => { for (const cleanup of cleanups.reverse()) cleanup(); });
  const join = (id, cwd) => events['agent/created']({ agent: session(id, cwd, effect) });
  return { status, server, wait, dispose, agents, warnings, scans: () => scans, released, join, services };
}

test('32 sessions share file reads and one directory watcher, including a rewrite', async (t) => {
  const dir = project(t);
  writeConfig(dir, { url: 'http://[invalid' });
  const watch = t.mock.method(fs, 'watch');
  const read = t.mock.method(fs, 'readFileSync');
  const app = mount(t, Array(32).fill(dir));
  const reads = () => read.mock.calls.filter(({ arguments: [name] }) => name === config(dir)).length;
  await until(async () => (await app.status()).sessions.every(s => s.summary.failedServers === 1), 'batch');
  assert.equal(reads(), 1);
  assert.equal(watch.mock.callCount(), 1);
  const close = t.mock.method(watch.mock.calls[0].result, 'close');
  fs.writeFileSync(config(dir), '{}');
  await until(async () => (await app.status()).sessions.every(s => s.summary.totalServers === 0), 'rewrite');
  assert.equal(reads(), 2);
  for (let i = 0; i < 31; i++) app.dispose(i);
  assert.equal(close.mock.callCount(), 0);
  app.dispose(31);
  assert.equal(close.mock.callCount(), 1);
});

test('shared process, isolated loading, header summary and final release', async (t) => {
  const dir = project(t);
  writeConfig(dir, counter(dir));
  const app = mount(t, [dir, dir]);
  const first = await app.wait('connected');
  assert.equal(first.sharedSubscribers, 2);
  assert.equal(fs.statSync(path.join(dir, 'starts')).size, 1);
  const tools = app.agents[0].definitions;
  await tools.get('mcp__example__load_tools').execute({ tools: ['increment'] }, {});
  const result = await tools.get('mcp__example__increment').execute({}, {});
  assert.equal(result.content[0].text, '1');
  const full = await app.status();
  assert.equal(full.pools, 1);
  assert.deepEqual(full.sessions.map(s => s.summary.loadedTools), [1, 0]);
  const before = app.scans();
  const brief = await app.status('?summary=1');
  assert.equal(app.scans(), before);
  assert.equal(brief.sessions[0].summary.connectedServers, 1);
  assert.ok(!('servers' in brief.sessions[0]));
  assert.equal(await app.status('?retryFailed=1', 'HEAD'), undefined);
  app.dispose(0);
  assert.equal((await app.server(1)).sharedSubscribers, 1);
  app.dispose(1);
  await until(() => app.released.size, 'pool release');
  assert.equal((await app.status()).pools, 0);
});

test('a dropped reply never repeats the write and the pool reconnects', async (t) => {
  const dir = project(t);
  writeConfig(dir, counter(dir, 'drop-reply'));
  const app = mount(t, [dir]);
  await app.wait('connected');
  const tools = app.agents[0].definitions;
  await tools.get('mcp__example__load_tools').execute({ tools: ['increment'] }, {});
  await assert.rejects(tools.get('mcp__example__increment').execute({}, {}), /outcome unknown/);
  await app.wait('connected');
  assert.equal(fs.statSync(path.join(dir, 'starts')).size, 2);
  assert.equal(fs.statSync(path.join(dir, 'count')).size, 1);
});

test('manual retry stays local; another session joining cannot cancel backoff', async (t) => {
  const a = project(t), b = project(t);
  for (const dir of [a, b]) writeConfig(dir, counter(dir, 'fail-once'));
  const app = mount(t, [a, b], { rescanIntervalMs: 60000 });
  const [failedA, failedB] = await Promise.all([app.wait('failed'), app.wait('failed', 1)]);
  assert.ok(failedA.nextRetryAtMs > Date.now());
  const before = failedB.nextRetryAtMs;
  assert.ok(before > Date.now());
  app.join('new', b);
  await app.status('?sessionId=new');
  const refresh = await app.status('?sessionId=0&retryFailed=1');
  assert.deepEqual(refresh.sessions.map(s => s.sessionId), ['0']);
  assert.equal(refresh.sessions[0].servers[0].status, 'connecting');
  assert.equal((await app.server(1)).nextRetryAtMs, before);
  await app.wait('connected');
  const recovered = await app.wait('connected', 1);
  assert.ok(recovered.connectedAt >= before);
  assert.equal(recovered.nextRetryAtMs, 0);
  assert.equal(recovered.attempt, 0);
});

test('partial writes keep mounts; identical config in a nearer file moves the subscription', async (t) => {
  const dir = project(t), child = path.join(dir, 'sub');
  fs.mkdirSync(child);
  writeConfig(dir, counter(dir));
  const app = mount(t, [dir, child]);
  assert.equal((await app.wait('connected', 1)).sharedSubscribers, 2);
  fs.writeFileSync(config(child), '{');
  await until(() => app.warnings.some(s => s.includes('cannot parse')), 'partial write');
  assert.equal((await app.server(1)).sourceFile, config(dir));
  writeConfig(child, counter(dir));
  await until(async () => (await app.server(1)).sourceFile === config(child), 'new source');
  await app.wait('connected', 1);
  assert.equal((await app.server()).sharedSubscribers, 1);
  assert.equal((await app.status()).pools, 2);
});

test('bad cold-session reads signal failure instead of replacing status with an empty snapshot', async (t) => {
  const dir = project(t);
  const app = mount(t, [dir]);
  assert.equal((await app.status('?sessionId=cold')).ok, true);
  fs.writeFileSync(config(dir), '{');
  assert.equal((await app.status('?sessionId=cold')).ok, false);
  app.services.sessionPersistence.stat = async () => { throw new Error('offline'); };
  assert.equal((await app.status('?sessionId=other')).ok, false);
});

test('expired HTTP session reconnects without replaying the rejected call', async (t) => {
  const dir = project(t);
  let starts = 0, invocations = 0;
  const http = createServer(async (req, res) => {
    if (req.method !== 'POST') return res.writeHead(405).end();
    let body = '';
    for await (const chunk of req) body += chunk;
    const { id, method } = JSON.parse(body);
    if (id == null) return res.writeHead(202).end();
    if (method === 'tools/call') {
      invocations++;
      return res.writeHead(404).end();
    }
    const reply = { jsonrpc: '2.0', id };
    if (method === 'initialize') {
      res.setHeader('Mcp-Session-Id', `test-${++starts}`);
      reply.result = { protocolVersion: '2025-11-25', capabilities: { tools: {} },
        serverInfo: { name: 'counter', version: '1.0.0' } };
    } else if (method === 'tools/list') {
      reply.result = { tools: [{ name: 'increment', inputSchema: { type: 'object' } }] };
    } else reply.error = { code: -32601, message: 'Method not found' };
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(reply));
  });
  await new Promise((resolve, reject) => http.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { http.close(resolve); http.closeAllConnections(); }));
  writeConfig(dir, { url: `http://127.0.0.1:${http.address().port}/mcp` });
  const app = mount(t, [dir], { defaultToolLoading: 'eager' });
  await app.wait('connected');
  const tool = app.agents[0].definitions.get('mcp__example__increment');
  await assert.rejects(tool.execute({}, {}), /outcome unknown/);
  await app.wait('connected');
  assert.equal(starts, 2);
  assert.equal(invocations, 1);
});

test('joining a sleeping pool leaves it idle until the next explicit tool invocation', async (t) => {
  const dir = project(t);
  writeConfig(dir, counter(dir));
  const app = mount(t, [dir], { idleReleaseMs: 10000, rescanIntervalMs: 1000 });
  await app.wait('connected');
  const tools = app.agents[0].definitions;
  await tools.get('mcp__example__load_tools').execute({ tools: ['increment'] }, {});
  await until(async () => (await app.server()).status === 'sleeping', 'idle release', 15000);
  app.join('late', dir);
  const late = (await app.status('?sessionId=late')).sessions[0].servers[0];
  assert.equal(late.status, 'sleeping');
  assert.equal(late.loadedToolCount, 0);
  assert.equal(late.sharedSubscribers, 2);
  assert.equal(fs.statSync(path.join(dir, 'starts')).size, 1);
  assert.equal((await tools.get('mcp__example__increment').execute({}, {})).content[0].text, '1');
  assert.equal(fs.statSync(path.join(dir, 'starts')).size, 2);
});
