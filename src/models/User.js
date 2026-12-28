import mongoose from '../storage/mongoose.js';
import bcrypt from 'bcryptjs';
import { BODY_GOALS, INSPIRATION_KINDS } from '../config/constants.js';

const userSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 80 },
    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
      index: true
    },
    /** Missing for accounts that only ever sign in with Google. */
    passwordHash: { type: String, select: false },
    /**
     * Legacy accounts created before email verification have `undefined` and
     * are treated as verified. New email+password signups start as `false`
     * when transactional email is configured, and flip to `true` once verified.
     */
    emailVerified: { type: Boolean, default: undefined },
    /** Opt-in flag for occasional product updates (security codes always send). */
    emailUpdates: { type: Boolean, default: true },
    /**
     * Salted hash of the active 6-digit verification or password-reset code.
     * Stored inside the encrypted user envelope and never returned by toJSON.
     */
    emailCode: {
      type: {
        purpose: { type: String, enum: ['verify_email', 'reset_password'], required: true },
        hash: { type: String, required: true },
        salt: { type: String, required: true },
        expiresAt: { type: Date, required: true },
        sentAt: { type: Date, required: true },
        attempts: { type: Number, default: 0 }
      },
      select: false,
      default: undefined
    },
    /**
     * Google's stable user id (`sub`), absent for password-only accounts.
     * `default: undefined` matters: a `null` default would be written to every
     * document, and the unique index below would then see every password user
     * as a duplicate of the last one.
     */
    googleId: { type: String, default: undefined },
    avatarUrl: { type: String, default: '', maxlength: 500 },
    tutorialStatus: { type: String, enum: ['pending', 'skipped', 'completed'], default: undefined },
    currency: { type: String, default: 'INR', maxlength: 8 },
    /**
     * Categories this user invented, beyond the built-in list. Stored on the
     * user rather than derived from their expenses so a category survives
     * deleting the last row that used it.
     */
    customCategories: { type: [String], default: [] },
    /** Used by the dashboard to show "x% of budget used". Null = no budget set. */
    monthlyBudget: { type: Number, default: null, min: 0 },
    dailyCalorieGoal: { type: Number, default: 2000, min: 0 },
    dailyProteinGoal: { type: Number, default: 0, min: 0 },
    /** Null until the user fills in the body profile on the Health page. */
    heightCm: { type: Number, default: null, min: 50, max: 260 },
    weightKg: { type: Number, default: null, min: 20, max: 400 },
    bodyGoal: { type: String, enum: BODY_GOALS, default: 'normal' },
    /** Cards shown on the Overview. Absent = the web's default set. */
    overviewCards: { type: [String], default: undefined },
    inspirationKind: { type: String, enum: INSPIRATION_KINDS, default: 'affirmation' }
  },
  { timestamps: true }
);

/**
 * Partial, not sparse: sparse only skips *missing* fields, so a stray `null`
 * would still be indexed and collide with the next one.
 */
userSchema.index(
  { googleId: 1 },
  { unique: true, partialFilterExpression: { googleId: { $type: 'string' } } }
);

userSchema.methods.verifyPassword = function verifyPassword(plain) {
  if (!this.passwordHash) return false;
  return bcrypt.compare(plain, this.passwordHash);
};

userSchema.statics.hashPassword = function hashPassword(plain) {
  return bcrypt.hash(plain, 10);
};

/** Never leak the hash or verification code, even if someone forgets `.select()`. */
userSchema.set('toJSON', {
  transform: (_doc, ret) => {
    delete ret.passwordHash;
    delete ret.emailCode;
    delete ret.__v;
    return ret;
  }
});

export const User = mongoose.model('User', userSchema);
