/**
 * Only these typed lookup fields leave the API in the clear. The entire original
 * BSON document, including any future fields, lives in an authenticated envelope.
 * Tokens keep the existing unique indexes usable without storing the values.
 */
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import mongoose from 'mongoose';

const { BSON } = mongoose.mongo;
const common = ['_id', 'createdAt', 'updatedAt', '__v'];
const tracker = ['user', 'agentRun'];
const fields = {
  users: [],
  conversations: ['user', 'lastMessageAt', 'messageCount'],
  agentruns: ['user', 'conversation', 'status'],
  expenses: tracker,
  meals: tracker,
  investments: tracker,
  investmentplans: tracker,
  subscriptions: tracker,
  customagents: ['user'],
  customentries: [...tracker, 'agent'],
  dailybriefs: ['user'],
  aisettings: ['user'],
  globalaisettings: ['scope']
};
const indexes = {
  users: ['email', 'googleId'],
  subscriptions: ['name'],
  customagents: ['slug'],
  dailybriefs: ['slot']
};

export const collections = Object.freeze(Object.keys(fields));
export const publicFields = (name) => [...common, ...fields[name]];
const tokenFields = (name) => indexes[name] ?? [];
const dates = new Set(['createdAt', 'updatedAt', 'lastMessageAt']);
const numbers = new Set(['__v', 'messageCount']);
const failures = ['Timed out', 'Usage limit', 'Provider configuration', 'Invalid response', 'Request failed'];

function failureGroup(error) {
  if (/time.?out|timed out/i.test(error)) return failures[0];
  if (/quota|rate limit|429|overloaded/i.test(error)) return failures[1];
  if (/api key|provider|model|credential/i.test(error)) return failures[2];
  if (/format|JSON/i.test(error)) return failures[3];
  return failures[4];
}

function fieldRule(key) {
  if (dates.has(key)) return { bsonType: 'date' };
  if (numbers.has(key)) return { bsonType: 'number' };
  if (key === 'status') return { enum: ['running', 'completed', 'failed'] };
  if (key === 'scope') return { enum: ['default'] };
  return { bsonType: key === 'agentRun' ? ['objectId', 'null'] : 'objectId' };
}

export function storageValidator(name) {
  const properties = Object.fromEntries(publicFields(name).map(k => [k, fieldRule(k)]));
  for (const key of tokenFields(name)) {
    properties[key] = { bsonType: 'string', pattern: '^[a-f0-9]{64}$' };
  }
  if (name === 'agentruns') properties.failureGroup = { enum: failures };
  properties.sealed = { bsonType: 'string', pattern: '^v1[.][A-Za-z0-9+/]+=*$' };
  const required = ['_id', 'sealed'];
  if (fields[name].includes('user')) required.push('user');
  for (const key of tokenFields(name)) if (key !== 'googleId') required.push(key);
  return { $jsonSchema: { bsonType: 'object', additionalProperties: false, required, properties } };
}

function safeHeader(name, doc) {
  const header = {};
  for (const key of publicFields(name)) {
    const value = doc[key];
    if (value === undefined) continue;
    const rule = fieldRule(key);
    const valid = rule.enum ? rule.enum.includes(value)
      : dates.has(key) ? value instanceof Date && Number.isFinite(+value)
      : numbers.has(key) ? Number.isSafeInteger(value)
      : value instanceof BSON.ObjectId || (key === 'agentRun' && value === null);
    if (!valid) throw new Error('Invalid private record metadata');
    header[key] = value;
  }
  if (!header._id || (fields[name].includes('user') && !header.user)) {
    throw new Error('Missing private record identity');
  }
  if (name === 'agentruns' && doc.status === 'failed') header.failureGroup = failureGroup(doc.error);
  return header;
}

export function createProtection(secret) {
  if (typeof secret !== 'string' || !/^[0-9a-f]{64}$/i.test(secret)) {
    throw new Error('DATA_ENCRYPTION_KEY must be 32 random bytes encoded as 64 hex characters');
  }
  const derive = purpose => Buffer.from(hkdfSync(
    'sha256', Buffer.from(secret, 'hex'), 'SaarthiOS.storage.v1', purpose, 32
  ));
  const keys = { record: derive('record'), backup: derive('backup'), token: derive('lookup') };
  const mac = parts => createHmac('sha256', keys.token).update(JSON.stringify(parts)).digest('hex');

  // Scope user-defined values to one owner. A cancelled plan must not reserve
  // its active name in the existing unique (user, name) index.
  function token(name, key, value, owner, cancelledId) {
    const normal = key === 'name' ? value.normalize('NFC').toLowerCase() : value;
    return mac([name, key, String(owner ?? ''), normal, String(cancelledId ?? '')]);
  }

  function headerFor(name, doc) {
    const header = safeHeader(name, doc);
    for (const key of tokenFields(name)) {
      if (key === 'googleId' && doc[key] == null) continue;
      if (typeof doc[key] !== 'string') throw new Error('Invalid private lookup field');
      header[key] = token(name, key, doc[key], doc.user, doc.endedOn ? doc._id : null);
    }
    return header;
  }

  function seal(key, data, context) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(context);
    const body = Buffer.concat([cipher.update(data), cipher.final()]);
    return 'v1.' + Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
  }

  function open(key, value, context) {
    if (typeof value !== 'string' || !value.startsWith('v1.')) throw new Error('Encryption required');
    const bytes = Buffer.from(value.slice(3), 'base64');
    if (bytes.length <= 28 || bytes.toString('base64') !== value.slice(3)) {
      throw new Error('Invalid encrypted value');
    }
    const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12), { authTagLength: 16 });
    cipher.setAAD(context);
    cipher.setAuthTag(bytes.subarray(12, 28));
    return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]);
  }

  const context = (name, header) => BSON.serialize({ version: 1, name, ...header });
  const backupContext = Buffer.from('SaarthiOS.backup.v1');

  return {
    keyCheck: mac(['storage-key-check', 1]),
    token,
    encode(name, doc) {
      const bytes = BSON.serialize(doc, { ignoreUndefined: true });
      const header = headerFor(name, BSON.deserialize(bytes));
      return { ...header, sealed: seal(keys.record, bytes, context(name, header)) };
    },
    decode(name, raw) {
      if (!raw) return null;
      try {
        // Rebuild field order because MongoDB may reorder top-level keys.
        const header = {};
        for (const key of [...publicFields(name), 'failureGroup', ...tokenFields(name)]) {
          if (Object.hasOwn(raw, key)) header[key] = raw[key];
        }
        if (Object.keys(raw).length !== Object.keys(header).length + 1) throw new Error();
        const aad = context(name, header);
        const doc = BSON.deserialize(open(keys.record, raw.sealed, aad));
        if (!context(name, headerFor(name, doc)).equals(aad)) throw new Error();
        return doc;
      } catch {
        throw new Error('Cannot authenticate private record in ' + name);
      }
    },
    backup: data => seal(keys.backup, data, backupContext),
    readBackup: value => open(keys.backup, value, backupContext)
  };
}

let instance;
export function protection() {
  return instance ??= createProtection(process.env.DATA_ENCRYPTION_KEY);
}
