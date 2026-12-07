import crypto from 'node:crypto';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import app from '../src/app';
import { config } from '../src/config';
import { pool } from '../src/db';
import { flushEvents } from '../src/events';
import { redis } from '../src/redis';

const ORIGIN = 'http://localhost:5173';
const CODE = 123456;
const json = { origin: ORIGIN, 'content-type': 'application/json' };
const post = (url: string, body: unknown = {}, headers: Record<string, string> = {}) =>
  app.inject({ method: 'POST', url, headers: { ...json, ...headers }, payload: JSON.stringify(body) });
const vid = () => crypto.randomUUID();

let n = 0;
const freshEmail = () => `attr${++n}-${Date.now()}@example.com`;
const userRow = async (email: string) => (await pool.query('SELECT * FROM users WHERE email = $1', [email])).rows[0];
const signupEvents = async () => { await flushEvents(); return (await pool.query(`SELECT * FROM product_events WHERE name = 'signup' ORDER BY id`)).rows; };

async function emailSignUp(email: string, attribution?: unknown) {
  vi.spyOn(crypto, 'randomInt').mockReturnValue(CODE as any);
  const keys = await redis.keys('ratelimit:email-start-*');
  if (keys.length) await redis.del(...keys);
  expect((await post('/v1/auth/email/start', { email })).statusCode).toBe(200);
  const res = await post('/v1/auth/email/verify', { email, code: String(CODE), ...(attribution === undefined ? {} : { attribution }) });
  expect(res.statusCode).toBe(200);
}

async function oauthSignUp(provider: 'google' | 'github', profileEmail: string, attr?: unknown) {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any) => {
    const url = String(input);
    const body = url.includes('token') ? { access_token: 'at' }
      : url.includes('openidconnect') ? { sub: `g-${profileEmail}`, email: profileEmail, email_verified: true }
      : url.endsWith('/user/emails') ? [{ email: profileEmail, primary: true, verified: true }]
      : { id: Math.floor(Math.random() * 1e9), login: 'octo', name: null };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  const q = `return_to=${encodeURIComponent(`${ORIGIN}/auth/callback`)}${attr === undefined ? '' : `&attr=${encodeURIComponent(typeof attr === 'string' ? attr : JSON.stringify(attr))}`}`;
  const start = await app.inject({ method: 'GET', url: `/v1/auth/oauth/${provider}?${q}` });
  expect(start.statusCode).toBe(302);
  const state = new URL(start.headers.location as string).searchParams.get('state')!;
  // The callback is a plain browser redirect: no x-visitor-id header, only the ca_oauth cookie.
  const res = await app.inject({ method: 'GET', url: `/v1/auth/oauth/${provider}/callback?code=c&state=${state}`, headers: { cookie: `ca_oauth=${state}` } });
  expect(res.statusCode).toBe(302);
  expect(res.cookies.some((c) => c.name === 'ca_session')).toBe(true);
}

beforeAll(async () => {
  await app.ready();
  config.googleClientId = 'google-id'; config.googleClientSecret = 'google-secret';
  config.githubClientId = 'github-id'; config.githubClientSecret = 'github-secret';
});
beforeEach(async () => { await pool.query('TRUNCATE users, email_codes, product_events CASCADE'); });
afterEach(() => vi.restoreAllMocks());

const touch = (v: string) => ({ visitor_id: v, source: 'Reddit', medium: 'post', campaign: 'launch', landing: '/jobs?q=secret' });

describe('a new account keeps its first touch', () => {
  it('email code: columns on the user, signup event with the visitor id (no x-visitor-id header needed)', async () => {
    const email = freshEmail(), v = vid();
    await emailSignUp(email, touch(v));
    expect(await userRow(email)).toMatchObject({ signup_source: 'reddit', signup_medium: 'post', signup_campaign: 'launch', signup_landing: '/jobs' });
    const ev = await signupEvents();
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ visitor_id: v, props: { method: 'email' } });
  });

  it.each(['google', 'github'] as const)('%s: the attribution survives the redirect through the OAuth state', async (provider) => {
    const email = freshEmail(), v = vid();
    await oauthSignUp(provider, email, { ...touch(v), source: 'news.ycombinator.com', campaign: undefined });
    expect(await userRow(email)).toMatchObject({ signup_source: 'news.ycombinator.com', signup_medium: 'post', signup_campaign: null, signup_landing: '/jobs' });
    expect((await signupEvents())[0]).toMatchObject({ visitor_id: v, props: { method: provider } });
  });

  it('no attribution (old client, Do Not Track): the account is created with NULLs and the event has no visitor', async () => {
    const a = freshEmail(), b = freshEmail(), c = freshEmail();
    await emailSignUp(a);
    await oauthSignUp('google', b);
    await oauthSignUp('google', c, '{not json');
    for (const e of [a, b, c]) expect(await userRow(e)).toMatchObject({ signup_source: null, signup_medium: null, signup_campaign: null, signup_landing: null });
    const ev = await signupEvents();
    expect(ev).toHaveLength(3);
    expect(ev.every((e) => e.visitor_id === null)).toBe(true);
  });

  it('junk is cleaned: odd characters, a bad visitor id, a full URL as landing', async () => {
    const email = freshEmail();
    await emailSignUp(email, { visitor_id: 'nope', source: 'Evil Site<script>', medium: 'x'.repeat(100), campaign: 5, landing: 'https://evil.example/a?b=c' });
    const u = await userRow(email);
    expect(u.signup_source).toBe('evilsitescript');
    expect(u.signup_medium).toHaveLength(40);
    expect(u.signup_campaign).toBeNull();
    expect(u.signup_landing).toBeNull();
    expect((await signupEvents())[0].visitor_id).toBeNull();
  });

  it('a returning user keeps the first touch they were created with', async () => {
    const email = freshEmail();
    await emailSignUp(email, touch(vid()));
    await emailSignUp(email, { visitor_id: vid(), source: 'other' });
    expect((await userRow(email)).signup_source).toBe('reddit');
    expect(await signupEvents()).toHaveLength(1);
  });
});


describe('bots do not count as visits', () => {
  const send = (ua: string | undefined) => post('/v1/events', { events: [{ name: 'visit', props: { utm_source: 'x' } }] }, { 'x-visitor-id': vid(), ...(ua ? { 'user-agent': ua } : {}) });
  const visits = async () => { await flushEvents(); return (await pool.query(`SELECT 1 FROM product_events WHERE name = 'visit'`)).rowCount; };

  it('crawlers, headless browsers and HTTP libraries are dropped (still 204); real browsers count', async () => {
    for (const ua of ['Mozilla/5.0 (compatible; Googlebot/2.1)', 'Mozilla/5.0 HeadlessChrome/120.0', 'meta-externalagent/1.1', 'dataprovider.com', 'python-requests/2.31', 'curl/8.4.0', 'axios/1.6.0', 'x']) {
      expect((await send(ua)).statusCode).toBe(204);
    }
    expect(await visits()).toBe(0);
    expect((await send('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36')).statusCode).toBe(204);
    expect(await visits()).toBe(1);
  });
});
