/**
 * Send a Quiet Lotus product update email to opted-in verified MeSarva users.
 *
 * Usage:
 *   npm run mail:update -- update.json --dry-run
 *   npm run mail:update -- update.json --test you@example.com
 *   npm run mail:update -- update.json --send
 *
 * JSON file shape:
 * {
 *   "subject": "What is new in MeSarva: Recurring SIP plans",
 *   "title": "Track recurring SIPs and live AMFI values",
 *   "preheader": "Keep monthly SIP schedules separate from settled payments.",
 *   "intro": "Here is what we shipped this week in MeSarva.",
 *   "highlights": [
 *     { "heading": "Recurring SIP plans", "detail": "Set deduction dates, annual step-ups and horizons." }
 *   ],
 *   "ctaLabel": "Open Investments",
 *   "ctaUrl": "https://mesarva.com/investments"
 * }
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { connectDatabase, disconnectDatabase } from '../config/db.js';
import { env } from '../config/env.js';
import { User } from '../models/User.js';
import { sendProductUpdateEmail } from '../services/emailService.js';

const PAUSE_MS = 350;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

function parseArgs(argv) {
  const args = argv.slice(2);
  const file = args.find((a) => !a.startsWith('--'));
  const send = args.includes('--send');
  const testIndex = args.indexOf('--test');
  const testEmail = testIndex >= 0 ? args[testIndex + 1] : '';
  return { file, send, testEmail };
}

async function main() {
  const { file, send, testEmail } = parseArgs(process.argv);
  if (!file) {
    console.error('Usage: npm run mail:update -- <update.json> [--dry-run | --test email | --send]');
    process.exit(1);
  }

  const content = JSON.parse(readFileSync(resolve(file), 'utf8'));
  if (!content.subject || !content.intro) {
    console.error('Update JSON must include at least "subject" and "intro".');
    process.exit(1);
  }

  if (testEmail) {
    if (!env.emailEnabled) {
      console.error('RESEND_API_KEY is not set in .env.');
      process.exit(1);
    }
    await sendProductUpdateEmail({
      to: testEmail,
      name: 'Preview',
      userId: null,
      ...content
    });
    console.log('Test update email sent.');
    return;
  }

  await connectDatabase();
  try {
    const users = await User.find({}).lean();
    const eligible = users.filter(
      (u) => u.email && u.emailVerified !== false && u.emailUpdates !== false
    );

    console.log(`Total accounts: ${users.length}`);
    console.log(`Eligible opted-in verified accounts: ${eligible.length}`);

    if (!send) {
      console.log('Dry run only. Pass --test <email> to preview, or --send to deliver.');
      return;
    }

    if (!env.emailEnabled) {
      console.error('RESEND_API_KEY is not set in .env.');
      process.exit(1);
    }

    let sent = 0;
    let failed = 0;
    for (const user of eligible) {
      try {
        await sendProductUpdateEmail({
          to: user.email,
          name: user.name,
          userId: user._id,
          ...content
        });
        sent += 1;
      } catch {
        failed += 1;
      }
      await sleep(PAUSE_MS);
    }

    console.log(`Done. Sent: ${sent}, Failed: ${failed}`);
  } finally {
    await disconnectDatabase();
  }
}

main().catch((err) => {
  console.error(err.message || 'Failed to run mail:update');
  process.exit(1);
});
