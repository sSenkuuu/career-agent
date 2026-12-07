import crypto from 'node:crypto';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import app, { hashClientIp } from '../src/app';
import { pool } from '../src/db';

const ORIGIN = 'http://localhost:5173';
const json = { origin: ORIGIN, 'content-type': 'application/json' };
const UA = 'Mozilla/5.0 (X11; Linux x86_64) Firefox/120.0';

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
const call = (u: U | null, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, body?: unknown, extra: Record<string, string> = {}) =>
  app.inject({ method, url, headers: { ...json, 'user-agent': UA, ...extra, ...(u ? { cookie: u.cookie } : {}) }, payload: body === undefined ? undefined : JSON.stringify(body) });

async function mk(opts: { note?: string; days?: number; expires_at?: string; max_redemptions?: number; active?: boolean } = {}) {
  const code = crypto.randomBytes(7).toString('base64url').slice(0, 10);
  const { rows } = await pool.query(
    `INSERT INTO referral_links (code, note, plan, days, expires_at, max_redemptions, active)
     VALUES ($1, $2, 'pro', $3, $4, $5, $6) RETURNING id, code`,
    [code, opts.note ?? 'reddit post', opts.days ?? 14, opts.expires_at ?? null, opts.max_redemptions ?? null, opts.active ?? true]
  );
  return rows[0] as { id: string; code: string };
}

beforeAll(async () => {
  await app.ready();
});
beforeEach(async () => {
  await pool.query('TRUNCATE users, admin_audit, subscriptions, referral_links CASCADE');
});

describe('referral links', () => {
  it('counts a click once per visitor in 30 minutes, ignores bots, and exposes only days and plan', async () => {
    const { code } = await mk({ days: 7 });
    const v = await call(null, 'GET', `/v1/ref/${code}`);
    expect(v.json()).toEqual({ valid: true, days: 7, plan: 'pro' });
    await call(null, 'GET', `/v1/ref/${code}`);
    await call(null, 'GET', `/v1/ref/${code}`, undefined, { 'user-agent': 'Slackbot-LinkExpanding 1.0' });
    expect((await pool.query('SELECT COUNT(*)::int AS n FROM referral_clicks')).rows[0].n).toBe(1);
    await pool.query(`UPDATE referral_clicks SET at = now() - interval '31 minutes'`);
    await call(null, 'GET', `/v1/ref/${code}`);
    expect((await pool.query('SELECT COUNT(*)::int AS n FROM referral_clicks')).rows[0].n).toBe(2);
    expect(v.body).not.toMatch(/note|reddit|owner|email/);
    expect((await call(null, 'GET', '/v1/ref/nope')).json()).toEqual({ valid: false });
    expect((await call(null, 'GET', '/v1/ref/abcdefghij')).json()).toEqual({ valid: false });
  });

  it('redeem grants an active pass for N days, once per user', async () => {
    const { code } = await mk({ days: 14 });
    const u = await user();
    const r = await call(u, 'POST', `/v1/ref/${code}/redeem`, {});
    expect(r.statusCode).toBe(200);
    const s = (await pool.query(`SELECT provider, status, plan, amount, once, current_period_end - now() AS left FROM subscriptions WHERE user_id = $1`, [u.id])).rows[0];
    expect(s).toMatchObject({ provider: 'admin', status: 'active', plan: 'pro', amount: 0, once: true });
    expect(s.left.days).toBeGreaterThanOrEqual(13);
    expect((await call(u, 'GET', '/v1/auth/session')).json().subscription).toMatchObject({ plan: 'pro', status: 'active' });
    const again = await call(u, 'POST', `/v1/ref/${code}/redeem`, {});
    expect(again.statusCode).toBe(409);
    expect(again.json().error).toMatch(/already used/);
    const other = (await mk({ days: 5 })).code;
    expect((await call(u, 'POST', `/v1/ref/${other}/redeem`, {})).statusCode).toBe(409); // one referral pass per user ever
    expect((await call(null, 'POST', `/v1/ref/${code}/redeem`, {})).statusCode).toBe(401);
    expect((await pool.query('SELECT COUNT(*)::int AS n FROM subscriptions WHERE user_id = $1', [u.id])).rows[0].n).toBe(1);
  });

  it('refuses expired, inactive, maxed and unknown links', async () => {
    const past = await mk({ expires_at: new Date(Date.now() + 60_000).toISOString() });
    await pool.query(`UPDATE referral_links SET expires_at = now() - interval '1 minute' WHERE code = $1`, [past.code]);
    expect((await call(await user(), 'POST', `/v1/ref/${past.code}/redeem`, {})).statusCode).toBe(409);
    expect((await call(null, 'GET', `/v1/ref/${past.code}`)).json()).toEqual({ valid: false });

    const off = await mk();
    await pool.query('UPDATE referral_links SET active = FALSE WHERE code = $1', [off.code]);
    expect((await call(await user(), 'POST', `/v1/ref/${off.code}/redeem`, {})).statusCode).toBe(409);

    const one = await mk({ max_redemptions: 1 });
    expect((await call(await user(), 'POST', `/v1/ref/${one.code}/redeem`, {})).statusCode).toBe(200);
    const late = await call(await user(), 'POST', `/v1/ref/${one.code}/redeem`, {});
    expect(late.statusCode).toBe(409);
    expect(late.json().error).toMatch(/limit/);
    expect((await call(await user(), 'POST', '/v1/ref/doesnotexist/redeem', {})).statusCode).toBe(404);
  });

  it('never grants a user who has a paid plan', async () => {
    const { code } = await mk();
    const u = await user();
    await pool.query(
      `INSERT INTO subscriptions (user_id, provider, provider_subscription_id, plan, status, interval, currency, amount, current_period_end)
       VALUES ($1, 'razorpay', 'sub_1', 'pro', 'canceled', 'month', 'INR', 299, now() - interval '5 days')`, [u.id]
    );
    const r = await call(u, 'POST', `/v1/ref/${code}/redeem`, {});
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toMatch(/paid plan/);
    expect((await pool.query(`SELECT COUNT(*)::int AS n FROM subscriptions WHERE user_id = $1 AND provider = 'admin'`, [u.id])).rows[0].n).toBe(0);
  });

  it('counts redemptions and conversions in DB', async () => {
    const { id, code } = await mk();
    const a = await user('a@example.com');
    const b = await user('b@example.com');
    await call(null, 'GET', `/v1/ref/${code}`);
    await call(a, 'POST', `/v1/ref/${code}/redeem`, {});
    await call(b, 'POST', `/v1/ref/${code}/redeem`, {});
    const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM referral_redemptions WHERE link_id = $1', [id]);
    expect(rows[0].n).toBe(2);
  });
});

describe('user invite links (AI credits)', () => {
  const mine = async (u: U) => (await call(u, 'GET', '/v1/referrals/mine')).json();
  const bonus = async (id: string) => (await pool.query(`SELECT COALESCE(SUM(quarters), 0)::int / 4 AS c FROM ai_bonus_credits WHERE user_id = $1 AND expires_at > now()`, [id])).rows[0].c as number;
  const redeem = (u: U, code: string) => call(u, 'POST', `/v1/ref/${code}/redeem`, {});

  it('makes a stable link per user, lazily, and needs sign-in', async () => {
    const u = await user();
    expect((await call(null, 'GET', '/v1/referrals/mine')).statusCode).toBe(401);
    const a = await mine(u);
    expect(a).toMatchObject({ invited: 0, joined: 0, credits_earned: 0, invitee_credits: 20, inviter_credits: 20, cap_credits: 50 });
    expect((await mine(u)).code).toBe(a.code);
    expect((await call(null, 'GET', `/v1/ref/${a.code}`)).json()).toEqual({ valid: true, credits: 20, by_friend: true });
    expect((await mine(u)).invited).toBe(1);
  });

  it('gives both sides 20 spendable credits, no subscription, audited', async () => {
    const inviter = await user();
    const { code } = await mine(inviter);
    const friend = await user('friend@example.com');
    expect((await redeem(friend, code)).json()).toMatchObject({ ok: true, credits: 20, by_friend: true });
    expect(await bonus(friend.id)).toBe(20);
    expect(await bonus(inviter.id)).toBe(20);
    expect((await pool.query('SELECT COUNT(*)::int AS n FROM subscriptions')).rows[0].n).toBe(0);
    const s = (await call(friend, 'GET', '/v1/auth/session')).json();
    expect(s.subscription.plan).toBe('free');
    expect(s.usage.credits.bonus).toBe(20); // on top of the free pool, spendable without a paid plan
    expect(await mine(inviter)).toMatchObject({ joined: 1, credits_earned: 20 });
    expect((await pool.query(`SELECT 1 FROM admin_audit WHERE action = 'referral_reward' AND target = $1`, [inviter.id])).rowCount).toBe(1);
  });

  it('refuses self referral and a second referral; a paid invitee just gets the credits', async () => {
    const inviter = await user();
    const { code } = await mine(inviter);
    expect((await redeem(inviter, code)).statusCode).toBe(409);
    const friend = await user();
    expect((await redeem(friend, code)).statusCode).toBe(200);
    expect((await redeem(friend, (await mine(await user())).code)).statusCode).toBe(409);
    const payer = await user();
    await pool.query(
      `INSERT INTO subscriptions (user_id, provider, provider_subscription_id, plan, status, interval, currency, amount, current_period_end)
       VALUES ($1, 'razorpay', 'sub_x', 'pro', 'active', 'month', 'INR', 149, now() + interval '5 days')`, [payer.id]
    );
    expect((await redeem(payer, code)).statusCode).toBe(200);
    expect(await bonus(payer.id)).toBe(20);
  });

  it('a paid user is credited as an inviter', async () => {
    const inviter = await user();
    await pool.query(
      `INSERT INTO subscriptions (user_id, provider, provider_subscription_id, plan, status, interval, currency, amount, current_period_end)
       VALUES ($1, 'razorpay', 'sub_i', 'pro', 'active', 'month', 'INR', 299, now() + interval '5 days')`, [inviter.id]
    );
    await redeem(await user(), (await mine(inviter)).code);
    expect(await bonus(inviter.id)).toBe(20);
  });

  it('caps the inviter at 50 credits earned, topping up exactly; the invitee still gets 20', async () => {
    const inviter = await user();
    const { code } = await mine(inviter);
    const friends = [await user(), await user(), await user(), await user()];
    for (const f of friends) expect((await redeem(f, code)).statusCode).toBe(200);
    expect(await mine(inviter)).toMatchObject({ joined: 4, credits_earned: 50 });
    expect(await bonus(inviter.id)).toBe(50);
    expect(await bonus(friends[3].id)).toBe(20);
    expect((await pool.query(`SELECT reward_status, reward_credits FROM referral_redemptions WHERE user_id = $1`, [friends[2].id])).rows[0]).toEqual({ reward_status: 'granted', reward_credits: 10 });
    expect((await pool.query(`SELECT reward_status FROM referral_redemptions WHERE user_id = $1`, [friends[3].id])).rows[0].reward_status).toBe('capped');
  });

  it('gives the inviter nothing for the same network, a throwaway address or a lookalike address', async () => {
    const inviter = await user('jane.doe@gmail.com');
    const { code } = await mine(inviter);
    await pool.query(`INSERT INTO sessions (id, user_id, expires_at, ip_hash) VALUES ('s-net', $1, now() + interval '1 day', $2)`, [inviter.id, hashClientIp('127.0.0.1')]);
    const status = async (f: U) => {
      expect((await redeem(f, code)).statusCode).toBe(200);
      return (await pool.query('SELECT reward_status FROM referral_redemptions WHERE user_id = $1', [f.id])).rows[0].reward_status;
    };
    expect(await status(await user('pal@example.com'))).toBe('same_network');
    await pool.query(`DELETE FROM sessions WHERE id = 's-net'`);
    expect(await status(await user('x@mailinator.com'))).toBe('disposable_email');
    expect(await status(await user('janedoe+2@gmail.com'))).toBe('self');
    expect(await bonus(inviter.id)).toBe(0);
    expect(await mine(inviter)).toMatchObject({ joined: 3, credits_earned: 0 });
  });

  it('maps an old ?ref= code to its owner\'s new link', async () => {
    const inviter = await user();
    await pool.query(`UPDATE users SET referral_code = 'abcd2345' WHERE id = $1`, [inviter.id]);
    expect((await call(null, 'GET', '/v1/ref/abcd2345')).json()).toMatchObject({ valid: true, by_friend: true });
    expect((await redeem(await user(), 'abcd2345')).statusCode).toBe(200);
    expect(await bonus(inviter.id)).toBe(20);
  });
});
