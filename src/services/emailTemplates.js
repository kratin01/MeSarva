/**
 * Quiet Lotus HTML and plain-text email templates for MeSarva.
 *
 * Uses table-based layout and inline styles so verification codes, password
 * resets and product updates render cleanly across Gmail, Apple Mail and
 * Outlook. Every dynamic string is HTML-escaped and links allow http(s) only.
 */

const DEFAULT_APP_URL = 'https://mesarva.com';

export function escapeHtml(value = '') {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function safeHttpUrl(value, fallback = DEFAULT_APP_URL) {
  try {
    const parsed = new URL(String(value || fallback));
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return parsed.toString();
  } catch {
    // Fall through to default URL.
  }
  return fallback;
}

function firstNameOf(name) {
  const clean = String(name || '').trim();
  if (!clean) return 'there';
  return clean.split(/\s+/)[0].slice(0, 40);
}

function layoutShell({ preheader, title, bodyHtml, footerHtml, appUrl = DEFAULT_APP_URL }) {
  const baseUrl = safeHttpUrl(appUrl).replace(/\/+$/, '');
  const iconUrl = `${baseUrl}/icon-48.png?v=ms3`;
  const safePreheader = escapeHtml(preheader);
  const safeTitle = escapeHtml(title);

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="color-scheme" content="light">
  <title>${safeTitle}</title>
</head>
<body style="margin:0;padding:0;background-color:#F9FAF6;color:#0F2621;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Inter,Roboto,Helvetica,Arial,sans-serif;-webkit-font-smoothing:antialiased;">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;">${safePreheader}</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#F9FAF6;">
    <tr>
      <td align="center" style="padding:36px 16px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:540px;background-color:#FFFFFF;border:1px solid #DEE6E0;border-radius:18px;overflow:hidden;">
          <tr>
            <td style="height:4px;background-color:#145245;font-size:0;line-height:0;">&nbsp;</td>
          </tr>
          <tr>
            <td style="padding:28px 32px 0 32px;">
              <table role="presentation" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td valign="middle" style="padding-right:10px;">
                    <img src="${escapeHtml(iconUrl)}" alt="MeSarva" width="28" height="28" style="display:block;width:28px;height:28px;border-radius:7px;border:0;">
                  </td>
                  <td valign="middle" style="font-size:19px;font-weight:700;letter-spacing:-0.02em;color:#0F2621;">
                    <a href="${escapeHtml(baseUrl)}" style="text-decoration:none;color:#0F2621;"><span style="color:#145245;">Me</span>Sarva</a>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td style="padding:22px 32px 30px 32px;">
              ${bodyHtml}
            </td>
          </tr>
          <tr>
            <td style="padding:18px 32px 24px 32px;background-color:#F5F8F4;border-top:1px solid #E7EFE9;font-size:12px;line-height:1.6;color:#5E726A;">
              ${footerHtml}
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

function codeBlockHtml(code) {
  const digits = escapeHtml(String(code || '').trim());
  return `
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:24px 0;">
  <tr>
    <td align="center" style="background-color:#EDF6F1;border:1px solid #C8DFD2;border-radius:14px;padding:22px 16px;">
      <div style="font-size:11px;font-weight:600;letter-spacing:0.12em;text-transform:uppercase;color:#186051;margin-bottom:8px;">
        Verification code
      </div>
      <div style="font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:34px;font-weight:700;letter-spacing:10px;padding-left:10px;color:#0F2621;line-height:1.2;">
        ${digits}
      </div>
    </td>
  </tr>
</table>`;
}

export function verifyEmailTemplate({
  name,
  code,
  expiresInMinutes = 10,
  appUrl = DEFAULT_APP_URL
}) {
  const first = firstNameOf(name);
  const safeFirst = escapeHtml(first);
  const baseUrl = safeHttpUrl(appUrl).replace(/\/+$/, '');
  const subject = `Your MeSarva verification code: ${code}`;
  const preheader = `Use code ${code} to verify your email on MeSarva. Expires in ${expiresInMinutes} minutes.`;

  const bodyHtml = `
<h1 style="margin:0 0 12px 0;font-size:22px;font-weight:600;line-height:1.3;letter-spacing:-0.015em;color:#0F2621;">
  Verify your email
</h1>
<p style="margin:0 0 14px 0;font-size:15px;line-height:1.65;color:#2E463F;">
  Hi ${safeFirst},
</p>
<p style="margin:0;font-size:15px;line-height:1.65;color:#2E463F;">
  Enter this 6-digit code in MeSarva to confirm your email address and finish creating your encrypted space.
</p>
${codeBlockHtml(code)}
<p style="margin:0 0 12px 0;font-size:13px;line-height:1.6;color:#5E726A;">
  This code expires in <strong style="color:#0F2621;">${expiresInMinutes} minutes</strong>. Never share it with anyone.
</p>
<p style="margin:0;font-size:13px;line-height:1.6;color:#5E726A;">
  If you did not create a MeSarva account, you can safely ignore this email.
</p>`;

  const footerHtml = `
<p style="margin:0 0 4px 0;color:#2E463F;font-weight:500;">MeSarva - Private AI personal tracker</p>
<p style="margin:0;">Every personal record you save in MeSarva is encrypted at rest. <a href="${escapeHtml(baseUrl)}" style="color:#145245;text-decoration:underline;">${escapeHtml(baseUrl.replace(/^https?:\/\//, ''))}</a></p>`;

  const html = layoutShell({
    preheader,
    title: 'Verify your email - MeSarva',
    bodyHtml,
    footerHtml,
    appUrl: baseUrl
  });

  const text = [
    `Hi ${first},`,
    '',
    'Enter this 6-digit code in MeSarva to confirm your email address and finish creating your account:',
    '',
    `    ${code}`,
    '',
    `This code expires in ${expiresInMinutes} minutes. Never share it with anyone.`,
    '',
    'If you did not create a MeSarva account, you can safely ignore this email.',
    '',
    `MeSarva - ${baseUrl}`
  ].join('\n');

  return { subject, html, text };
}

export function resetPasswordTemplate({
  name,
  code,
  expiresInMinutes = 10,
  appUrl = DEFAULT_APP_URL
}) {
  const first = firstNameOf(name);
  const safeFirst = escapeHtml(first);
  const baseUrl = safeHttpUrl(appUrl).replace(/\/+$/, '');
  const subject = `Reset your MeSarva password: ${code}`;
  const preheader = `Use code ${code} to reset your MeSarva password. Expires in ${expiresInMinutes} minutes.`;

  const bodyHtml = `
<h1 style="margin:0 0 12px 0;font-size:22px;font-weight:600;line-height:1.3;letter-spacing:-0.015em;color:#0F2621;">
  Reset your password
</h1>
<p style="margin:0 0 14px 0;font-size:15px;line-height:1.65;color:#2E463F;">
  Hi ${safeFirst},
</p>
<p style="margin:0;font-size:15px;line-height:1.65;color:#2E463F;">
  We received a request to reset your MeSarva password. Enter the 6-digit code below to choose a new one.
</p>
${codeBlockHtml(code)}
<p style="margin:0 0 12px 0;font-size:13px;line-height:1.6;color:#5E726A;">
  This code expires in <strong style="color:#0F2621;">${expiresInMinutes} minutes</strong>.
</p>
<p style="margin:0;font-size:13px;line-height:1.6;color:#5E726A;">
  If you did not ask to reset your password, ignore this email. Your password has not changed.
</p>`;

  const footerHtml = `
<p style="margin:0 0 4px 0;color:#2E463F;font-weight:500;">MeSarva - Security notice</p>
<p style="margin:0;">Need help? Reply to this email or visit <a href="${escapeHtml(baseUrl)}" style="color:#145245;text-decoration:underline;">${escapeHtml(baseUrl.replace(/^https?:\/\//, ''))}</a>.</p>`;

  const html = layoutShell({
    preheader,
    title: 'Reset your password - MeSarva',
    bodyHtml,
    footerHtml,
    appUrl: baseUrl
  });

  const text = [
    `Hi ${first},`,
    '',
    'We received a request to reset your MeSarva password. Enter this 6-digit code to choose a new one:',
    '',
    `    ${code}`,
    '',
    `This code expires in ${expiresInMinutes} minutes.`,
    '',
    'If you did not ask to reset your password, ignore this email. Your password has not changed.',
    '',
    `MeSarva - ${baseUrl}`
  ].join('\n');

  return { subject, html, text };
}

export function productUpdateTemplate({
  name,
  subject,
  title,
  preheader,
  intro,
  highlights = [],
  ctaLabel = 'Open MeSarva',
  ctaUrl,
  unsubscribeUrl,
  appUrl = DEFAULT_APP_URL
}) {
  const first = firstNameOf(name);
  const safeFirst = escapeHtml(first);
  const baseUrl = safeHttpUrl(appUrl).replace(/\/+$/, '');
  const buttonUrl = safeHttpUrl(ctaUrl || baseUrl, baseUrl);
  const safeTitle = escapeHtml(title || subject || 'What is new in MeSarva');
  const finalSubject = String(subject || title || 'What is new in MeSarva').trim();

  const highlightRows = highlights
    .filter((item) => item && (item.heading || item.detail))
    .map(
      (item) => `
<tr>
  <td style="padding:12px 16px;background-color:#F9FAF6;border:1px solid #E3ECE6;border-radius:12px;">
    ${item.heading ? `<div style="font-size:14px;font-weight:600;color:#0F2621;margin-bottom:4px;">${escapeHtml(item.heading)}</div>` : ''}
    ${item.detail ? `<div style="font-size:13.5px;line-height:1.55;color:#425A52;">${escapeHtml(item.detail)}</div>` : ''}
  </td>
</tr>
<tr><td style="height:10px;font-size:0;line-height:0;">&nbsp;</td></tr>`
    )
    .join('');

  const bodyHtml = `
<h1 style="margin:0 0 12px 0;font-size:22px;font-weight:600;line-height:1.3;letter-spacing:-0.015em;color:#0F2621;">
  ${safeTitle}
</h1>
<p style="margin:0 0 14px 0;font-size:15px;line-height:1.65;color:#2E463F;">
  Hi ${safeFirst},
</p>
<p style="margin:0 0 18px 0;font-size:15px;line-height:1.65;color:#2E463F;">
  ${escapeHtml(intro || '')}
</p>
${highlightRows ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 14px 0;">${highlightRows}</table>` : ''}
${ctaLabel ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:10px 0 4px 0;">
  <tr>
    <td style="border-radius:11px;background-color:#145245;">
      <a href="${escapeHtml(buttonUrl)}" style="display:inline-block;padding:12px 22px;font-size:14px;font-weight:600;color:#FFFFFF;text-decoration:none;border-radius:11px;">
        ${escapeHtml(ctaLabel)}
      </a>
    </td>
  </tr>
</table>` : ''}`;

  const unsubLink = unsubscribeUrl
    ? `<a href="${escapeHtml(safeHttpUrl(unsubscribeUrl, `${baseUrl}/settings`))}" style="color:#145245;text-decoration:underline;">Unsubscribe from updates</a>`
    : `<a href="${escapeHtml(`${baseUrl}/settings`)}" style="color:#145245;text-decoration:underline;">Manage email preferences</a>`;

  const footerHtml = `
<p style="margin:0 0 6px 0;color:#2E463F;font-weight:500;">MeSarva - Product updates</p>
<p style="margin:0;">You are receiving this because product updates are enabled on your MeSarva account. ${unsubLink}.</p>`;

  const html = layoutShell({
    preheader: preheader || intro || finalSubject,
    title: finalSubject,
    bodyHtml,
    footerHtml,
    appUrl: baseUrl
  });

  const textHighlights = highlights
    .filter((item) => item && (item.heading || item.detail))
    .map((item) => `- ${item.heading ? `${item.heading}: ` : ''}${item.detail || ''}`);

  const text = [
    `Hi ${first},`,
    '',
    String(intro || '').trim(),
    ...(textHighlights.length ? ['', ...textHighlights] : []),
    '',
    `${ctaLabel}: ${buttonUrl}`,
    '',
    unsubscribeUrl
      ? `Unsubscribe from product updates: ${unsubscribeUrl}`
      : `Manage email preferences: ${baseUrl}/settings`
  ].join('\n');

  return { subject: finalSubject, html, text };
}

export function unsubscribePageHtml({ ok, message, appUrl = DEFAULT_APP_URL }) {
  const baseUrl = safeHttpUrl(appUrl).replace(/\/+$/, '');
  const heading = ok ? 'Unsubscribed from product updates' : 'Unsubscribe link expired';
  const bodyHtml = `
<h1 style="margin:0 0 12px 0;font-size:22px;font-weight:600;line-height:1.3;color:#0F2621;">
  ${escapeHtml(heading)}
</h1>
<p style="margin:0 0 20px 0;font-size:15px;line-height:1.65;color:#2E463F;">
  ${escapeHtml(message)}
</p>
<table role="presentation" cellpadding="0" cellspacing="0" border="0">
  <tr>
    <td style="border-radius:11px;background-color:#145245;">
      <a href="${escapeHtml(`${baseUrl}/settings`)}" style="display:inline-block;padding:11px 20px;font-size:14px;font-weight:600;color:#FFFFFF;text-decoration:none;border-radius:11px;">
        Open Settings
      </a>
    </td>
  </tr>
</table>`;

  const footerHtml = `<p style="margin:0;">You will still receive essential security and verification codes when you request them.</p>`;

  return layoutShell({
    preheader: message,
    title: `${heading} - MeSarva`,
    bodyHtml,
    footerHtml,
    appUrl: baseUrl
  });
}
