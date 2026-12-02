/**
 * Minimal Light-UI HTML email templates for MailFlow feedback.
 * Palette matches Flutter AppTheme Light Mode (#FFFFFF, #F0F7FF, #2563EB, #1E293B, #64748B, #E2E8F0).
 */

export interface FeedbackPayload {
  userName: string;
  userEmail: string;
  category: string;
  rating: number;
  message: string;
  appVersion?: string;
  deviceInfo?: string;
  submittedAt?: string;
}

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderStars(rating: number): string {
  const safe = Math.max(0, Math.min(5, Math.round(rating)));
  if (safe <= 0) return 'Not rated';
  return `${'★'.repeat(safe)}${'☆'.repeat(5 - safe)} (${safe}/5)`;
}

/**
 * Clean, professional Light-UI "Thank You" email sent to the user (thanks content only).
 */
export function buildFeedbackThanksHtml(data: FeedbackPayload): string {
  const name = escapeHtml((data.userName || '').trim() || 'there');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Thank you for your MailFlow feedback</title>
</head>
<body style="margin:0;padding:0;background-color:#F0F7FF;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#1E293B;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#F0F7FF;padding:32px 14px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:520px;background-color:#FFFFFF;border:1px solid #E2E8F0;border-radius:16px;overflow:hidden;">
          <tr>
            <td style="padding:20px 24px;border-bottom:1px solid #E2E8F0;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
                <tr>
                  <td style="font-size:18px;font-weight:700;color:#2563EB;letter-spacing:-0.2px;">MailFlow</td>
                  <td align="right">
                    <span style="display:inline-block;padding:4px 10px;border-radius:999px;background-color:#ECFDF5;color:#10B981;font-size:11px;font-weight:700;">Thank You</span>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td style="padding:26px 24px;">
              <h1 style="margin:0 0 12px 0;font-size:20px;font-weight:700;color:#1E293B;">Thank you for your feedback, ${name}!</h1>
              <p style="margin:0 0 14px 0;font-size:14px;line-height:1.65;color:#475569;">
                We truly appreciate you taking the time to share your thoughts with us. Your feedback helps us improve MailFlow and deliver a faster, smoother experience in upcoming updates.
              </p>
              <p style="margin:0;font-size:14px;line-height:1.65;color:#475569;">
                Our team carefully reviews every suggestion and request. Thank you for being a valued part of the MailFlow community.
              </p>
            </td>
          </tr>
          <tr>
            <td style="padding:14px 24px;background-color:#F8FAFC;border-top:1px solid #E2E8F0;font-size:11.5px;color:#94A3B8;text-align:center;">
              Warm regards, MailFlow Support • mailflow.support@gmail.com
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

/**
 * Light-UI admin notification email containing all details filled by the user.
 */
export function buildFeedbackInfoHtml(data: FeedbackPayload): string {
  const userName = escapeHtml((data.userName || '').trim() || 'Anonymous');
  const userEmail = escapeHtml(data.userEmail || 'Unknown');
  const category = escapeHtml(data.category || 'General');
  const ratingStr = escapeHtml(renderStars(data.rating));
  const version = escapeHtml(data.appVersion || 'Unknown');
  const device = escapeHtml(data.deviceInfo || 'Unknown');
  const submittedAt = escapeHtml(data.submittedAt || new Date().toISOString());
  const message = escapeHtml(data.message || '').replace(/\n/g, '<br/>');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>New MailFlow Feedback</title>
</head>
<body style="margin:0;padding:0;background-color:#F0F7FF;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#1E293B;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#F0F7FF;padding:28px 14px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background-color:#FFFFFF;border:1px solid #E2E8F0;border-radius:16px;overflow:hidden;">
          <tr>
            <td style="padding:20px 24px;border-bottom:1px solid #E2E8F0;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
                <tr>
                  <td style="font-size:17px;font-weight:700;color:#2563EB;">MailFlow Feedback</td>
                  <td align="right">
                    <span style="display:inline-block;padding:4px 10px;border-radius:999px;background-color:#EFF6FF;color:#2563EB;font-size:11px;font-weight:700;">${category}</span>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td style="padding:22px 24px;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="font-size:13px;line-height:1.55;">
                <tr>
                  <td style="padding:4px 0;color:#64748B;width:120px;"><strong>Name:</strong></td>
                  <td style="padding:4px 0;color:#1E293B;font-weight:600;">${userName}</td>
                </tr>
                <tr>
                  <td style="padding:4px 0;color:#64748B;"><strong>Email ID:</strong></td>
                  <td style="padding:4px 0;color:#1E293B;">${userEmail}</td>
                </tr>
                <tr>
                  <td style="padding:4px 0;color:#64748B;"><strong>Update Area:</strong></td>
                  <td style="padding:4px 0;color:#2563EB;font-weight:600;">${category}</td>
                </tr>
                <tr>
                  <td style="padding:4px 0;color:#64748B;"><strong>Rating:</strong></td>
                  <td style="padding:4px 0;color:#F59E0B;font-weight:700;">${ratingStr}</td>
                </tr>
                <tr>
                  <td style="padding:4px 0;color:#64748B;"><strong>App Version:</strong></td>
                  <td style="padding:4px 0;color:#1E293B;">${version}</td>
                </tr>
                <tr>
                  <td style="padding:4px 0;color:#64748B;"><strong>Device:</strong></td>
                  <td style="padding:4px 0;color:#1E293B;">${device}</td>
                </tr>
                <tr>
                  <td style="padding:4px 0;color:#64748B;"><strong>Submitted:</strong></td>
                  <td style="padding:4px 0;color:#64748B;">${submittedAt}</td>
                </tr>
              </table>
              <div style="margin-top:16px;padding:14px 16px;background-color:#F4F8FF;border:1px solid #E2E8F0;border-radius:12px;">
                <div style="font-size:11px;font-weight:700;color:#2563EB;text-transform:uppercase;letter-spacing:0.4px;margin-bottom:6px;">What User Wants Updated</div>
                <div style="font-size:14px;line-height:1.6;color:#1E293B;">${message}</div>
              </div>
            </td>
          </tr>
          <tr>
            <td style="padding:12px 24px;background-color:#F8FAFC;border-top:1px solid #E2E8F0;font-size:11px;color:#94A3B8;text-align:center;">
              Sent via MailFlow In-App Feedback
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}
