import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hash } from '../src/content/persist.ts';

test('stylesheet text hash is stable and tells texts apart', () => {
  assert.equal(hash('a{color:red}'), hash('a{color:red}'));
  assert.notEqual(hash('a{color:red}'), hash('a{color:blue}'));
  assert.notEqual(hash(''), hash(' '));
  assert.match(hash('x'.repeat(100_000)), /^[0-9a-z]+$/);
});
