import mongoose from 'mongoose';
import { collections, protection } from './protection.js';

const allowed = collections.filter(name => !['aisettings', 'globalaisettings'].includes(name));
function id(value) {
  if (!/^[a-f0-9]{24}$/i.test(value ?? '')) throw new Error('Invalid ID');
  return new mongoose.Types.ObjectId(value);
}

export async function inspect(db, request, actor) {
  const { collection, record, before } = request;
  const user = id(request.user);
  if (!allowed.includes(collection) || !actor || !/^[A-Za-z0-9][A-Za-z0-9_-]{3,63}$/.test(request.case ?? '')) {
    throw new Error('Missing investigation scope');
  }
  if (record && before) throw new Error('Unexpected page option');
  const target = record ? id(record) : null;
  const owner = collection === 'users' ? { _id: user } : { user };
  if (collection === 'users' && (!target || !target.equals(user))) throw new Error('Invalid profile scope');
  const previous = before ? id(before) : null;

  // Record attempts, including misses. An unavailable audit log denies access.
  await db.collection('saarthi_access_audit').insertOne({
    at: new Date(), actor, caseId: request.case, collection, user, record: target,
    action: target ? 'inspect' : 'list-ids', before: previous
  }, { writeConcern: { w: 'majority' } });

  if (!target) {
    return db.collection(collection).find(
      { ...owner, ...(previous ? { _id: { $lt: previous } } : {}) },
      { projection: { _id: 1, createdAt: 1 } }
    ).sort({ _id: -1 }).limit(20).toArray();
  }
  const row = await db.collection(collection).findOne({ ...owner, _id: target });
  if (!row) throw new Error('No matching record');
  const doc = protection().decode(collection, row);
  delete doc.passwordHash;
  delete doc.googleId;
  delete doc.__v;
  return doc;
}
