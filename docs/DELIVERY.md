# Delivery: the outbox, the relay and dead letters

A wake is a message to the Steward's thread. Chamberlain's guarantee is **at-least-once, with stable ids**: the webhook that
carries a wake cannot de-duplicate, so every wake keeps one delivery id for good, and the Steward's templates tell it to treat a wake
whose delivery id it has already handled as a repeat and do nothing more.

- Every process that makes a wake (the daemon, the page, the sweep, the tools) writes it as a row in the **outbox**, in the same
  transaction as whatever made it necessary (the transactional outbox pattern). A crash cannot leave a notification recorded without its
  wake, or a wake without its notification.
- Only the daemon's **relay** sends rows, one at a time. No other process calls a wake transport or opens a connection to the webhook,
  and a test fails if one does.
- A row's delivery id and text are frozen when it is written, so every POST of it is the same.
- A row is POSTed at most 3 times (`CHAMBERLAIN_MAX_ATTEMPTS`). Each attempt is committed before its POST, so repeated crashes cannot
  exceed the cap. If the webhook accepts a POST and the daemon dies before recording it, the row is sent again after the restart, under
  the same id.
- A row that used its attempts is kept as a **dead letter** and reported, never sent without end and never dropped for its age; you
  decide what happens to it (below).
- While the Steward is busy, turn ends, sweeps, decision-queue answers and threads' notes wait in a held store and go out as one
  **digest** when it is idle again (or after a 20-minute ceiling; three minutes for an answer), each member keeping its own id. Answers
  and notes are never folded. A question, an approval or a failure is never held: the thread behind it is blocked until the Steward acts. A holdable `turn_ended` is queued slim (one-line outcome, server, threadId, rights
  pointer — no full rights block and no Last-message fence); Steward peeks the thread for detail. A rights gap still gets one
  rights-first prerequisite at send time, not a full block copied into every held item.

The windows that remain, exactly, are in [ARCHITECTURE.md](ARCHITECTURE.md#delivery-guarantees-and-the-windows-that-remain). The crash
tests start the real daemon and page as child processes and kill them at each step.

## Reports from other threads: `chamberlain note`

A thread that reports to the Steward with a message straight into the Steward's thread (`t3_thread_send`) queues a turn of its own,
however busy the Steward is. `chamberlain note` sends the same report through the outbox instead:

```sh
chamberlain note --from "<your thread's title>" --thread <your thread id> [--server <name>] '<the report>'
chamberlain note --from "<your thread's title>" --thread <your thread id> - < report.txt
```

The note is held (kind `note`): an idle Steward gets it at once, a busy one gets it in its next digest, each note its own item and never
folded into another. Its delivery id is made from the sender and the text, so the same note sent twice is one wake. Run it on the Steward's
machine, where the daemon reads the database; from another machine, over ssh. It refuses (exit 3) when no daemon has beaten in that
state directory in the last five minutes, because a note written where no daemon reads would never go: send it with `t3_thread_send` then.
A note is at most 8000 characters and must fit the relay's 24,000-byte bound once UTF-8 encoded, with room for a Steward switch's transfer
header; put longer detail in a file and send its path. `--from` is one line of at most 120 characters, and `--thread` and `--server` are
single tokens: they sit outside the report's fence, so anything else is refused.

## Fresh-context wakes

Per the `freshContext` setting ([CONFIGURATION.md](CONFIGURATION.md)), a Steward wake can start a new provider session on the Steward's thread. T3's scheduled-task webhook cannot take `freshContext` per POST (only the task's own fixed `freshSession` mode), so a fresh wake is one `message.dispatch` over RPC with `freshContext: true`, queued after any running turn. The relay drops the rights record first (as a compaction does), so the full rights ride inside the wake, and appends the pointer to the open-loops and recent-conversation files (or, while those files are not ready, a note and no fresh start).

**One wake, one immutable command.** T3 de-duplicates by command id: it looks the id up in its receipts before it does anything else. An accepted command sent again answers success and creates no second message; a rejected one answers "previously rejected"; one it never saw is delivered now. So when a reply is lost the answer is to send the **identical command again**, which IS the receipt lookup, and nothing is polled. What makes that safe is that nothing a command is made of ever changes: its thread (T3 refuses one id for another thread), its whole text (T3 ignores the text of a replay), the held news it carries, the Steward generation and the full-rights stamp it was composed for. They are frozen in one insert-only table when the command is minted (`wake_command`, migration 22) and the answer is one more insert-only row (`wake_command_result`: `landed` or `rejected`). No row is ever updated. The first command of a wake uses the delivery id itself as its seed, a later one `<id>\0<seq>`; T3's command and message ids are derived from it in `ping.ts`, and the receipts and the turn meter recognise the message ids of every command of a wake.

**The state machine.** For a fresh wake with commands C1..Ck, `attempts` counts the tries that ended without an answer (the daemon died) or in a proven rejection, since the operator's last retry.

| State | Exactly when | The news Ck carries |
| --- | --- | --- |
| mint | no command, or Ck is rejected, and attempts < max | none claimed |
| resend | Ck has no result | stays claimed by Ck |
| delivered | Ck answered success (new or replayed) | bound delivered, exactly Ck's, in that commit |
| dead letter, rejected | Ck was proven rejected and attempts reached max | released, in the commit that records the rejection |
| dead letter, poison | attempts >= max when a try begins, Ck has no result | stays claimed; a retry resends Ck unchanged |
| cancelled (operator) | the operator cancels | Ck unresolved: stays claimed (at most once), one alarm names it |

**One try** is one transaction that checks the budget, counts the attempt and, when it mints, inserts the command (so a crash at any step loses neither the wake's fresh start nor its budget; a wake at its budget is dead-lettered in that same transaction), then the send, then one transaction for the answer. Success records `landed`, delivers the wake with the generation and rights stamp frozen in the command, and binds exactly the command's news. A **proven** rejection is T3's receipt: the adapter decodes the failure structurally (a dispatch error for this command id and type whose cause is `OrchestratorCommandPreviouslyRejectedError`; the words in a message are no proof) and the wake gets `rejected`, which releases its news. Anything else (a timeout, a lost reply, a refusal without a receipt, a conflict, a connection failure) proves nothing: the attempt is given back and the wake backs off 30 s, 1 m, 2 m, 5 m, then every 15 m, never counting toward the webhook's failure alarm and never blocking the wakes behind it. A first rejection therefore costs one confirming resend. The operator's retry gives a new budget and, for a rejected wake, a NEW command id; for a wake whose command has no result it resends the same one. Never the webhook.

**Which wakes the lane owns.** A wake with a command that has not left the lane, or one never tried at all that the policy sends fresh. A wake whose last command was proven rejected keeps its place only while nothing else has tried it: the rejection records the wake's `lastAttemptAt`, and any later attempt by another path (the webhook, while `freshContext` was off and the lane could write nothing) shows as a different time, so the wake is never given another command. When the lane itself lets a wake go by the webhook it writes `wake_command_left` BEFORE that attempt is counted, with the same effect. Any other wake has a webhook history and keeps it. An unresolved command is finished by sending that same command whatever else changed, also after a Steward switch (to the thread it was minted for) and also after `freshContext` was turned off (the lane then only finishes commands, `fresh-draining`, and mints nothing).

**Off is main's own path, chosen once.** `freshContext` is read once, when the daemon starts, and the answer (`freshLaneMode`: `mint`, `drain`, or none) builds both the relay and the Steward's wake. With the policy off and nothing unanswered there is none: the wake is the webhook inside main's own transport-record decorator (`fresh-wake.ts`, held to a constant "off"), which reads and settles any record an earlier build saved exactly as it did; the relay is main's own, with no lane, no fence, no read of a fresh table, and held-news queries that are the ones they always were. This is pinned by golden request streams captured on main@816c71f (`relay.off-parity.test.ts`, and `relay-off-parity.test.ts` for the three legacy cases: a capped webhook wake with no `attemptedAt`, a capped RPC wake awaiting its receipt, a below-cap RPC wake with its receipt). Only a lane (`mint` or `drain`) fences the legacy records: the transport records of #152 and #154 (`t3:wake-transport`, no trailing colon, and `t3:wake-transport:<delivery id>`) are found exactly when the relay starts. A pending wake whose record says an RPC dispatch had begun may already have landed, so it is dead-lettered with one alarm (`wake-legacy-fenced`) instead of being sent by the webhook, and the records are deleted, in one transaction. The claim on the news (`store.fresh.claimNews`) is switched on per connection by the relay that runs the lane; it is the only connection that composes, carries or hands over news, so the page and the command line, which only display it, keep reading main's query.

**Alarms.** One per stuck episode, raised in the transaction of the change that caused it, so the alarm row is durable with it; the operator's alert command runs after that commit and never in a rolled-back transaction. It is best effort: a kill between the commit and the callback loses that one alert, the alarm row stays. `wake-crashing:<id>` (poison), `wake-rejected:<id>`, `wake-unresolved:<id>:<seq>` (a command unresolved 15 minutes past its immutable creation time, checked every pass whatever the transport's readiness or any backoff) and `wake-news-cancelled:<id>:<seq>`. A poison wake raises no generic delivery alarm.

**The text** is the wake task's prompt (`docs/steward-wake-prompt.md`) rendered the way T3 renders a webhook prompt (`src/adapters/t3/wake-render.ts`): one pass over the placeholders, every value framed in a `<webhook-data-T>` fence with T3's word joiners, T3's trailer last. `T` is fixed by the delivery id and the render happens once, when the command is minted. That is what lets the receipt scanner and the turn meter read an RPC wake like a webhook one.

**Evidence.** A completed RPC wake is found by its message id, a function of its seed, with the fenced delivery-id line in its text (`receipts.ts`), so a finished wake is discharged and a Steward switch does not replay it. The turn meter trusts the delivery id in such a message only when it reproduces that message's own id.

**Residuals.** A wake can land on a Steward thread that was retired meanwhile, if its command was unresolved at the switch: it counts as delivered, as a webhook wake does, and the transfer machinery replays what the retired Steward never handled. A cancel of an unresolved command is at most once for its news. T3 must keep its receipts at least as long as a wake can stay unresolved (it prunes receipts only for legacy-imported threads in the build this was read from). Compaction, the Alert Desk and every non-Steward wake are unchanged.

## Dead letters

Only the daemon sends wakes (no other process calls a wake transport or opens a connection to the webhook, and a test fails if one does): the page, the sweep and `chamberlain debug synthetic-wake` write rows, and the daemon's relay POSTs them on its next poll (one second by default) when it is not busy sending an earlier row (sends are one at a time, so a stuck send, up to the 15 second deadline, delays the rows behind it). If
the daemon is not running, rows wait (the page still says "recorded, wake queued") and go when it starts. Each row gets 3 attempts
(`CHAMBERLAIN_MAX_ATTEMPTS`), a minute and then four minutes apart, and **every outcome counts**: an HTTP error, a refused connection
and a timeout each use one. A row that is not delivered after its attempts is a **dead letter**: kept (nothing is dropped), not sent
again, and the `wake-dead-letter` alarm repeats. The Steward may or may not have received it. A webhook that is down for more than about
five minutes therefore dead-letters the wakes written meanwhile; with no wake URL at all, nothing is attempted and nothing is used up.

1. See what is waiting: `chamberlain wakes list`. It names each dead letter and pending row, its attempts, when it was made and last
   tried, and a digest's members.
2. Find out why it was not delivered (the webhook revoked, the T3 server down, a full disk) and fix that first. The daemon's log shows
   `deliver-error` and `deliver-dead-letter` events.
3. Look in the Steward's thread for the delivery id. If it never arrived, `chamberlain wakes retry <id>` puts the row back to pending with
   its attempts at zero; the relay sends it, the same id, text and members, on its next poll (see above for when that can be later). If the Steward already handled it,
   `chamberlain wakes cancel <id>` gives it up.

`retry` works only on a dead letter, so it can never add a send beside one in progress. `cancel` works on a pending row or a dead letter
and keeps it as a **tombstone**: the row and the ids it carries stay, so nothing queues them again, and it is not recorded as delivered. A
decision-queue answer whose wake you cancel stays recorded as answered; tell the Steward in chat. `retry` takes any id a row carries, a
digest member's included. `cancel` takes a digest only by its own id: a digest is one row, so cancelling it gives up every answer, note and
turn end in it, and a member's id alone is refused with the digest's id and members named. A held wake (`list` names each one) has no row
yet, so there is nothing to cancel until it is composed.
