// The URI and every credential below are generated for this disposable replica
// set before loading the app. Never connect this test to a developer's database.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, unlink, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MongoMemoryReplSet } from 'mongodb-memory-server-core';
import mongoose from 'mongoose';

const set = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
const temp = await mkdtemp(join(tmpdir(), 'saarthi-test-'));
const path = join(temp, 'backup.sealed');
Object.assign(process.env, {
  MONGODB_URI: set.getUri('fixture'), NODE_ENV: 'test',
  DATA_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
  JWT_SECRET: randomBytes(32).toString('hex'), ENCRYPTION_KEY: randomBytes(32).toString('hex'),
  LLM_API_KEY: '', LLM_PROVIDER: 'openai', GOOGLE_CLIENT_ID: '', ADMIN_EMAILS: 'owner@example.test',
  TAVILY_API_KEY: ''
});
const client = new mongoose.mongo.MongoClient(process.env.MONGODB_URI);
let server;
try {
  const { inspect } = await import('../src/storage/investigation.js');
  const { migrate, checkKey, verifyStorage, setValidators, readBackup, restoreBackup } = await import('../src/storage/migration.js');
  const { connectDatabase } = await import('../src/config/db.js');
  const models = await import('../src/models/index.js');
  const { AgentRun, Conversation, Expense, DailyBrief, User, Meal, Investment, Subscription } = models;
  const db = client.db();
  const user = new mongoose.Types.ObjectId();
  const other = new mongoose.Types.ObjectId();
  const email = 'owner@example.test';
  const secret = 'Private mango lunch';
  const legacy = { _id: user, name: secret, email, passwordHash: await User.hashPassword('TestOnly11'), createdAt: new Date() };
  await db.collection('users').insertOne(legacy);
  await db.collection('expenses').insertOne({
    user, _id: new mongoose.Types.ObjectId(), note: secret, amount: 105, category: 'food', date: new Date()
  });
  await assert.rejects(checkKey(db), /migration required/);
  assert.equal((await migrate(db)).total, 2);
  assert.equal((await migrate(db, path)).total, 2);
  assert.ok(!(await readFile(path, 'utf8')).includes(secret));
  assert.deepEqual((await readBackup(path)).users[0], legacy);
  await verifyStorage(db, await readBackup(path));
  const recovery = client.db('test_restore');
  await assert.rejects(restoreBackup(db, path));
  assert.equal((await restoreBackup(recovery, path)).total, 2);
  await assert.rejects(restoreBackup(recovery, path));
  await migrate(db, path);
  await setValidators(db);
  await setValidators(db);
  await assert.rejects(db.collection('expenses').insertOne({ user, note: secret }), { code: 121 });
  console.log('Migration, backup, authentication, validators and repeat run passed');
  await connectDatabase();
  await Promise.all(Object.values(models).map(m => m.init()));
  const account = await User.findOne({ email }).select('+passwordHash');
  assert.ok(await account.verifyPassword('TestOnly11'));
  assert.equal((await User.findById(user).lean()).passwordHash, undefined);
  assert.equal(account.toJSON().passwordHash, undefined);
  await assert.rejects(User.create({ email, name: 'Other' }), { code: 11000 });
  await User.create({ _id: other, name: 'Other', email: 'other@example.test', googleId: 'secret-google' });
  assert.ok(await User.findOne({ googleId: 'secret-google' }));
  const profile = await User.findById(user);
  profile.heightCm = 175;
  await profile.save();
  assert.equal((await User.findById(user).select('+passwordHash')).passwordHash, legacy.passwordHash);
  await Promise.all(['books', 'clothing', 'hobbies'].map(category =>
    User.updateOne({ _id: user }, { $addToSet: { customCategories: category } })));
  assert.equal((await User.findById(user)).customCategories.length, 3);
  const conversation = await Conversation.create({ user });
  const run = await AgentRun.create({ user, conversation: conversation._id, message: secret });
  run.set({ reply: secret, steps: [{ label: 'Saved', detail: secret }], queryContext: { amount: 20, text: secret } });
  await run.save();
  await AgentRun.create({ user, conversation: conversation._id, message: secret, status: 'failed', error: secret });
  await Conversation.updateOne({ _id: conversation._id }, { $set: { title: secret }, $inc: { messageCount: 1 } });
  assert.equal((await Conversation.findOne({ user, messageCount: { $gt: 0 } })).title, secret);
  const [history] = await AgentRun.find({ user, status: 'completed' }).select('message queryContext steps').lean();
  assert.equal(history.queryContext.text, secret);
  assert.equal(history.steps[0].detail, secret);
  assert.equal(history.reply, undefined);
  assert.equal((await AgentRun.find({ user: other })).length, 0);
  console.log('Profile, credentials, concurrent changes and chat history passed');
  const expenses = await import('../src/services/expenseService.js');
  const meals = await import('../src/services/healthService.js');
  const investments = await import('../src/services/investmentService.js');
  const investmentPlans = await import('../src/services/investmentPlanService.js');
  const plans = await import('../src/services/subscriptionService.js');
  const custom = await import('../src/services/customAgentService.js');
  const settings = await import('../src/services/aiSettingsService.js');
  const { getDashboard } = await import('../src/services/dashboardService.js');
  const { getAdminOverview } = await import('../src/services/adminService.js');
  const { getMonthReview } = await import('../src/services/reviewService.js');
  const { saveApproved } = await import('../src/services/importService.js');
  await Expense.insertMany([{ user: other, amount: 999, note: secret }, { user, amount: 123, note: 'books' }]);
  const expense = await expenses.createExpense(user, { amount: 40, category: 'food', merchant: 'Mango Cafe' });
  assert.equal((await expenses.updateExpense(user, expense._id, { amount: 80 })).amount, 80);
  assert.equal((await expenses.summariseExpenses(user)).total, 308);
  assert.equal((await expenses.summariseExpenses(user, 'month', { keywords: ['mango'] })).total, 185);
  const rows = await expenses.listExpenses(user, { sort: 'largest', limit: 1, offset: 1 });
  assert.equal(rows.items[0].amount, 105);
  assert.equal(rows.total, 3);
  await saveApproved(user, { expenses: [], meals: [{ items: [{ name: secret, calories: 215 }] }],
    investments: [{ type: 'stocks', amount: 1500, quantity: 2, instrument: secret }] });
  const meal = await Meal.findOne({ user });
  await meals.updateMeal(user, meal._id, { items: [{ name: secret, calories: 300, protein: 13 }] });
  const nutrition = await meals.summariseNutrition(user, 'month', { keywords: ['mango'] });
  assert.equal(nutrition.totals.calories, 300);
  assert.equal(nutrition.topFoods[0].name, secret);
  await Investment.updateOne({ user }, { $set: { symbol: 'ABC.NS' } });
  const sipPlan = await investmentPlans.createPlan(user, {
    name: secret,
    instrument: secret,
    type: 'sip',
    amount: 5000,
    frequency: 'monthly',
    deductionDay: 5,
    stepUpPercent: 10,
    horizonMonths: 60
  });
  await investmentPlans.recordPlanInstalment(user, sipPlan._id, {
    status: 'failed',
    date: new Date(),
    note: secret
  });
  assert.equal((await investments.summariseInvestments(user)).total, 1500);
  assert.equal((await investmentPlans.listPlans(user)).summary.monthlyCommitment, 5000);
  assert.equal((await Investment.findOne({ user })).symbol, 'ABC.NS');
  const plan = await plans.createSubscription(user, { name: secret, amount: 20 });
  await plans.createSubscription(user, { name: secret.toUpperCase(), amount: 30 });
  assert.equal(await Subscription.countDocuments({ user }), 1);
  await plans.updateSubscription(user, plan._id, { endedOn: new Date() });
  await plans.createSubscription(user, { name: secret, amount: 10 });
  assert.equal((await plans.listSubscriptions(user, { status: 'active' })).total, 1);
  const agent = await custom.createAgent(user, { name: 'Fitness', prompt: secret, fields: [{ label: 'Distance' }] });
  await custom.createEntry(user, agent, { title: secret, values: { distance: 42 } });
  assert.equal((await custom.getAgentBySlug(user, 'fitness')).prompt, secret);
  assert.equal((await custom.summariseEntries(user, agent, 'month')).totals[0].total, 42);
  const dashboard = await getDashboard(profile);
  assert.equal(dashboard.expenses.total, 308);
  assert.ok(dashboard.recent.some(r => r.subtitle === 'Fitness'));
  assert.equal((await getMonthReview(profile)).money.total, 308);
  await DailyBrief.updateOne({ user, slot: 'inspiration' }, {
    $set: { content: { text: secret }, day: '2026-01-01' }, $push: { recent: { $each: [secret], $slice: -12 } }
  }, { upsert: true });
  assert.equal((await DailyBrief.findOne({ user, slot: 'inspiration' }).lean()).recent[0], secret);
  await settings.saveShared({ provider: 'openai', apiKey: secret }, email);
  await settings.saveForUser(user, { provider: 'openai', apiKey: secret });
  assert.equal((await settings.resolveForUser(user)).apiKey, secret);
  assert.equal((await settings.resolveForUser(other)).apiKey, secret);
  const admin = await getAdminOverview({ limit: 10 });
  assert.equal(admin.ai.recentFailures[0].reason, 'Request failed');
  assert.equal(admin.people.find(person => person.email === email).expenses, 3);
  assert.equal(admin.totals.messages, 2);
  console.log('Private searches, charts, imports, tracker writes, summaries, keys and admin passed');
  const scope = { user: String(user), case: 'TEST-001', collection: 'agentruns', record: String(run._id) };
  assert.equal((await inspect(db, scope, 'tester')).message, secret);
  await assert.rejects(inspect(db, { ...scope, user: String(other) }, 'tester'));
  await assert.rejects(inspect(db, { ...scope, collection: 'aisettings' }, 'tester'));
  assert.equal(await db.collection('saarthi_access_audit').countDocuments(), 2);
  const { createApp } = await import('../src/app.js');
  server = createApp().listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const url = 'http://127.0.0.1:' + server.address().port + '/api';
  const login = await fetch(url + '/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'TestOnly11' }) });
  assert.equal(login.status, 200);
  const session = await login.json();
  assert.equal(session.user.passwordHash, undefined);
  const headers = { Authorization: 'Bearer ' + session.token };
  for (const route of ['/auth/me', '/chat/conversations', '/expenses', '/investments/plans', '/dashboard', '/admin/overview']) {
    const response = await fetch(url + route, { headers });
    assert.equal(response.status, 200, route);
    assert.ok(!(await response.text()).includes('"sealed"'));
  }
  const result = await verifyStorage(db);
  assert.ok(Object.values(result.counts).every(n => n > 0));
  for (const name of Object.keys(result.counts)) {
    const text = JSON.stringify(await db.collection(name).find().toArray());
    for (const privateValue of [secret, email, 'secret-google', 'Mango Cafe', 'ABC.NS', 'passwordHash']) {
      assert.ok(!text.includes(privateValue), name);
    }
  }
  await expenses.deleteExpense(user, expense._id);
  assert.equal(await Expense.countDocuments({ _id: expense._id }), 0);
  console.log('Audited recovery, HTTP and raw storage checks passed for all collections');
} finally {
  server?.close();
  await mongoose.disconnect();
  await client.close();
  await set.stop();
  await unlink(path).catch(() => {});
  await rmdir(temp).catch(() => {});
}
