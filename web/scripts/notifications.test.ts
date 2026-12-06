import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isBroadcast, latestUnreadBroadcast, linkTarget, markedRead, timeAgo, unreadIn } from '../src/lib/notifications.ts';

const n = (id: string, viewed: string | null = null) => ({ id, kind: 'alert', title: id, body: '', link: null, created_at: '2026-11-01T00:00:00Z', viewed_at: viewed, clicked_at: null }) as never;

test('only a path or an https URL is a link', () => {
  assert.deepEqual(linkTarget('/matches'), { kind: 'path', href: '/matches' });
  assert.deepEqual(linkTarget('https://careeragent.fyi/status'), { kind: 'url', href: 'https://careeragent.fyi/status' });
  for (const bad of ['//evil.example', 'http://x.example', 'javascript:alert(1)', '/a b', '', null]) assert.equal(linkTarget(bad), null, String(bad));
});

test('reading one notification sets viewed (and clicked when opened) on that one only', () => {
  const list = markedRead([n('a'), n('b')], 'a', true, '2026-11-02T00:00:00Z') as { id: string; viewed_at: string | null; clicked_at: string | null }[];
  assert.equal(list[0].viewed_at, '2026-11-02T00:00:00Z');
  assert.equal(list[0].clicked_at, '2026-11-02T00:00:00Z');
  assert.equal(list[1].viewed_at, null);
  assert.equal(unreadIn(list as never), 1);
  assert.equal((markedRead([n('a')], 'a', false) as { clicked_at: string | null }[])[0].clicked_at, null);
});

test('time ago', () => {
  const now = Date.parse('2026-11-30T12:00:00Z');
  assert.equal(timeAgo('2026-11-30T11:59:40Z', now), 'just now');
  assert.equal(timeAgo('2026-11-30T11:15:00Z', now), '45m ago');
  assert.equal(timeAgo('2026-11-30T05:00:00Z', now), '7h ago');
  assert.equal(timeAgo('2026-11-27T12:00:00Z', now), '3d ago');
});

test('isBroadcast and latestUnreadBroadcast pick the newest unread admin broadcast', () => {
  const mk = (id: string, kind: 'alert' | 'platform' | 'suggestion', created_at: string, viewed_at: string | null = null, broadcast?: boolean) =>
    ({ id, kind, broadcast, title: id, body: '', link: null, created_at, viewed_at, clicked_at: null });
  const alert = mk('a1', 'alert', '2026-12-05T00:00:00Z');
  const olderBroadcast = mk('b1', 'platform', '2026-12-01T00:00:00Z');
  const newerBroadcast = mk('b2', 'alert', '2026-12-04T00:00:00Z', null, true);
  const readBroadcast = mk('b3', 'platform', '2026-12-06T00:00:00Z', '2026-12-06T01:00:00Z');

  assert.equal(isBroadcast(alert), false);
  assert.equal(isBroadcast(olderBroadcast), true);
  assert.equal(isBroadcast(newerBroadcast), true);

  assert.equal(latestUnreadBroadcast([alert, olderBroadcast, newerBroadcast, readBroadcast])?.id, 'b2');
  assert.equal(latestUnreadBroadcast([alert, olderBroadcast, newerBroadcast, readBroadcast], ['b2'])?.id, 'b1');
  assert.equal(latestUnreadBroadcast([alert, readBroadcast]), null);
});
