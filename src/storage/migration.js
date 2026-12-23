import { readFile, writeFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import mongoose from 'mongoose';
import { collections, protection, storageValidator } from './protection.js';

const { BSON } = mongoose.mongo;
const marker = 'saarthi_storage';
const version = 'v1';

export async function checkKey(db) {
  const crypto = protection();
  const saved = await db.collection(marker).findOne({ _id: version });
  if (saved?.check === crypto.keyCheck) return;
  if (saved) throw new Error('Wrong private storage key. Check the existing DATA_ENCRYPTION_KEY.');
  // Never initialise over an existing plaintext or unrecognised database.
  for (const name of collections) {
    if (await db.collection(name).findOne({}, { projection: { _id: 1 } })) {
      throw new Error('Storage migration required before opening this database');
    }
  }
  await db.collection(marker).updateOne(
    { _id: version, check: crypto.keyCheck }, { $setOnInsert: { createdAt: new Date() } }, { upsert: true }
  );
}

// One small deployment, migrated offline in a single snapshot transaction.
// Do not split a growing dataset into independent partial commits.
async function snapshot(db, session) {
  const data = {};
  for (const name of collections) {
    data[name] = await db.collection(name).find({}, { session }).sort({ _id: 1 }).toArray();
  }
  return data;
}

export function audit(data, { encrypted = false, original } = {}) {
  const crypto = protection();
  const counts = {};
  let total = 0;
  for (const name of collections) {
    const rows = data[name];
    counts[name] = rows.length;
    total += rows.length;
    if (original && original[name].length !== rows.length) throw new Error('Record count changed');
    const tokens = new Set();
    for (const [index, raw] of rows.entries()) {
      if (encrypted !== Object.hasOwn(raw, 'sealed')) throw new Error('Unexpected storage format in ' + name);
      const encoded = encrypted ? raw : crypto.encode(name, raw);
      const plain = crypto.decode(name, encoded);
      const expected = original ? original[name][index] : raw;
      if ((!encrypted || original) && !isDeepStrictEqual(plain, expected)) {
        throw new Error('Round trip mismatch in ' + name);
      }
      for (const key of ['email', 'googleId', 'name', 'slot', 'slug']) {
        if (!encoded[key]) continue;
        const lookup = [encoded.user, key, encoded[key]].join(':');
        if (tokens.has(lookup)) throw new Error('Duplicate lookup in ' + name);
        tokens.add(lookup);
      }
    }
  }
  return { total, counts };
}

export async function setValidators(db) {
  for (const name of collections) {
    const [info] = await db.listCollections({ name }).toArray();
    const validator = storageValidator(name);
    if (!info) {
      await db.createCollection(name, { validator });
      continue;
    }
    const current = info.options?.validator;
    if (current && Object.keys(current).length && !isDeepStrictEqual(current, validator)) {
      throw new Error('Existing custom validator in ' + name);
    }
    await db.command({ collMod: name, validator, validationLevel: 'strict', validationAction: 'error' });
  }
}

export async function verifyStorage(db, original) {
  const saved = await db.collection(marker).findOne({ _id: version });
  if (saved?.check !== protection().keyCheck) throw new Error('Missing or incorrect storage key');
  return audit(await snapshot(db), { encrypted: true, original });
}

/** Disaster recovery always targets an empty, separate database. */
export async function restoreBackup(db, path) {
  if (!db.databaseName.endsWith('_restore') || await db.listCollections().hasNext()) {
    throw new Error('Recovery needs an empty database ending in _restore');
  }
  const original = await readBackup(path);
  await setValidators(db);
  const crypto = protection();
  const session = db.client.startSession();
  try {
    await session.withTransaction(async () => {
      for (const name of collections) {
        const rows = original[name].map(doc => crypto.encode(name, doc));
        if (rows.length) await db.collection(name).insertMany(rows, { session });
      }
      await db.collection(marker).insertOne(
        { _id: version, check: crypto.keyCheck, createdAt: new Date() }, { session }
      );
      audit(await snapshot(db, session), { encrypted: true, original });
    }, { writeConcern: { w: 'majority' } });
  } finally {
    await session.endSession();
  }
  return verifyStorage(db, original);
}

export async function readBackup(path) {
  const data = protection().readBackup(await readFile(path, 'utf8'));
  const archive = BSON.deserialize(data);
  if (archive.version !== version) throw new Error('Unsupported backup');
  audit(archive.data);
  return archive.data;
}

export async function migrate(db, path) {
  const crypto = protection();
  const saved = await db.collection(marker).findOne({ _id: version });
  if (saved) return verifyStorage(db);
  const original = await snapshot(db);
  const report = audit(original);
  if (!path) return report;

  const bytes = BSON.serialize({ version, data: original });
  if (bytes.length > 12 * 1024 * 1024) throw new Error('Dataset exceeds single migration size limit');
  await writeFile(path, crypto.backup(bytes), { flag: 'wx', mode: 0o600, flush: true });
  if (!isDeepStrictEqual(await readBackup(path), original)) throw new Error('Backup verification failed');

  const session = db.client.startSession();
  try {
    await session.withTransaction(async () => {
      const current = await snapshot(db, session);
      if (!isDeepStrictEqual(current, original)) throw new Error('Writes detected during maintenance');
      for (const name of collections) {
        if (!current[name].length) continue;
        const writes = current[name].map(doc => ({
          replaceOne: { filter: { _id: doc._id }, replacement: crypto.encode(name, doc) }
        }));
        const result = await db.collection(name).bulkWrite(writes, { ordered: true, session });
        if (result.matchedCount !== writes.length) throw new Error('Incomplete migration in ' + name);
      }
      await db.collection(marker).insertOne(
        { _id: version, check: crypto.keyCheck, createdAt: new Date() }, { session }
      );
      audit(await snapshot(db, session), { encrypted: true, original });
    }, { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } });
  } finally {
    await session.endSession();
  }
  return verifyStorage(db, original);
}
