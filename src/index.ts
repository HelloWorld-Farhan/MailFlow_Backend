import { loadConfig, type AppConfig, type Env } from './config.ts';
import { decryptToken, encryptToken, timingSafeEqual } from './crypto.ts';
import { exchangeAuthCode, refreshAccessToken, sendViaGmail } from './gmail.ts';
import { buildScheduleSlots } from './scheduler.ts';
import { SupabaseClient, type ClaimedEmailJob } from './supabase.ts';
import { buildFeedbackInfoHtml, buildFeedbackThanksHtml } from './templates/feedback_templates.ts';

interface CampaignPayload {
  deviceId?: string;
  scheduleName?: string;
  senderEmail: string;
  type: 'Single' | 'Multiple' | 'PDF' | 'Merged';
  subject: string;
  body: string;
  recipients: string[];
  startAtIso: string;
  dailyLimit?: number;
  delayMinutes?: number;
  forceWeekend?: boolean;
  queuedAfter?: string | null;
  timezoneOffsetMinutes?: number;
  pdfName?: string | null;
  scheduledDate?: string | null;
  scheduledTime?: string | null;
  mergeMeta?: Record<string, unknown> | null;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function wrapFetch(fetchFn?: typeof fetch): typeof fetch {
  return fetchFn
    ? (input, init) => fetchFn(input, init)
    : (input, init) => fetch(input, init);
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function isAuthorized(request: Request, cfg: AppConfig): boolean {
  const auth = request.headers.get('Authorization') ?? '';
  if (!auth.startsWith('Bearer ')) return false;
  return timingSafeEqual(auth.slice(7).trim(), cfg.apiAuthSecret);
}

/**
 * Moves any remaining today `pending` jobs and campaign `scheduled_date` for senders
 * who reached `maxDailyPerSender` (50) to the next valid day (skipping weekends unless forced).
 */
async function rolloverExhaustedSenders(
  db: SupabaseClient,
  maxDailyPerSender: number,
): Promise<void> {
  const now = new Date();
  const todayIso = now.toISOString().slice(0, 10);
  const endOfTodayIso = `${todayIso}T23:59:59.999Z`;
  const todayDmy = `${String(now.getUTCDate()).padStart(2, '0')}/${String(now.getUTCMonth() + 1).padStart(2, '0')}/${now.getUTCFullYear()}`;

  const exhausted = await db.select<{ sender_email: string }>(
    'daily_usage',
    `usage_date=eq.${todayIso}&sent_count=gte.${maxDailyPerSender}&select=sender_email`,
  );
  if (exhausted.length === 0) return;

  for (const row of exhausted) {
    const sender = row.sender_email;
    const campaigns = await db.select<{
      id: string;
      scheduled_date: string | null;
      force_weekend: boolean;
    }>(
      'campaigns',
      `sender_email=eq.${encodeURIComponent(sender)}&status=in.(Scheduled,Running)&select=id,scheduled_date,force_weekend`,
    );
    if (campaigns.length === 0) continue;

    const campaignMap = new Map(campaigns.map((c) => [c.id, c]));
    const pendingToday = await db.select<{
      id: string;
      campaign_id: string;
      send_at: string;
    }>(
      'email_jobs',
      `sender_email=eq.${encodeURIComponent(sender)}&status=eq.pending&send_at=lte.${encodeURIComponent(endOfTodayIso)}&select=id,campaign_id,send_at`,
    );

    const rolledCampaigns = new Set<string>();
    for (const job of pendingToday) {
      const camp = campaignMap.get(job.campaign_id);
      if (!camp) continue;
      let nextMs = Date.parse(job.send_at) + 24 * 60 * 60_000;
      if (!camp.force_weekend) {
        while (new Date(nextMs).getUTCDay() === 0 || new Date(nextMs).getUTCDay() === 6) {
          nextMs += 24 * 60 * 60_000;
        }
      }
      await db.patch('email_jobs', `id=eq.${job.id}`, {
        send_at: new Date(nextMs).toISOString(),
      });
      rolledCampaigns.add(job.campaign_id);
    }

    for (const cid of rolledCampaigns) {
      const camp = campaignMap.get(cid);
      if (camp && camp.scheduled_date === todayDmy) {
        let nextDay = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
        if (!camp.force_weekend) {
          while (nextDay.getUTCDay() === 0 || nextDay.getUTCDay() === 6) {
            nextDay = new Date(nextDay.getTime() + 24 * 60 * 60_000);
          }
        }
        const nextDmy = `${String(nextDay.getUTCDate()).padStart(2, '0')}/${String(nextDay.getUTCMonth() + 1).padStart(2, '0')}/${nextDay.getUTCFullYear()}`;
        await db.patch('campaigns', `id=eq.${cid}`, { scheduled_date: nextDmy });
      }
    }
  }
}

/** Processes due email jobs in parallel grouped by sender_email. */
export async function dispatchDueEmails(
  cfg: AppConfig,
  fetchFn?: typeof fetch,
): Promise<{ claimed: number; sent: number; failed: number }> {
  const safeFetch = wrapFetch(fetchFn);
  const db = new SupabaseClient(cfg, safeFetch);
  const jobs = await db.rpc<ClaimedEmailJob[]>('claim_due_email_jobs', {
    p_max_per_sender: cfg.maxDailyPerSender,
    p_batch_limit: 15,
  });

  if (!jobs || jobs.length === 0) {
    await rolloverExhaustedSenders(db, cfg.maxDailyPerSender).catch(() => {});
    return { claimed: 0, sent: 0, failed: 0 };
  }

  // Group by sender so distinct sender accounts send concurrently
  const bySender = new Map<string, ClaimedEmailJob[]>();
  for (const job of jobs) {
    const list = bySender.get(job.sender_email) ?? [];
    list.push(job);
    bySender.set(job.sender_email, list);
  }

  let sent = 0;
  let failed = 0;

  await Promise.all(
    Array.from(bySender.entries()).map(async ([senderEmail, senderJobs]) => {
      let accessToken: string;
      try {
        const refreshToken = await decryptToken(
          senderJobs[0].encrypted_refresh_token,
          cfg.tokenEncryptionKey,
        );
        accessToken = await refreshAccessToken(cfg, refreshToken, safeFetch);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'OAuth refresh failed';
        for (const job of senderJobs) {
          await db.rpc('record_email_job_result', {
            p_job_id: job.job_id,
            p_campaign_id: job.campaign_id,
            p_sender_email: senderEmail,
            p_success: false,
            p_error: msg,
          });
          failed++;
        }
        return;
      }

      // Send in concurrent chunks of 5 (fast for 0-delay bursts; 1 item when delay > 0)
      for (let i = 0; i < senderJobs.length; i += 5) {
        const chunk = senderJobs.slice(i, i + 5);
        await Promise.all(
          chunk.map(async (job) => {
            const result = await sendViaGmail(
              cfg,
              accessToken,
              {
                from: senderEmail,
                to: job.recipient_email,
                subject: job.subject,
                htmlBody: job.body,
              },
              safeFetch,
            );

            await db.rpc('record_email_job_result', {
              p_job_id: job.job_id,
              p_campaign_id: job.campaign_id,
              p_sender_email: senderEmail,
              p_success: result.ok,
              p_error: result.error ?? null,
            });

            if (result.ok) sent++;
            else failed++;
          }),
        );
      }
    }),
  );

  await rolloverExhaustedSenders(db, cfg.maxDailyPerSender).catch(() => {});
  return { claimed: jobs.length, sent, failed };
}

/**
 * Computes the next wall-clock occurrence of `scheduledTime` ("hh:mm AM/PM" or "HH:mm")
 * at or after `now` in the user's timezone offset. If today's slot has already passed,
 * advances to tomorrow at that exact time.
 */
export function computeNextResumeSlot(
  scheduledTime: string | null | undefined,
  tzOffsetMinutes: number,
  now: Date = new Date(),
): { startAtIso: string; scheduledDateDmy: string } {
  const offsetMs = tzOffsetMinutes * 60_000;
  const localNow = new Date(now.getTime() + offsetMs);
  let hour = localNow.getUTCHours();
  let minute = localNow.getUTCMinutes();

  const match = (scheduledTime ?? '').trim().match(/^(\d{1,2}):(\d{2})(?:\s*(AM|PM))?$/i);
  if (match) {
    hour = parseInt(match[1], 10);
    minute = parseInt(match[2], 10);
    const ampm = match[3]?.toUpperCase();
    if (ampm === 'PM' && hour < 12) hour += 12;
    if (ampm === 'AM' && hour === 12) hour = 0;
  }

  let candidateLocalMs = Date.UTC(
    localNow.getUTCFullYear(),
    localNow.getUTCMonth(),
    localNow.getUTCDate(),
    hour,
    minute,
    0,
    0,
  );
  if (candidateLocalMs <= localNow.getTime()) {
    candidateLocalMs += 86_400_000;
  }

  const candidateLocal = new Date(candidateLocalMs);
  const dd = String(candidateLocal.getUTCDate()).padStart(2, '0');
  const mm = String(candidateLocal.getUTCMonth() + 1).padStart(2, '0');
  const yyyy = candidateLocal.getUTCFullYear();
  return {
    startAtIso: new Date(candidateLocalMs - offsetMs).toISOString(),
    scheduledDateDmy: `${dd}/${mm}/${yyyy}`,
  };
}

export function createHandler(fetchFn?: typeof fetch) {
  const safeFetch = wrapFetch(fetchFn);
  return {
    async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
      const url = new URL(request.url);
      let cfg: AppConfig;
      try {
        cfg = loadConfig(env);
      } catch (err) {
        return jsonResponse(
          { error: err instanceof Error ? err.message : 'Server misconfigured' },
          500,
        );
      }

      if (request.method === 'GET' && url.pathname === '/health') {
        return jsonResponse({
          ok: true,
          maxDailyPerSender: cfg.maxDailyPerSender,
        });
      }

      if (!isAuthorized(request, cfg)) {
        return jsonResponse({ error: 'Unauthorized' }, 401);
      }

      try {
        if (request.method === 'POST' && url.pathname === '/oauth/exchange') {
          const body = (await request.json()) as { serverAuthCode?: string };
          if (!body.serverAuthCode) {
            return jsonResponse({ error: 'serverAuthCode is required' }, 400);
          }

          const tokens = await exchangeAuthCode(cfg, body.serverAuthCode, safeFetch);
          const encrypted = await encryptToken(tokens.refreshToken, cfg.tokenEncryptionKey);
          const db = new SupabaseClient(cfg, safeFetch);
          await db.upsert(
            'sender_tokens',
            {
              sender_email: tokens.email,
              encrypted_refresh_token: encrypted,
              updated_at: new Date().toISOString(),
            },
            'sender_email',
          );

          return jsonResponse({ ok: true, senderEmail: tokens.email });
        }

        if (request.method === 'POST' && url.pathname === '/campaigns') {
          const payload = (await request.json()) as CampaignPayload;
          const sender = (payload.senderEmail ?? '').trim().toLowerCase();
          if (!EMAIL_RE.test(sender)) {
            return jsonResponse({ error: 'Valid senderEmail is required' }, 400);
          }
          const uniqueRecipients = Array.from(
            new Set(
              (payload.recipients ?? [])
                .map((r) => r.trim().toLowerCase())
                .filter((r) => EMAIL_RE.test(r)),
            ),
          );
          if (uniqueRecipients.length === 0) {
            return jsonResponse({ error: 'At least one valid recipient is required' }, 400);
          }
          if (!payload.subject?.trim() || !payload.body?.trim()) {
            return jsonResponse({ error: 'subject and body are required' }, 400);
          }

          if ((payload.type === 'Single' || payload.type === 'Multiple') && uniqueRecipients.length > cfg.maxDailyPerSender) {
            return jsonResponse({ error: `Max ${cfg.maxDailyPerSender} emails per day allowed.` }, 400);
          }

          const dailyLimit = Math.max(1, Math.min(50, Math.min(cfg.maxDailyPerSender, payload.dailyLimit ?? 40)));
          const delayMinutes = Math.max(0, Math.min(120, payload.delayMinutes ?? 2));
          const forceWeekend = payload.type === 'Single' ? (payload.forceWeekend ?? false) : false;
          const slots = buildScheduleSlots({
            recipients: uniqueRecipients,
            startAtIso: payload.startAtIso,
            dailyLimit,
            delayMinutes,
            forceWeekend,
            timezoneOffsetMinutes: payload.timezoneOffsetMinutes ?? 0,
          });

          const db = new SupabaseClient(cfg, safeFetch);
          const mergedMeta: Record<string, unknown> = {
            ...(payload.mergeMeta ?? {}),
            ...(payload.deviceId?.trim() ? { deviceId: payload.deviceId.trim() } : {}),
            ...(delayMinutes > 5 ? { delayMinutes } : {}),
          };
          const campaignRow: Record<string, unknown> = {
            device_id: payload.deviceId?.trim() || null,
            schedule_name: payload.scheduleName?.trim() || null,
            sender_email: sender,
            type: payload.type,
            subject: payload.subject,
            body: payload.body,
            daily_limit: dailyLimit,
            delay_minutes: delayMinutes,
            total_count: uniqueRecipients.length,
            force_weekend: forceWeekend,
            queued_after: payload.queuedAfter ?? null,
            pdf_name: payload.pdfName ?? null,
            scheduled_date: payload.scheduledDate ?? null,
            scheduled_time: payload.scheduledTime ?? null,
            merge_meta: Object.keys(mergedMeta).length > 0 ? mergedMeta : null,
          };
          let campaign: { id: string } | null = null;
          for (let attempt = 0; attempt < 3; attempt++) {
            try {
              campaign = await db.insertOne<{ id: string }>('campaigns', campaignRow);
              break;
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              if (msg.includes('device_id') && 'device_id' in campaignRow) {
                delete campaignRow.device_id;
                continue;
              }
              if (
                (msg.includes('campaigns_delay_minutes_check') || msg.includes('23514')) &&
                (campaignRow.delay_minutes as number) > 5
              ) {
                campaignRow.delay_minutes = 5;
                continue;
              }
              throw err;
            }
          }
          if (!campaign) {
            throw new Error('Failed to insert campaign');
          }

          await db.insertMany(
            'email_jobs',
            slots.map((slot) => ({
              campaign_id: campaign.id,
              sender_email: sender,
              recipient_email: slot.recipientEmail,
              subject: payload.subject,
              body: payload.body,
              send_at: slot.sendAtIso,
              status: 'pending',
            })),
          );

          // If the first job is already due, dispatch immediately instead of waiting up to 60s for cron.
          if (Date.parse(slots[0].sendAtIso) <= Date.now() + 5_000) {
            const immediateDispatch = dispatchDueEmails(cfg, safeFetch).catch(() => {});
            if (ctx) {
              ctx.waitUntil(immediateDispatch);
            } else {
              await immediateDispatch;
            }
          }

          return jsonResponse(
            {
              ok: true,
              campaignId: campaign.id,
              totalCount: uniqueRecipients.length,
              firstSendAt: slots[0].sendAtIso,
              lastSendAt: slots[slots.length - 1].sendAtIso,
            },
            201,
          );
        }

        const pauseMatch = url.pathname.match(/^\/campaigns\/([^/]+)\/pause$/);
        if (request.method === 'POST' && pauseMatch) {
          const id = pauseMatch[1];
          const db = new SupabaseClient(cfg, safeFetch);
          await db.patch('campaigns', `id=eq.${encodeURIComponent(id)}`, {
            status: 'Paused',
            updated_at: new Date().toISOString(),
          });
          await db.patch('email_jobs', `campaign_id=eq.${encodeURIComponent(id)}&status=eq.pending`, {
            status: 'paused',
          });
          return jsonResponse({ ok: true, id, status: 'Paused' });
        }

        const resumeMatch = url.pathname.match(/^\/campaigns\/([^/]+)\/resume$/);
        if (request.method === 'POST' && resumeMatch) {
          const id = resumeMatch[1];
          const body = (await request.json().catch(() => ({}))) as {
            forceWeekend?: boolean;
            timezoneOffsetMinutes?: number;
          };
          const db = new SupabaseClient(cfg, safeFetch);
          const [campaign] = await db.select<{
            type: string;
            scheduled_time: string | null;
            daily_limit: number;
            delay_minutes: number;
            force_weekend: boolean;
            merge_meta: Record<string, unknown> | null;
          }>('campaigns', `id=eq.${encodeURIComponent(id)}&select=type,scheduled_time,daily_limit,delay_minutes,force_weekend,merge_meta`);
          if (!campaign) {
            return jsonResponse({ error: 'Campaign not found' }, 404);
          }

          const forceWeekend = campaign.type === 'Single' ? (body.forceWeekend ?? campaign.force_weekend) : false;
          const effectiveDelay =
            typeof campaign.merge_meta?.delayMinutes === 'number'
              ? campaign.merge_meta.delayMinutes
              : campaign.delay_minutes;
          const tzOffsetMinutes = body.timezoneOffsetMinutes ?? 0;
          const { startAtIso, scheduledDateDmy } = computeNextResumeSlot(
            campaign.scheduled_time,
            tzOffsetMinutes,
          );
          const pausedJobs = await db.select<{ id: string; recipient_email: string }>(
            'email_jobs',
            `campaign_id=eq.${encodeURIComponent(id)}&status=eq.paused&select=id,recipient_email&order=send_at.asc`,
          );

          const slots = pausedJobs.length > 0
            ? buildScheduleSlots({
                recipients: pausedJobs.map((j) => j.recipient_email),
                startAtIso,
                dailyLimit: campaign.daily_limit,
                delayMinutes: effectiveDelay,
                forceWeekend,
                timezoneOffsetMinutes: tzOffsetMinutes,
              })
            : [];

          let effectiveScheduledDateDmy = scheduledDateDmy;
          if (!forceWeekend && slots.length > 0) {
            const firstLocal = new Date(Date.parse(slots[0].sendAtIso) + tzOffsetMinutes * 60_000);
            effectiveScheduledDateDmy = `${String(firstLocal.getUTCDate()).padStart(2, '0')}/${String(firstLocal.getUTCMonth() + 1).padStart(2, '0')}/${firstLocal.getUTCFullYear()}`;
          }

          await db.patch('campaigns', `id=eq.${encodeURIComponent(id)}`, {
            scheduled_date: effectiveScheduledDateDmy,
            force_weekend: forceWeekend,
            updated_at: new Date().toISOString(),
          });
          await db.rpc('resume_campaign_jobs', {
            p_campaign_id: id,
            p_job_ids: pausedJobs.map((j) => j.id),
            p_send_ats: slots.map((s) => s.sendAtIso),
            p_force_weekend: forceWeekend,
          });
          if (slots.length > 0 && Date.parse(slots[0].sendAtIso) <= Date.now() + 60_000) {
            const immediateDispatch = dispatchDueEmails(cfg, safeFetch).catch(() => {});
            if (ctx) {
              ctx.waitUntil(immediateDispatch);
            } else {
              await immediateDispatch;
            }
          }
          return jsonResponse({
            ok: true,
            id,
            status: 'Scheduled',
            scheduledDate: effectiveScheduledDateDmy,
            resumedJobs: pausedJobs.length,
          });
        }

        const patchMatch = url.pathname.match(/^\/campaigns\/([^/]+)$/);
        if (request.method === 'PATCH' && patchMatch) {
          const id = patchMatch[1];
          const body = (await request.json()) as {
            scheduleName?: string;
            subject?: string;
            body?: string;
            scheduledDate?: string;
            scheduledTime?: string;
            dailyLimit?: number;
            delayMinutes?: number;
            forceWeekend?: boolean;
            mergeMeta?: Record<string, unknown>;
          };
          const patchRow: Record<string, unknown> = {
            updated_at: new Date().toISOString(),
          };
          if (body.scheduleName !== undefined) patchRow.schedule_name = body.scheduleName;
          if (body.subject !== undefined) patchRow.subject = body.subject;
          if (body.body !== undefined) patchRow.body = body.body;
          if (body.scheduledDate !== undefined) patchRow.scheduled_date = body.scheduledDate;
          if (body.scheduledTime !== undefined) patchRow.scheduled_time = body.scheduledTime;
          if (body.dailyLimit !== undefined) patchRow.daily_limit = Math.min(50, Math.max(1, body.dailyLimit));
          if (body.delayMinutes !== undefined) patchRow.delay_minutes = body.delayMinutes;
          if (body.forceWeekend !== undefined) patchRow.force_weekend = body.forceWeekend;
          if (body.mergeMeta !== undefined) patchRow.merge_meta = body.mergeMeta;

          const db = new SupabaseClient(cfg, safeFetch);
          await db.patch('campaigns', `id=eq.${encodeURIComponent(id)}`, patchRow);
          return jsonResponse({ ok: true, id, updated: true });
        }

        const deleteMatch = url.pathname.match(/^\/campaigns\/([^/]+)$/);
        if (request.method === 'DELETE' && deleteMatch) {
          const id = deleteMatch[1];
          const db = new SupabaseClient(cfg, safeFetch);
          await db.remove('email_jobs', `campaign_id=eq.${encodeURIComponent(id)}`);
          await db.remove('campaigns', `id=eq.${encodeURIComponent(id)}`);
          return jsonResponse({ ok: true, id, deleted: true });
        }

        if (request.method === 'POST' && url.pathname === '/tick') {
          const stats = await dispatchDueEmails(cfg, safeFetch);
          return jsonResponse({ ok: true, ...stats });
        }

        if (request.method === 'POST' && url.pathname === '/feedback') {
          if (!cfg.feedbackAppsScriptUrl) {
            return jsonResponse({ error: 'Feedback service is not configured (FEEDBACK_APPS_SCRIPT_URL missing).' }, 503);
          }
          const body = await request.json() as {
            userName?: string;
            userEmail?: string;
            category?: string;
            rating?: number;
            message?: string;
            appVersion?: string;
            deviceInfo?: string;
          };
          const userName = (body.userName ?? '').trim();
          const userEmail = (body.userEmail ?? '').trim().toLowerCase();
          const category = (body.category ?? 'General').trim() || 'General';
          const message = (body.message ?? '').trim();
          const rating = typeof body.rating === 'number' ? body.rating : 5;
          if (!userName || !EMAIL_RE.test(userEmail) || !message) {
            return jsonResponse({ error: 'Please provide your name, a valid email address, and feedback message.' }, 400);
          }

          const payload = {
            userName,
            userEmail,
            category,
            rating,
            message,
            appVersion: body.appVersion ?? '4.0.0',
            deviceInfo: body.deviceInfo ?? 'Mobile',
            submittedAt: new Date().toISOString(),
          };

          const adminHtml = buildFeedbackInfoHtml(payload);
          const thanksHtml = buildFeedbackThanksHtml(payload);
          const scriptRes = await safeFetch(cfg.feedbackAppsScriptUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            redirect: 'follow',
            body: JSON.stringify({
              toAdmin: cfg.feedbackAdminEmails,
              adminSubject: `[MailFlow Feedback] ${category} from ${userName}`,
              adminHtml,
              toUser: userEmail,
              userSubject: 'Thank you for your MailFlow feedback!',
              userHtml: thanksHtml,
              feedback: payload,
            }),
          });
          if (!scriptRes.ok) {
            const detail = await scriptRes.text().catch(() => '');
            return jsonResponse({ error: `Feedback relay failed (${scriptRes.status}): ${detail}` }, 502);
          }
          return jsonResponse({ ok: true, deliveredToAdmin: cfg.feedbackAdminEmails, thankedUser: userEmail });
        }

        return jsonResponse({ error: 'Not found' }, 404);
      } catch (err) {
        return jsonResponse(
          { error: err instanceof Error ? err.message : 'Internal error' },
          500,
        );
      }
    },

    async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
      const cfg = loadConfig(env);
      ctx.waitUntil(dispatchDueEmails(cfg, safeFetch));
    },
  };
}

export default createHandler();
