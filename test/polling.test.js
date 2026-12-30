import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { setImmediate } from 'node:timers/promises';

// The client is a single classic script, not an ES module. Exercise its actual
// scheduler with a virtual clock, without loading or emulating the host UI.
const script = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
const start = script.indexOf('function createStatusPoller(');
const end = script.indexOf('const statusPoller =', start);
assert.ok(start > 0 && end > start);

function setup(t) {
  const requests = [];
  const page = new EventTarget();
  const clock = t.mock.timers;
  clock.enable({ apis: ['setTimeout', 'Date'] });
  const makePoller = runInNewContext(`(${script.slice(start, end)})`, {
    setTimeout, clearTimeout, Date, AbortController, SyntaxError,
  });
  const poller = makePoller((key, signal, retry, summary) => {
    const request = Promise.withResolvers();
    signal.addEventListener('abort', () => request.reject(signal.reason), { once: true });
    requests.push({ key, signal, retry, summary, ...request });
    return request.promise;
  }, page);
  async function tick(ms = 0) { clock.tick(ms); await setImmediate(); }
  function hidden(value) { page.hidden = value; page.dispatchEvent(new Event('visibilitychange')); }
  return { poller, requests, tick, hidden };
}

const success = { ok: true, sessions: [{ sessionId: 'a', servers: [] }] };

test('panel and header share a single serial request, then downgrade to 5 s summaries', async (t) => {
  const { poller, requests, tick } = setup(t);
  const header = poller.subscribe('a', 5000, () => {});
  const panel = poller.subscribe('a', 3000, () => {});
  await tick(4000);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].summary, false);
  requests[0].resolve(success);
  await tick();
  await tick(2999);
  assert.equal(requests.length, 1);
  await tick(1);
  assert.equal(requests.length, 2);
  panel();
  requests[1].resolve(success);
  await tick();
  await tick(4999);
  assert.equal(requests.length, 2);
  await tick(1);
  assert.equal(requests[2].summary, true);
  header();
  assert.equal(requests[2].signal.aborted, true);
  await tick(30000);
  assert.equal(requests.length, 3);
});

test('opening details during a summary fetch waits for a full snapshot', async (t) => {
  const { poller, requests, tick } = setup(t);
  const header = poller.subscribe('a', 5000, () => {});
  await tick();
  assert.equal(requests[0].summary, true);
  let current;
  const panel = poller.subscribe('a', 3000, state => { current = state; });
  requests[0].resolve({ ok: true, sessions: [{ summary: {} }] });
  await tick();
  assert.equal(current.loading, true);
  assert.equal(current.data, null);
  assert.equal(requests[1].summary, false);
  requests[1].resolve(success);
  await tick();
  assert.equal(current.data, success);
  panel(); header();
});

test('timeout, business and network failures end loading and retain the last good snapshot', async (t) => {
  const { poller, requests, tick } = setup(t);
  let state;
  const off = poller.subscribe('a', 3000, s => { state = s; });
  await tick(15000);
  assert.equal(state.loading, false);
  assert.equal(state.error, 'loadTimeout');
  await tick(3000);
  requests[1].resolve(success);
  await tick();
  assert.equal(state.error, null);
  await tick(3000);
  requests[2].resolve({ ok: false, sessions: [] });
  await tick();
  assert.equal(state.error, 'loadUnavailable');
  assert.equal(state.data, success);
  await tick(3000);
  requests[3].reject(new Error('offline'));
  await tick();
  assert.equal(state.error, 'loadNetwork');
  assert.equal(state.data, success);
  off();
});

test('manual refresh coalesces per session; hidden pages suspend automatic fetches', async (t) => {
  const { poller, requests, hidden, tick } = setup(t);
  const off = poller.subscribe('a', 3000, () => {});
  poller.refresh('a'); poller.refresh('a');
  requests[0].resolve(success);
  await tick();
  assert.equal(requests.length, 2);
  assert.equal(requests[1].retry, true);
  requests[1].resolve(success);
  await tick();
  hidden(true);
  await tick(30000);
  assert.equal(requests.length, 2);
  hidden(false);
  assert.equal(requests[2].retry, false);
  off();
  const b = poller.subscribe('b', 3000, s => assert.equal(s.key, 'b'));
  assert.equal(requests[2].signal.aborted, true);
  assert.equal(requests[3].key, 'b');
  b();
});
