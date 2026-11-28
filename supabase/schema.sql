-- MailFlow Supabase Schema (No hardcoded URLs, keys, or secrets)
-- Run this once in Supabase Dashboard -> SQL Editor

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. Encrypted Google OAuth refresh tokens (strictly service_role only)
CREATE TABLE IF NOT EXISTS public.sender_tokens (
  sender_email TEXT PRIMARY KEY,
  encrypted_refresh_token TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. Scheduled campaigns
CREATE TABLE IF NOT EXISTS public.campaigns (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  schedule_name TEXT,
  sender_email TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('Single', 'Multiple', 'PDF', 'Merged')),
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  daily_limit INT NOT NULL DEFAULT 50 CHECK (daily_limit >= 1 AND daily_limit <= 50),
  delay_minutes INT NOT NULL DEFAULT 2 CHECK (delay_minutes >= 0 AND delay_minutes <= 120),
  total_count INT NOT NULL CHECK (total_count >= 1),
  sent_count INT NOT NULL DEFAULT 0,
  failed_count INT NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'Scheduled' CHECK (
    status IN ('Scheduled', 'Running', 'Paused', 'Completed', 'Failed')
  ),
  force_weekend BOOLEAN NOT NULL DEFAULT FALSE,
  queued_after UUID REFERENCES public.campaigns(id) ON DELETE SET NULL,
  pdf_name TEXT,
  scheduled_date TEXT,
  scheduled_time TEXT,
  merge_meta JSONB,
  last_sent_at TIMESTAMPTZ,
  today_sent_count INT NOT NULL DEFAULT 0,
  today_sent_date DATE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Idempotent column additions for existing deployments
ALTER TABLE public.campaigns ADD COLUMN IF NOT EXISTS device_id TEXT;
CREATE INDEX IF NOT EXISTS idx_campaigns_device_id ON public.campaigns (device_id);
ALTER TABLE public.campaigns ADD COLUMN IF NOT EXISTS pdf_name TEXT;
ALTER TABLE public.campaigns ADD COLUMN IF NOT EXISTS scheduled_date TEXT;
ALTER TABLE public.campaigns ADD COLUMN IF NOT EXISTS scheduled_time TEXT;
ALTER TABLE public.campaigns ADD COLUMN IF NOT EXISTS merge_meta JSONB;
ALTER TABLE public.campaigns ADD COLUMN IF NOT EXISTS last_sent_at TIMESTAMPTZ;
ALTER TABLE public.campaigns ADD COLUMN IF NOT EXISTS today_sent_count INT NOT NULL DEFAULT 0;
ALTER TABLE public.campaigns ADD COLUMN IF NOT EXISTS today_sent_date DATE;
ALTER TABLE public.campaigns DROP CONSTRAINT IF EXISTS campaigns_delay_minutes_check;
ALTER TABLE public.campaigns ADD CONSTRAINT campaigns_delay_minutes_check CHECK (delay_minutes >= 0 AND delay_minutes <= 120);

-- 3. Individual recipient send jobs with pre-computed wall-clock send_at
CREATE TABLE IF NOT EXISTS public.email_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id UUID NOT NULL REFERENCES public.campaigns(id) ON DELETE CASCADE,
  sender_email TEXT NOT NULL,
  recipient_email TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  send_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (
    status IN ('pending', 'sending', 'sent', 'failed', 'paused')
  ),
  error_message TEXT,
  claimed_at TIMESTAMPTZ,
  sent_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_email_jobs_due
  ON public.email_jobs (send_at)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS idx_email_jobs_campaign_status
  ON public.email_jobs (campaign_id, status);

-- 4. Per-sender daily quota counter
CREATE TABLE IF NOT EXISTS public.daily_usage (
  sender_email TEXT NOT NULL,
  usage_date DATE NOT NULL,
  sent_count INT NOT NULL DEFAULT 0,
  PRIMARY KEY (sender_email, usage_date)
);

-- 5. Atomic due-job claimer enforcing per-sender daily cap (default 50, unlimited global)
DROP FUNCTION IF EXISTS public.claim_due_email_jobs(INT, INT, INT);
CREATE OR REPLACE FUNCTION public.claim_due_email_jobs(
  p_max_per_sender INT DEFAULT 50,
  p_batch_limit INT DEFAULT 50
)
RETURNS TABLE (
  job_id UUID,
  campaign_id UUID,
  sender_email TEXT,
  recipient_email TEXT,
  subject TEXT,
  body TEXT,
  encrypted_refresh_token TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_today DATE := (NOW() AT TIME ZONE 'UTC')::DATE;
BEGIN
  -- Recover orphaned 'sending' rows if a worker invocation died mid-flight
  UPDATE public.email_jobs
     SET status = 'pending', claimed_at = NULL
   WHERE status = 'sending'
     AND claimed_at < NOW() - INTERVAL '5 minutes';

  RETURN QUERY
  WITH locked AS (
    SELECT j.id
    FROM public.email_jobs j
    JOIN public.campaigns c ON c.id = j.campaign_id
    JOIN public.sender_tokens t ON t.sender_email = j.sender_email
    LEFT JOIN public.daily_usage du
      ON du.sender_email = j.sender_email AND du.usage_date = v_today
    LEFT JOIN public.campaigns blocker ON blocker.id = c.queued_after
    WHERE j.status = 'pending'
      AND j.send_at <= NOW()
      AND c.status IN ('Scheduled', 'Running')
      AND (c.queued_after IS NULL OR blocker.status IN ('Completed', 'Failed'))
      AND COALESCE(du.sent_count, 0) < p_max_per_sender
      AND (CASE WHEN c.today_sent_date = v_today THEN c.today_sent_count ELSE 0 END) < c.daily_limit
      AND (
        c.delay_minutes = 0
        OR c.last_sent_at IS NULL
        OR c.last_sent_at <= NOW() - ((c.delay_minutes * 60 - 20) * INTERVAL '1 second')
      )
    ORDER BY j.send_at ASC
    LIMIT 500
    FOR UPDATE OF j SKIP LOCKED
  ),
  eligible AS (
    SELECT
      j.id,
      j.campaign_id,
      j.sender_email,
      j.recipient_email,
      j.subject,
      j.body,
      t.encrypted_refresh_token,
      c.daily_limit AS campaign_limit,
      c.delay_minutes AS campaign_delay_minutes,
      (CASE WHEN c.today_sent_date = v_today THEN c.today_sent_count ELSE 0 END) AS campaign_today_used,
      COALESCE(du.sent_count, 0) AS sender_used,
      ROW_NUMBER() OVER (PARTITION BY j.sender_email ORDER BY j.send_at ASC, j.id ASC) AS sender_rn,
      ROW_NUMBER() OVER (PARTITION BY j.campaign_id ORDER BY j.send_at ASC, j.id ASC) AS campaign_rn
    FROM public.email_jobs j
    JOIN locked l ON l.id = j.id
    JOIN public.campaigns c ON c.id = j.campaign_id
    JOIN public.sender_tokens t ON t.sender_email = j.sender_email
    LEFT JOIN public.daily_usage du
      ON du.sender_email = j.sender_email AND du.usage_date = v_today
  ),
  capped AS (
    SELECT e.*
      FROM eligible e
     WHERE e.sender_used + e.sender_rn <= p_max_per_sender
       AND e.campaign_today_used + e.campaign_rn <= e.campaign_limit
       AND (e.campaign_delay_minutes = 0 OR e.campaign_rn = 1)
     ORDER BY e.sender_rn ASC, e.id ASC
     LIMIT p_batch_limit
  ),
  updated AS (
    UPDATE public.email_jobs j
       SET status = 'sending',
           claimed_at = NOW()
      FROM capped
     WHERE j.id = capped.id
    RETURNING
      j.id AS job_id,
      j.campaign_id,
      j.sender_email,
      j.recipient_email,
      j.subject,
      j.body,
      capped.encrypted_refresh_token
  )
  SELECT * FROM updated;

  -- Mark any newly started Scheduled campaign as Running immediately so Realtime emits Sending
  UPDATE public.campaigns c
     SET status = 'Running',
         updated_at = NOW()
   WHERE c.status = 'Scheduled'
     AND EXISTS (
       SELECT 1 FROM public.email_jobs j
        WHERE j.campaign_id = c.id AND j.status = 'sending'
     );
END;
$$;

-- 6. Atomic result recorder (updates job, daily_usage, and campaign counts/status)
CREATE OR REPLACE FUNCTION public.record_email_job_result(
  p_job_id UUID,
  p_campaign_id UUID,
  p_sender_email TEXT,
  p_success BOOLEAN,
  p_error TEXT DEFAULT NULL
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_today DATE := (NOW() AT TIME ZONE 'UTC')::DATE;
BEGIN
  UPDATE public.email_jobs
     SET status = CASE WHEN p_success THEN 'sent' ELSE 'failed' END,
         error_message = CASE WHEN p_success THEN NULL ELSE LEFT(COALESCE(p_error, 'Send failed'), 500) END,
         sent_at = CASE WHEN p_success THEN NOW() ELSE NULL END
   WHERE id = p_job_id;

  IF p_success THEN
    INSERT INTO public.daily_usage (sender_email, usage_date, sent_count)
    VALUES (p_sender_email, v_today, 1)
    ON CONFLICT (sender_email, usage_date)
    DO UPDATE SET sent_count = public.daily_usage.sent_count + 1;
  END IF;

  UPDATE public.campaigns c
     SET sent_count = c.sent_count + CASE WHEN p_success THEN 1 ELSE 0 END,
         failed_count = c.failed_count + CASE WHEN p_success THEN 0 ELSE 1 END,
         last_sent_at = CASE WHEN p_success THEN NOW() ELSE c.last_sent_at END,
         today_sent_count = CASE
           WHEN NOT p_success THEN CASE WHEN c.today_sent_date = v_today THEN c.today_sent_count ELSE 0 END
           WHEN c.today_sent_date = v_today THEN c.today_sent_count + 1
           ELSE 1
         END,
         today_sent_date = CASE WHEN p_success THEN v_today ELSE COALESCE(c.today_sent_date, v_today) END,
         status = CASE
           WHEN (c.sent_count + c.failed_count + 1) >= c.total_count THEN 'Completed'
           WHEN c.status = 'Paused' THEN 'Paused'
           ELSE 'Running'
         END,
         updated_at = NOW()
   WHERE c.id = p_campaign_id;
END;
$$;

-- 6b. Bulk resume helper (updates all paused job timestamps in 1 round-trip)
CREATE OR REPLACE FUNCTION public.resume_campaign_jobs(
  p_campaign_id UUID,
  p_job_ids UUID[],
  p_send_ats TIMESTAMPTZ[],
  p_force_weekend BOOLEAN
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF array_length(p_job_ids, 1) IS NOT NULL THEN
    UPDATE public.email_jobs j
       SET status = 'pending',
           send_at = u.send_at
      FROM UNNEST(p_job_ids, p_send_ats) AS u(id, send_at)
     WHERE j.id = u.id
       AND j.campaign_id = p_campaign_id;
  END IF;

  UPDATE public.campaigns
     SET status = 'Scheduled',
         force_weekend = p_force_weekend,
         updated_at = NOW()
   WHERE id = p_campaign_id;
END;
$$;

-- 7. Row Level Security & Role Grants (tokens hidden from anon/authenticated clients)
GRANT USAGE ON SCHEMA public TO service_role, anon, authenticated;
GRANT ALL ON public.sender_tokens, public.campaigns, public.email_jobs, public.daily_usage TO service_role;
REVOKE ALL ON public.sender_tokens FROM anon, authenticated;
GRANT SELECT ON public.campaigns, public.email_jobs, public.daily_usage TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_due_email_jobs(INT, INT) TO service_role;
GRANT EXECUTE ON FUNCTION public.record_email_job_result(UUID, UUID, TEXT, BOOLEAN, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.resume_campaign_jobs(UUID, UUID[], TIMESTAMPTZ[], BOOLEAN) TO service_role;

ALTER TABLE public.sender_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.campaigns ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.daily_usage ENABLE ROW LEVEL SECURITY;

-- Allow read-only realtime visibility for authenticated/anon app clients on non-secret tables
DROP POLICY IF EXISTS "campaigns_read" ON public.campaigns;
CREATE POLICY "campaigns_read" ON public.campaigns FOR SELECT USING (true);

DROP POLICY IF EXISTS "email_jobs_read" ON public.email_jobs;
CREATE POLICY "email_jobs_read" ON public.email_jobs FOR SELECT USING (true);

DROP POLICY IF EXISTS "daily_usage_read" ON public.daily_usage;
CREATE POLICY "daily_usage_read" ON public.daily_usage FOR SELECT USING (true);

-- 8. Enable Supabase Realtime publication for live Flutter UI updates
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'campaigns'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.campaigns;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'email_jobs'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.email_jobs;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'daily_usage'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.daily_usage;
  END IF;
END $$;
