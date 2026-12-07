import crypto from 'node:crypto';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import app, { hashClientIp } from '../src/app';
import { pool } from '../src/db';
import { notifyMatchAlert, notifyUser } from '../src/saas/notifications';
import { authHook } from './helpers';

authHook(app);
const json = { origin: 'http://localhost:5173', 'content-type': 'application/json' };

let n = 0;
type U = { id: string; email: string; cookie: string };
async function user(email = `u${++n}-${Date.now()}@example.com`): Promise<U> {
  const { rows } = await pool.query(`INSERT INTO users (email, email_verified, sign_in_method) VALUES ($1, TRUE, 'email') RETURNING id`, [email]);
  const token = crypto.randomBytes(32).toString('base64url');
  await pool.query(
    `INSERT INTO sessions (id, user_id, expires_at, ip_hash) VALUES ($1, $2, NOW() + INTERVAL '1 day', $3)`,
    [crypto.createHash('sha256').update(token).digest('hex'), rows[0].id, hashClientIp(`8.8.${++n}.7`)]
  );
  return { id: rows[0].id, email, cookie: `ca_session=${token}` };
}
const as = (u: U | null, method: 'GET' | 'POST' | 'DELETE', url: string, body?: unknown) =>
  app.inject({ method, url, headers: { ...json, ...(u ? { cookie: u.cookie } : {}) }, payload: body === undefined ? undefined : JSON.stringify(body) });
async function seedBroadcast(body: { title?: string; body?: string; link?: string }) {
  const { rows } = await pool.query(`INSERT INTO notifications (kind, title, body, link, broadcast) VALUES ('platform', $1, $2, $3, TRUE) RETURNING id`, [body.title ?? 'Hello', body.body ?? null, body.link ?? null]);
  await pool.query(`INSERT INTO user_notifications (notification_id, user_id) SELECT $1, id FROM users WHERE deleted_at IS NULL`, [rows[0].id]);
  return { id: rows[0].id };
}

beforeAll(async () => {
  await app.ready();
});
beforeEach(async () => {
  await pool.query('TRUNCATE users, notifications, admin_audit CASCADE');
});

describe('user routes', () => {
  it('needs a session', async () => {
    for (const [m, url] of [['GET', '/v1/notifications'], ['GET', '/v1/notifications/unread-count'], ['POST', '/v1/notifications/read-all'], ['POST', `/v1/notifications/${crypto.randomUUID()}/viewed`]] as const) {
      expect((await as(null, m, url)).statusCode, `${m} ${url}`).toBe(401);
    }
  });

  it('lists newest first with the unread count, and marks viewed, clicked and all read', async () => {
    const a = await user();
    await notifyUser(a.id, { kind: 'suggestion', title: 'Older' });
    await new Promise((r) => setTimeout(r, 5));
    await notifyUser(a.id, { kind: 'alert', title: 'Newer', body: 'b', link: '/matches' });
    await notifyUser(a.id, { kind: 'alert', title: 'Newest' });

    const list = (await as(a, 'GET', '/v1/notifications')).json();
    expect(list.unread).toBe(3);
    expect(list.notifications.map((x: any) => x.title)).toEqual(['Newest', 'Newer', 'Older']);
    expect(list.notifications[1]).toMatchObject({ kind: 'alert', body: 'b', link: '/matches', viewed_at: null, clicked_at: null });
    expect((await as(a, 'GET', '/v1/notifications/unread-count')).json()).toEqual({ unread: 3 });

    const [newest, newer] = list.notifications;
    expect((await as(a, 'POST', `/v1/notifications/${newest.id}/viewed`)).statusCode).toBe(204);
    expect((await as(a, 'POST', `/v1/notifications/${newest.id}/viewed`)).statusCode).toBe(204); // idempotent
    expect((await as(a, 'GET', '/v1/notifications/unread-count')).json()).toEqual({ unread: 2 });

    expect((await as(a, 'POST', `/v1/notifications/${newer.id}/clicked`)).statusCode).toBe(204); // a click is a view too
    const row = (await as(a, 'GET', '/v1/notifications')).json().notifications.find((x: any) => x.id === newer.id);
    expect(row.viewed_at).toBeTruthy();
    expect(row.clicked_at).toBeTruthy();
    expect((await as(a, 'GET', '/v1/notifications/unread-count')).json()).toEqual({ unread: 1 });

    expect((await as(a, 'POST', '/v1/notifications/read-all')).json()).toMatchObject({ updated: 1, unread: 0 });
    expect((await as(a, 'GET', '/v1/notifications/unread-count')).json()).toEqual({ unread: 0 });

    const del = await as(a, 'DELETE', '/v1/notifications');
    expect(del.statusCode).toBe(200);
    expect(del.json()).toEqual({ deleted: 3, unread: 0 });
    expect((await as(a, 'GET', '/v1/notifications')).json()).toEqual({ notifications: [], unread: 0 });
  });

  it('pages with limit and before', async () => {
    const a = await user();
    for (const t of ['one', 'two', 'three']) { await notifyUser(a.id, { kind: 'alert', title: t }); await new Promise((r) => setTimeout(r, 5)); }
    const first = (await as(a, 'GET', '/v1/notifications?limit=2')).json();
    expect(first.notifications.map((x: any) => x.title)).toEqual(['three', 'two']);
    const next = (await as(a, 'GET', `/v1/notifications?limit=2&before=${encodeURIComponent(first.notifications[1].created_at)}`)).json();
    expect(next.notifications.map((x: any) => x.title)).toEqual(['one']);
    expect((await as(a, 'GET', '/v1/notifications?before=nope')).statusCode).toBe(400);
  });

  it("never shows or changes another user's state", async () => {
    const a = await user(), b = await user();
    await notifyUser(a.id, { kind: 'alert', title: 'For A' });
    const id = (await as(a, 'GET', '/v1/notifications')).json().notifications[0].id;

    expect((await as(b, 'GET', '/v1/notifications')).json()).toEqual({ notifications: [], unread: 0 });
    expect((await as(b, 'POST', `/v1/notifications/${id}/viewed`)).statusCode).toBe(404);
    expect((await as(b, 'POST', `/v1/notifications/${id}/clicked`)).statusCode).toBe(404);
    expect((await as(b, 'POST', '/v1/notifications/read-all')).json().updated).toBe(0);
    expect((await as(b, 'POST', '/v1/notifications/not-a-uuid/viewed')).statusCode).toBe(404);
    expect((await as(a, 'GET', '/v1/notifications/unread-count')).json()).toEqual({ unread: 1 }); // A's row is untouched
  });
});


afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.VAPID_PUBLIC_KEY;
  delete process.env.VAPID_PRIVATE_KEY;
});

describe('match alert coalescing and cooldown', () => {
  it('updates existing unread alert in place instead of stacking, and respects cooldown after read', async () => {
    const a = await user();

    expect(await notifyMatchAlert(a.id, { title: '2 new matches', body: 'First batch', link: '/matches' })).toBe('inserted');
    expect(await notifyMatchAlert(a.id, { title: '5 new matches', body: 'Updated batch', link: '/matches' })).toBe('coalesced');

    const list = (await as(a, 'GET', '/v1/notifications')).json();
    expect(list.unread).toBe(1);
    expect(list.notifications).toHaveLength(1);
    expect(list.notifications[0]).toMatchObject({ kind: 'alert', title: '5 new matches', body: 'Updated batch', link: '/matches' });

    // Mark as read, then verify cooldown skips immediate follow-up
    await as(a, 'POST', '/v1/notifications/read-all');
    expect(await notifyMatchAlert(a.id, { title: '1 new match', body: 'Immediate', link: '/matches' })).toBe('skipped');
    expect((await as(a, 'GET', '/v1/notifications/unread-count')).json()).toEqual({ unread: 0 });

    // With cooldown elapsed (0ms), inserts a fresh unread alert
    expect(await notifyMatchAlert(a.id, { title: '3 new matches', body: 'Later batch', link: '/matches' }, undefined, 0)).toBe('inserted');
    expect((await as(a, 'GET', '/v1/notifications/unread-count')).json()).toEqual({ unread: 1 });
  });

  it('keeps unread admin broadcasts pinned above newer or coalesced match alerts', async () => {
    const a = await user();
    await seedBroadcast({ title: 'Platform Update', body: 'New feature', link: '/pricing' });
    await new Promise((r) => setTimeout(r, 10));
    await notifyMatchAlert(a.id, { title: '2 new matches', body: 'Batch 1', link: '/matches' });
    await notifyMatchAlert(a.id, { title: '4 new matches', body: 'Batch 2', link: '/matches' });

    const list = (await as(a, 'GET', '/v1/notifications')).json();
    expect(list.notifications.map((n: any) => n.title)).toEqual(['Platform Update', '4 new matches']);
  });
});

