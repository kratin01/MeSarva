/** Single MongoDB connection, shared by the whole app. */
import mongoose from '../storage/mongoose.js';
import { checkKey } from '../storage/migration.js';
import { protection } from '../storage/protection.js';
import { env } from './env.js';
import { logger } from '../utils/logger.js';

mongoose.set('strictQuery', true);

let failedAttempts = 0;
let everConnected = false;
let storageReady = false;

/** Cheap enough to call from a request; used to decide whether to serve a 503. */
export const isDatabaseReady = () => storageReady && mongoose.connection.readyState === 1;

/** Only report ready after the startup key check. */
export const databaseState = () => ({
  ready: isDatabaseReady(),
  connecting: !everConnected && failedAttempts === 0,
  failedAttempts,
  everConnected
});

export async function connectDatabase() {
  protection();
  await mongoose.connect(env.MONGODB_URI, {
    serverSelectionTimeoutMS: 10000,
    maxPoolSize: 10
  });
  await checkKey(mongoose.connection.db);
  storageReady = true;
  everConnected = true;
  failedAttempts = 0;
  logger.info('MongoDB connected and storage key verified');
}

/**
 * Keeps trying in the background.
 *
 * The API starts listening even when the database is down, so the app can load
 * and explain itself instead of the whole deployment looking dead. Mongoose
 * reconnects on its own once a connection has been made; this covers the case
 * where the very first attempt failed.
 */
export function connectDatabaseWithRetry({ intervalMs = 10_000 } = {}) {
  protection();
  mongoose.connection.on('error', () => logger.error('MongoDB connection error'));
  mongoose.connection.on('disconnected', () => logger.warn('MongoDB disconnected'));
  let attempt = 0;

  const tryConnect = async () => {
    attempt += 1;
    try {
      await connectDatabase();
    } catch (error) {
      failedAttempts += 1;
      logger.error(`Database or storage key check failed on attempt ${attempt}`);
      setTimeout(tryConnect, intervalMs).unref();
    }
  };

  return tryConnect();
}

export async function disconnectDatabase() {
  storageReady = false;
  await mongoose.connection.close();
}
