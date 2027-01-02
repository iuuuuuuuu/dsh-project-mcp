import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { Context, Service } from '@deepseek-ai/cordis';

const script = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
const start = script.indexOf('function createHostConnections(');
const end = script.indexOf('const hostConnections =', start);
assert.ok(start > 0 && end > start);
const createHostConnections = runInNewContext('(' + script.slice(start, end) + ')');

// Use Cordis for injection and cleanup. Drive the two external inputs (access
// and manager snapshots) without touching a user's profile or mounting a UI.
async function setup(t) {
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  const streams = [];
  let allow;
  class Access extends Service {
    constructor(ctx) { super(ctx, 'remoteAccess'); }
    whenAccess(action, enter) {
      assert.equal(action, 'mcpManager/watch');
      this.ctx.effect(() => {
        let release;
        allow = granted => {
          if (granted) release = enter();
          else { release?.(); release = undefined; }
        };
        return () => release?.();
      });
    }
  }
  new Access(ctx);
  const mcpManager = {
    watch(signal) {
      const input = new PassThrough({ objectMode: true });
      signal.addEventListener('abort', () => input.end(), { once: true });
      return input;
    },
  };
  ctx.provide('remote:mcpManager', mcpManager);
  ctx.provide('remote', {
    mcpManager,
    $stream({ open, ended, carrierFailed }) {
      const lifetime = new AbortController();
      const input = open(lifetime.signal);
      const current = { input, signal: lifetime.signal, carrierFailed, accepted: 0 };
      streams.push(current);
      return {
        async *[Symbol.asyncIterator]() {
          for await (const value of input) yield { value, accept() { current.accepted++; } };
          if (!lifetime.signal.aborted) throw ended();
        },
        async dispose() { lifetime.abort(); },
      };
    },
  });
  const store = createHostConnections();
  const mounted = await store.mount(ctx);
  return { store, streams, allow, mounted };
}

const live = (name, toolCount) => ({ name, configured: true, status: { state: 'connected', toolCount } });

test('one authorized DSH stream retains only live names and catalog sizes; revoke drops late data', async t => {
  const { store, streams, allow } = await setup(t);
  let updates = 0;
  const header = store.subscribe(() => updates++);
  const panel = store.subscribe(() => updates++);
  assert.equal(streams.length, 0);
  assert.equal(store.read(), null);
  allow(true);
  assert.equal(streams.length, 1);
  const [first] = streams;
  const entries = [
    { ...live('wiki', 3), authorization: { phase: 'authorized' } }, live('calc', 0),
    { ...live('removed', 1), configured: false },
    ...['closed', 'waiting-credentials', 'waiting-authorization', 'reconnecting', 'failed']
      .map(state => ({ name: state, configured: true, status: { state } })),
  ];
  first.input.write(entries);
  await setImmediate();
  assert.deepEqual(structuredClone(store.read()), { servers: [{ name: 'calc', toolCount: 0 }, { name: 'wiki', toolCount: 3 }] });
  const before = updates;
  first.input.write(entries.toReversed());
  await setImmediate();
  assert.equal(first.accepted, 2);
  assert.equal(updates, before);
  header();
  assert.equal(first.signal.aborted, false);
  first.input.write([live('late', 5)]);
  allow(false);
  assert.equal(first.signal.aborted, true);
  assert.equal(store.read(), null);
  allow(true);
  await setImmediate();
  assert.equal(store.read().loading, true);
  assert.equal(first.accepted, 2);
  panel();
  assert.equal(streams[1].signal.aborted, true);
  assert.equal(store.read(), null);
});

test('DSH reconnect invalidates old counts, a terminal failure retries only on request, unmount clears the view', async t => {
  const { store, streams, allow, mounted } = await setup(t);
  allow(true);
  assert.equal(streams.length, 0);
  let current;
  const off = store.subscribe(() => { current = store.read(); });
  const [first] = streams;
  first.input.write([live('wiki', 1)]);
  await setImmediate();
  assert.equal(current.servers[0].toolCount, 1);
  first.carrierFailed();
  assert.deepEqual({ ...current }, { loading: true });
  first.input.write([live('wiki', 2)]);
  await setImmediate();
  assert.equal(current.servers[0].toolCount, 2);
  first.input.end();
  await setImmediate();
  assert.deepEqual({ ...current }, { error: true });
  assert.equal(streams.length, 1);
  store.retry();
  store.retry();
  assert.equal(first.signal.aborted, true);
  assert.equal(streams.length, 2);
  streams[1].input.write([]);
  await setImmediate();
  assert.equal(current.servers.length, 0);
  await mounted.dispose();
  assert.equal(streams[1].signal.aborted, true);
  assert.equal(current, null);
  off();
});
