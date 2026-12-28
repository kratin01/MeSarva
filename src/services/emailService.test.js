import assert from 'node:assert/strict';
import { afterEach, mock, test } from 'node:test';

process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/saarthios-test';
process.env.JWT_SECRET = 'test-secret-not-used-in-production';

const {
  EMAIL_CODE_MAX_ATTEMPTS,
  EMAIL_CODE_RESEND_SECONDS,
  EMAIL_CODE_TTL_MINUTES,
  buildUnsubscribeUrl,
  createCodeRecord,
  emailGateway,
  resendCooldownSeconds,
  sendProductUpdateEmail,
  sendVerificationEmail,
  signUnsubscribeToken,
  verifyCodeRecord,
  verifyUnsubscribeToken
} = await import('./emailService.js');
const {
  productUpdateTemplate,
  resetPasswordTemplate,
  unsubscribePageHtml,
  verifyEmailTemplate
} = await import('./emailTemplates.js');
const { requireAuth } = await import('../middleware/auth.js');

afterEach(() => mock.restoreAll());

test('OTP code records verify in constant time and enforce expiry, purpose, attempts and cooldown', () => {
  const start = new Date('2026-12-28T10:00:00.000Z');
  const { code, record } = createCodeRecord('verify_email', start);

  assert.match(code, /^\d{6}$/);
  assert.notEqual(record.hash, code);
  assert.equal(verifyCodeRecord(record, 'verify_email', code, start).ok, true);
  assert.equal(verifyCodeRecord(record, 'reset_password', code, start).reason, 'missing');
  assert.equal(verifyCodeRecord(record, 'verify_email', '000000', start).reason, 'invalid');

  // Cooldown counts down across EMAIL_CODE_RESEND_SECONDS
  assert.equal(resendCooldownSeconds(record, start), EMAIL_CODE_RESEND_SECONDS);
  const after25s = new Date(start.getTime() + 25_000);
  assert.equal(resendCooldownSeconds(record, after25s), EMAIL_CODE_RESEND_SECONDS - 25);
  const afterCooldown = new Date(start.getTime() + EMAIL_CODE_RESEND_SECONDS * 1000);
  assert.equal(resendCooldownSeconds(record, afterCooldown), 0);

  // Expiry after EMAIL_CODE_TTL_MINUTES
  const expired = new Date(start.getTime() + EMAIL_CODE_TTL_MINUTES * 60_000 + 1);
  assert.equal(verifyCodeRecord(record, 'verify_email', code, expired).reason, 'expired');

  // Lockout at EMAIL_CODE_MAX_ATTEMPTS
  const locked = { ...record, attempts: EMAIL_CODE_MAX_ATTEMPTS };
  assert.equal(verifyCodeRecord(locked, 'verify_email', code, start).reason, 'too_many_attempts');
});

test('Quiet Lotus email templates escape HTML, block unsafe URLs and include plain text', () => {
  const verify = verifyEmailTemplate({ name: '<script>alert(1)</script> Aarav', code: '482910' });
  assert.match(verify.subject, /482910/);
  assert.ok(verify.html.includes('482910'));
  assert.ok(!verify.html.includes('<script>'));
  assert.ok(verify.text.includes('482910'));

  const reset = resetPasswordTemplate({ name: 'Maya', code: '731044' });
  assert.match(reset.subject, /731044/);
  assert.ok(reset.html.includes('Reset your password'));
  assert.ok(reset.text.includes('731044'));

  const update = productUpdateTemplate({
    name: 'Kratin',
    subject: 'New in MeSarva',
    title: 'Recurring SIP tracking',
    intro: 'Track monthly SIPs and live AMFI values.',
    highlights: [{ heading: 'SIP Plans', detail: 'Deduction dates & step-ups.' }],
    ctaLabel: 'Open',
    ctaUrl: 'javascript:alert(1)',
    unsubscribeUrl: 'https://mesarva.com/api/auth/unsubscribe?token=abc'
  });
  assert.ok(!update.html.includes('javascript:'));
  assert.ok(update.html.includes('https://mesarva.com/api/auth/unsubscribe?token=abc'));
  assert.ok(update.text.includes('SIP Plans'));

  const unsubHtml = unsubscribePageHtml({ ok: true, message: 'Done.' });
  assert.ok(unsubHtml.includes('Unsubscribed from product updates'));
});

test('unsubscribe token round-trips and is rejected as an API Bearer session token', async () => {
  const token = signUnsubscribeToken('507f1f77bcf86cd799439011');
  assert.equal(verifyUnsubscribeToken(token), '507f1f77bcf86cd799439011');
  assert.equal(verifyUnsubscribeToken('not-a-valid-token'), null);

  const url = buildUnsubscribeUrl('507f1f77bcf86cd799439011');
  assert.match(url, /\/api\/auth\/unsubscribe\?token=/);

  let rejected = null;
  await requireAuth(
    { headers: { authorization: `Bearer ${token}` } },
    {},
    (err) => {
      rejected = err;
    }
  );
  assert.ok(rejected);
  assert.equal(rejected.status, 401);
});

test('Resend senders build clean payloads with reply-to and List-Unsubscribe headers', async () => {
  const sent = [];
  mock.method(emailGateway, 'dispatch', async (payload) => {
    sent.push(payload);
    return { id: 're_test_1' };
  });

  await sendVerificationEmail({ to: 'user@example.test', name: 'Kratin', code: '654321' });
  await sendProductUpdateEmail({
    to: 'user@example.test',
    name: 'Kratin',
    userId: '507f1f77bcf86cd799439011',
    subject: 'MeSarva update',
    title: 'SIP tracking',
    intro: 'Live now.'
  });

  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0].to, ['user@example.test']);
  assert.match(sent[0].subject, /654321/);
  assert.ok(sent[0].reply_to);

  assert.match(sent[1].headers['List-Unsubscribe'], /<https:\/\/.*\/api\/auth\/unsubscribe\?token=/);
  assert.equal(sent[1].headers['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');
});
