import crypto from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { config } from '../config';
import { hashClientIp } from '../app';
import { pool } from '../db';
import { checkRateLimit } from '../redis';
import { CREDITS_PRO } from './credits';
import type { PaidPlan } from './billing';
import type { Pool, PoolClient } from 'pg';

async function grantAdminPass(q: Pool | PoolClient, userId: string, days: number, idPrefix = 'admin', plan: PaidPlan = 'pro'): Promise<{ extended: boolean; subscriptionId: string }> {
  const extended = await q.query(
    `UPDATE subscriptions SET current_period_end = current_period_end + make_interval(days => $2::int), updated_at = now()
     WHERE id = (SELECT id FROM subscriptions WHERE user_id = $1 AND provider = 'admin' AND plan = $3 AND status = 'active'
                 AND current_period_end > now() ORDER BY current_period_end DESC LIMIT 1)
     RETURNING id`,
    [userId, days, plan]
  );
  if (extended.rowCount) return { extended: true, subscriptionId: extended.rows[0].id };
  const ins = await q.query(
    `INSERT INTO subscriptions (user_id, provider, provider_subscription_id, plan, status, interval, currency, amount,
       current_period_start, current_period_end, cancel_at_period_end, once, credits)
     VALUES ($1, 'admin', $2, $4, 'active', 'month', 'INR', 0, now(),
       GREATEST(now(), COALESCE((SELECT MAX(current_period_end) FROM subscriptions WHERE user_id = $1 AND status = 'active'), now()))
         + make_interval(days => $3::int), TRUE, TRUE, $5) RETURNING id`,
    [userId, `${idPrefix}_${crypto.randomUUID()}`, days, plan, CREDITS_PRO]
  );
  return { extended: false, subscriptionId: ins.rows[0].id };
}
import { clientIp, requireUser, SaasError } from './session';

/**
 * Owner-made referral links (migration 0041) and every user's friend link (0042). The owner puts
 * `${WEB_APP_URL}/r/<code>` in a post; the web page calls GET /v1/ref/:code (counts a click) and, signed in,
 * POST /v1/ref/:code/redeem, which grants a pass through the same code as the admin grant (grantAdminPass); a friend link (kind 'user') grants AI credits instead.
 * Admin management lives in career-agent-ops. One referral pass per user ever (referral_redemptions.user_id is unique).
 */
const CLICK_DEDUPE_MIN = 30;
const BOT_UA = /bot|crawl|spider|preview|facebookexternalhit|slack|discord|telegram|whatsapp|curl|wget|python|node-fetch|headless/i;
const uaClass = (ua: unknown) => (typeof ua !== 'string' || BOT_UA.test(ua) ? 'bot' : /mobile|android|iphone/i.test(ua) ? 'mobile' : 'desktop');
const newCode = () => crypto.randomBytes(7).toString('base64url'); // 10 chars, 56 bits
const envInt = (name: string, fallback: number) => {
  const n = Number(process.env[name]);
  return process.env[name] && Number.isInteger(n) && n >= 0 ? n : fallback;
};
const inviteeCredits = () => envInt('REFERRAL_INVITEE_CREDITS', 20);
const inviterCredits = () => envInt('REFERRAL_INVITER_CREDITS', 20);
const inviterCapCredits = () => envInt('REFERRAL_INVITER_CAP_CREDITS', 50);
const bonusDays = () => envInt('REFERRAL_BONUS_DAYS', 60); // friend credits expire like the old invite credits did

/** Lowercase, +tag stripped, and for Gmail the dots too (and googlemail.com is gmail.com). */
function normalizeEmail(email: string): string {
  const [local, domain] = email.trim().toLowerCase().split('@');
  const d = domain === 'googlemail.com' ? 'gmail.com' : domain;
  const l = local.split('+')[0];
  return `${d === 'gmail.com' ? l.replace(/\./g, '') : l}@${d}`;
}

/** Bonus AI credits (spent after the monthly pool, spendable on Free), the same ai_bonus_credits rows the old invite used. */
const grantCredits = (q: Q2, userId: string, credits: number, reason: string) =>
  q.query(`INSERT INTO ai_bonus_credits (user_id, quarters, reason, expires_at) VALUES ($1, $2::int, $3, now() + make_interval(days => $4::int))`,
    [userId, credits * 4, reason, bonusDays()]);
type Q2 = { query: (sql: string, params?: unknown[]) => Promise<unknown> };
// ponytail: a short list of the common throwaway domains; swap for a maintained list if abuse shows up.
const DISPOSABLE = new Set(['mailinator.com', 'guerrillamail.com', 'sharklasers.com', '10minutemail.com', 'tempmail.com', 'temp-mail.org', 'yopmail.com',
  'trashmail.com', 'getnada.com', 'throwawaymail.com', 'dispostable.com', 'maildrop.cc', 'fakeinbox.com', 'mailnesia.com', 'mintemail.com']);
const CODE_RE = /^[A-Za-z0-9_-]{6,32}$/;

async function limited(request: FastifyRequest, bucket: string, max: number) {
  const ok = await checkRateLimit(hashClientIp(clientIp(request)), max, 60, bucket).catch(() => true); // fails open, like the rest
  if (!ok) throw new SaasError(429, 'rate_limited', 'Too many requests. Please try again in a minute.', 60);
}

const LINK_COLS = 'id, code, note, plan, days, max_redemptions, expires_at, active, created_by, created_at';
const urlOf = (code: string) => `${config.webAppUrl}/invite/${code}`;

/** The user's own invite link code, made on first use (one per user, the code never changes). */
async function ensureUserLink(userId: string): Promise<string> {
  await pool.query(
    `INSERT INTO referral_links (code, note, plan, days, kind, owner_user_id, created_by)
     VALUES ($1, 'user invite', 'pro', 0, 'user', $2, 'user') ON CONFLICT (owner_user_id) WHERE owner_user_id IS NOT NULL DO NOTHING`,
    [newCode(), userId]
  );
  return (await pool.query('SELECT code FROM referral_links WHERE owner_user_id = $1', [userId])).rows[0].code;
}

/** An old `?ref=` invite code (users.referral_code, the retired give-20-get-20 system) maps to its owner's new link; anything else is returned as is. */
async function resolveCode(code: string): Promise<string> {
  if (!/^[0-9a-z]{7,8}$/.test(code)) return code;
  if ((await pool.query('SELECT 1 FROM referral_links WHERE code = $1', [code])).rowCount) return code;
  const u = (await pool.query('SELECT id FROM users WHERE referral_code = $1 AND deleted_at IS NULL', [code])).rows[0];
  return u ? ensureUserLink(u.id) : code;
}

export async function referralLinkRoutes(app: FastifyInstance) {
  // ------------------------------------------------------------------ public
  app.get('/v1/ref/:code', async (request, reply) => {
    await limited(request, 'ref', 60);
    reply.header('Cache-Control', 'no-store');
    const raw = (request.params as { code: string }).code;
    if (!CODE_RE.test(raw)) return { valid: false };
    const code = await resolveCode(raw);
    const { rows } = await pool.query(
      `SELECT id, plan, days, kind FROM referral_links WHERE code = $1 AND active AND (expires_at IS NULL OR expires_at > now())`, [code]
    );
    const l = rows[0];
    if (!l) return { valid: false };
    const cls = uaClass(request.headers['user-agent']);
    if (cls !== 'bot') {
      // The same visitor (ip hash) inside 30 minutes counts once.
      await pool.query(
        `INSERT INTO referral_clicks (link_id, ip_hash, ua_class)
         SELECT $1, $2, $3 WHERE NOT EXISTS (
           SELECT 1 FROM referral_clicks WHERE link_id = $1 AND ip_hash = $2 AND at > now() - make_interval(mins => $4::int))`,
        [l.id, hashClientIp(clientIp(request)), cls, CLICK_DEDUPE_MIN]
      );
    }
    return l.kind === 'user' ? { valid: true, credits: inviteeCredits(), by_friend: true } : { valid: true, days: l.days, plan: l.plan };
  });

  app.post('/v1/ref/:code/redeem', async (request) => {
    const user = await requireUser(request);
    await limited(request, 'ref-redeem', 30);
    const code = CODE_RE.test((request.params as { code: string }).code) ? await resolveCode((request.params as { code: string }).code) : '';
    const ipHash = hashClientIp(clientIp(request));
    const client = await pool.connect();
    let reward: { owner: string; status: string; credits: number } | null = null;
    try {
      await client.query('BEGIN');
      const { rows } = CODE_RE.test(code)
        ? await client.query(`SELECT id, plan, days, max_redemptions, expires_at, active, kind, owner_user_id FROM referral_links WHERE code = $1 FOR UPDATE`, [code])
        : { rows: [] };
      const l = rows[0];
      if (!l) throw new SaasError(404, 'not_found', 'This invite link is not valid.');
      if (!l.active || (l.expires_at && new Date(l.expires_at) <= new Date())) throw new SaasError(409, 'conflict', 'This invite link has expired.');
      if (l.owner_user_id === user.id) throw new SaasError(409, 'conflict', 'You cannot use your own invite link. Share it with a friend.');
      const friend = l.kind === 'user';
      const [done, paid, used] = await Promise.all([
        client.query('SELECT 1 FROM referral_redemptions WHERE user_id = $1', [user.id]),
        client.query(`SELECT 1 FROM subscriptions WHERE user_id = $1 AND provider <> 'admin' AND status <> 'created' LIMIT 1`, [user.id]),
        client.query('SELECT COUNT(*)::int AS n FROM referral_redemptions WHERE link_id = $1', [l.id]),
      ]);
      if (done.rowCount) throw new SaasError(409, 'conflict', 'You have already used an invite link. Each account can use one.');
      if (paid.rowCount && !friend) throw new SaasError(409, 'conflict', 'This invite is for new members. Your account already has a paid plan.');
      if (l.max_redemptions != null && used.rows[0].n >= l.max_redemptions) throw new SaasError(409, 'conflict', 'This invite link has reached its limit.');
      let granted = { subscriptionId: null as string | null }, rewardStatus: string | null = null, rewardCredits = 0;
      if (!friend) {
        if (l.days < 1) throw new SaasError(409, 'conflict', 'This invite link is not giving access right now.');
        granted = await grantAdminPass(client, user.id, l.days);
      } else {
        // Friend link: both sides get AI credits. The invitee's are not conditional; the inviter's are withheld (and the reason
        // recorded) for the same network, a throwaway address, a lookalike of their own address, a deleted inviter or once they
        // have earned the cap. The locked link row serialises these checks.
        if (inviteeCredits() > 0) await grantCredits(client, user.id, inviteeCredits(), 'referred');
        const inviter = (await client.query('SELECT email FROM users WHERE id = $1 AND deleted_at IS NULL', [l.owner_user_id])).rows[0];
        const me = (await client.query('SELECT email FROM users WHERE id = $1', [user.id])).rows[0];
        const sameNet = (await client.query(
          `SELECT 1 FROM sessions WHERE user_id = $1 AND ip_hash = $2 AND created_at > now() - interval '30 days' LIMIT 1`, [l.owner_user_id, ipHash]
        )).rowCount! > 0;
        const earned = (await client.query(`SELECT COALESCE(SUM(reward_credits), 0)::int AS n FROM referral_redemptions WHERE link_id = $1`, [l.id])).rows[0].n;
        const room = Math.min(inviterCredits(), inviterCapCredits() - earned);
        rewardStatus =
          !inviter ? 'inviter_gone'
          : normalizeEmail(inviter.email) === normalizeEmail(me.email) ? 'self'
          : DISPOSABLE.has(String(me.email).split('@')[1]?.toLowerCase()) ? 'disposable_email'
          : sameNet ? 'same_network'
          : room <= 0 ? 'capped'
          : 'granted';
        if (rewardStatus === 'granted') {
          rewardCredits = room; // a last, partial reward tops the inviter up to the cap exactly
          await grantCredits(client, l.owner_user_id, rewardCredits, 'referral');
        }
        reward = { owner: l.owner_user_id, status: rewardStatus, credits: rewardCredits };
      }
      await client.query(
        'INSERT INTO referral_redemptions (link_id, user_id, subscription_id, reward_status, reward_credits) VALUES ($1, $2, $3, $4, $5)',
        [l.id, user.id, granted.subscriptionId, rewardStatus, rewardCredits]
      );
      await client.query('COMMIT');
      if (reward) {
        await pool.query('INSERT INTO admin_audit (admin_email, action, target, detail) VALUES ($1, $2, $3, $4::jsonb)', ['system', 'referral_reward', reward.owner, JSON.stringify({ status: reward.status, credits: reward.credits, invitee: user.id, invitee_credits: inviteeCredits() })]).catch(() => {});
      }
      return friend ? { ok: true, credits: inviteeCredits(), by_friend: true } : { ok: true, days: l.days, plan: l.plan };
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  });

  // The signed-in user's own invite link, made on first use, with their counts.
  app.get('/v1/referrals/mine', async (request, reply) => {
    const user = await requireUser(request);
    const code = await ensureUserLink(user.id);
    const { rows } = await pool.query(
      `SELECT (SELECT COUNT(DISTINCT c.ip_hash)::int FROM referral_clicks c WHERE c.link_id = l.id) AS invited,
         (SELECT COUNT(*)::int FROM referral_redemptions r WHERE r.link_id = l.id) AS joined,
         (SELECT COALESCE(SUM(r.reward_credits), 0)::int FROM referral_redemptions r WHERE r.link_id = l.id) AS credits_earned
       FROM referral_links l WHERE l.owner_user_id = $1`, [user.id]
    );
    reply.header('Cache-Control', 'no-store');
    return { code, url: urlOf(code), ...rows[0], invitee_credits: inviteeCredits(), inviter_credits: inviterCredits(), cap_credits: inviterCapCredits() };
  });

}
