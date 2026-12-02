import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, type Env } from '../src/config.ts';
import { decryptToken, encryptToken, timingSafeEqual } from '../src/crypto.ts';
import { buildRawGmailMessage } from '../src/gmail.ts';
import { buildScheduleSlots } from '../src/scheduler.ts';
import { computeNextResumeSlot, createHandler, dispatchDueEmails } from '../src/index.ts';

function makeEnv(overrides: Partial<Env> = {}): Env {
  const rawKey = new Uint8Array(32).fill(7);
  const keyB64 = Buffer.from(rawKey).toString('base64');
  return {
    SUPABASE_URL: 'https://demo-project.supabase.co/',
    SUPABASE_SERVICE_ROLE_KEY: 'service-role-secret',
    GOOGLE_CLIENT_ID: 'client-id',
    GOOGLE_CLIENT_SECRET: 'client-secret',
    GOOGLE_TOKEN_URL: 'https://oauth2.test/token',
    GOOGLE_USERINFO_URL: 'https://userinfo.test/me',
    GMAIL_API_BASE_URL: 'https://gmail.test/gmail/v1',
    TOKEN_ENCRYPTION_KEY: keyB64,
    API_AUTH_SECRET: 'app-secret-123',
    MAX_DAILY_PER_SENDER: '50',
    ...overrides,
  };
}

test('loadConfig requires all dynamic URLs and secrets without hardcoded fallbacks', () => {
  const cfg = loadConfig(makeEnv());
  assert.equal(cfg.supabaseUrl, 'https://demo-project.supabase.co');
  assert.equal(cfg.maxDailyPerSender, 50);

  assert.throws(
    () => loadConfig(makeEnv({ SUPABASE_URL: '' })),
    /Missing required environment variable: SUPABASE_URL/,
  );
  assert.throws(
    () => loadConfig(makeEnv({ GMAIL_API_BASE_URL: 'not-a-url' })),
    /Invalid URL in environment variable: GMAIL_API_BASE_URL/,
  );
});

test('AES-GCM token encryption round-trip and timingSafeEqual', async () => {
  const cfg = loadConfig(makeEnv());
  const encrypted = await encryptToken('1//refresh-token-value', cfg.tokenEncryptionKey);
  assert.ok(encrypted.includes(':'));
  const decrypted = await decryptToken(encrypted, cfg.tokenEncryptionKey);
  assert.equal(decrypted, '1//refresh-token-value');

  assert.equal(timingSafeEqual('abc123', 'abc123'), true);
  assert.equal(timingSafeEqual('abc123', 'abc124'), false);
  assert.equal(timingSafeEqual('abc', 'abcd'), false);
});

test('buildScheduleSlots schedules 30 emails every 2 min within 58 min and 500 across 10 days', () => {
  const thirty = Array.from({ length: 30 }, (_, i) => `user${i}@example.com`);
  const slots30 = buildScheduleSlots({
    recipients: thirty,
    startAtIso: '2026-11-30T10:00:00.000Z',
    dailyLimit: 50,
    delayMinutes: 2,
    forceWeekend: true,
  });
  assert.equal(slots30.length, 30);
  assert.equal(slots30[0].sendAtIso, '2026-11-30T10:00:00.000Z');
  assert.equal(slots30[29].sendAtIso, '2026-11-30T10:58:00.000Z');

  // 500 recipients at 50/day spans 10 days when forceWeekend=true
  const fiveHundred = Array.from({ length: 500 }, (_, i) => `u${i}@example.com`);
  const slots500 = buildScheduleSlots({
    recipients: fiveHundred,
    startAtIso: '2026-11-30T10:00:00.000Z',
    dailyLimit: 50,
    delayMinutes: 2,
    forceWeekend: true,
  });
  assert.equal(slots500.length, 500);
  assert.equal(slots500[50].sendAtIso, '2026-12-01T10:00:00.000Z');
  assert.equal(slots500[450].sendAtIso, '2026-12-09T10:00:00.000Z');
});

test('buildScheduleSlots skips Saturday and Sunday when forceWeekend is false', () => {
  // 2026-11-27 is Friday; 2 recipients with dailyLimit=1 -> #2 moves to Monday 2026-11-30
  const slots = buildScheduleSlots({
    recipients: ['a@example.com', 'b@example.com'],
    startAtIso: '2026-11-27T10:00:00.000Z',
    dailyLimit: 1,
    delayMinutes: 2,
    forceWeekend: false,
  });
  assert.equal(slots[0].sendAtIso, '2026-11-27T10:00:00.000Z');
  assert.equal(slots[1].sendAtIso, '2026-11-30T10:00:00.000Z');
});

test('buildScheduleSlots staggers zero-delay bursts into 15-email per-minute chunks', () => {
  const twenty = Array.from({ length: 20 }, (_, i) => `b${i}@example.com`);
  const slots = buildScheduleSlots({
    recipients: twenty,
    startAtIso: '2026-11-30T10:00:00.000Z',
    dailyLimit: 50,
    delayMinutes: 0,
    forceWeekend: true,
  });
  assert.equal(slots[0].sendAtIso, '2026-11-30T10:00:00.000Z');
  assert.equal(slots[14].sendAtIso, '2026-11-30T10:00:00.000Z');
  assert.equal(slots[15].sendAtIso, '2026-11-30T10:01:00.000Z');
});

test('buildRawGmailMessage encodes RFC 2822 UTF-8 HTML payload as base64url', () => {
  const raw = buildRawGmailMessage({
    from: 'sender@gmail.com',
    to: 'rcpt@example.com',
    subject: 'Hello MailFlow',
    htmlBody: '<p>Test</p>',
  });
  assert.ok(!raw.includes('+'));
  assert.ok(!raw.includes('/'));
  assert.ok(!raw.endsWith('='));
  const decoded = Buffer.from(raw, 'base64url').toString('utf8');
  assert.match(decoded, /^From: sender@gmail\.com\r\nTo: rcpt@example\.com\r\n/);
  assert.match(decoded, /\r\n\r\n<p>Test<\/p>$/);
});

test('createHandler enforces bearer auth and dispatchDueEmails sends multiple senders in parallel', async () => {
  const env = makeEnv();
  const cfg = loadConfig(env);
  const encTokenA = await encryptToken('refresh-A', cfg.tokenEncryptionKey);
  const encTokenB = await encryptToken('refresh-B', cfg.tokenEncryptionKey);

  const recorded: Array<{ job_id: string; success: boolean }> = [];
  const gmailRecipients: string[] = [];

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith('/rest/v1/rpc/claim_due_email_jobs')) {
      return new Response(
        JSON.stringify([
          {
            job_id: 'job-1',
            campaign_id: 'camp-1',
            sender_email: 'a@gmail.com',
            recipient_email: 'r1@example.com',
            subject: 'Sub A',
            body: '<p>A</p>',
            encrypted_refresh_token: encTokenA,
          },
          {
            job_id: 'job-2',
            campaign_id: 'camp-2',
            sender_email: 'b@gmail.com',
            recipient_email: 'r2@example.com',
            subject: 'Sub B',
            body: '<p>B</p>',
            encrypted_refresh_token: encTokenB,
          },
        ]),
        { status: 200 },
      );
    }
    if (url === cfg.googleTokenUrl) {
      return new Response(JSON.stringify({ access_token: 'fresh-access' }), { status: 200 });
    }
    if (url === `${cfg.gmailApiBaseUrl}/users/me/messages/send`) {
      const payload = JSON.parse(String(init?.body)) as { raw: string };
      const rawText = Buffer.from(payload.raw, 'base64url').toString('utf8');
      const toLine = rawText.split('\r\n').find((l) => l.startsWith('To: ')) ?? '';
      gmailRecipients.push(toLine.replace('To: ', ''));
      return new Response(JSON.stringify({ id: 'msg-1' }), { status: 200 });
    }
    if (url.endsWith('/rest/v1/rpc/record_email_job_result')) {
      const body = JSON.parse(String(init?.body)) as { p_job_id: string; p_success: boolean };
      recorded.push({ job_id: body.p_job_id, success: body.p_success });
      return new Response(null, { status: 204 });
    }
    return new Response('unexpected url: ' + url, { status: 500 });
  };

  const handler = createHandler(mockFetch);
  const healthRes = await handler.fetch(new Request('https://worker.test/health'), env);
  assert.equal(healthRes.status, 200);

  const unauthRes = await handler.fetch(
    new Request('https://worker.test/tick', { method: 'POST' }),
    env,
  );
  assert.equal(unauthRes.status, 401);

  const stats = await dispatchDueEmails(cfg, mockFetch);
  assert.deepEqual(stats, { claimed: 2, sent: 2, failed: 0 });
  assert.deepEqual(gmailRecipients.sort(), ['r1@example.com', 'r2@example.com']);
  assert.equal(recorded.length, 2);
});

test('POST /campaigns/:id/resume recomputes future slots respecting delay and dailyLimit', async () => {
  const env = makeEnv();
  const rpcCalls: Array<{ p_job_ids: string[]; p_send_ats: string[]; p_force_weekend: boolean }> = [];

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.includes('/rest/v1/campaigns?') && (init?.method ?? 'GET') === 'GET') {
      return new Response(
        JSON.stringify([{ scheduled_time: '01:00 PM', daily_limit: 30, delay_minutes: 3, force_weekend: true }]),
        { status: 200 },
      );
    }
    if (url.includes('/rest/v1/campaigns?') && init?.method === 'PATCH') {
      return new Response(null, { status: 204 });
    }
    if (url.includes('/rest/v1/email_jobs?') && (init?.method ?? 'GET') === 'GET') {
      return new Response(
        JSON.stringify([
          { id: 'j1', recipient_email: 'a@example.com' },
          { id: 'j2', recipient_email: 'b@example.com' },
        ]),
        { status: 200 },
      );
    }
    if (url.endsWith('/rest/v1/rpc/resume_campaign_jobs') && init?.method === 'POST') {
      rpcCalls.push(
        JSON.parse(String(init.body)) as {
          p_job_ids: string[];
          p_send_ats: string[];
          p_force_weekend: boolean;
        },
      );
      return new Response(null, { status: 204 });
    }
    return new Response('unexpected: ' + url, { status: 500 });
  };

  const handler = createHandler(mockFetch);
  const res = await handler.fetch(
    new Request('https://worker.test/campaigns/camp-1/resume', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.API_AUTH_SECRET}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ forceWeekend: true }),
    }),
    env,
  );
  assert.equal(res.status, 200);
  const json = (await res.json()) as { resumedJobs: number };
  assert.equal(json.resumedJobs, 2);
  assert.equal(rpcCalls.length, 1);
  assert.deepEqual(rpcCalls[0].p_job_ids, ['j1', 'j2']);
  const diffMin = (Date.parse(rpcCalls[0].p_send_ats[1]) - Date.parse(rpcCalls[0].p_send_ats[0])) / 60_000;
  assert.equal(Math.round(diffMin), 3);
});

test('computeNextResumeSlot keeps same-day time if upcoming and rolls to next day if passed', () => {
  // Resumed 14 Mar 2026 at 20:00 UTC (offset 0) for a 01:00 PM schedule -> 15 Mar 2026 13:00 UTC
  const after = computeNextResumeSlot('01:00 PM', 0, new Date('2026-03-14T20:00:00.000Z'));
  assert.equal(after.scheduledDateDmy, '15/03/2026');
  assert.equal(after.startAtIso, '2026-03-15T13:00:00.000Z');

  // Resumed 14 Mar 2026 at 10:00 UTC (offset 0) for a 01:00 PM schedule -> 14 Mar 2026 13:00 UTC
  const before = computeNextResumeSlot('01:00 PM', 0, new Date('2026-03-14T10:00:00.000Z'));
  assert.equal(before.scheduledDateDmy, '14/03/2026');
  assert.equal(before.startAtIso, '2026-03-14T13:00:00.000Z');
});

import { buildFeedbackInfoHtml, buildFeedbackThanksHtml } from '../src/templates/feedback_templates.ts';

test('buildScheduleSlots preserves 6m, 8m, and custom 15m delay intervals exactly', () => {
  for (const gap of [6, 8, 15]) {
    const slots = buildScheduleSlots({
      recipients: ['a@example.com', 'b@example.com', 'c@example.com'],
      startAtIso: '2026-03-16T09:00:00.000Z',
      dailyLimit: 40,
      delayMinutes: gap,
      forceWeekend: true,
    });
    assert.equal(slots.length, 3);
    const diff1 = (Date.parse(slots[1].sendAtIso) - Date.parse(slots[0].sendAtIso)) / 60_000;
    const diff2 = (Date.parse(slots[2].sendAtIso) - Date.parse(slots[1].sendAtIso)) / 60_000;
    assert.equal(diff1, gap);
    assert.equal(diff2, gap);
  }
});

test('POST /feedback renders professional thanks-only email and admin info email via env.FEEDBACK_APPS_SCRIPT_URL', async () => {
  const payload = {
    userName: 'Aarav',
    userEmail: 'aarav@example.com',
    category: 'New Feature',
    rating: 5,
    message: 'Add dark mode charts <script>alert(1)</script>',
    appVersion: '4.0.0',
  };
  const thanks = buildFeedbackThanksHtml(payload);
  assert.ok(thanks.includes('Thank you for your feedback, Aarav!'));
  assert.ok(!thanks.includes('Add dark mode charts'));
  assert.ok(!thanks.includes('Category:'));

  const info = buildFeedbackInfoHtml(payload);
  assert.ok(info.includes('Aarav'));
  assert.ok(info.includes('aarav@example.com'));
  assert.ok(info.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));

  let forwardedBody: Record<string, unknown> | null = null;
  const handler = createHandler(async (_input, init) => {
    forwardedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  });
  const env = {
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'service-key',
    GOOGLE_CLIENT_ID: 'cid',
    GOOGLE_CLIENT_SECRET: 'csec',
    GOOGLE_TOKEN_URL: 'https://oauth2.googleapis.com/token',
    GOOGLE_USERINFO_URL: 'https://www.googleapis.com/oauth2/v3/userinfo',
    GMAIL_API_BASE_URL: 'https://gmail.googleapis.com/gmail/v1',
    TOKEN_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    API_AUTH_SECRET: 'secret-token',
    FEEDBACK_APPS_SCRIPT_URL: 'https://script.google.com/macros/s/test/exec',
  };
  const req = new Request('https://worker.local/feedback', {
    method: 'POST',
    headers: { Authorization: 'Bearer secret-token', 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const res = await handler.fetch(req, env, {} as ExecutionContext);
  assert.equal(res.status, 200);
  assert.ok(forwardedBody !== null);
  assert.deepEqual((forwardedBody as Record<string, unknown>).toAdmin, [
    'mailflow.support@gmail.com',
    'farhankhalid17968@gmail.com',
  ]);
  assert.equal((forwardedBody as Record<string, unknown>).toUser, 'aarav@example.com');
});
