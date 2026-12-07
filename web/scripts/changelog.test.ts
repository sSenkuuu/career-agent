import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatBuildLabel, getBuildInfo, shortCommit } from '../src/lib/buildInfo.ts';
import { CHANGELOG_RELEASES } from '../src/data/changelog.ts';

test('shortCommit trims and takes the first 7 characters', () => {
  assert.equal(shortCommit('  7f10413b1234567890  '), '7f10413');
  assert.equal(shortCommit(''), '');
  assert.equal(shortCommit(null), '');
});

test('getBuildInfo and formatBuildLabel format version with optional short commit', () => {
  const withCommit = getBuildInfo({ version: '0.2.0', commit: '7f10413babcdef' });
  assert.deepEqual(withCommit, { version: '0.2.0', commit: '7f10413' });
  assert.equal(formatBuildLabel(withCommit), 'v0.2.0 (7f10413)');

  const withoutCommit = getBuildInfo({ version: '0.1.1', commit: '' });
  assert.deepEqual(withoutCommit, { version: '0.1.1', commit: '' });
  assert.equal(formatBuildLabel(withoutCommit), 'v0.1.1');
});

test('CHANGELOG_RELEASES is non-empty, well-formed, and omits internal admin notes', () => {
  assert.ok(CHANGELOG_RELEASES.length >= 2);
  for (const rel of CHANGELOG_RELEASES) {
    assert.ok(rel.version.trim().length > 0);
    assert.ok(rel.summary.trim().length > 0);
    assert.ok(rel.groups.length > 0);
    for (const grp of rel.groups) {
      assert.ok(grp.items.length > 0);
      for (const item of grp.items) {
        assert.doesNotMatch(item, /\badmin\b|\/v1\/admin|broadcast|attribution/i);
      }
    }
  }
});
