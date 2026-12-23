import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomBytes } from 'node:crypto';
import mongoose from 'mongoose';
import { createProtection, collections } from './protection.js';

const create = () => createProtection(randomBytes(32).toString('hex'));
const id = () => new mongoose.Types.ObjectId();
const owner = id();
const doc = {
  _id: id(), user: owner, createdAt: new Date(), amount: 450, quantity: 2, note: 'Private meal',
  items: [{ name: 'Apple', protein: 7.5 }], futureField: { nested: 'Personal detail' }
};

test('new content is private by default and round-trips BSON with fresh IVs', () => {
  const crypto = create();
  for (const name of collections) {
    const input = { ...doc, email: 'person@example.test', name: 'Private name', slug: 'private', slot: 'slot' };
    const row = crypto.encode(name, input);
    assert.notEqual(row.sealed, crypto.encode(name, input).sealed);
    assert.equal(row.amount, undefined);
    assert.equal(row.items, undefined);
    assert.ok(!JSON.stringify(row).includes('Private'));
    assert.equal(row.futureField, undefined);
    assert.deepEqual(crypto.decode(name, row), input);
  }
});

test('bad keys, changed data, cross-account and cross-collection swaps fail closed', () => {
  for (const key of [undefined, '', 'g'.repeat(64), '0'.repeat(63)]) assert.throws(() => createProtection(key));
  const crypto = create();
  const raw = crypto.encode('expenses', doc);
  assert.throws(() => create().decode('expenses', raw));
  assert.throws(() => crypto.decode('meals', raw));
  for (const patch of [{ _id: id() }, { user: id() }, { note: 'plaintext' }, { sealed: 'v2.invalid' },
    { sealed: raw.sealed.slice(0, 36) + 'ABCD' + raw.sealed.slice(40) }, { createdAt: new Date(0) }]) {
    assert.throws(() => crypto.decode('expenses', { ...raw, ...patch }));
  }
  assert.throws(() => crypto.decode('expenses', doc));
  const bytes = Buffer.from('confidential');
  const archive = crypto.backup(bytes);
  assert.deepEqual(crypto.readBackup(archive), bytes);
  assert.throws(() => create().readBackup(archive));
  assert.throws(() => crypto.readBackup(raw.sealed));
});

test('unique lookup tokens are scoped by purpose, account and active subscription', () => {
  const crypto = create();
  const name = 'Monthly music';
  const active = crypto.encode('subscriptions', { ...doc, name });
  assert.equal(active.name, crypto.token('subscriptions', 'name', name.toUpperCase(), owner));
  assert.notEqual(active.name, crypto.token('subscriptions', 'name', name, id()));
  assert.notEqual(active.name, crypto.encode('subscriptions', { ...doc, name, endedOn: new Date() }).name);
  assert.notEqual(crypto.token('users', 'email', name), crypto.token('users', 'googleId', name));
});
