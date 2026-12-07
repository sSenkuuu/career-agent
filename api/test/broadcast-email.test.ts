import crypto from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import app, { hashClientIp } from '../src/app';
import { config } from '../src/config';
import { pool } from '../src/db';
import { broadcastMailIdle, drainBroadcastMail, webhookSecret } from '../src/saas/mail';
import { authHook } from './helpers';

// Broadcast mail draining and Brevo webhook tracking (Brevo mocked via fetch).
authHook(app);
const log = { warn: () => {} };

let n = 0;
async function user(over: { verified?: boolean; optedOut?: boolean; deleted?: boolean; email?: string } = {}) {
  const email = over.email ?? `m${++n}-${Date.now()}@example.com`;
  const { rows } = await pool.query(
    `INSERT INTO users (email, email_verified, sign_in_method, email_opt_out_at, deleted_at)
     VALUES ($1, $2, 'email', $3, $4) RETURNING id`,
    [email, over.verified ?? true, over.optedOut ? new Date() : null, over.deleted ? new Date() : null]
  );
  const token = crypto.randomBytes(32).toString('base64url');
  await pool.query(`INSERT INTO sessions (id, user_id, expires_at, ip_hash) VALUES ($1, $2, NOW() + INTERVAL '1 day', $3)`,
    [crypto.createHash('sha256').update(token).digest('hex'), rows[0].id, hashClientIp(`7.7.${++n}.7`)]);
  return { id: rows[0].id as string, email, cookie: `ca_session=${token}` };
}

async function seedBroadcast(opts: { title?: string; body?: string | null; link?: string | null; email?: boolean } = {}) {
  const { rows } = await pool.query(
    `INSERT INTO notifications (kind, title, body, link, broadcast, email)
     VALUES ('platform', $1, $2, $3, TRUE, $4) RETURNING id`,
    [opts.title ?? 'Big news', opts.body === undefined ? 'Line one.\n\nLine <two>.' : opts.body, opts.link === undefined ? '/matches' : opts.link, opts.email ?? true]
  );
  const id = rows[0].id as string;
  await pool.query(
    `INSERT INTO user_notifications (notification_id, user_id)
     SELECT $1, id FROM users WHERE deleted_at IS NULL`,
    [id]
  );
  return { id };
}

const logRows = async (id: string) => (await pool.query(`SELECT * FROM email_log WHERE notification_id = $1 ORDER BY id`, [id])).rows;

type Sent = { to: string; subject: string; html: string; text: string; headers: Record<string, string>; tags: string[] };
let calls: Sent[] = [];
let brevoStatus: number[] = [];
const realFetch = globalThis.fetch;
const origKey = config.brevoApiKey;

beforeAll(async () => {
  config.brevoApiKey = 'test-brevo-key';
  vi.stubGlobal('fetch', async (input: any, init?: any) => {
    if (!String(input).startsWith('https://api.brevo.com/')) return realFetch(input, init);
    const b = JSON.parse(init.body);
    const status = brevoStatus.shift() ?? 201;
    if (status < 300) calls.push({ to: b.to[0].email, subject: b.subject, html: b.htmlContent, text: b.textContent, headers: b.headers, tags: b.tags });
    return new Response(JSON.stringify({ messageId: `<mid-${calls.length}-${crypto.randomUUID()}@brevo>` }), { status });
  });
  await app.ready();
});
afterAll(() => { vi.unstubAllGlobals(); config.brevoApiKey = origKey; });
beforeEach(async () => {
  calls = []; brevoStatus = [];
  await pool.query('TRUNCATE users, notifications, admin_audit CASCADE');
});
afterEach(() => broadcastMailIdle());

describe('drainBroadcastMail', () => {
  it('without email flag: in-app only, Brevo never called', async () => {
    await user(); await user();
    await seedBroadcast({ email: false });
    await drainBroadcastMail(log);
    expect(calls).toHaveLength(0);
    expect((await pool.query('SELECT count(*)::int AS n FROM email_log')).rows[0].n).toBe(0);
  });

  it('mails only users who pass OK_USER: not opted out, deleted, unverified or @invalid', async () => {
    const a = await user(), b = await user();
    await user({ optedOut: true }); await user({ deleted: true }); await user({ verified: false }); await user({ email: `x${Date.now()}@invalid` });
    const r = await seedBroadcast();
    await drainBroadcastMail(log);
    expect(calls.map((c) => c.to).sort()).toEqual([a.email, b.email].sort());
    expect(calls).toHaveLength(2);
    const rows = await logRows(r.id);
    expect(rows).toHaveLength(2);
    expect(rows.every((x) => x.campaign === `broadcast_${r.id}` && x.status === 'sent' && x.provider_id)).toBe(true);
    expect((await pool.query('SELECT count(*)::int AS n FROM user_notifications WHERE notification_id = $1', [r.id])).rows[0].n).toBe(5);
  });

  it('subject is the title, the body is escaped, the button is an absolute tagged URL, unsubscribe link and one-click headers are there', async () => {
    const a = await user();
    await seedBroadcast();
    await drainBroadcastMail(log);
    const m = calls[0];
    expect(m.subject).toBe('Big news');
    expect(m.tags).toEqual(['broadcast']);
    expect(m.html).toContain('Line &lt;two&gt;.');
    expect(m.html).not.toContain('Line <two>');
    expect(m.html).toContain(`${config.webAppUrl}/matches?utm_source=email&amp;utm_medium=email&amp;utm_campaign=broadcast`);
    expect(m.text).toContain('utm_campaign=broadcast');
    expect(m.html).toContain('/v1/email/unsubscribe?token=');
    expect(m.headers['List-Unsubscribe']).toContain(encodeURIComponent(a.id));
    expect(m.headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
  });

  it('an https link to another site is left as written; no link means no button', async () => {
    await user();
    await seedBroadcast({ link: 'https://example.org/a?b=1' });
    await drainBroadcastMail(log);
    expect(calls[0].html).toContain('https://example.org/a?b=1');
    expect(calls[0].html).not.toContain('utm_campaign=broadcast');
    calls = [];
    await seedBroadcast({ link: null, title: 'No link' });
    await drainBroadcastMail(log);
    expect(calls[0].html).not.toContain('>Open</a>');
  });

  it('never double-sends: a retry, or two runs at once, mails nobody twice', async () => {
    await user(); await user(); await user();
    const r = await seedBroadcast();
    await drainBroadcastMail(log);
    expect(calls).toHaveLength(3);
    expect((await drainBroadcastMail(log)).sent).toBe(0);
    await Promise.all([drainBroadcastMail(log), drainBroadcastMail(log)]);
    expect(calls).toHaveLength(3);
    expect(await logRows(r.id)).toHaveLength(3);
    const late = await user();
    await pool.query(`INSERT INTO user_notifications (notification_id, user_id) VALUES ($1, $2)`, [r.id, late.id]);
    await pool.query(`INSERT INTO email_log (user_id, campaign, notification_id) VALUES ($1, $2, $3)`, [late.id, `broadcast_${r.id}`, r.id]);
    await drainBroadcastMail(log);
    expect(calls).toHaveLength(3);
  });

  it('an opt-out after the broadcast but before its mail is honoured', async () => {
    const a = await user(), b = await user();
    const r = await seedBroadcast({ title: 'Queued' });
    await pool.query('UPDATE users SET email_opt_out_at = now() WHERE id = $1', [b.id]);
    await drainBroadcastMail(log);
    expect(calls.map((c) => c.to)).toEqual([a.email]);
    expect(await logRows(r.id)).toHaveLength(1);
  });

  it('stops at the daily ceiling: sends what fits, the rest stays pending, the next run finishes it', async () => {
    const out = await user({ optedOut: true });
    await pool.query(`INSERT INTO email_log (user_id, campaign) SELECT $1, 'broadcast_earlier' FROM generate_series(1, 249)`, [out.id]);
    await user(); await user(); await user();
    const r = await seedBroadcast();
    await drainBroadcastMail(log);
    expect(calls).toHaveLength(1);
    expect(await logRows(r.id)).toHaveLength(1);
    await pool.query(`UPDATE email_log SET sent_at = now() - interval '25 hours' WHERE notification_id IS NULL`);
    expect((await drainBroadcastMail(log)).sent).toBe(2);
    expect(calls).toHaveLength(3);
  });

  it('a Brevo outage releases the claim (retried later); a permanent 4xx is marked failed and not retried', async () => {
    const a = await user(), b = await user();
    brevoStatus = [500, 400];
    const r = await seedBroadcast();
    await drainBroadcastMail(log);
    const rows = await logRows(r.id);
    expect(rows.map((x) => x.status)).toEqual(['failed']);
    expect(calls).toHaveLength(0);
    await drainBroadcastMail(log);
    expect(calls).toHaveLength(1);
    expect([a.email, b.email]).toContain(calls[0].to);
  });

  it('records opened and clicked from the Brevo webhook', async () => {
    await user(); await user();
    const r = await seedBroadcast();
    await drainBroadcastMail(log);
    const [first] = await logRows(r.id);
    const key = await webhookSecret();
    const post = (body: unknown) => app.inject({ method: 'POST', url: `/v1/email/webhook?key=${key}`, headers: { 'content-type': 'application/json' }, payload: JSON.stringify(body) });
    expect((await post([{ event: 'opened', 'message-id': first.provider_id }])).statusCode).toBe(200);
    expect((await post({ event: 'click', 'message-id': first.provider_id })).statusCode).toBe(200);
    const rows = await pool.query(`SELECT opened_at, clicked_at FROM email_log WHERE id = $1`, [first.id]);
    expect(rows.rows[0].opened_at).toBeTruthy();
    expect(rows.rows[0].clicked_at).toBeTruthy();
  });
});
