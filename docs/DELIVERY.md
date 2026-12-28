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
folded into another. Its delivery id is made from the sender and the text, so the same note sent twice is one wake. A repeat is never sent
again under that id, and its receipt says how far the first copy got: held, pending or delivered exits 0; cancelled or dead-lettered exits
5, because that report was not confirmed delivered. Neither proves it never arrived, so check the Steward's thread first; if it did not,
retry a dead letter with `chamberlain wakes retry <id>` (the receipt names the wake that carries it), or send the report with `t3_thread_send`. A note that rode in a webhook attempt nobody confirmed also exits 5 once
that wake has ended, whatever the wake's own outcome: a retry of the wake does not carry the note, so send the report with `t3_thread_send`. Run it on the Steward's
machine, where the daemon reads the database; from another machine, over ssh. It refuses (exit 3) when no daemon has beaten in that
state directory in the last five minutes, because a note written where no daemon reads would never go: send it with `t3_thread_send` then.
A note is at most 8000 characters and must fit the relay's 24,000-byte bound once UTF-8 encoded, with room for a Steward switch's transfer
header; put longer detail in a file and send its path. `--from` is one line of at most 120 characters, and `--thread` and `--server` are
single tokens: they sit outside the report's fence, so anything else is refused.

## Fresh-context wakes

Per the `freshContext` setting ([CONFIGURATION.md](CONFIGURATION.md)), a Steward wake can start a new provider session on the Steward's thread. T3's scheduled-task webhook cannot take `freshContext` per POST (only the task's own fixed `freshSession` mode), so a fresh wake is one `message.dispatch` over RPC with `freshContext: true`, queued after any running turn. The relay drops the rights record first (as a compaction does), so the full rights ride inside the wake, and appends the live `chamberlain loops list` pointer and the recent-conversation file pointer (or, while cutover or the recent-conversation file is not ready, a note and no fresh start).

**One wake, one immutable command.** T3 de-duplicates by command id: it looks the id up in its receipts before it does anything else. An accepted command sent again answers success and creates no second message; a rejected one answers "previously rejected"; one it never saw is delivered now. So when a reply is lost the answer is to send the **identical command again**, which IS the receipt lookup, and nothing is polled. What makes that safe is that nothing a command is made of ever changes: its thread (T3 refuses one id for another thread), its whole text (T3 ignores the text of a replay), the held news it carries, the Steward generation and the full-rights stamp it was composed for. They are frozen in one insert-only table when the command is minted (`wake_command`, migration 22) and the answer is one more insert-only row (`wake_command_result`: `landed` or `rejected`). No row is ever updated. The first command of a wake uses the delivery id itself as its seed, a later one `<id>\0<seq>`; T3's command and message ids are derived from it in `ping.ts`, and the receipts and the turn meter recognise the message ids of every command of a wake.

**The state machine.** For a fresh wake with commands C1..Ck, `attempts` counts the tries that ended without an answer (the daemon died) or in a proven rejection, since the operator's last retry.

| State | Exactly when | The news Ck carries |
| --- | --- | --- |
| mint | no command, or Ck is rejected, and attempts < max | none claimed |
| resend | Ck has no result | stays claimed by Ck |
| delivered | Ck answered success (new or replayed) | bound delivered, exactly Ck's, in that commit |
| webhook, last try | Ck was proven rejected and one attempt is left: the wake leaves the lane | released, in the commit that records the rejection |
| dead letter, rejected | Ck was proven rejected and attempts reached max (a budget of one; otherwise the webhook had the last try) | released, in the commit that records the rejection |
| dead letter, poison | attempts >= max when a try begins, Ck has no result | stays claimed; a retry resends Ck unchanged |
| cancelled (operator) | the operator cancels | Ck unresolved: stays claimed (at most once), one alarm names it |

**One try** is one transaction that checks the budget, counts the attempt and, when it mints, inserts the command (so a crash at any step loses neither the wake's fresh start nor its budget; a wake at its budget is dead-lettered in that same transaction), then the send, then one transaction for the answer. Success records `landed`, delivers the wake with the generation and rights stamp frozen in the command, and binds exactly the command's news. A **proven** rejection is T3's receipt: the adapter decodes the failure structurally (a dispatch error for this command id and type whose cause is `OrchestratorCommandPreviouslyRejectedError`; the words in a message are no proof) and the wake gets `rejected`, which releases its news. Anything else (a timeout, a lost reply, a refusal without a receipt, a conflict, a connection failure) proves nothing: the attempt is given back and the wake backs off 30 s, 1 m, 2 m, 5 m, then every 15 m, never counting toward the webhook's failure alarm and never blocking the wakes behind it. A first rejection therefore costs one confirming resend. When proven rejections have left one try, the wake leaves the lane and that try goes by the webhook into the current session: T3 refuses a fresh session while the current one is still running background agents or commands, which can outlast the whole budget, and it takes an ordinary message meanwhile. (Before this, such a wake was dead-lettered in about four minutes.) The operator's retry gives a new budget and, for a rejected wake still in the lane, a NEW command id; for a wake whose command has no result it resends the same one, never the webhook.

**Which wakes the lane owns.** A wake with a command that has not left the lane, or one never tried at all that the policy sends fresh. A wake whose last command was proven rejected keeps its place only while nothing else has tried it: the rejection records the wake's `lastAttemptAt`, and any later attempt by another path shows as a different time, so the wake is never given another command. When the lane itself lets a wake go by the webhook it writes `wake_command_left` BEFORE that attempt is counted, with the same effect. Any other wake has a webhook history and keeps it. An unresolved command is resent exactly as stored whatever else changed: after a Steward switch (to the thread it was minted for), and whatever the webhook's readiness (the lane's transport is RPC, so a missing webhook URL does not stop it).

**One mode, read once, no flip.** `freshContext` is read once at daemon startup. The adapter, relay and wake share that value. With it off, the Steward's wake uses the transport-record decorator (`fresh-wake.ts`). Golden tests pin the ordinary request streams and saved-record cases. With it on, the wake uses the webhook and the relay can send fresh commands over RPC.

**The startup guard.** When a wake is still in flight under the previous mode, the guard can refuse the start with exit 6. It reports the reason on stderr and to the operator's alert command before opening the telemetry database.
- **Turning on** (the last start that passed was off: the state key `fresh-mode`) is refused while a Steward wake is pending or dead-lettered, has an attempt behind it, and is not the lane's own (`mayMint`). That covers a wake the webhook was tried on and a wake an earlier build (#152, #154, `t3:wake-transport`) sent over RPC: either may have landed, and the lane would send it, or its news, a second time over RPC. Settle by hand: leave it off until `wakes list` shows no pending wake and no dead letter, `wakes cancel <id>` to give one up, `wakes retry <id>` to re-send a dead letter (by the webhook, while off).
- **Turning off** is refused while an uncancelled fresh wake has an unanswered command. Start with it on to retry the same command until T3 answers, or give up the wake with `wakes cancel <id>`. Cancellation allows the mode switch and preserves claims on the items that may have reached T3.
- `wakes fresh-check [on|off]` runs the very same check against the database and prints the reason (exit 1) or `ok` (exit 0). A restart in the SAME mode is never refused: whatever is in flight then belongs to that mode's own path, and a crash must never leave the daemon unable to start. (The example unit, `deploy/systemd/chamberlain.service`, does not restart a start refused with exit 6 (`RestartPreventExitStatus`); a unit that does would run the alert command on each refused start.)
- Both transports reserve carried items in `wake_item_claims` in the transaction that counts the attempt. The relay skips reserved items in either mode. A confirmed send binds the items as delivered, and a confirmed no-send releases the claims. For the webhook, a refused connection, a failed name lookup, a 503 and a 4xx other than 408 or 409 prove the receiver did not take the wake: the items are held again and ride in the retry, and the attempt still counts toward the dead letter. An ambiguous outcome (a timeout, a connection lost after it was made, a 500, 502 or 504, a daemon that died in the attempt) keeps the items reserved and visible in `wakes list`, and an alarm names them once the wake has ended. The migration preserves claims from existing unanswered RPC commands. Membership of pre-upgrade webhook attempts cannot be recovered from the ledger.

**Alarms.** One per stuck episode, raised in the transaction of the change that caused it, so the alarm row is durable with it; the operator's alert command runs after that commit and never in a rolled-back transaction. It is best effort: a kill between the commit and the callback loses that one alert, the alarm row stays. `wake-crashing:<id>` (poison), `wake-rejected:<id>`, `wake-unresolved:<id>:<seq>` (a command unresolved 15 minutes past its immutable creation time, checked every pass whatever the transport's readiness or any backoff), `wake-news-cancelled:<id>:<seq>` (a cancelled wake whose unanswered command keeps its news) and `wake-news-unconfirmed:<id>:<attempt time>` (a delivered, dead-lettered or cancelled wake with news still reserved by a webhook attempt nobody confirmed). The last two are checked with `freshContext` off too, so a switch to off cannot hide them. A poison wake raises no generic delivery alarm.

**The text** is the wake task's prompt (`docs/steward-wake-prompt.md`) rendered the way T3 renders a webhook prompt (`src/adapters/t3/wake-render.ts`): one pass over the placeholders, every value framed in a `<webhook-data-T>` fence with T3's word joiners, T3's trailer last. `T` is fixed by the delivery id and the render happens once, when the command is minted. That is what lets the receipt scanner and the turn meter read an RPC wake like a webhook one.

**The wake's shape (#166).** The template is a one-line header, the message and the `Delivery id:` line, and nothing else: it is no `/steward-wake` command (Claude Code answers a slash command with the arguments message and then the command's expanded body, so every wake reached the model twice), and it no longer repeats what never changes. The standing wake rules (the dedupe rule, the untrusted-data rule, "not a PR watch", the slim `turn_ended` note: `src/core/steward/wake-rules.ts`) ride in the full decision-rights block, so the Steward reads them once per session: the block is sent again after a new session (every fresh-context wake starts one), a compaction, a context shrink, a Steward switch, or a change to the rules (they are part of its hash). The hand-off carries them too. The receipts, the turn meter and the health scan read both this shape and the legacy one (`/steward-wake`, the standing preamble, the repeat paragraph after the `Delivery id:` line), because a fresh command's text is frozen when it is minted and a webhook task keeps its stored prompt until it is re-pointed.

**Re-pointing the webhook task's stored prompt.** The fresh-context path reads the template from the build, so it needs no step. The webhook path keeps the prompt T3 stored, so after the build that carries the wake rules is running, change it in place (the URL, the thread binding and the secret stay): list the Steward's tasks (`list_scheduled_tasks`), take the id of "Chamberlain: Steward wake", and call `schedule_task` with that `scheduledTaskId` and, as `prompt`, the exact output of `chamberlain brief wake-prompt`. Order matters: until a full decision-rights block carrying the wake rules has reached the Steward (the next wake after the daemon restarts, since the rules change the block's hash), the old prompt is the only place it reads the dedupe rule. To roll back, put the previous prompt (`git show <earlier commit>:docs/steward-wake-prompt.md`) back the same way; both shapes stay readable.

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

## After a Steward switch

When a new Steward takes over, the wakes delivered to the old one with no receipt (no completed run is known to have had them as input) are
replayed to it, at most five to a digest. Only recent ones: a wake that landed more than `stewardTransferMaxAgeMs` (48 hours by default)
before the switch **expires**. It is marked on its ledger row and never replayed, the transfer closes without it, and retention prunes it
like any other finished wake. The cutoff counts from the switch, so a daemon that was down in between still replays what was recent then.

To clear what is still waiting, by hand:

1. `chamberlain steward status` shows each open transfer (`transfer g3→g4`: generation 3 is the retired one) and the wakes without a receipt.
2. `chamberlain steward expire --gen 3 --older-than 12` lists what it would give up: the wakes of generation 3 that landed more than 12
   hours ago. `--older-than 0` means all of them. Nothing expires yet. (Like every command, it upgrades an older database
   when it opens it.)
3. The same command with `--live` expires them. This cannot be undone. The daemon sends none of their replays it has not yet
   tried, and closes the transfer on its next transfer pass (every 30 seconds, and at start) once nothing newer is left. A replay
   already sent stays sent, one whose first send failed is still retried, and every digest already composed goes whole if any wake in
   it is still owed (several can be waiting after a webhook or T3 outage).

The current generation is refused: only a retired Steward's wakes can expire. `chamberlain wakes release <id>` does not do this job: it
records a receipt, and an operator's receipt counts only when it was recorded before the switch.

## Turning fresh-context wakes on, and back off

The default stays `off`; turning it on is the operator's decision. One live fresh wake went to a throwaway test thread on 2026-12-04, so the condition in [CONFIGURATION.md](CONFIGURATION.md) is met. What follows is the order that avoids a refused start and a silent no-op. Each command runs where the daemon runs, from its checkout (`bun src/wakes.ts …`; `chamberlain wakes …` for an installed binary).

**What the live test showed.** A second daemon with its own config and state directories, `freshContext: every-wake`, the Steward set to a throwaway thread, every other thread excluded from waking, and a scheduled-task webhook bound to the test thread (the relay's preflight verifies one) sent one synthetic wake. T3 answered the command (`wake-command-landed`, a `landed` row in `wake_command_result`), and the wake started a new provider session on the same thread (a second provider thread appeared for run 2). Asked for the codeword the thread was given in run 1, the new session answered `none`; it returned the markers it had read from both files and rewrote both. Two things the test needed are also what a real turn-on needs: the Steward's server entry must have an `operateTokenFile`, and the model preflight needs `web.decisionsServer` (or `web.answerTokens`) for that server and a `models.steward` selection.

1. **Give the Steward's server an operate token.** The fresh lane sends an RPC command, which needs the server entry's `operateTokenFile` (the entry's `tokenFile` is the read token). Without it no command can be rendered, and the wake goes the old way **with no log line about it**: the only sign is that `wake-fresh` never appears (step 6). Use the same file `web.decisionsServer.operateTokenFile` names for that server.
2. **`rightsInline` must not be `false`** (it is on when unset). A fresh start needs the full rights inside the wake, and with it off the policy returns before logging anything.
3. **Settle what is in flight.** `wakes fresh-check on` must print `ok`. It refuses while a Steward wake is pending or dead-lettered and has an attempt behind it. `wakes list` names each. Give up the stale ones with `wakes cancel <id>` (a digest by its own id), or re-send one you still want with `wakes retry <id>` (by the webhook, while the setting is off), until `fresh-check on` says `ok`. Run it again immediately before the restart: a wake that went out in between can make it refuse.
4. **Edit the config** (keep a copy; the file is mode 0600):

   ```
   cd ~/.config/chamberlain && cp -p config.json config.json.bak-pre-fresh
   jq '(.servers[] | select(.name == "<steward server>")) += {operateTokenFile: "<operate token file>"}
       | .freshContext = "threshold" | .freshContextTokens = 80000' config.json.bak-pre-fresh > config.json.new \
     && chmod --reference=config.json.bak-pre-fresh config.json.new && mv config.json.new config.json
   ```

5. **Restart the daemon only after `fresh-check on` is `ok`.** `systemctl --user restart chamberlain.service` (the page does not read the setting). A refused start exits 6 with the reason and changes nothing; the example unit does not retry it, so fix the cause and check before restarting again. A restart in the same mode is never refused.
6. **What the first wakes do, and how to verify.** Under `threshold` the context is read first. A wake below the threshold (or with an unreadable size) goes as before and logs `wake-fresh-skipped` with that reason: this is normal, not a fault. The first wake at or over the threshold checks that `chamberlain loops cutover` has been recorded (migrating any legacy `steward-open-loops.md` entries with `chamberlain loops set`, keeping that file intact as a rollback copy) and that `steward-recent-conversation.md` has been written (non-empty, within 4 KiB, no credential-shaped text); until both are ready that wake continues the current session and carries a note saying what to do, so nothing the Steward holds only in conversation is lost. Wakes at or over the threshold after that start fresh. Look for `wake-fresh` (policy, reason, context read, threshold) and `wake-command-landed`: `sqlite3 -readonly <state>/chamberlain.db "select t, event, data from events where event in ('wake-fresh','wake-fresh-skipped','wake-command-landed') order by id desc limit 20"`. If the Steward is over the threshold, cutover and `steward-recent-conversation.md` are ready and no `wake-fresh` follows within a few wakes, recheck steps 1 and 2. `wakes list` shows no unresolved command.
7. **Measure** with `stewardTokens` on: `steward_wake_usage` has `requests`, `context_start`, `context_end` and `context_peak` per wake. The goal of #151 is a median context per call under 90k over a day.

**Rolling back.** The lightest way needs no mode change, so the start guard cannot refuse it: set `freshContextTokens` very high (for example `10000000`) and restart. No new wake is then started fresh. A command already minted and unanswered is still resent exactly as stored until T3 answers it, because the lane resumes it before the threshold is read. To go fully off, remove `freshContext` (or set `off`), run `wakes fresh-check off`, and restart. That check refuses while an uncancelled wake has a fresh command T3 has not answered: leave the setting on until T3 answers and it passes. To go off without waiting, give the wake up with `wakes cancel <id>`: the check then passes, the wake is not sent again, and the news it carried stays reserved, because it may have landed. The `wake-news-cancelled` alarm names that news; if the Steward never saw it, send it by hand. If rolling back to an older build that still reads `steward-open-loops.md` (which cannot read `items` rows of `source = "loop"`), keep `freshContext` off (or `freshContextTokens` high) across the rollback — or export current open loops (`chamberlain loops list`) into `steward-open-loops.md` before downgrading and clear `state.key = 'steward-loops-cutover'` before re-upgrading so intervening Markdown edits are reconciled rather than skipped by an old cutover marker. The continuity files and migration 22's tables stay and are harmless; going back to a build before migration 22 is the separate procedure in [COMPATIBILITY.md](COMPATIBILITY.md).
