# Private storage and recovery

The API encrypts all 12 application collections. Each document has a fresh random 12-byte IV,
a 16-byte authentication tag and a versioned AES-256-GCM ciphertext containing the original BSON.
Authentication covers the collection, document ID, owner, timestamps and lookup metadata.
HKDF separates the record, backup and lookup keys. Passwords remain bcrypt hashes inside the
encrypted profile. Saved provider keys keep their original inner encryption as well.

## What stays visible

- MongoDB retains record and relationship IDs, version numbers, creation and update times,
  conversation activity times and counts, run status and a short failure category.
  The global provider row has a constant scope.
- HMAC lookup tokens preserve unique indexes for email, Google ID, custom slugs,
  subscriptions and daily cache slots. Equal tokens allow equality checks. Record counts,
  timing, links and approximate sizes remain observable.
- The admin dashboard keeps account identity, sign-in method, dates and usage statistics.
  It groups failures into safe categories. It has no route to inspect personal records.
- The API decrypts during normal authorised requests. It can still send inputs to configured
  providers. Anyone controlling the API process or both the database and its key can read
  records. Protect SSH access, application hosts, operator identities and backups accordingly.
  Existing database snapshots, historical logs, browser state, exported files and provider
  retention are separate from this migration.

## Key handling

Use one random 32-byte `DATA_ENCRYPTION_KEY` per database, represented by 64 hex digits.
Generate it once on a new installation with a cryptographic random generator. Keep the same
value on every writer. Restrict the API `.env` to the service account and keep a separate
protected recovery copy in an approved secrets vault. Never put a key in a command argument,
Git, logs, tickets, web configuration or MongoDB. Preserve the previous `ENCRYPTION_KEY` or
its `JWT_SECRET` fallback for saved AI credentials.

A missing or incorrect key blocks access. Recover the existing value before restarting.
Replacing it in place would strand encrypted records and invalidate lookup tokens. Rotation
requires an offline re-encryption and re-indexing migration with both keys available. Keep
the old key for the lifetime of any associated archives.

## Upgrade a plaintext database

Use the API directory with Node.js 22 and the lockfile dependencies. This offline migration
targets a replica set with transaction support. It loads a small database in memory and
limits the archive to 12 MiB. Plan a separate migration for larger databases.

1. Run `npm run storage -- check` to verify a reversible round trip and unique tokens without
   writing data. Run `npm test` and `npm run test:storage` locally. The latter downloads a
   MongoDB binary on first use and creates an isolated loopback replica set.
2. Stop **all** old writers, including development servers. Keep the old application available
   until commit status is known. Prepare an owner-only directory outside the repository.
3. Run `npm run storage -- apply /private/path/pre-migration.sealed`. The command exclusively
   creates an encrypted archive, authenticates it, compares the original snapshot again,
   replaces the rows in one transaction and checks every field before and after commit.
   A repeat run with the same key verifies the migrated database.
4. Run `npm run storage -- verify /private/path/pre-migration.sealed` while writers are still
   paused. Run `npm run storage -- guard` to install strict MongoDB validators. They reject
   plaintext writes from outdated clients. On a new database run the guard after initialisation.
5. Start the encryption-aware API. Check `/api/status`, login, chat history and dashboard totals.
   Use `npm run storage -- verify` without an archive after new writes. It reports counts only.

If the command fails, establish whether the transaction committed before restoring service.
A successful `verify` means the new API is required. If all rows are plaintext, the marker
is absent and `check` succeeds, the old release can serve until a retry. Never start the old
API against encrypted records.

## Recover a backup

For disaster recovery, configure an isolated environment with the matching key and a URI for
an empty database whose name ends in `_restore`. Run `npm run storage -- restore /private/path/pre-migration.sealed`.
It restores authenticated encrypted records with their original IDs, checks them and refuses
to overwrite a populated database. Start the matching API against that isolated database to
build the indexes, then validate the results before any cutover. The archive covers application
data at migration time. Keep routine backups for subsequent activity and separate audit retention.

## Authorised incident review

Use a private interactive terminal on a trusted host, with an individual OS account authorised
for this database and key. Get the account ID from the admin overview response. Use a case ID
without personal information. The command asks for that ID a second time. No HTTP route exposes it.

```bash
npm run investigate -- --case SEC-1234 --user USER_ID --collection agentruns
npm run investigate -- --case SEC-1234 --user USER_ID --collection agentruns --record RECORD_ID
```

The first command lists up to 20 IDs and creation dates. Add `--before RECORD_ID` for another
page. The second reads one owner-matched record. For a profile, use `users` and pass the same
ID for both options. Other collections include `expenses`, `meals`, `investments`,
`subscriptions`, `conversations`, `customagents`, `customentries` and `dailybriefs`.
The tool excludes AI credential collections, password hashes and Google IDs.

Each scoped attempt writes time, OS username, case and target IDs to `saarthi_access_audit`
before access. An audit write failure stops the command. Restrict terminal recording and
scrollback. Keep audit access separate where possible. A shared SSH account limits attribution,
and an operator with direct database and key access can bypass this CLI.

## Development

Import Mongoose in models from `src/storage/mongoose.js`. Register collections and metadata
rules in `src/storage/protection.js`. Unsupported write APIs fail closed. Mongoose still
validates plaintext in process. The driver filters by indexed ownership, then evaluates private
filters, sorting and aggregation in memory with Mingo. This trades query scalability for
confidentiality. Watch memory and latency as each account grows. Tests cover normal saves,
lean projections, pagination, concurrent updates, credential handling, aggregation and recovery.
