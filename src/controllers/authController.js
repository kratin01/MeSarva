/** Register, sign in, email verification, password reset, read and update the signed-in account. */
import { z } from 'zod';
import { User } from '../models/User.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { signToken, isAdmin } from '../middleware/auth.js';
import { googleStatus, verifyGoogleToken } from '../services/googleAuthService.js';
import {
  EMAIL_CODE_RESEND_SECONDS,
  EMAIL_CODE_TTL_MINUTES,
  createCodeRecord,
  emailStatus,
  resendCooldownSeconds,
  sendPasswordResetEmail,
  sendVerificationEmail,
  verifyCodeRecord,
  verifyUnsubscribeToken
} from '../services/emailService.js';
import { unsubscribePageHtml } from '../services/emailTemplates.js';
import { computeBodyTargets } from '../services/bodyProfileService.js';
import { env } from '../config/env.js';
import { BODY_GOALS, INSPIRATION_KINDS, isOverviewCard } from '../config/constants.js';

/** Admin is worked out from the environment allowlist, never stored on the row. */
const publicUser = (user) => ({ ...user.toJSON(), isAdmin: isAdmin(user) });

const findUserWithSecrets = async (filter) => {
  const query = User.findOne(filter);
  return typeof query?.select === 'function' ? query.select('+passwordHash +emailCode') : query;
};

const codeField = z
  .string()
  .trim()
  .regex(/^\d{6}$/, 'Enter the 6-digit code from your email');

export const registerSchema = z.object({
  name: z.string().trim().min(2, 'Name is too short').max(80),
  email: z.string().trim().toLowerCase().email('Enter a valid email'),
  password: z.string().min(8, 'Use at least 8 characters').max(128),
  emailUpdates: z.boolean().optional()
});

export const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email('Enter a valid email'),
  password: z.string().min(1, 'Password is required')
});

export const verifyEmailSchema = z.object({
  email: z.string().trim().toLowerCase().email('Enter a valid email'),
  code: codeField
});

export const resendCodeSchema = z.object({
  email: z.string().trim().toLowerCase().email('Enter a valid email'),
  purpose: z.enum(['verify_email', 'reset_password']).default('verify_email')
});

export const forgotPasswordSchema = z.object({
  email: z.string().trim().toLowerCase().email('Enter a valid email')
});

export const resetPasswordSchema = z.object({
  email: z.string().trim().toLowerCase().email('Enter a valid email'),
  code: codeField,
  password: z.string().min(8, 'Use at least 8 characters').max(128)
});

export const updateProfileSchema = z.object({
  name: z.string().trim().min(2).max(80).optional(),
  currency: z.string().trim().min(1).max(8).optional(),
  monthlyBudget: z.coerce.number().min(0).nullable().optional(),
  dailyCalorieGoal: z.coerce.number().min(0).max(20000).optional(),
  dailyProteinGoal: z.coerce.number().min(0).max(1000).optional(),
  heightCm: z.coerce.number().min(50).max(260).nullable().optional(),
  weightKg: z.coerce.number().min(20).max(400).nullable().optional(),
  bodyGoal: z.enum(BODY_GOALS).optional(),
  tutorialStatus: z.enum(['skipped', 'completed']).optional(),
  overviewCards: z
    .array(z.string().refine(isOverviewCard, 'Unknown card'))
    .max(40)
    .transform((cards) => [...new Set(cards)])
    .optional(),
  inspirationKind: z.enum(INSPIRATION_KINDS).optional(),
  emailUpdates: z.boolean().optional()
});

/** Preview only - nothing is saved until the user accepts the numbers. */
export const bodyTargetsSchema = z.object({
  heightCm: z.coerce.number().min(50).max(260),
  weightKg: z.coerce.number().min(20).max(400),
  bodyGoal: z.enum(BODY_GOALS).default('normal')
});

export const googleSchema = z.object({
  credential: z.string().min(1, 'Missing Google credential').max(4000)
});

function throwCodeError(reason) {
  if (reason === 'expired') {
    throw ApiError.badRequest('That code has expired. Request a new one.');
  }
  if (reason === 'too_many_attempts') {
    throw ApiError.badRequest('Too many incorrect codes. Request a new one.');
  }
  if (reason === 'missing') {
    throw ApiError.badRequest('No active verification code found. Request a new one.');
  }
  throw ApiError.badRequest('That code is not right. Check your email and try again.');
}

async function issueAndSendCode(user, purpose) {
  const { code, record } = createCodeRecord(purpose);
  user.emailCode = record;
  await user.save();

  if (purpose === 'verify_email') {
    await sendVerificationEmail({ to: user.email, name: user.name, code });
  } else {
    await sendPasswordResetEmail({ to: user.email, name: user.name, code });
  }
}

export const register = asyncHandler(async (req, res) => {
  const { name, email, password, emailUpdates } = req.body;
  const requireVerification = emailStatus().verificationRequired;

  const existing = await findUserWithSecrets({ email });
  if (existing && existing.emailVerified !== false) {
    throw ApiError.conflict(
      existing.googleId && !existing.passwordHash
        ? 'That email is already registered with Google. Use "Continue with Google".'
        : 'An account with that email already exists'
    );
  }

  const passwordHash = await User.hashPassword(password);

  // When email delivery is not configured (local dev / tests), finish sign-up immediately.
  if (!requireVerification) {
    const user = existing
      ? Object.assign(existing, {
          name,
          passwordHash,
          emailVerified: true,
          emailCode: undefined,
          ...(emailUpdates !== undefined ? { emailUpdates } : {})
        })
      : await User.create({
          name,
          email,
          tutorialStatus: 'pending',
          passwordHash,
          ...(emailUpdates !== undefined ? { emailUpdates } : {})
        });
    if (existing) await user.save();
    return res.status(201).json({ token: signToken(user), user: publicUser(user) });
  }

  const { code, record } = createCodeRecord('verify_email');

  let user;
  if (existing) {
    existing.name = name;
    existing.passwordHash = passwordHash;
    existing.emailVerified = false;
    existing.emailCode = record;
    if (emailUpdates !== undefined) existing.emailUpdates = emailUpdates;
    await existing.save();
    user = existing;
  } else {
    user = await User.create({
      name,
      email,
      tutorialStatus: 'pending',
      passwordHash,
      emailVerified: false,
      emailUpdates: emailUpdates ?? true,
      emailCode: record
    });
  }

  await sendVerificationEmail({ to: user.email, name: user.name, code });

  res.status(202).json({
    requiresVerification: true,
    email: user.email,
    expiresInMinutes: EMAIL_CODE_TTL_MINUTES,
    resendAfterSeconds: EMAIL_CODE_RESEND_SECONDS
  });
});

export const login = asyncHandler(async (req, res) => {
  const { email, password } = req.body;

  const user = await findUserWithSecrets({ email });

  if (user && !user.passwordHash) {
    throw ApiError.unauthorized('This account uses Google sign-in. Use "Continue with Google".');
  }
  // Same message for both cases so the response cannot confirm which emails exist.
  if (!user || !(await user.verifyPassword(password))) {
    throw ApiError.unauthorized('Email or password is incorrect');
  }

  if (user.emailVerified === false && emailStatus().verificationRequired) {
    const wait = resendCooldownSeconds(user.emailCode);
    let resendAfterSeconds = wait;
    if (wait === 0) {
      await issueAndSendCode(user, 'verify_email');
      resendAfterSeconds = EMAIL_CODE_RESEND_SECONDS;
    }
    return res.status(202).json({
      requiresVerification: true,
      email: user.email,
      expiresInMinutes: EMAIL_CODE_TTL_MINUTES,
      resendAfterSeconds
    });
  }

  res.json({ token: signToken(user), user: publicUser(user) });
});

export const verifyEmail = asyncHandler(async (req, res) => {
  const { email, code } = req.body;
  const user = await findUserWithSecrets({ email });

  if (!user || user.emailVerified !== false) {
    throw ApiError.badRequest('No pending verification was found for that email.');
  }

  const check = verifyCodeRecord(user.emailCode, 'verify_email', code);
  if (!check.ok) {
    if (check.reason === 'invalid' && user.emailCode) {
      user.emailCode.attempts = (user.emailCode.attempts ?? 0) + 1;
      await user.save();
    }
    throwCodeError(check.reason);
  }

  user.emailVerified = true;
  user.emailCode = undefined;
  await user.save();

  res.json({ token: signToken(user), user: publicUser(user) });
});

export const resendCode = asyncHandler(async (req, res) => {
  if (!emailStatus().verificationRequired) {
    throw ApiError.unavailable('Email verification is not enabled on this server yet.');
  }

  const { email, purpose } = req.body;
  const user = await findUserWithSecrets({ email });

  if (purpose === 'verify_email') {
    if (user && user.emailVerified === false) {
      const wait = resendCooldownSeconds(user.emailCode);
      if (wait > 0) {
        throw ApiError.tooManyRequests(
          `Please wait ${wait} second${wait === 1 ? '' : 's'} before requesting another code.`,
          { retryAfterSeconds: wait }
        );
      }
      await issueAndSendCode(user, 'verify_email');
    }

    return res.json({
      ok: true,
      message: 'If your account is awaiting verification, we sent a fresh 6-digit code.',
      expiresInMinutes: EMAIL_CODE_TTL_MINUTES,
      resendAfterSeconds: EMAIL_CODE_RESEND_SECONDS
    });
  }

  // `reset_password` follows the same non-enumerating path as forgotPassword.
  if (user && user.emailVerified !== false) {
    const wait = resendCooldownSeconds(user.emailCode);
    if (wait === 0) {
      await issueAndSendCode(user, 'reset_password');
    }
  }

  res.json({
    ok: true,
    message: 'If an account exists for that email, we sent a 6-digit reset code.',
    expiresInMinutes: EMAIL_CODE_TTL_MINUTES,
    resendAfterSeconds: EMAIL_CODE_RESEND_SECONDS
  });
});

export const forgotPassword = asyncHandler(async (req, res) => {
  if (!emailStatus().passwordResetEnabled) {
    throw ApiError.unavailable('Password reset by email is not enabled on this server yet.');
  }

  const { email } = req.body;
  const user = await findUserWithSecrets({ email });

  // Never reveal whether an account exists for the address.
  if (user && user.emailVerified !== false) {
    const wait = resendCooldownSeconds(user.emailCode);
    if (wait === 0) {
      await issueAndSendCode(user, 'reset_password');
    }
  }

  res.json({
    ok: true,
    message: 'If an account exists for that email, we sent a 6-digit reset code.',
    expiresInMinutes: EMAIL_CODE_TTL_MINUTES,
    resendAfterSeconds: EMAIL_CODE_RESEND_SECONDS
  });
});

export const resetPassword = asyncHandler(async (req, res) => {
  if (!emailStatus().passwordResetEnabled) {
    throw ApiError.unavailable('Password reset by email is not enabled on this server yet.');
  }

  const { email, code, password } = req.body;
  const user = await findUserWithSecrets({ email });

  if (!user || user.emailVerified === false) {
    throw ApiError.badRequest('That code is invalid or has expired. Request a new one.');
  }

  const check = verifyCodeRecord(user.emailCode, 'reset_password', code);
  if (!check.ok) {
    if (check.reason === 'invalid' && user.emailCode) {
      user.emailCode.attempts = (user.emailCode.attempts ?? 0) + 1;
      await user.save();
    }
    throwCodeError(check.reason);
  }

  user.passwordHash = await User.hashPassword(password);
  user.emailCode = undefined;
  user.emailVerified = true;
  await user.save();

  res.json({ token: signToken(user), user: publicUser(user) });
});

/**
 * One-click unsubscribe from optional product update emails.
 * Supports both GET (browser link click -> Quiet Lotus confirmation page) and
 * POST (RFC 8058 Gmail/Yahoo List-Unsubscribe-Post one-click header).
 */
export const unsubscribeUpdates = asyncHandler(async (req, res) => {
  const token = String(req.query.token || req.body?.token || '').trim();
  const userId = verifyUnsubscribeToken(token);

  let ok = false;
  if (userId) {
    const user = await User.findById(userId);
    if (user) {
      user.emailUpdates = false;
      await user.save();
      ok = true;
    }
  }

  if (req.method === 'POST') {
    if (!ok) throw ApiError.badRequest('Unsubscribe link is invalid or expired.');
    return res.json({ ok: true, emailUpdates: false });
  }

  const message = ok
    ? 'You have been unsubscribed from MeSarva product updates. You can turn them back on anytime in Settings.'
    : 'That unsubscribe link is invalid or has expired. You can update your email preferences directly in Settings.';

  res.setHeader('Cache-Control', 'no-store');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' https:; base-uri 'none'; frame-ancestors 'none'"
  );
  res
    .status(ok ? 200 : 400)
    .type('html')
    .send(unsubscribePageHtml({ ok, message, appUrl: env.publicAppUrl }));
});

/**
 * Sign in or sign up with a Google ID token.
 *
 * Three cases, in order:
 *   1. We already know this Google account -> sign in.
 *   2. The email exists as a password account -> link the two. If that row was
 *      never email-verified, wipe its unverified password so nobody could
 *      pre-register a victim's email and retain password access.
 *   3. Neither -> create a new verified account.
 */
export const googleSignIn = asyncHandler(async (req, res) => {
  const profile = await verifyGoogleToken(req.body.credential);

  let user = await User.findOne({ googleId: profile.googleId });

  if (!user) {
    user = await findUserWithSecrets({ email: profile.email });

    if (user) {
      if (user.emailVerified === false) {
        user.passwordHash = undefined;
        user.name = profile.name;
      }
      user.googleId = profile.googleId;
      user.emailVerified = true;
      user.emailCode = undefined;
      if (!user.avatarUrl) user.avatarUrl = profile.avatarUrl;
      await user.save();
    } else {
      user = await User.create({
        name: profile.name,
        email: profile.email,
        googleId: profile.googleId,
        emailVerified: true,
        tutorialStatus: 'pending',
        avatarUrl: profile.avatarUrl
      });
    }
  } else if (profile.avatarUrl && user.avatarUrl !== profile.avatarUrl) {
    user.avatarUrl = profile.avatarUrl;
    await user.save();
  }

  res.json({ token: signToken(user), user: publicUser(user) });
});

/** Public: tells the sign-in page which auth options are switched on. */
export const providers = asyncHandler(async (_req, res) => {
  res.json({ google: googleStatus(), email: emailStatus() });
});

export const me = asyncHandler(async (req, res) => {
  res.json({ user: publicUser(req.user) });
});

export const updateProfile = asyncHandler(async (req, res) => {
  Object.assign(req.user, req.body);
  await req.user.save();
  res.json({ user: publicUser(req.user) });
});

/**
 * Works out BMI and suggested targets without saving anything. The user edits
 * the numbers first and saves them through `updateProfile`.
 */
export const bodyTargets = asyncHandler(async (req, res) => {
  res.json(computeBodyTargets(req.body));
});
