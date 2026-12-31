import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { buildServerInput, parseConfigText, redactSecretText, resolveOptions, summarizeTarget } from '../core.js';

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
