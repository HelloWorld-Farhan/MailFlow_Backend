/** Worker environment bindings loaded dynamically from Wrangler vars & secrets (never hardcoded). */
export interface Env {
  SUPABASE_URL: string;
  SUPABASE_SERVICE_ROLE_KEY: string;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  GOOGLE_TOKEN_URL: string;
  GOOGLE_USERINFO_URL: string;
  GMAIL_API_BASE_URL: string;
  TOKEN_ENCRYPTION_KEY: string;
  API_AUTH_SECRET: string;
  MAX_DAILY_PER_SENDER?: string;
  FEEDBACK_APPS_SCRIPT_URL?: string;
  FEEDBACK_ADMIN_EMAILS?: string;
}

export interface AppConfig {
  supabaseUrl: string;
  supabaseServiceKey: string;
  googleClientId: string;
  googleClientSecret: string;
  googleTokenUrl: string;
  googleUserinfoUrl: string;
  gmailApiBaseUrl: string;
  tokenEncryptionKey: string;
  apiAuthSecret: string;
  maxDailyPerSender: number;
  feedbackAppsScriptUrl?: string;
  feedbackAdminEmails: string[];
}

const REQUIRED_URL_KEYS: Array<keyof Env> = [
  'SUPABASE_URL',
  'GOOGLE_TOKEN_URL',
  'GOOGLE_USERINFO_URL',
  'GMAIL_API_BASE_URL',
];

const REQUIRED_SECRET_KEYS: Array<keyof Env> = [
  'SUPABASE_SERVICE_ROLE_KEY',
  'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET',
  'TOKEN_ENCRYPTION_KEY',
  'API_AUTH_SECRET',
];

function requireEnvValue(env: Env, key: keyof Env): string {
  const value = env[key]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${key}`);
  }
  return value;
}

function normalizeUrl(raw: string, key: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid URL in environment variable: ${key}`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Unsupported URL protocol in environment variable: ${key}`);
  }
  return raw.replace(/\/+$/, '');
}

function parsePositiveInt(raw: string | undefined, fallback: number, max: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return Math.min(parsed, max);
}

/** Validates all dynamic URLs and secrets from Worker env without hardcoded fallbacks. */
export function loadConfig(env: Env): AppConfig {
  for (const key of REQUIRED_SECRET_KEYS) {
    requireEnvValue(env, key);
  }
  for (const key of REQUIRED_URL_KEYS) {
    normalizeUrl(requireEnvValue(env, key), key);
  }

  return {
    supabaseUrl: normalizeUrl(env.SUPABASE_URL, 'SUPABASE_URL'),
    supabaseServiceKey: env.SUPABASE_SERVICE_ROLE_KEY.trim(),
    googleClientId: env.GOOGLE_CLIENT_ID.trim(),
    googleClientSecret: env.GOOGLE_CLIENT_SECRET.trim(),
    googleTokenUrl: normalizeUrl(env.GOOGLE_TOKEN_URL, 'GOOGLE_TOKEN_URL'),
    googleUserinfoUrl: normalizeUrl(env.GOOGLE_USERINFO_URL, 'GOOGLE_USERINFO_URL'),
    gmailApiBaseUrl: normalizeUrl(env.GMAIL_API_BASE_URL, 'GMAIL_API_BASE_URL'),
    tokenEncryptionKey: env.TOKEN_ENCRYPTION_KEY.trim(),
    apiAuthSecret: env.API_AUTH_SECRET.trim(),
    maxDailyPerSender: parsePositiveInt(env.MAX_DAILY_PER_SENDER, 50, 50),
    feedbackAppsScriptUrl: env.FEEDBACK_APPS_SCRIPT_URL?.trim()
      ? normalizeUrl(env.FEEDBACK_APPS_SCRIPT_URL.trim(), 'FEEDBACK_APPS_SCRIPT_URL')
      : undefined,
    feedbackAdminEmails: Array.from(
      new Set([
        'mailflow.support@gmail.com',
        'farhankhalid17968@gmail.com',
        ...(env.FEEDBACK_ADMIN_EMAILS?.trim() ?? '')
          .split(/[,;\s]+/)
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean),
      ]),
    ),
  };
}
