# MailFlow Backend (Cloudflare Workers + Supabase)

Serverless, zero-sleep background email scheduler for **MailFlow**, built for exact-minute delivery, parallel multi-sender dispatch, multi-day PDF campaigns (up to 50/day per sender, 250/day global free-tier target), and real-time progress sync via Supabase Realtime.

---

## Architecture

1. **Supabase (PostgreSQL + Realtime)**
   - Stores `campaigns`, `email_jobs`, `daily_usage`, and AES-256-GCM encrypted `sender_tokens`.
   - Uses atomic `claim_due_email_jobs` (`FOR UPDATE SKIP LOCKED`) so due emails never double-send and daily caps (`50/sender`, `250/global`) are enforced transactionally.
   - Streams `campaigns`, `email_jobs`, and `daily_usage` changes in real time to Flutter.
2. **Cloudflare Worker (`src/`)**
   - Runs a built-in **1-minute Cron Trigger** (`* * * * *`) with zero container sleep.
   - Groups due jobs by `sender_email` and sends distinct senders in **parallel** (`Promise.all`).
   - Refreshes Gmail OAuth access tokens automatically using encrypted offline `refresh_token`s.
   - **Zero hardcoded URLs or secrets**: all service URLs, API endpoints, and keys are loaded dynamically from Worker environment variables / secrets.

---

## Dynamic Configuration (No Hardcoded URLs)

All URLs and credentials are injected at runtime via environment variables (`.dev.vars` locally, `wrangler secret put` in production):

| Variable | Description |
| :--- | :--- |
| `SUPABASE_URL` | Your Supabase project base URL |
| `SUPABASE_SERVICE_ROLE_KEY` | Supabase service-role key (server-side only) |
| `GOOGLE_CLIENT_ID` | Google Cloud OAuth Web Client ID |
| `GOOGLE_CLIENT_SECRET` | Google Cloud OAuth Web Client Secret |
| `GOOGLE_TOKEN_URL` | Google OAuth2 token endpoint |
| `GOOGLE_USERINFO_URL` | Google OAuth2 userinfo endpoint |
| `GMAIL_API_BASE_URL` | Gmail API v1 base URL |
| `TOKEN_ENCRYPTION_KEY` | 32-byte Base64 AES-256-GCM key for encrypting refresh tokens |
| `API_AUTH_SECRET` | Shared Bearer secret for authenticating app/admin API calls |
| `MAX_DAILY_PER_SENDER` | Max emails per sender per day (default `50`) |
| `MAX_DAILY_GLOBAL` | Max global emails per day across all senders (default `250`) |

---

## Quick Start

1. **Create Supabase tables**: Run `supabase/schema.sql` in your Supabase SQL Editor.
2. **Configure local secrets**: Copy `env/.dev.vars.example` to `.dev.vars` in the project root and fill in your values.
3. **Install dev dependencies & run tests**:
   ```bash
   npm install
   npm test
   npm run typecheck
   ```
4. **Run locally**:
   ```bash
   npx wrangler dev --test-scheduled
   ```
5. **Deploy to Cloudflare Workers**:
   ```bash
   npx wrangler secret put SUPABASE_URL
   npx wrangler secret put SUPABASE_SERVICE_ROLE_KEY
   npx wrangler secret put GOOGLE_CLIENT_ID
   npx wrangler secret put GOOGLE_CLIENT_SECRET
   npx wrangler secret put GOOGLE_TOKEN_URL
   npx wrangler secret put GOOGLE_USERINFO_URL
   npx wrangler secret put GMAIL_API_BASE_URL
   npx wrangler secret put TOKEN_ENCRYPTION_KEY
   npx wrangler secret put API_AUTH_SECRET
   npx wrangler deploy
   ```

---

## API Endpoints

- `GET /health` — Health check (verifies required env configuration without exposing secrets).
- `POST /oauth/exchange` — Exchanges a Google `serverAuthCode` for a `refresh_token`, encrypts it with AES-256-GCM, and stores it in `sender_tokens`.
- `POST /campaigns` — Validates and schedules `Single`, `Multiple`, `PDF`, or `Merged` campaigns across multi-day slots (`send_at` computed from `start_at`, `delay_minutes`, `daily_limit`, and weekend rules).
- `POST /campaigns/:id/pause` — Pauses remaining pending jobs for a campaign.
- `POST /campaigns/:id/resume` — Resumes paused jobs (optionally recalculating timestamps or allowing weekends).
- `DELETE /campaigns/:id` — Deletes a campaign and cascades to its jobs.
