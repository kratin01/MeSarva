/** Offline operator commands. Only counts and fixed diagnostics reach stdout. */
import 'dotenv/config';
import mongoose from 'mongoose';
import { migrate, readBackup, restoreBackup, setValidators, verifyStorage } from '../storage/migration.js';
import { protection } from '../storage/protection.js';

const [command, path] = process.argv.slice(2);
const client = new mongoose.mongo.MongoClient(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 10000 });
try {
  protection();
  const db = client.db();
  if (command === 'check' && !path) {
    console.log('Preflight', await migrate(db));
  } else if (command === 'apply' && path) {
    console.log('Encrypted and verified', await migrate(db, path));
  } else if (command === 'verify') {
    console.log('Authenticated', await verifyStorage(db, path ? await readBackup(path) : undefined));
  } else if (command === 'restore' && path) {
    console.log('Recovered into empty database', await restoreBackup(db, path));
  } else if (command === 'guard' && !path) {
    await verifyStorage(db);
    await setValidators(db);
    console.log('Storage validators installed');
  } else {
    throw new Error('Usage: npm run storage -- check | apply BACKUP | verify [BACKUP] | guard | restore BACKUP');
  }
} catch (error) {
  // Native driver errors can include record values and connection details.
  console.error('Storage operation stopped:', error.name, error.codeName ?? error.code ?? '',
    error.constructor === Error ? error.message : '');
  process.exitCode = 1;
} finally {
  await client.close();
}
