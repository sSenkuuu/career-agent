import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { markExtensionSeen, resetExtensionSeenForTest, trackExtensionApplications } from '../src/lib/extensionBridge.ts';
import { getEventQueueForTest, resetTrackingStateForTest } from '../src/lib/track.ts';

beforeEach(() => {
  resetTrackingStateForTest();
  resetExtensionSeenForTest();
});

test('extension events: seen once per session with version; apply/autofill carry only the platform', async () => {
  markExtensionSeen('1.4.2');
  markExtensionSeen('1.4.2');
  trackExtensionApplications([{ status: 'APPLIED', atsProvider: 'greenhouse' }, { status: 'SAVED', atsProvider: undefined }]);
  const q = getEventQueueForTest();
  assert.deepEqual(q.map((e) => e.name), ['extension_seen', 'extension_apply', 'extension_autofill']);
  assert.deepEqual(q[0].props, { version: '1.4.2' });
  assert.deepEqual(q[1].props, { ats: 'greenhouse' });
});
