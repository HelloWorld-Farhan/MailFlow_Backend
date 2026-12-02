/**
 * MailFlow Feedback Relay — Google Apps Script (paste into script.google.com -> Code.gs)
 * Deploy as Web App: Execute as "Me" | Who has access: "Anyone"
 * Zero hardcoded URLs or email addresses — all recipients & HTML bodies come from Cloudflare Worker env/payload.
 */
function doPost(e) {
  try {
    var data = JSON.parse((e && e.postData && e.postData.contents) ? e.postData.contents : '{}');

    // 1. Send feedback details to admin email(s)
    var admins = Array.isArray(data.toAdmin) ? data.toAdmin : [data.toAdmin];
    admins.forEach(function (adminEmail) {
      if (adminEmail && typeof adminEmail === 'string') {
        MailApp.sendEmail({
          to: adminEmail.trim(),
          subject: data.adminSubject || 'New MailFlow Feedback',
          htmlBody: data.adminHtml || '',
          replyTo: data.toUser || undefined
        });
      }
    });

    // 2. Send professional Thank-You email to the user
    if (data.toUser && typeof data.toUser === 'string') {
      MailApp.sendEmail({
        to: data.toUser.trim(),
        subject: data.userSubject || 'Thank you for your MailFlow feedback!',
        htmlBody: data.userHtml || ''
      });
    }

    return ContentService
      .createTextOutput(JSON.stringify({ ok: true }))
      .setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    return ContentService
      .createTextOutput(JSON.stringify({ ok: false, error: String(err) }))
      .setMimeType(ContentService.MimeType.JSON);
  }
}
