import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('plugin manager resolves the packaged icon and localized metadata', () => {
  const { name } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const icon = new URL(import.meta.resolve(`${name}/icon`));
  assert.match(readFileSync(icon, 'utf8'), /<svg\b/);
  for (const lang of ['zh', 'en']) {
    const file = new URL(import.meta.resolve(`${name}/locale/${lang}.json`));
    const { meta } = JSON.parse(readFileSync(file, 'utf8'));
    assert.ok(meta.title.trim());
    assert.ok(meta.description.trim());
  }
});
