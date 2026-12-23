/**
 * Deliberate, case-specific server console access. Never import from a route.
 * A normal dashboard login has no authority to invoke this command.
 */
import 'dotenv/config';
import { userInfo } from 'node:os';
import { parseArgs } from 'node:util';
import { createInterface } from 'node:readline/promises';
import mongoose from 'mongoose';
import { inspect } from '../storage/investigation.js';

async function main() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('Terminal required');
  const options = Object.fromEntries(['user', 'collection', 'record', 'case', 'before'].map(key => [key, { type: 'string' }]));
  const { values } = parseArgs({ options });
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await terminal.question('Private data access is audited. Enter the case ID again to continue: ');
    if (!values.case || answer !== values.case) throw new Error('Case mismatch');
  } finally {
    terminal.close();
  }
  const client = new mongoose.mongo.MongoClient(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 10000 });
  try {
    const result = await inspect(client.db(), values, userInfo().username);
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await client.close();
  }
}

main().catch(() => {
  console.error('Access refused. Check terminal, case ID, owner, collection, record, key and audit access.');
  process.exitCode = 1;
});
