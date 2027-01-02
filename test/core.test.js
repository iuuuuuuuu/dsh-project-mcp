import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { buildServerInput, isMagpieHub, parseConfigText, redactSecretText, resolveOptions, summarizeTarget } from '../core.js';

test('Magpie stdio hubs match the original executable and subcommand without exposing the project', () => {
  const args = ['mcp', 'hub', 'codex~example-test'];
  for (const command of ['magpie', '/opt/magpie.app/Contents/MacOS/magpie', 'C:\\Program Files\\Magpie\\Magpie.exe']) {
    const entry = { command, args };
    assert.equal(isMagpieHub(entry), true);
    assert.equal(summarizeTarget(entry), 'magpie mcp hub …');
  }
  const local = { type: 'stdio', command: 'magpie', args: ['mcp', 'hub', 'agent', '--token', 'hidden'] };
  assert.equal(isMagpieHub(local), true);
  assert.equal(summarizeTarget(local), 'magpie mcp hub …');
  assert.equal(isMagpieHub({ command: 'not-magpie', args }), false);
  assert.equal(isMagpieHub({ command: 'magpie', args: ['mcp', 'hub'] }), false);
  const direct = { command: 'magpie', args: ['mcp', 'search'], serverName: 'magpie', enabled_tools: ['a__search'] };
  assert.equal(isMagpieHub(direct), false);
  assert.equal(summarizeTarget(direct), 'magpie mcp search');
});

test('Magpie HTTP hubs require an exact router path on the selected transport', () => {
  const url = 'https://user:dummy@router.invalid/mcp/magpie/hub/codex~example-test?key=hidden#private';
  for (const field of ['url', 'serverUrl', 'httpUrl']) {
    const entry = { [field]: url };
    assert.equal(isMagpieHub(entry), true);
    assert.equal(buildServerInput('alias', entry, process.cwd(), resolveOptions(), 'alias').url, url);
    assert.equal(summarizeTarget(entry), 'https://router.invalid/mcp/…');
  }
  assert.equal(isMagpieHub({ url: 'http://router.invalid/mcp/magpie/hub' }), true);
  for (const suffix of ['/mcp/magpie/hub-other', '/mcp/magpie/hub/x/y', '/mcp/run/magpie', '/?next=/mcp/magpie/hub']) {
    assert.equal(isMagpieHub({ url: 'https://router.invalid' + suffix }), false);
  }
  assert.equal(isMagpieHub({ url: 'file:///mcp/magpie/hub' }), false);
  assert.equal(isMagpieHub({ url: 'invalid' }), false);
});

test('Hub detection follows the same transport precedence as the connection', () => {
  const resolve = entry => buildServerInput('alias', entry, process.cwd(), resolveOptions(), 'alias');
  const local = { type: 'stdio', command: 'node', url: 'https://router.invalid/mcp/magpie/hub' };
  assert.equal(isMagpieHub(local), false);
  assert.equal(resolve(local).transport, 'stdio');
  const remote = { type: 'http', command: 'magpie', args: ['mcp', 'hub', 'agent'] };
  assert.equal(isMagpieHub(remote), false);
  assert.equal(resolve(remote), null);
  remote.serverUrl = 'https://router.invalid/mcp/run/other';
  assert.equal(isMagpieHub(remote), false);
  assert.equal(resolve(remote).transport, 'streamable-http');
});

test('Codex reads only the MCP table including quoted names, headers and sub-tables', () => {
  const url = 'http://localhost:4100/mcp/hidden-route?from=test#tab';
  const text = [
    '[other]', 'command = "not-an-mcp-server"',
    '[mcp_servers."team.one"]', `url = "${url}" # project router`,
    'tool_timeout_sec = 2.5', 'startup_timeout_sec = 7',
    '[mcp_servers."team.one".http_headers]', 'X-Project = "example"',
    '[mcp_servers.local]', 'command = "node.exe"', 'args = ["example.js"]', 'cwd = "sub"',
    '[mcp_servers.local.env]', 'MODE = "example"',
    '[mcp_servers.off]', 'enabled = false',
  ].join('\n');
  const rows = parseConfigText(text, 'config.toml');
  assert.deepEqual(rows.map(v => v.rawKey), ['team.one', 'local', 'off']);
  const [remote, local, off] = rows.map(({ rawKey, entry }) =>
    buildServerInput(rawKey, entry, process.cwd(), resolveOptions(), rawKey));
  assert.equal(remote.url, url);
  assert.deepEqual(remote.headers, { 'X-Project': 'example' });
  assert.equal(remote.toolCallTimeoutMs, 2500);
  assert.equal(remote.startupTimeoutMs, 7000);
  assert.equal(summarizeTarget(remote), 'http://localhost:4100/mcp/…');
  assert.doesNotMatch(redactSecretText('failed: ' + url), /hidden-route|from=test/);
  assert.deepEqual(local.env, { MODE: 'example' });
  assert.deepEqual(local.args, ['example.js']);
  assert.equal(local.cwd, path.resolve('sub'));
  assert.equal(off, null);
});

test('configuration table errors cannot masquerade as deleting all servers', () => {
  for (const text of ['null', '[]', '{"mcpServers":[]}', '{"servers":false}']) {
    assert.throws(() => parseConfigText(text));
  }
  assert.throws(() => parseConfigText('mcp_servers = 5', 'config.toml'));
  assert.deepEqual(parseConfigText('{}'), []);
  assert.deepEqual(parseConfigText('[other]\nurl = "not-mcp"', 'config.toml'), []);
});
