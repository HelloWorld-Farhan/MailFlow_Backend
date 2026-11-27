import type { AppConfig } from './config.ts';

function toBase64Utf8(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function toBase64UrlUtf8(input: string): string {
  return toBase64Utf8(input).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Builds an RFC 2822 UTF-8 HTML email encoded as Base64url for the Gmail API. */
export function buildRawGmailMessage(params: {
  from: string;
  to: string;
  subject: string;
  htmlBody: string;
}): string {
  const encodedSubject = `=?utf-8?B?${toBase64Utf8(params.subject)}?=`;
  const raw = [
    `From: ${params.from}`,
    `To: ${params.to}`,
    `Subject: ${encodedSubject}`,
    'MIME-Version: 1.0',
    'Content-Type: text/html; charset="UTF-8"',
    '',
    params.htmlBody,
  ].join('\r\n');

  return toBase64UrlUtf8(raw);
}

/** Exchanges an OAuth serverAuthCode for tokens and fetches the verified sender email. */
export async function exchangeAuthCode(
  cfg: AppConfig,
  authCode: string,
  fetchFn: typeof fetch = fetch,
): Promise<{ email: string; refreshToken: string; accessToken: string }> {
  const body = new URLSearchParams({
    code: authCode,
    client_id: cfg.googleClientId,
    client_secret: cfg.googleClientSecret,
    grant_type: 'authorization_code',
  });

  const tokenRes = await fetchFn(cfg.googleTokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  if (!tokenRes.ok) {
    throw new Error(`OAuth token exchange failed (${tokenRes.status}): ${await tokenRes.text()}`);
  }

  const tokenJson = (await tokenRes.json()) as {
    access_token?: string;
    refresh_token?: string;
  };
  if (!tokenJson.access_token || !tokenJson.refresh_token) {
    throw new Error('Google OAuth response missing access_token or refresh_token');
  }

  const profileRes = await fetchFn(cfg.googleUserinfoUrl, {
    headers: { Authorization: `Bearer ${tokenJson.access_token}` },
  });
  if (!profileRes.ok) {
    throw new Error(`Failed to verify Google user profile (${profileRes.status})`);
  }
  const profile = (await profileRes.json()) as { email?: string };
  if (!profile.email) {
    throw new Error('Google user profile missing email');
  }

  return {
    email: profile.email.toLowerCase(),
    refreshToken: tokenJson.refresh_token,
    accessToken: tokenJson.access_token,
  };
}

/** Refreshes a short-lived Gmail access token from an offline refresh token. */
export async function refreshAccessToken(
  cfg: AppConfig,
  refreshToken: string,
  fetchFn: typeof fetch = fetch,
): Promise<string> {
  const body = new URLSearchParams({
    client_id: cfg.googleClientId,
    client_secret: cfg.googleClientSecret,
    refresh_token: refreshToken,
    grant_type: 'refresh_token',
  });

  const res = await fetchFn(cfg.googleTokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  if (!res.ok) {
    throw new Error(`Token refresh failed (${res.status}): ${await res.text()}`);
  }

  const data = (await res.json()) as { access_token?: string };
  if (!data.access_token) {
    throw new Error('Token refresh response missing access_token');
  }
  return data.access_token;
}

/** Sends one email via the configured Gmail API endpoint. */
export async function sendViaGmail(
  cfg: AppConfig,
  accessToken: string,
  params: { from: string; to: string; subject: string; htmlBody: string },
  fetchFn: typeof fetch = fetch,
): Promise<{ ok: boolean; error?: string }> {
  const raw = buildRawGmailMessage(params);
  const res = await fetchFn(`${cfg.gmailApiBaseUrl}/users/me/messages/send`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ raw }),
  });

  if (res.ok) {
    return { ok: true };
  }
  const detail = await res.text();
  return { ok: false, error: `HTTP ${res.status}: ${detail}` };
}
