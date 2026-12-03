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

Per the `freshContext` setting ([CONFIGURATION.md](CONFIGURATION.md)), a Steward wake can start a new provider session on the Steward's thread. T3's scheduled-task webhook cannot take `freshContext` per POST (only the task's own fixed `freshSession` mode), so a fresh wake is one `message.dispatch` over RPC with `freshContext: true`, queued after any running turn, its command and message ids fixed by the delivery id (T3 drops a repeat). The relay drops the rights record first (as a compaction does), so the full rights ride inside the wake, and appends the pointer to the open-loops and recent-conversation files (or, while those files are not ready, a note and no fresh start).

**The text** is the wake task's prompt (`docs/steward-wake-prompt.md`) rendered the way T3 renders a webhook prompt (`src/adapters/t3/wake-render.ts`): one pass over the placeholders, every value framed in a `<webhook-data-T>` fence with T3's word joiners, T3's trailer last. `T` is fixed by the delivery id, so every attempt is the same text. That is what lets the receipt scanner and the turn meter read an RPC wake like a webhook one.

**One delivery id, one transport, for its whole life.** While `freshContext` is `off` the decorator is inert: a wake with no record goes by the webhook exactly as before and nothing is written. Once on, before the first attempt of a wake the transport it will use (RPC when it asks to start fresh and can, else the webhook) is written to the database, ONE small record per wake (`t3:wake-transport:<delivery id>`; a database from before #154 keeps all of them in one entry, `t3:wake-transport`, which is read too and emptied as its records move or go; a write touches only its own wake's record, however many dead letters wait), and every later attempt, in this process, after a restart or after an operator's retry, uses that transport and no other. A wake that has attempts behind it and no record went by the webhook (the feature was off): the relay's preparation gate puts it on the webhook before the attempt is counted. The row keeps the time of its last attempt through an operator's retry (`wakes retry` gives it a fresh budget, not a clean history), which is how that is known. A fresh send is `sent`, `refused` (T3 answered the dispatch with its own failure), `unsent` (no dispatch was begun: no token, no connection) or `unknown` (dispatched, no answer); the moment a dispatch begins it is recorded too, with the thread it goes to, before the request is made; a webhook send is marked just before its request. The record changes once and only on proof that nothing landed: from RPC to the webhook after a `refused`, or when no dispatch of that wake ever began (`wake-fresh-fallback`). A connection that fails on a retry proves nothing about an earlier attempt, a lost reply proves nothing, and a wake on the webhook stays there. Records of settled wakes are swept after three days, at most once an hour; a live wake's (pending or dead-lettered) is never swept.

**The delivery ledger.** What the relay must remember about a wake between its attempts is ONE row in SQLite (`wake-ledger:<delivery id>`, written in the same transaction as the outbox change it pairs with; `src/core/delivery/relay-ledger.ts` has the whole state machine and an invariant per transition). Nothing is held in memory and no clock decides who pays: an attempt carries an id (`seq`), a flag for whether a send really STARTED in it (the transport reports the start just before its request, or the relay records it before calling a transport that does not report), whether that send ended without an answer (`unknown`), the held news riding in it (`carried`), and when the wake first waited and whether it raised its alarm. The row exists only while something is unsettled and is deleted when the wake is delivered, dead-lettered or failed for good.

**Only while `freshContext` is on.** A wake goes through the ledger only when its transport reports its starts (the decorator does, while the policy is not `off`) or it already has a row. With the policy `off` the relay is main's, byte for byte: the attempt is counted and committed before the POST, a wake whose attempts are spent is dead-lettered with the usual `wake-dead-letter` alarm, and a daemon that dies after the count spends the attempt, three kills in a row ending in a dead letter. Nothing below applies to it.

- A counted attempt whose send never started (a crash between its count and its send) is given back as soon as the relay next sees the wake, whatever the count, so a wake is dead-lettered only after a send started in EACH counted attempt. A crash loop that never reaches the send therefore never spends the budget, so the wake has its own bound: after three such refunds in a row (a daemon that died, or a transport that threw before its request began; a send that starts ends the streak) it is a **poison wake**, dead-lettered with `deliver-poison` and one `wake-crashing:<delivery id>` alarm (not the general dead-letter alarm). It is the only dead letter with no send behind it, and the wakes behind it keep flowing. A transport that throws before its request is refunded like a crash and counts toward it. `chamberlain wakes retry <id>` sends a poison wake again like any dead letter. One exception: a wake with an earlier send that may have landed (see below) is never dead-lettered, it waits under the wait alarm.
- A send that started and has no answer (a timeout, a lost reply, or a crash in the middle of it) is SETTLED before anything else: the transport asks T3's own record (`settle`). Landed: the wake is delivered, with exactly the news in its `carried` list. Gone (T3's record does not show it after a two-minute grace): that attempt is not a failure, it is given back and the wake sends again under the same ids, which T3 drops if the first one lands late; that repeat carries exactly the news the first carried (T3 drops a repeat, so any other news riding in it would be lost), and a refusal of the repeat settles nothing. Not yet, or unreadable: the wake waits, nothing is counted, and it is never dead-lettered while the answer is unknown, so a final-attempt timeout cannot dead-letter an RPC that landed, however late its receipt shows. A transport that cannot settle (the webhook) counts the attempt as failed, as before.
- News riding in a started send with no answer yet is CLAIMED: composition and other wakes' carry skip it, so the same news is never in two wakes. It stays claimed for as long as the wake has a ledger row, including a send that was given back as absent (the record may only be late). A wake the operator cancels with a send unsettled keeps its news claimed until T3 can say: landed, the news is bound delivered with it; not landed, it is released and goes in the next wake; unreadable, it stays claimed and the wake's own wait alarm covers it. Residual: a cancel while T3's record is behind by more than the grace can send news twice.
- A wake that waits raises ONE alarm (`wake-held:<delivery id>`), on its own persisted clock, past the preflight setting (15 minutes by default); other wakes delivering do not reset it and a restart neither hides nor repeats it. The alarm and the flag that says it was raised are recorded in ONE transaction, so a failure between the two can neither hide the alarm nor repeat it. A wake's preflight (the destination not ready for it) is its own episode with its own alarm, `wake-preflight:<delivery id>`: one per wake per stuck episode, however often it is tried and whatever the other wakes meet; the episode ends, and its alarm resolves, when the destination takes that wake.

The webhook has no receipt, so a crash after it accepted a post and before the commit stays the documented at-least-once window: the post is sent again under the same delivery id.

**A wake with an RPC dispatch already begun** is settled against T3's own message record, in the thread that dispatch went to (a Steward switch moves the thread, so the new one is not asked; a record that names no thread is taken as unknown, never as absent, though the current thread showing the message is proof it landed). A wake from a build before the ledger, with attempts behind it and no row, is asked the same way. Compaction, the Alert Desk and every non-Steward wake are unchanged.

**Evidence.** A completed RPC wake is found by its message id, which is a function of its delivery id, with the fenced delivery-id line in its text (`receipts.ts`), so a finished wake is discharged and a Steward switch does not replay it. The turn meter trusts the delivery id in such a message only when it reproduces that message's own id.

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
