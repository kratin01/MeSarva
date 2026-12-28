/**
 * Transactional email delivery (Resend HTTP API), 6-digit OTP verification
 * codes and signed one-click unsubscribe tokens.
 *
 * Uses Node's built-in fetch so zero extra mail dependencies are needed.
 * Never logs recipient email addresses or verification codes.
 */
import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import { ApiError } from '../utils/ApiError.js';
import { logger } from '../utils/logger.js';
import {
  productUpdateTemplate,
  resetPasswordTemplate,
  verifyEmailTemplate
} from './emailTemplates.js';

export const EMAIL_CODE_TTL_MINUTES = 10;
export const EMAIL_CODE_RESEND_SECONDS = 60;
export const EMAIL_CODE_MAX_ATTEMPTS = 5;

const RESEND_ENDPOINT = 'https://api.resend.com/emails';
const REQUEST_TIMEOUT_MS = 10_000;

/**
 * Runtime-overridable gateway so tests can mock delivery and toggle email
 * configuration without spinning up an external server.
 */
export const emailGateway = {
  isEnabled() {
    return env.emailEnabled;
  },

  async dispatch(payload) {
    if (!env.resendApiKey) {
      throw ApiError.unavailable(
        'Email delivery is not configured on this server yet.'
      );
    }

    let response;
    try {
      response = await fetch(RESEND_ENDPOINT, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.resendApiKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      });
    } catch {
      logger.warn('Email delivery request failed');
      throw ApiError.unavailable('Could not send the email right now. Please try again shortly.');
    }

    if (!response.ok) {
      logger.warn(`Email delivery rejected with status ${response.status}`);
      throw ApiError.unavailable('Could not send the email right now. Please try again shortly.');
    }

    try {
      return await response.json();
    } catch {
      return { ok: true };
    }
  }
};

export function emailStatus() {
  const enabled = emailGateway.isEnabled();
  return {
    verificationRequired: enabled,
    passwordResetEnabled: enabled
  };
}

export function generateCode() {
  return String(randomInt(0, 1_000_000)).padStart(6, '0');
}

function hashCode(code, salt) {
  return createHmac('sha256', salt).update(String(code)).digest('hex');
}

export function createCodeRecord(purpose, now = new Date()) {
  const code = generateCode();
  const salt = randomBytes(16).toString('hex');
  const sentAt = new Date(now);
  const expiresAt = new Date(sentAt.getTime() + EMAIL_CODE_TTL_MINUTES * 60_000);
  return {
    code,
    record: {
      purpose,
      salt,
      hash: hashCode(code, salt),
      sentAt,
      expiresAt,
      attempts: 0
    }
  };
}

export function resendCooldownSeconds(record, now = new Date()) {
  if (!record?.sentAt) return 0;
  const elapsedMs = new Date(now).getTime() - new Date(record.sentAt).getTime();
  const remainingMs = EMAIL_CODE_RESEND_SECONDS * 1000 - elapsedMs;
  if (remainingMs <= 0) return 0;
  return Math.ceil(remainingMs / 1000);
}

export function verifyCodeRecord(record, expectedPurpose, candidate, now = new Date()) {
  if (!record || record.purpose !== expectedPurpose || !record.hash || !record.salt) {
    return { ok: false, reason: 'missing' };
  }
  if (new Date(now).getTime() > new Date(record.expiresAt).getTime()) {
    return { ok: false, reason: 'expired' };
  }
  if ((record.attempts ?? 0) >= EMAIL_CODE_MAX_ATTEMPTS) {
    return { ok: false, reason: 'too_many_attempts' };
  }

  const normalized = String(candidate ?? '').trim();
  if (!/^\d{6}$/.test(normalized)) {
    return { ok: false, reason: 'invalid' };
  }

  const actual = Buffer.from(hashCode(normalized, record.salt), 'hex');
  const expected = Buffer.from(record.hash, 'hex');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    return { ok: false, reason: 'invalid' };
  }

  return { ok: true };
}

/** Dedicated signing secret derived from JWT_SECRET so unsubscribe tokens can never authenticate API calls. */
const unsubscribeSecret = () =>
  createHmac('sha256', env.JWT_SECRET).update('mesarva.unsubscribe.v1').digest('hex');

export function signUnsubscribeToken(userId) {
  return jwt.sign(
    { sub: String(userId), purpose: 'unsubscribe_updates' },
    unsubscribeSecret(),
    { expiresIn: '90d' }
  );
}

export function verifyUnsubscribeToken(token) {
  if (!token || typeof token !== 'string') return null;
  try {
    const payload = jwt.verify(token, unsubscribeSecret());
    if (payload?.purpose !== 'unsubscribe_updates' || !payload.sub) return null;
    return String(payload.sub);
  } catch {
    return null;
  }
}

export function buildUnsubscribeUrl(userId) {
  const token = signUnsubscribeToken(userId);
  return `${env.publicAppUrl}/api/auth/unsubscribe?token=${encodeURIComponent(token)}`;
}

export async function sendVerificationEmail({ to, name, code }) {
  const { subject, html, text } = verifyEmailTemplate({
    name,
    code,
    expiresInMinutes: EMAIL_CODE_TTL_MINUTES,
    appUrl: env.publicAppUrl
  });
  return emailGateway.dispatch({
    from: env.emailFrom,
    to: [to],
    reply_to: env.emailReplyTo,
    subject,
    html,
    text
  });
}

export async function sendPasswordResetEmail({ to, name, code }) {
  const { subject, html, text } = resetPasswordTemplate({
    name,
    code,
    expiresInMinutes: EMAIL_CODE_TTL_MINUTES,
    appUrl: env.publicAppUrl
  });
  return emailGateway.dispatch({
    from: env.emailFrom,
    to: [to],
    reply_to: env.emailReplyTo,
    subject,
    html,
    text
  });
}

export async function sendProductUpdateEmail({ to, name, userId, ...content }) {
  const unsubscribeUrl = userId ? buildUnsubscribeUrl(userId) : '';
  const { subject, html, text } = productUpdateTemplate({
    name,
    ...content,
    unsubscribeUrl,
    appUrl: env.publicAppUrl
  });
  const headers = unsubscribeUrl
    ? {
        'List-Unsubscribe': `<${unsubscribeUrl}>`,
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click'
      }
    : undefined;

  return emailGateway.dispatch({
    from: env.emailUpdatesFrom,
    to: [to],
    reply_to: env.emailReplyTo,
    subject,
    html,
    text,
    ...(headers ? { headers } : {})
  });
}
