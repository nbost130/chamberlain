# Compatibility with T3 Code

This section is about the T3 adapter, which depends on a backend that changes under it. The core depends on no backend.

The T3 adapter is tested against **T3 Code server 0.1.8 to 0.1.14-nightly.20261201.5580**, orchestration protocol 2. The range is
inclusive and was proved at its ends and at the builds the live checks below were last run on (0.1.8 to 0.1.9, then the 0.1.13 and
0.1.14 nightlies); a version between those points has not been run, only bracketed. A newer nightly, or the stable release of the
newest number, is outside it and warns. That range is one constant,
`T3_TESTED` in [`src/adapters/t3/compat.ts`](../src/adapters/t3/compat.ts). At start each watcher reads
`/.well-known/t3/environment` and, if the server is outside the range, logs `compat-warning`, prints a warning, and
**keeps running**: T3 changes between minor versions, and a warning is more useful than a refusal. The version is also in
the heartbeat record. (It is a different thing from the schema check above, which refuses newer files.)

The T3 adapter **relies on T3 internals** that are not a supported API:

- It reads T3's `statev2.sqlite` read-only, for whether the Steward has a turn running or queued, its context size, its
  provider identity, and run timings. Tables: `orchestration_v2_projection_runs`, `_messages`, `_turn_items`,
  `_runtime_requests`, `_provider_turns`, `_threads`, `_provider_threads`, `_provider_sessions`. If a T3 migration changes
  them, the gate reads "unknown", which counts as busy (wakes still go after a 20-minute ceiling) and raises an alarm.
- When the projection has no current context size, the Antigravity reader may open the active provider instance's conversation
  SQLite database read-only. It checks the native conversation and turn reference and decodes four numeric fields in the newest
  `gen_metadata` row. Schema or wire changes and unreadable databases yield unknown. The native table has no supported per-turn
  timestamp or join key, so Chamberlain checks that the database or its WAL was written at or after the turn started.
- It answers cards and approvals, renames the Decisions thread and sends to threads with `orchestration.dispatchCommand`:
  `runtime-request.respond`, `thread.metadata.update`, `message.dispatch`.
- It reads the shell stream (`orchestration.subscribeShell`), thread projections, and the `/bounded` and `/history`
  HTTP views, and matches wait kinds by name (`user_input_request`, `approval_request`, `secret_request`, `*link*`).
  The optional distill chat count uses the history views on the local server and the same author and source fields as the queue's activity check.

[`upstream-asks.md`](upstream-asks.md) lists the small supported APIs that would remove these dependencies: a
busy/queued state read and a "thread is waiting on input" event first among them.

## Moving the tested range

A warning that fires on every restart carries no signal, so the range moves whenever the T3 you run moves, and only after the live
checks pass on that build. Do this when `chamberlain-t3` logs `compat-warning` for a T3 you mean to keep running.

1. **Scratch threads.** On each T3 server you will test, make two throwaway threads with no project (the T3 UI or its `t3_thread_launch`
   tool, `scratch: true`), each **titled with the word "throwaway"**. The tests read the title from the server before they send anything and
   refuse a thread without it, a thread that is the Steward's, and two targets that are the same thread. Never a working thread: the contract
   test sends real messages and each starts an agent turn. Answer nothing in them.
2. **A token file per server.** Each server's operate token, in a file with mode exactly 0600 (the tests refuse any other mode). Point the
   tests at the file by path; never paste a token, and never copy one to another machine. A server you cannot reach with a token from where
   you run is not proved: say so in the PR.
3. **This host's database, and every other host's schema.** The tests open this host's `statev2.sqlite` read-only. For another host, take
   its schema only, no rows: `ssh <host> 'sqlite3 -readonly ~/.t3/userdata/statev2.sqlite .schema' > schema-<host>.sql`.
4. **Run both live files**, once per server (the preload keeps `CHAMBERLAIN_T3_CONTRACT*` and drops every other `CHAMBERLAIN_*` variable):

   ```
   CHAMBERLAIN_T3_CONTRACT=1 \
   CHAMBERLAIN_T3_CONTRACT_ORIGIN=http://127.0.0.1:3773 \
   CHAMBERLAIN_T3_CONTRACT_TOKEN_FILE=/path/to/operate-token \
   CHAMBERLAIN_T3_CONTRACT_THREAD='<scratch thread 1>' CHAMBERLAIN_T3_CONTRACT_THREAD2='<scratch thread 2>' \
   CHAMBERLAIN_T3_CONTRACT_STATE_DB="$HOME/.t3/userdata/statev2.sqlite" \
   CHAMBERLAIN_T3_CONTRACT_STATE_THREAD='<a scratch thread that is in that database and has run a turn>' \
   CHAMBERLAIN_T3_CONTRACT_SCHEMA=schema-<host>.sql \
   bun test --timeout 60000 src/adapters/t3/command-contract.test.ts src/adapters/t3/internals-contract.test.ts
   ```

   `command-contract.test.ts` proves the command contract the fresh lane rests on (replay, text ignored, id conflict, previously-rejected
   decoding). `internals-contract.test.ts` proves the environment document, the shell stream, a thread projection and the `/bounded` view
   through the adapter's own readers, T3's wait-kind names when a card is pending on the scratch thread (and against the database's item
   types), and that every SQL statement the readers of `statev2.sqlite` run compiles against this host's schema and against each other
   host's. The run must reach every table named above (a thread that never ran a turn skips some queries, and the test says which table was
   missed). It does not ask whether the build is inside the range: that is the step after the bump, so these files can run on a build the
   range does not cover yet.
5. **A failure is a finding.** Fix it in the same change if it is small; otherwise file an issue and leave `max` below that build. Never
   widen the range around a failure.
6. **Move the range.** Set `T3_TESTED.max` in `compat.ts` to the newest build that passed, written in full (`0.1.14-nightly.20261201.5580`,
   not `0.1.14`), so a later nightly or the stable release warns. Move `min` only to a build you ran. Update the range sentence at the top
   of this page, and `compat.test.ts` (the builds you ran are inside; the next nightly is outside). Then, for each server you proved,
   `bun src/adapters/t3/compat.ts <origin>` must print `inside the tested range` (exit 0), and `compat.test.ts` must pass.
7. **Record it.** In the PR: a table of version, each check, pass or fail, and which servers you could not reach. Archive the scratch threads.

What the live checks do not prove: the `/history` pages (they need a thread past one `/bounded` window, which a scratch thread never has;
`history.test.ts` covers their shape from a fixture), the contents of another host's database (its schema is compiled against, its rows are
not read), and any wait-kind name for which no card was pending.

## Known limitations

- **Only the T3 adapter ships.** The contract is small and documented ([`ADAPTERS.md`](ADAPTERS.md), with a sketch for herdr in [`examples/herdr-adapter.md`](../examples/herdr-adapter.md)),
  and an in-memory fake runs the test suite, but no second real backend has been built or tested.
- **One Steward.** Chamberlain wakes a single thread. Several operators or several Stewards are not supported.
- **Delivery is at-least-once.** The webhook cannot de-duplicate, so a wake can arrive twice under one id and the Steward de-duplicates; see [DELIVERY.md](DELIVERY.md).
- **The page has no authentication** beyond its network binding (see [SECURITY.md](SECURITY.md)), and a tailnet is only as private
  as its members.
- **Transcript quality signals are available only with a Claude Code transcript.** The context guard runs independently of those signals.
- **Credentials can expire or stop working.** The watcher uses the server's configured read-token age threshold and can renew the token when it reaches that age or T3 returns HTTP 401. See [configuration](CONFIGURATION.md). A webhook stops working if its bound thread is deleted. Repeated failed deliveries raise an alarm.
- **Wake timing is heuristic.** A finished turn with outstanding work is held for a quiet window (three minutes) in case
  more work follows; a clean completion skips that window. A run that hands straight into a queued next run (no idle gap)
  still yields one report wake for the completed run. That wake is a small handoff record (completed run, causing
  successor, interval, disposition) persisted in `run_handoffs` and confirmed from one coherent observation after the
  debounce: scoped instruction/final, suppressed when the causing successor or current tip was human-started, withheld
  unless the named run's status is `completed`, and left unconfirmed (retryable, including across a daemon restart) when
  a capable runs reader fails. A permanent rejection stays terminal across a restart. Distinct completed-run reports are
  not folded into each other while held. "Turn ended on a promise" and "turn ended handing a question back" are
  recognised by phrase patterns. Tune `CHAMBERLAIN_REPORT_QUIET_MS` and read [`src/core/decide/decide.ts`](../src/core/decide/decide.ts)
  before relying on either.
- **`chamberlain debug t3x send` is lightly tested** on T3 0.1.x. Linux and macOS only; Windows is untested.
- **Rolling back past migration 17.** A build that only knows migrations up to 16 (Chamberlain 0.5.0) refuses a database at
  schema 17 and exits 3. To reopen that file on 0.5.0 after a bad upgrade, restore a pre-migration copy, or run
  `DROP TABLE run_handoffs; DELETE FROM migrations WHERE version = 17;` (the indexes drop with the table; only in-flight
  queued-run handoffs are lost). Prefer a `VACUUM INTO` copy before applying a migration when a rollback may be needed.
- **Rolling back past migration 22 (fresh wake commands, #151).** Main (and any build before it) refuses a database at schema 22 with `DatabaseTooNewError` and exits 3. Migration 22 is additive (`wake_command`, `wake_command_result`, `wake_command_left`), and nothing reads them unless `freshContext` is on or a command is still unanswered.
  - **Before the upgrade, take a copy.** With the daemon and the page still running, from the state directory (`~/.local/state/chamberlain` for a default install), `VACUUM INTO` writes a whole, consistent database with no `-wal` or `-shm` beside it:

    ```
    mkdir -p backup-pre-migration-22
    bun -e 'import { Database } from "bun:sqlite"; new Database("chamberlain.db").exec("VACUUM INTO \"backup-pre-migration-22/chamberlain.db\"")'
    ```

  - **Deploy order.** Back up; stop the daemon AND the page (both open the database, and an old page would refuse it once the daemon has migrated it); deploy the new build for both; start the daemon (it migrates), then the page. `freshContext` stays `off`; a start that would change the mode while a wake is in flight is refused (exit 6, `wakes fresh-check`, docs/DELIVERY.md).
  - **Restore, to go back to the old build.** Stop both; move `chamberlain.db`, `chamberlain.db-wal` and `chamberlain.db-shm` out of the way; copy `backup-pre-migration-22/chamberlain.db` to `chamberlain.db`; start the old build. Every wake, claim and decision since the copy was taken is lost with it.
  - **Or drop the tables in place** (nothing since the upgrade is lost), only after checking that no command is unanswered: `SELECT count(*) FROM wake_command c LEFT JOIN wake_command_result r ON r.command_id = c.command_id WHERE r.command_id IS NULL;` must print 0. Then, with the daemon and the page stopped: `DROP TABLE wake_command_left; DROP TABLE wake_command_result; DROP TABLE wake_command; DELETE FROM migrations WHERE version = 22;`. With a command unanswered, dropping the tables would release the news it claims and forget a command that may already have landed, so the same news or wake could be sent again: restore the copy instead, or let the new build finish the command first.
- **Rolling back past migration 25 (expired Steward deliveries, #212).** An older build refuses a database at schema 25 and exits 3. Take the `VACUUM INTO` copy described above before the upgrade, and restore it to go back. Only while nothing has expired (`SELECT count(*) FROM steward_deliveries WHERE expired_at IS NOT NULL;` prints 0) may the column be dropped in place instead, with the daemon and the page stopped: `ALTER TABLE steward_deliveries DROP COLUMN expired_at; DELETE FROM migrations WHERE version = 25;`. After an expiry the old build would count those wakes as owed again while their replays are given up for good, so a transfer still open could never close.
- **Your checks run as you.** The `sweep` commands in `config.json` are executed directly (no shell) by the daemon's user; keep the file yours alone to write.
