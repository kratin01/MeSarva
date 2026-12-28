import assert from 'node:assert/strict';
import { afterEach, mock, test } from 'node:test';
import { OAuth2Client } from 'google-auth-library';
import { User } from '../models/User.js';

process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/saarthios-test';
process.env.JWT_SECRET = 'test-secret-not-used-in-production';
process.env.GOOGLE_CLIENT_ID = 'test-client';
const {
  forgotPassword,
  googleSignIn,
  login,
  register,
  resendCode,
  resetPassword,
  unsubscribeUpdates,
  updateProfile,
  updateProfileSchema,
  verifyEmail
} = await import('./authController.js');
const { emailGateway, signUnsubscribeToken } = await import('../services/emailService.js');

afterEach(() => mock.restoreAll());

function response() {
  return {
    headers: {},
    status(code) {
      this.statusCode = code;
      return this;
    },
    setHeader(name, value) {
      this.headers[name.toLowerCase()] = value;
      return this;
    },
    type(kind) {
      this.contentType = kind;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
    send(body) {
      this.body = body;
      return this;
    }
  };
}

test('new password accounts start the tutorial without changing registration response', async () => {
  mock.method(User, 'findOne', () => ({ select: async () => null }));
  mock.method(User, 'hashPassword', async () => 'hashed');
  mock.method(User, 'create', async (input) => new User(input));
  const res = response();
  await register({ body: { name: 'New User', email: 'new@example.test', password: 'password' } }, res, assert.fail);
  assert.equal(res.body.user.tutorialStatus, 'pending');
  assert.ok(res.body.token);
  assert.equal(res.body.user.passwordHash, undefined);
});

test('only newly created Google accounts start a tutorial', async () => {
  mock.method(OAuth2Client.prototype, 'verifyIdToken', async () => ({
    getPayload: () => ({ sub: 'google-id', email: 'google@example.test', name: 'Google User', email_verified: true })
  }));
  mock.method(User, 'findOne', async () => null);
  mock.method(User, 'create', async (input) => new User(input));
  const created = response();
  await googleSignIn({ body: { credential: 'dummy' } }, created, assert.fail);
  assert.equal(created.body.user.tutorialStatus, 'pending');
  const existing = new User({ name: 'Existing User', email: 'google@example.test', googleId: 'google-id' });
  mock.method(User, 'findOne', async () => existing);
  const signedIn = response();
  await googleSignIn({ body: { credential: 'dummy' } }, signedIn, assert.fail);
  assert.equal(signedIn.body.user.tutorialStatus, undefined);
});

test('tutorial completion is a validated profile patch that leaves goals unchanged', async () => {
  const user = new User({ name: 'User', email: 'user@example.test', monthlyBudget: 2000 });
  assert.equal(user.tutorialStatus, undefined);
  mock.method(user, 'save', async () => user);
  for (const tutorialStatus of ['skipped', 'completed']) {
    const body = updateProfileSchema.parse({ tutorialStatus });
    const res = response();
    await updateProfile({ user, body }, res, assert.fail);
    assert.equal(res.body.user.tutorialStatus, tutorialStatus);
    assert.equal(res.body.user.monthlyBudget, 2000);
  }
  assert.equal(updateProfileSchema.safeParse({ tutorialStatus: 'pending' }).success, false);
  assert.equal(updateProfileSchema.safeParse({ tutorialStatus: 'invalid' }).success, false);
});

test('email verification flow requires 6-digit code on signup, blocks unverified login and activates account on verify', async () => {
  mock.method(emailGateway, 'isEnabled', () => true);
  const deliveries = [];
  mock.method(emailGateway, 'dispatch', async (payload) => {
    deliveries.push(payload);
    return { id: 're_1' };
  });

  let storedUser = null;
  mock.method(User, 'findOne', () => ({ select: async () => storedUser }));
  mock.method(User, 'hashPassword', async () => 'hashed-pw');
  mock.method(User, 'create', async (input) => {
    storedUser = new User(input);
    storedUser.save = async () => storedUser;
    storedUser.verifyPassword = async (pw) => pw === 'password123';
    return storedUser;
  });

  // 1. Register returns 202 + requiresVerification (no token yet)
  const regRes = response();
  await register(
    { body: { name: 'Aarav', email: 'aarav@example.test', password: 'password123', emailUpdates: false } },
    regRes,
    assert.fail
  );
  assert.equal(regRes.statusCode, 202);
  assert.equal(regRes.body.requiresVerification, true);
  assert.equal(regRes.body.token, undefined);
  assert.equal(storedUser.emailVerified, false);
  assert.equal(storedUser.emailUpdates, false);
  assert.equal(deliveries.length, 1);

  const code = deliveries[0].text.match(/\b(\d{6})\b/)[1];

  // 2. Logging in before verifying returns 202 requiresVerification (within cooldown -> no duplicate email)
  const loginRes = response();
  await login({ body: { email: 'aarav@example.test', password: 'password123' } }, loginRes, assert.fail);
  assert.equal(loginRes.statusCode, 202);
  assert.equal(loginRes.body.requiresVerification, true);
  assert.equal(deliveries.length, 1);

  // 3. Resend during cooldown rejects with 429
  let resendErr = null;
  await resendCode(
    { body: { email: 'aarav@example.test', purpose: 'verify_email' } },
    response(),
    (err) => { resendErr = err; }
  );
  assert.equal(resendErr.status, 429);

  // 4. Wrong code fails and increments attempts
  let wrongErr = null;
  await verifyEmail(
    { body: { email: 'aarav@example.test', code: code === '000000' ? '111111' : '000000' } },
    response(),
    (err) => { wrongErr = err; }
  );
  assert.equal(wrongErr.status, 400);
  assert.equal(storedUser.emailCode.attempts, 1);

  // 5. Correct code marks verified, clears emailCode and issues JWT
  const okRes = response();
  await verifyEmail({ body: { email: 'aarav@example.test', code } }, okRes, assert.fail);
  assert.ok(okRes.body.token);
  assert.equal(okRes.body.user.emailVerified, true);
  assert.equal(okRes.body.user.emailCode, undefined);
  assert.equal(storedUser.emailCode, undefined);
});

test('Google sign-in wipes an unverified pre-registered password to prevent account hijacking', async () => {
  mock.method(OAuth2Client.prototype, 'verifyIdToken', async () => ({
    getPayload: () => ({
      sub: 'google-victim',
      email: 'victim@example.test',
      name: 'Real Owner',
      email_verified: true
    })
  }));

  const unverified = new User({
    name: 'Attacker',
    email: 'victim@example.test',
    passwordHash: 'attacker-hash',
    emailVerified: false
  });
  unverified.save = async () => unverified;

  let calls = 0;
  mock.method(User, 'findOne', () => {
    calls += 1;
    if (calls === 1) return Promise.resolve(null);
    return { select: async () => unverified };
  });

  const res = response();
  await googleSignIn({ body: { credential: 'dummy' } }, res, assert.fail);
  assert.equal(unverified.passwordHash, undefined);
  assert.equal(unverified.emailVerified, true);
  assert.equal(unverified.name, 'Real Owner');
  assert.equal(unverified.googleId, 'google-victim');
  assert.ok(res.body.token);
});

test('forgot-password and reset-password send a 6-digit code and update the password hash', async () => {
  mock.method(emailGateway, 'isEnabled', () => true);
  const deliveries = [];
  mock.method(emailGateway, 'dispatch', async (payload) => {
    deliveries.push(payload);
    return { id: 're_reset' };
  });

  const user = new User({
    name: 'Priya',
    email: 'priya@example.test',
    passwordHash: 'old-hash'
  });
  user.save = async () => user;

  mock.method(User, 'findOne', () => ({ select: async () => user }));
  mock.method(User, 'hashPassword', async (pw) => `hashed:${pw}`);

  const reqRes = response();
  await forgotPassword({ body: { email: 'priya@example.test' } }, reqRes, assert.fail);
  assert.equal(reqRes.body.ok, true);
  assert.equal(deliveries.length, 1);

  const code = deliveries[0].text.match(/\b(\d{6})\b/)[1];
  const resetRes = response();
  await resetPassword(
    { body: { email: 'priya@example.test', code, password: 'new-strong-password' } },
    resetRes,
    assert.fail
  );
  assert.ok(resetRes.body.token);
  assert.equal(user.passwordHash, 'hashed:new-strong-password');
  assert.equal(user.emailCode, undefined);
});

test('unsubscribeUpdates disables product updates via GET HTML and POST one-click', async () => {
  const user = new User({ name: 'Rohan', email: 'rohan@example.test', emailUpdates: true });
  user.save = async () => user;
  mock.method(User, 'findById', async () => user);

  const token = signUnsubscribeToken(user._id);
  const getRes = response();
  await unsubscribeUpdates({ method: 'GET', query: { token }, body: {} }, getRes, assert.fail);
  assert.equal(getRes.statusCode, 200);
  assert.equal(user.emailUpdates, false);
  assert.match(getRes.body, /Unsubscribed from product updates/);

  user.emailUpdates = true;
  const postRes = response();
  await unsubscribeUpdates({ method: 'POST', query: { token }, body: {} }, postRes, assert.fail);
  assert.equal(postRes.body.ok, true);
  assert.equal(user.emailUpdates, false);
});