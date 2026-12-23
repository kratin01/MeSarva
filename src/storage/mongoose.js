/**
 * Mongoose still performs casting, validation, hooks and population. This driver
 * handles the final step before BSON reaches the network, including lean reads.
 * Explicit method list: a new write API cannot silently bypass encryption.
 */
import mongoose from 'mongoose';
import { aggregate, Query, updateOne } from 'mingo';
import { collections, protection, publicFields } from './protection.js';

const localOptions = { scriptEnabled: false };
const { BSON } = mongoose.mongo;
const copy = value => BSON.deserialize(BSON.serialize(value, { ignoreUndefined: true }));
const hasKeys = obj => Object.keys(obj).length > 0;
const cursor = read => ({ toArray: read });

function project(doc, projection) {
  if (!doc || !projection || !hasKeys(projection)) return doc;
  // The API uses only top-level inclusion/exclusion, including select:false.
  const entries = Object.entries(projection);
  if (entries.some(([k, v]) => k.includes('.') || ![0, 1, false, true].includes(v))) {
    throw new Error('Unsupported private record projection');
  }
  const include = entries.some(([key, value]) => value && (key !== '_id' || entries.length === 1));
  return Object.fromEntries(Object.entries(doc).filter(([key]) =>
    Object.hasOwn(projection, key) ? Boolean(projection[key]) : key === '_id' || !include
  ));
}

class PrivateStore {
  constructor(raw) {
    this.raw = raw;
    this.name = raw.collectionName;
    if (!collections.includes(this.name)) throw new Error('Missing storage policy for ' + this.name);
    this.public = new Set(publicFields(this.name));
    this.crypto = protection();
  }

  // Send only public predicates and keyed equality tokens to MongoDB. In
  // particular no amounts, category names, meal searches or dates go on the wire.
  split(filter) {
    const db = {};
    const local = {};
    for (const [field, value] of Object.entries(filter)) {
      if (this.public.has(field)) {
        db[field] = value;
      } else if (typeof value === 'string' && (
        (this.name === 'users' && ['email', 'googleId'].includes(field)) ||
        (this.name === 'customagents' && field === 'slug') ||
        (this.name === 'dailybriefs' && field === 'slot') ||
        (this.name === 'subscriptions' && field === 'name' && filter.endedOn === null)
      )) {
        db[field] = this.crypto.token(this.name, field, value, filter.user);
      } else {
        local[field] = value;
      }
    }
    if (hasKeys(local) && !db.user && !db._id) {
      throw new Error('Private filters require an owner or record ID');
    }
    return { db, local };
  }

  indexed(filter) {
    const { db, local } = this.split(filter);
    if (hasKeys(local)) throw new Error('This operation requires an indexed filter');
    return db;
  }

  find(filter = {}, options = {}) {
    return cursor(async () => {
      const { db, local } = this.split(filter);
      const { sort, skip, limit, projection, session } = options;
      const sortFields = Object.keys(sort ?? {});
      const memory = hasKeys(local) || sortFields.some(k => !this.public.has(k));
      const source = this.raw.find(db, memory ? { session } : { session, sort, skip, limit });
      let docs = (await source.toArray()).map(row => this.crypto.decode(this.name, row));
      if (memory) {
        const stages = [];
        if (hasKeys(local)) stages.push({ $match: local });
        if (sortFields.length) stages.push({ $sort: sort });
        if (skip) stages.push({ $skip: skip });
        if (limit) stages.push({ $limit: Math.abs(limit) });
        docs = aggregate(docs, stages, localOptions);
      }
      return docs.map(doc => project(doc, projection));
    });
  }

  async findOne(filter, options) {
    const rows = await this.find(filter, { ...options, limit: 1 }).toArray();
    return rows[0] ?? null;
  }

  async countDocuments(filter = {}, options) {
    const { db, local } = this.split(filter);
    if (!hasKeys(local)) return this.raw.countDocuments(db, options);
    const query = new Query(local, localOptions);
    let count = 0;
    for await (const row of this.raw.find(db, { session: options?.session })) {
      if (query.test(this.crypto.decode(this.name, row))) count++;
    }
    return count;
  }

  aggregate(pipeline, options) {
    // Only the admin service groups across accounts. Those pipelines use
    // operational metadata and never receive decrypted message content.
    const filter = pipeline[0]?.$match;
    if (!filter?.user) {
      if (pipeline[0]?.$group?._id !== '$user' && !filter?.createdAt) {
        throw new Error('Private aggregation requires an owner');
      }
      if (pipeline.some(stage => !['$match', '$group', '$sort', '$limit'].includes(Object.keys(stage)[0]))) {
        throw new Error('Unsupported metadata aggregation');
      }
      return this.raw.aggregate(pipeline, options);
    }
    return cursor(async () => {
      const docs = await this.find(filter, { session: options?.session }).toArray();
      return aggregate(docs, pipeline.slice(1), localOptions);
    });
  }

  insertOne(doc, options) {
    return this.raw.insertOne(this.crypto.encode(this.name, doc), options);
  }

  insertMany(docs, options) {
    return this.raw.insertMany(docs.map(doc => this.crypto.encode(this.name, doc)), options);
  }

  // A full authenticated envelope is replaced on every change. Match its prior
  // ciphertext too so concurrent edits cannot silently discard unrelated fields.
  async modify(filter, change, options = {}) {
    const db = this.indexed(filter);
    const { session, upsert } = options;
    const { $setOnInsert, ...updates } = copy(change);
    if (Array.isArray(change) || Object.keys(updates).some(k =>
      !['$set', '$unset', '$inc', '$push', '$addToSet', '$pull', '$pop'].includes(k)
    )) throw new Error('Unsupported private update');
    for (let attempt = 0; attempt < 8; attempt++) {
      const raw = await this.raw.findOne(db, { session });
      if (!raw && !upsert) return { before: null, after: null, result: { acknowledged: true, matchedCount: 0, modifiedCount: 0 } };
      const before = this.crypto.decode(this.name, raw);
      const after = before ? copy(before) : { _id: new BSON.ObjectId(), ...filter };
      if (!raw && $setOnInsert) updateOne([after], {}, { $set: $setOnInsert });
      if (hasKeys(updates)) updateOne([after], {}, updates);
      const replacement = this.crypto.encode(this.name, after);
      if (raw) {
        const result = await this.raw.replaceOne({ _id: raw._id, sealed: raw.sealed }, replacement, { session });
        if (result.matchedCount) return { before, after, result };
      } else {
        try {
          await this.raw.insertOne(replacement, { session });
          return { before, after, result: {
            acknowledged: true, matchedCount: 0, modifiedCount: 0, upsertedId: after._id, upsertedCount: 1
          } };
        } catch (error) {
          if (error.code !== 11000 || session?.inTransaction()) throw error;
        }
      }
    }
    throw new Error('Concurrent private update, retry your request');
  }

  async updateOne(filter, change, options) {
    return (await this.modify(filter, change, options)).result;
  }

  async findOneAndUpdate(filter, change, options = {}) {
    const { before, after } = await this.modify(filter, change, options);
    return project(options.returnDocument === 'after' ? after : before, options.projection);
  }

  async findOneAndDelete(filter, options = {}) {
    const row = await this.raw.findOne(this.indexed(filter), { session: options.session });
    if (!row) return null;
    const doc = this.crypto.decode(this.name, row);
    const result = await this.raw.deleteOne({ _id: row._id, sealed: row.sealed }, { session: options.session });
    return result.deletedCount ? project(doc, options.projection) : null;
  }

  deleteOne(filter, options) { return this.raw.deleteOne(this.indexed(filter), options); }
  deleteMany(filter, options) { return this.raw.deleteMany(this.indexed(filter), options); }
  createIndex(...args) { return this.raw.createIndex(...args); }
  listIndexes(...args) { return this.raw.listIndexes(...args); }
  indexes(...args) { return this.raw.indexes(...args); }
  dropIndex(...args) { return this.raw.dropIndex(...args); }
}

class EncryptedCollection extends mongoose.Collection {
  onOpen() {
    const raw = super.onOpen();
    this.collection = new PrivateStore(raw);
    return this.collection;
  }
}

mongoose.setDriver({ Connection: mongoose.Connection, Collection: EncryptedCollection });
export default mongoose;
