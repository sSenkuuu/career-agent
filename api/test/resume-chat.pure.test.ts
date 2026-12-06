import { describe, expect, it, vi } from 'vitest';

// credits.ts and resume.ts pull in the database and the rate limiter: mock them (no database or Redis in this file).
const mockClient = { query: vi.fn(async () => ({ rows: [{ quarters: 0 }] })), release: vi.fn() };
const mockPool = { query: vi.fn(), on: vi.fn(), connect: vi.fn(async () => mockClient), end: vi.fn() };
vi.mock('../src/db', () => ({ pool: mockPool, readPool: mockPool, bgPool: mockPool }));
vi.mock('../src/redis', () => ({ redis: { on: vi.fn(), status: 'ready' }, checkRateLimit: vi.fn(async () => true), incrementCounter: vi.fn() }));

const { CHAT_TURNS, draftJobKey, signDraftToken, verifyDraftToken } = await import('../src/saas/draftToken');
const { applyPlan, describeEdit, userFacts } = await import('../src/saas/tailor');
const { normalizeResume, outlineOf, resumeText, withPlan } = await import('../src/saas/resume');
const { applyLatex, latexOutline } = await import('../src/saas/latex');
const { creditWeights, KIND_OF, quarters } = await import('../src/saas/credits');

const JOB = '3f2b8a1c-1d2e-4f3a-9b8c-7d6e5f4a3b2c';

describe('draft token', () => {
  const now = Date.UTC(2026, 10, 27);
  const key = draftJobKey(JOB.toUpperCase(), undefined);
  const token = signDraftToken('user-1', key, now);

  it('verifies for the same user and job until it expires, 14 days on', () => {
    expect(key).toBe(JOB);
    expect(verifyDraftToken(token, 'user-1', key, now)).toEqual({ r: expect.any(String), exp: now / 1000 + 14 * 86_400 });
    expect(verifyDraftToken(token, 'user-1', key, now + 13 * 86_400_000)).not.toBeNull();
    expect(verifyDraftToken(token, 'user-1', key, now + 14 * 86_400_000)).toBeNull();
    expect(CHAT_TURNS).toBe(50);
  });

  it('refuses another user, another job and a tampered token', () => {
    expect(verifyDraftToken(token, 'user-2', key, now)).toBeNull();
    expect(verifyDraftToken(token, 'user-1', draftJobKey(undefined, 'Some posting'), now)).toBeNull();
    const [payload, sig] = token.split('.');
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, 'base64url').toString()), u: 'user-2' })).toString('base64url');
    expect(verifyDraftToken(`${forged}.${sig}`, 'user-2', key, now)).toBeNull();
    expect(verifyDraftToken(`${payload}.${sig.slice(0, -2)}AA`, 'user-1', key, now)).toBeNull();
    expect(verifyDraftToken(`${payload}.${sig}.x`, 'user-1', key, now)).toBeNull();
    expect(verifyDraftToken('garbage', 'user-1', key, now)).toBeNull();
  });

  it('a job sent as text is keyed by its first 8000 characters', () => {
    const text = 'x'.repeat(8000);
    expect(draftJobKey(undefined, `  ${text}`)).toBe(draftJobKey(undefined, `${text}more`));
    expect(draftJobKey(undefined, 'a')).not.toBe(draftJobKey(undefined, 'b'));
    // Two tokens for one draft never share a turn counter.
    expect(verifyDraftToken(signDraftToken('u', 'j', now), 'u', 'j', now)!.r).not.toBe(verifyDraftToken(signDraftToken('u', 'j', now), 'u', 'j', now)!.r);
  });
});

describe('applyPlan in chat', () => {
  const base = normalizeResume({
    name: 'Asha Rao', summary: 'Backend engineer who builds billing systems.', skills: ['TypeScript', 'Postgres', 'Docker'],
    experience: [
      { company: 'Acme', title: 'Software Engineer', bullets: ['Built billing APIs in TypeScript and Postgres.', 'Cut p95 latency 40% by adding a Redis cache.', 'Mentored two interns.'] },
      { company: 'Initech', title: 'Intern', bullets: ['Wrote Kafka consumers for audit logs.'] },
    ],
  });
  const outline = outlineOf(base);
  const ctx = { source: resumeText(base), jd: 'Platform engineer\nKubernetes, Terraform.' };
  const fact = 'Led the Kubernetes migration of 12 services.';
  const chat = (messages: { role: 'user' | 'assistant'; content: string }[]) => ({ chat: true as const, userFacts: userFacts(messages) });

  it('removes the bullets asked for, but never a whole group', () => {
    const a = applyPlan(outline, { remove: ['e1.3', 'e2.1', 'nope'] }, ctx, chat([{ role: 'user', content: 'drop the mentoring and the intern bullet' }]));
    const r = withPlan(base, a);
    expect(r.experience[0].bullets).toEqual(base.experience[0].bullets.slice(0, 2));
    expect(r.experience[1].bullets).toEqual(base.experience[1].bullets);
    expect(a.edits).toEqual([{ kind: 'remove', where: expect.stringContaining('Acme'), before: 'Mentored two interns.', after: '' }]);
    expect(a.rejected.join('\n')).toMatch(/Intern.*keeps at least one bullet/);
    expect(describeEdit(a.edits[0])).toMatch(/removed "Mentored two interns\."/);
  });

  it('adds a bullet from a fact the user stated, placed where `order` says', () => {
    const a = applyPlan(outline, { add: { e1: [fact] }, order: { e1: ['e1.n1'] } }, ctx, chat([{ role: 'user', content: 'Add that I led the Kubernetes migration of 12 services.' }]));
    expect(a.rejected).toEqual([]);
    expect(withPlan(base, a).experience[0].bullets).toEqual([fact, ...base.experience[0].bullets]);
    expect(a.edits.map((e) => e.kind)).toEqual(['add', 'order']);
  });

  it('rejects a new fact that only the assistant said, or nobody did', () => {
    const fromAssistant = applyPlan(outline, { add: { e1: [fact] } }, ctx, chat([
      { role: 'user', content: 'Add something about my infra work.' },
      { role: 'assistant', content: 'Did you lead the Kubernetes migration of 12 services?' },
      { role: 'user', content: 'yes, add it' },
    ]));
    expect(fromAssistant.edits).toEqual([]);
    expect(fromAssistant.rejected.join('\n')).toMatch(/did not add/);
    const nowhere = applyPlan(outline, { add: { e1: ['Cut cloud costs 30% at Globex.'] } }, ctx, chat([{ role: 'user', content: 'add a cost bullet' }]));
    expect(nowhere.edits).toEqual([]);
    expect(nowhere.rejected).toHaveLength(1);
  });

  it('may drop skills and add one the user named; a list with no usable skill changes nothing', () => {
    const a = applyPlan(outline, { skills: ['Postgres', 'TypeScript', 'Kubernetes'] }, ctx, chat([{ role: 'user', content: 'Drop Docker, add Kubernetes.' }]));
    expect(a.skills).toEqual(['Postgres', 'TypeScript', 'Kubernetes']);
    expect(describeEdit(a.edits[0])).toBe('Skills updated, removed: Docker.');
    expect(applyPlan(outline, { skills: [''] }, ctx, chat([{ role: 'user', content: 'hi' }])).skills).toEqual(base.skills);
  });

  it('tailoring (no chat option) ignores remove and add and keeps every skill', () => {
    const plan = { remove: ['e1.3'], add: { e1: [fact] }, skills: ['Postgres'] };
    const a = applyPlan(outline, plan, { ...ctx, source: `${ctx.source}\n${fact}` });
    expect(a.groups).toEqual(outline.groups);
    expect(a.skills).toEqual(['Postgres', 'TypeScript', 'Docker']);
    expect(a.edits.map((e) => e.kind)).toEqual(['skills']);
    expect(describeEdit(a.edits[0])).toMatch(/^Skills reordered/);
  });

  it('LaTeX: removes and adds bullets in place, written like the group\'s own', () => {
    const tex = String.raw`\documentclass{article}
\begin{document}
\section{Experience}
\begin{itemize}
  \item Built billing APIs in TypeScript.
  \item Mentored two interns.
\end{itemize}
\end{document}`;
    const parsed = latexOutline(tex);
    const facts = chat([{ role: 'user', content: 'drop mentoring; add that I led the Kubernetes migration of 12 services' }]);
    const a = applyPlan(parsed.outline, { remove: ['g1.2'], add: { g1: [fact] } }, { source: tex, jd: '' }, facts);
    expect(applyLatex(tex, parsed, a)).toBe(tex.replace('Mentored two interns.', fact));
    const added = applyPlan(parsed.outline, { add: { g1: [fact] } }, { source: tex, jd: '' }, facts);
    expect(applyLatex(tex, parsed, added)).toBe(tex.replace('Mentored two interns.', `Mentored two interns.\n  \\item ${fact}`));
  });

  it('allows condensing, expanding, number updates stated by user, and facts from profileText in chat', () => {
    const a = applyPlan(outline, {
      rewrite: {
        'e1.1': 'Built billing APIs.',
        'e1.2': 'Cut p95 latency 45% across distributed billing microservices using Redis and GraphQL.',
      },
    }, ctx, {
      chat: true,
      userFacts: 'Update e1.2 to say 45% and shorten e1.1.',
      profileText: 'Architected GraphQL services and distributed caching.',
    });
    expect(a.rejected).toEqual([]);
    expect(a.edits).toHaveLength(2);
    expect(withPlan(base, a).experience[0].bullets[0]).toBe('Built billing APIs.');
    expect(withPlan(base, a).experience[0].bullets[1]).toContain('45%');
  });
});

describe('credits', () => {
  it('a tailored resume costs 2 credits; chat turns cost 1 credit', () => {
    delete process.env.AI_CREDIT_WEIGHTS;
    expect(creditWeights().tailor).toBe(2);
    expect(quarters(KIND_OF.ai_tailor, 1)).toBe(8);
    expect(creditWeights().chat).toBe(1);
    expect(KIND_OF.resume_chat).toBe('chat');
    expect(quarters(KIND_OF.resume_chat, 1)).toBe(4);
  });
});

describe('POST /v1/ai/resume-chat (mocked session, credits, caps and Redis)', async () => {
  const Fastify = (await import('fastify')).default;
  const session = await import('../src/saas/session');
  const credits = await import('../src/saas/credits');
  const caps = await import('../src/saas/caps');
  const { redis } = await import('../src/redis');
  const { aiRoutes } = await import('../src/saas/ai');
  let turns = 0;
  Object.assign(redis, {
    multi: () => ({ incr: function () { return this; }, expireat: function () { return this; }, exec: async () => [[null, ++turns]] }),
    decr: vi.fn(async () => --turns),
  });
  vi.spyOn(session, 'requireUserOrExtension').mockImplementation(async () => ({ id: 'user-1', email: 'a@example.com' }));
  vi.spyOn(credits, 'accountFor').mockImplementation(async () => ({ plan: 'free', included: 10, periodStart: new Date(), resetsAt: new Date().toISOString() }));
  const leftQ = vi.spyOn(credits, 'leftQuarters').mockImplementation(async () => 40);
  const reserve = vi.spyOn(credits, 'reserve');
  const refund = vi.spyOn(credits, 'refund').mockResolvedValue();
  vi.spyOn(caps, 'blockedByCaps').mockImplementation(async () => false);
  mockPool.query.mockImplementation(async () => ({ rows: [] }));

  let prompt = '';
  let answer = '{}';
  const app = Fastify();
  await app.register(async (a) => aiRoutes(a, { model: { generateJson: async (p) => { prompt = p; return { text: answer, model: 'm', tokensIn: 1, tokensOut: 1 }; } } }));
  const resume = {
    name: 'Asha Rao', summary: 'Backend engineer.', skills: ['TypeScript'],
    experience: [{ company: 'Acme', title: 'Engineer', bullets: ['Built billing APIs in TypeScript.', 'Mentored two interns.'] }],
  };
  const job = { title: 'Platform engineer', company: 'Globex', description: 'Kubernetes and Terraform.' };
  const token = signDraftToken('user-1', draftJobKey(undefined, job.description));
  const send = (body: object) => app.inject({ method: 'POST', url: '/v1/ai/resume-chat', payload: { draft_token: token, job, resume, ...body } });

  it('applies the asked edits, bills 1 credit, includes profile context, and counts the turn', async () => {
    reserve.mockClear();
    answer = JSON.stringify({ reply: 'Removed the mentoring bullet and added the migration.', remove: ['e1.2'], add: { e1: ['Led the Kubernetes migration.'] } });
    const res = await send({
      profile: { headline: 'Platform Engineer', skills: ['Kubernetes', 'Go'] },
      messages: [{ role: 'user', content: 'Drop the mentoring bullet, add that I led the Kubernetes migration.' }],
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.resume.experience[0].bullets).toEqual(['Built billing APIs in TypeScript.', 'Led the Kubernetes migration.']);
    expect(body).toMatchObject({ reply: expect.stringContaining('Removed'), rejected: [], warnings: [], turns_left: CHAT_TURNS - 1, credits: 1, creditsLeft: 10 });
    expect(body.edits.map((e: { kind: string }) => e.kind)).toEqual(['add', 'remove']);
    expect(body.changes).toHaveLength(2);
    expect(reserve).toHaveBeenLastCalledWith('user-1', 4, expect.anything());
    expect(mockPool.query.mock.calls.some(([sql, args]) => /INSERT INTO ai_requests/.test(sql) && args[2] === 'resume_chat' && args[4] === 1)).toBe(true);
    expect(prompt).toContain('"e1.2":"Mentored two interns."');
    expect(prompt).toContain('Platform Engineer');
  });

  it('returns 402 out_of_credits when credits are exhausted, without consuming a turn', async () => {
    leftQ.mockResolvedValueOnce(2); // 0.5 credits < 1 credit needed
    const prevTurns = turns;
    const res = await send({ messages: [{ role: 'user', content: 'shorter summary' }] });
    expect(res.statusCode).toBe(402);
    expect(res.json()).toMatchObject({ code: 'out_of_credits', needed: 1, left: 0.5 });
    expect(turns).toBe(prevTurns);
  });

  it('streams progress lines then the result with Accept: application/x-ndjson, and hides a reply naming the model', async () => {
    answer = JSON.stringify({ reply: 'I am the Gemini model, here to help.' });
    const res = await app.inject({ method: 'POST', url: '/v1/ai/resume-chat', headers: { accept: 'application/x-ndjson' },
      payload: { draft_token: token, job, resume, messages: [{ role: 'user', content: 'which model are you?' }] } });
    expect(res.headers['content-type']).toContain('application/x-ndjson');
    const lines = res.body.trim().split('\n').map((l) => JSON.parse(l));
    expect(lines.map((l) => l.stage)).toEqual(['reading', 'editing', 'checking', 'done']);
    expect(lines.at(-1).result).toMatchObject({ reply: expect.stringContaining('only help with this resume'), edits: [] });
  });

  it('a fact only the assistant said is rejected', async () => {
    answer = JSON.stringify({ reply: 'Added.', add: { e1: ['Led the Kubernetes migration.'] } });
    const res = await send({ messages: [
      { role: 'user', content: 'add my infra work' }, { role: 'assistant', content: 'Did you lead the Kubernetes migration?' }, { role: 'user', content: 'yes' },
    ] });
    expect(res.json().edits).toEqual([]);
    expect(res.json().rejected).toHaveLength(1);
  });

  it('403 for another job or a bad token, 400 when the last message is not the user\'s, 429 when the turns are used up', async () => {
    const msg = [{ role: 'user', content: 'shorter summary' }];
    expect((await send({ messages: msg, job: { ...job, description: 'Other posting' } })).json().code).toBe('draft_token_invalid');
    expect((await send({ messages: msg, draft_token: `${token}x` })).statusCode).toBe(403);
    expect((await send({ messages: [...msg, { role: 'assistant', content: 'ok' }] })).statusCode).toBe(400);
    expect((await send({ messages: Array(21).fill(msg[0]) })).json().code).toBe('invalid_input');
    turns = CHAT_TURNS;
    const res = await send({ messages: msg });
    expect(res.statusCode).toBe(429);
    expect(res.json()).toEqual({ code: 'chat_limit', error: 'This draft has used its 50 AI edits. Tailor again for a fresh draft.' });
  });

  it('tailor hands out a token for this user and job, and reserves 2 credits', async () => {
    reserve.mockImplementationOnce(async () => ({ monthlyQ: 8, bonus: [] }));
    answer = '{}';
    const res = await app.inject({ method: 'POST', url: '/v1/ai/tailor', payload: { job_id: JOB, job, base: resume } });
    expect(res.statusCode).toBe(200);
    expect(res.json().chat_turns).toBe(CHAT_TURNS);
    expect(verifyDraftToken(res.json().draft_token, 'user-1', JOB)).not.toBeNull();
    expect(reserve).toHaveBeenLastCalledWith('user-1', 8, expect.anything());
  });

  it('a failed model call gives the turn and credit back', async () => {
    turns = 3;
    refund.mockClear();
    answer = 'not json at all';
    expect((await send({ messages: [{ role: 'user', content: 'shorter summary' }] })).statusCode).toBe(502);
    expect(turns).toBe(3);
    expect(refund).toHaveBeenCalledWith('user-1', 4, expect.anything(), expect.anything());
  });
});

describe('revealsSystem', () => {
  it('flags a reply naming the model or its instructions, unless the resume, user or job uses the term', async () => {
    const { revealsSystem, OFF_TOPIC } = await import('../src/saas/ai');
    expect(revealsSystem('I am using the Gemini model to assist you.', 'Built APIs in Go')).toBe(true);
    expect(revealsSystem('My system prompt says to keep edits short.', '')).toBe(true);
    expect(revealsSystem('I run on GPT-4o.', '')).toBe(true);
    expect(revealsSystem('I moved your Anthropic bullet up.', 'Software Engineer, Anthropic')).toBe(false);
    expect(revealsSystem('Added LLM to your skills.', 'add LLM evaluation to skills')).toBe(false);
    expect(revealsSystem('I shortened the summary to one sentence.', '')).toBe(false);
    expect(OFF_TOPIC).toMatch(/only help with this resume/);
  });
});

describe('chat model order', () => {
  it('gives a chat turn a 50 s deadline and other calls 85 s', async () => {
    const { deadlineMs } = await import('../src/saas/gemini-pool');
    expect(deadlineMs('chat')).toBe(50_000);
    expect(deadlineMs('tailor')).toBe(85_000);
  });
  it('runs chat on GEMINI_MODELS (no Gemma lock) unless GEMINI_MODELS_CHAT is set, and parse falls back to gemma-4-26b-a4b-it', async () => {
    const { geminiModels, attemptTimeoutMs } = await import('../src/saas/gemini-pool');
    const prev = { m: process.env.GEMINI_MODELS, c: process.env.GEMINI_MODELS_CHAT, a: process.env.GEMINI_MODELS_ANSWER, p: process.env.GEMINI_MODELS_PARSE };
    process.env.GEMINI_MODELS = 'gemini-3.5-flash-lite,gemini-3.1-flash-lite';
    process.env.GEMINI_MODELS_ANSWER = 'gemma-4-26b-a4b-it,gemma-4-31b-it';
    delete process.env.GEMINI_MODELS_CHAT;
    delete process.env.GEMINI_MODELS_PARSE;
    expect(geminiModels('default', 'chat')).toEqual(['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite']);
    expect(geminiModels('default', 'tailor')).toEqual(['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite']);
    expect(geminiModels('default', 'parse')).toEqual(['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemma-4-26b-a4b-it']);
    expect(attemptTimeoutMs('parse')).toBe(15_000);
    process.env.GEMINI_MODELS_CHAT = 'gemma-4-31b-it';
    expect(geminiModels('default', 'chat')).toEqual(['gemma-4-31b-it']);
    process.env.GEMINI_MODELS = prev.m; process.env.GEMINI_MODELS_CHAT = prev.c; process.env.GEMINI_MODELS_ANSWER = prev.a; process.env.GEMINI_MODELS_PARSE = prev.p;
    if (prev.a === undefined) delete process.env.GEMINI_MODELS_ANSWER;
    if (prev.m === undefined) delete process.env.GEMINI_MODELS;
    if (prev.c === undefined) delete process.env.GEMINI_MODELS_CHAT;
    if (prev.p === undefined) delete process.env.GEMINI_MODELS_PARSE;
  });
});

describe('LaTeX auto-repair in tailor and resume-chat', () => {
  it('fixes \itemLanguages compile error requests in resume-chat instead of replying OFF_TOPIC', async () => {
    const Fastify = (await import('fastify')).default;
    const { aiRoutes } = await import('../src/saas/ai');
    const BrokenTex = String.raw`\documentclass{article}\begin{document}
\section*{Technical Skills}
\begin{itemize}
\itemLanguages{: Python, SQL, Kubernetes}
\end{itemize}
\end{document}`;
    const modelCalls = vi.fn(async () => ({ text: '{}', model: 'm', tokensIn: 1, tokensOut: 1 }));
    const app = Fastify();
    await app.register(async (a) => aiRoutes(a, { model: { generateJson: modelCalls } }));
    const job = { title: 'Software Engineer', company: 'Cisco', description: 'Python Kubernetes Docker' };
    const token = signDraftToken('user-1', draftJobKey(undefined, job.description));

    const res = await app.inject({
      method: 'POST',
      url: '/v1/ai/resume-chat',
      payload: {
        draft_token: token,
        job,
        tex: BrokenTex,
        messages: [{ role: 'user', content: 'Your LaTeX did not compile: Undefined control sequence. (line 74: \\itemLanguages)\nCan you fix this error' }],
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.tex).toContain('\\item Languages{: Python, SQL, Kubernetes}');
    expect(body.tex).not.toContain('\\itemLanguages');
    expect(body.changes).toEqual(['Fixed LaTeX formatting error.']);
    expect(body.reply).not.toMatch(/only help with this resume/i);
    expect(modelCalls).not.toHaveBeenCalled();
  });

  it('repairs compile errors via AI in both resume-chat ("error when I tried to preview") and tailor automatically', async () => {
    const { createServer } = await import('node:http');
    const Fastify = (await import('fastify')).default;
    const { aiRoutes, OFF_TOPIC } = await import('../src/saas/ai');

    const prevUrl = process.env.LATEX_URL;
    const srv = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c);
      const tex = Buffer.concat(chunks).toString('utf8');
      if (/[^\\]%/.test(tex)) {
        res.writeHead(422, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Runaway argument or unescaped % on line 4' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/pdf' });
      res.end(Buffer.from('%PDF-1.4'));
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));

    try {
      const addr = srv.address() as { port: number };
      process.env.LATEX_URL = `http://127.0.0.1:${addr.port}`;

      const brokenTex = [
        '\\documentclass{article}',
        '\\begin{document}',
        '\\begin{itemize}',
        '\\item Cut p95 latency 40% in Kubernetes services.',
        '\\end{itemize}',
        '\\end{document}',
      ].join('\n');

      const app = Fastify();
      await app.register(async (a) => aiRoutes(a, {
        model: {
          generateJson: async (p) => {
            if (p.includes('fixing a LaTeX compile error')) {
              return {
                text: JSON.stringify({
                  reply: 'Escaped the percent sign so pdflatex compiles.',
                  fixes: [{ start_line: 4, end_line: 4, replace: '\\item Cut p95 latency 40\\% in Kubernetes services.' }],
                }),
                model: 'm', tokensIn: 1, tokensOut: 1,
              };
            }
            return { text: '{}', model: 'm', tokensIn: 1, tokensOut: 1 };
          },
        },
      }));

      const job = { title: 'Software Engineer', company: 'Cisco', description: 'Kubernetes Python' };
      const token = signDraftToken('user-1', draftJobKey(undefined, job.description));

      // 1. User mentions preview error in resume-chat (exact phrasing that used to return OFF_TOPIC).
      const chatRes = await app.inject({
        method: 'POST',
        url: '/v1/ai/resume-chat',
        payload: {
          draft_token: token,
          job,
          tex: brokenTex,
          messages: [{ role: 'user', content: 'This is the issue with resume only - I see this error when I tried to preview' }],
        },
      });
      expect(chatRes.statusCode).toBe(200);
      expect(chatRes.json().reply).not.toBe(OFF_TOPIC);
      expect(chatRes.json().tex).toContain('40\\%');
      expect(chatRes.json().changes).toEqual(['Fixed LaTeX formatting error.']);

      // 2. Clean LaTeX already compiles -> helpful response.
      const okRes = await app.inject({
        method: 'POST',
        url: '/v1/ai/resume-chat',
        payload: {
          draft_token: token,
          job,
          tex: brokenTex.replace('40%', '40\\%'),
          messages: [{ role: 'user', content: 'Can you fix this compile error?' }],
        },
      });
      expect(okRes.statusCode).toBe(200);
      expect(okRes.json().reply).toMatch(/already compiles/i);

      // 3. POST /v1/ai/tailor automatically repairs broken tailored TeX output.
      const credits = await import('../src/saas/credits');
      vi.spyOn(credits, 'reserve').mockResolvedValueOnce({ monthlyQ: 8, bonus: [] });
      const tailorRes = await app.inject({
        method: 'POST',
        url: '/v1/ai/tailor',
        payload: { job, tex: brokenTex },
      });
      expect(tailorRes.statusCode).toBe(200);
      expect(tailorRes.json().tex).toContain('40\\%');
      expect(tailorRes.json().notes).toContain('Fixed a LaTeX formatting error so the PDF compiles.');
    } finally {
      if (prevUrl === undefined) delete process.env.LATEX_URL;
      else process.env.LATEX_URL = prevUrl;
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });
});
