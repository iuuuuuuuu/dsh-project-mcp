import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

// Run the shipped selectors without mounting the client or opening the host stream.
const script = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
const dictStart = script.indexOf('const zh =');
const dictEnd = script.indexOf('const C =', dictStart);
const start = script.indexOf('function summarize(');
const end = script.indexOf('function ToolList(', start);
assert.ok(dictStart > 0 && dictEnd > dictStart);
assert.ok(start > 0 && end > start);
const {
  zh, en, summarize, connectionValues, connectionLabels, summaryMaxHeight, placeSummary,
  matchingServers, groupSources, selectView,
} = runInNewContext(
  script.slice(dictStart, dictEnd) + script.slice(start, end) +
  '({ zh, en, summarize, connectionValues, connectionLabels, summaryMaxHeight, placeSummary, ' +
  'matchingServers, groupSources, selectView })',
);

const host = { servers: [{ name: 'files', toolCount: 30 }] };
const twoHostServers = { servers: [...host.servers, { name: 'docs', toolCount: 8 }] };
const active = { serverName: 'files', status: 'connected', loadedToolCount: 1, tools: [{ rawName: 'list', loaded: true }] };
const kept = { rawName: 'media__inspect', fullName: 'mcp__router__media__inspect', description: 'View Artwork', loaded: true };
const pending = { rawName: 'docs__write', description: 'Create a report', loaded: false };
const idle = { serverName: 'router', magpieHub: true, status: 'sleeping', loadedToolCount: 1, tools: [kept, pending] };
const unloaded = { ...idle, loadedToolCount: 0, tools: [{ ...kept, loaded: false }, pending] };
const summary = { connectedServers: 1, sleepingServers: 1, totalTools: 3, loadedTools: 2, sleepingLoadedTools: 1 };

test('compact and full views count shared pools once, same-named DSH separately, and registrations per session', () => {
  const full = [
    { summary, servers: [active, idle] },
    { summary: { ...summary, loadedTools: 1, sleepingLoadedTools: 0 }, servers: [active, unloaded] },
  ];
  for (const sessions of [full, full.map(({ summary }) => ({ summary }))]) {
    const counts = summarize({ sessions, connections: { connected: 1, sleeping: 1 } }, host);
    assert.deepEqual({ ...counts }, { dsh: 1, project: 1, sleeping: 1, tools: 6, loaded: 3, retained: 1, abnormal: 0 });
  }
});

test('each connection count stays unknown until its own source reports, including an empty result', () => {
  const counts = (data, status) => {
    const result = summarize(data, status);
    assert.equal('connected' in result, false);
    return [result.dsh, result.project];
  };
  assert.deepEqual(counts(null, null), [null, null]);
  assert.deepEqual(counts(null, twoHostServers), [2, null]);
  assert.deepEqual(counts({ sessions: [] }, twoHostServers), [2, 0]);
  assert.deepEqual(counts({ sessions: [] }, { servers: [] }), [0, 0]);
  for (const unavailable of [null, { loading: true }, { error: true }]) {
    assert.deepEqual(counts({ sessions: [{ summary }] }, unavailable), [null, 1]);
  }
});

test('localized connection labels preserve zero and distinguish loading, failure and missing DSH access', () => {
  const labels = (data, status, error = null, dict = zh) =>
    [...connectionLabels(summarize(data, status), status, error, key => dict[key])];
  const live = { sessions: [{ summary }] };
  assert.deepEqual(labels(live, twoHostServers), ['DSH 2', '项目 1']);
  assert.deepEqual(labels({ sessions: [] }, { servers: [] }, null, en), ['DSH 0', 'Project 0']);
  assert.deepEqual(labels({ sessions: [] }, { loading: true }), ['DSH …', '项目 0']);
  assert.deepEqual(labels(null, { error: true }), ['DSH —', '项目 …']);
  assert.deepEqual(labels(null, twoHostServers, 'loadNetwork'), ['DSH 2', '项目 —']);
  assert.deepEqual(labels(live, null), ['项目 1']);
});

test('icon values keep numeric counts and distinguish missing access, loading and uncached errors', () => {
  const values = (data, status, error = null) => ({ ...connectionValues(summarize(data, status), status, error) });
  assert.deepEqual(values({ sessions: [{ summary }] }, twoHostServers, 'loadTimeout'), { dsh: 2, project: 1 });
  assert.deepEqual(values({ sessions: [] }, { servers: [] }, 'loadNetwork'), { dsh: 0, project: 0 });
  assert.deepEqual(values(null, null), { dsh: null, project: '…' });
  assert.deepEqual(values(null, { loading: true }, 'loadNetwork'), { dsh: '…', project: '—' });
  assert.deepEqual(values(null, { error: true }), { dsh: '—', project: '…' });
});

test('hover summary centers flush below or above the trigger and stays inside narrow viewports', () => {
  const anchor = { left: 300, right: 380, top: 200, bottom: 226 };
  const place = (rect, width, height) => ({ ...placeSummary(rect, 240, 100, width, height) });
  const exactFit = anchor.bottom + 100 + 8;
  assert.deepEqual(place(anchor, 800, exactFit), { left: 220, top: 226 });
  assert.deepEqual(place(anchor, 800, exactFit - 1), { left: 220, top: 100 });
  assert.deepEqual(place({ ...anchor, left: 0, right: 80 }, 320, 500), { left: 8, top: 226 });
  assert.deepEqual(place({ ...anchor, left: 240, right: 320 }, 320, 500), { left: 72, top: 226 });
  const clipped = place({ left: 80, right: 160, top: 55, bottom: 81 }, 260, 136);
  assert.ok(clipped.top >= 8 && clipped.top + 100 <= 136 - 8);
});

test('a short viewport caps the summary on one side without covering the trigger', () => {
  const fit = (top, bottom) => {
    const anchor = { left: 80, right: 160, top, bottom };
    const height = Math.min(100, summaryMaxHeight(anchor, 136));
    return { height, top: placeSummary(anchor, 240, height, 260, 136).top };
  };
  assert.deepEqual(fit(55, 81), { height: 47, top: 81 });
  assert.deepEqual(fit(84, 110), { height: 76, top: 8 });
  assert.equal(summaryMaxHeight({ top: 4, bottom: 30 }, 34), 0);
});

test('the connected filter keeps both same-named sources and excludes sleeping registrations', () => {
  const data = { sessions: [{ summary, servers: [active, idle] }] };
  const view = selectView(data, host, false, 'connected', '');
  assert.deepEqual([...view.connected], host.servers);
  assert.deepEqual([...view.blocks].flatMap(block => block.matches.map(row => row.server)), [active]);
});

test('a cold preview can list shared catalogs but cannot claim project connections or registrations', () => {
  const preview = {
    preview: true, summary: { ...summary, loadedTools: 0, sleepingLoadedTools: 0 },
    servers: [{ ...active, loadedToolCount: 0, tools: [{ rawName: 'list', loaded: false }] }, unloaded],
  };
  const counts = summarize({ sessions: [preview], connections: { connected: 0, sleeping: 0 } }, host);
  assert.deepEqual({ ...counts }, { dsh: 1, project: 0, sleeping: 0, tools: 0, loaded: 0, retained: 0, abnormal: 0 });
  assert.equal(matchingServers(preview, 'all', '').length, 2);
  for (const filter of ['connected', 'sleeping', 'loaded']) assert.equal(matchingServers(preview, filter, '').length, 0);
});

test('prioritize live connections and retained tools, keeping failures distinct from sleep', () => {
  const session = {
    summary: { ...summary, sleepingServers: 2, failedServers: 1, reconnectingServers: 1 },
    servers: [
      { serverName: 'broken', status: 'failed' }, { serverName: 'waiting', status: 'reconnecting' },
      { ...unloaded, serverName: 'quiet' }, idle, active,
    ],
  };
  const names = filter => Array.from(matchingServers(session, filter, ''), row => row.server.serverName);
  assert.deepEqual(names('all').slice(0, 3), ['files', 'router', 'quiet']);
  assert.deepEqual(names('connected'), ['files']);
  assert.deepEqual(names('sleeping'), ['router', 'quiet']);
  assert.deepEqual(names('abnormal'), ['broken', 'waiting']);
  const counts = summarize({ sessions: [session] }, { error: true });
  assert.equal(counts.dsh, null);
  assert.equal(counts.project, 1);
  assert.equal(counts.abnormal, 2);
});

test('search the loaded subset of a sleeping service by source, tool, description or full name', () => {
  const session = { servers: [idle, { ...unloaded, serverName: 'quiet' }] };
  const results = (filter, needle) => Array.from(matchingServers(session, filter, needle),
    row => [row.server.serverName, ...row.tools.map(tool => tool.rawName)]);
  for (const needle of ['', 'media', 'inspect', 'artwork', kept.fullName]) {
    assert.deepEqual(results('loaded', needle), [['router', kept.rawName]], needle);
  }
  assert.deepEqual(results('loaded', 'report'), []);
  assert.deepEqual(results('sleeping', 'report'), [['router', pending.rawName], ['quiet', pending.rawName]]);
});

test('only a confirmed hub groups 47 prefixed tools by five sources, leaving the router tool separate', () => {
  const prefixes = ['wiki', 'media', 'git-tools', 'calc', 'docs_2'];
  const tools = Array.from({ length: 47 }, (_, i) => ({ rawName: `${prefixes[i % 5]}__tool_${i}` }));
  tools.push({ rawName: 'run_code' });
  assert.equal(groupSources({ serverName: 'magpie' }, tools), null);
  const { names, groups } = groupSources(idle, tools);
  assert.deepEqual([...names], ['calc', 'docs_2', 'git-tools', 'media', 'wiki']);
  assert.deepEqual(prefixes.map(source => groups.get(source).length), [10, 10, 9, 9, 9]);
  assert.deepEqual([...groups.get('')], [tools.at(-1)]);
});

test('ambiguous or incomplete tool names stay visible without inventing sources', () => {
  const other = ['a__b__c', '__read', 'missing__', 'bad.name__read'].map(rawName => ({ rawName }));
  const { names, groups } = groupSources(idle, [kept, ...other]);
  assert.deepEqual([...names], ['media']);
  assert.deepEqual([...groups.get('')], other);
});

test('filtering leaves an escape from empty project, preview and zero-loaded views, even with DSH connections', () => {
  const data = { sessions: [{ servers: [] }] };
  const current = selectView(data, host, false, 'all', '');
  assert.equal(current.connected.length, 1);
  assert.equal(current.empty, 'empty.session');
  assert.equal(current.filtered, false);
  assert.equal(selectView(data, host, true, 'all', '').empty, 'empty.all');
  assert.equal(selectView({ sessions: [{ preview: true }] }, host, false, 'all', '').empty, 'empty.preview');
  assert.equal(selectView(data, host, false, 'connected', '').empty, undefined);
  assert.equal(selectView(data, host, false, 'connected', 'missing').empty, 'empty.filter');
  const loaded = selectView({ sessions: [{ servers: [unloaded] }] }, { loading: true }, false, 'loaded', '');
  assert.equal(loaded.empty, 'scope.noLoaded');
  assert.equal(loaded.filtered, true);
  assert.equal(loaded.showHost, false);
  const asleep = selectView({ sessions: [{ servers: [unloaded] }] }, host, false, 'all', '');
  assert.equal(asleep.empty, undefined);
  assert.equal(asleep.blocks.length, 1);
});

test('service searches stay compact; tool hits, retained registrations and matching details open directly', () => {
  const sessions = [{ servers: [{ ...idle, instructions: 'Workspace usage' }] }];
  const first = (filter, search) => selectView({ sessions }, host, false, filter, search).blocks[0]?.matches[0];
  assert.equal(first('all', ' ROUTER ').defaultOpen, false);
  assert.equal(first('loaded', 'ROUTER').defaultOpen, true);
  const tool = first('sleeping', '  ARTWORK ');
  assert.equal(tool.defaultOpen, true);
  assert.deepEqual([...tool.tools], [kept]);
  const details = first('all', 'workspace');
  assert.equal(details.defaultOpen, true);
  assert.equal(details.detailsOnly, true);
  assert.equal(details.tools.length, 0);
  assert.equal(first('loaded', 'workspace'), undefined);
  assert.equal(selectView({ sessions }, host, false, 'connected', ' FILES ').connected[0].name, 'files');
});
