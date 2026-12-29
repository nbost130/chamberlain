---
phase: climbing
progress: 11/13
---

# Provider-independent model selection

## Ideal State

### L3
Operators keep Chamberlain useful when their available model provider changes, through one explicit configuration.

### L2
Every model-dependent feature uses the operator's selection and reports unsupported capabilities honestly.

- Pinned threads honor independent provider, model and effort selections.
- Direct inference uses capability-aware adapters with preserved isolation.
- Existing configuration migrates without a second runtime selection path.
- Failures preserve pending work and never silently switch providers.

### L1
The existing config document owns provider, model and supported options for every inference consumer. Pinned threads use T3's provider catalog and model-selection contract; isolated readers use explicitly selected no-tools adapters. Quota errors preserve work for an operator-selected provider switch. No provider installation, model name, billing fallback or hidden settings file is assumed.

## Vision
Changing the configured provider restores Decisions without reconfiguring unrelated features or requiring Claude.

## Criteria

- [x] ISC-27 (#131): The adapter supplies harness-specific wording for the Steward brief, hand-off, and Alert Desk. Falsifier: an adapter with no wording emits a harness name, a provider receives a command it lacks, or supported T3 prompt bytes change. Evidence: `src/adapters/t3/brief.test.ts`.

- [x] ISC-26 (#144): A dismissal without a note closes the queue item, snooze, and hold immediately. Its notice only rides an independently triggered Steward wake. It cannot force a wake, shorten the debounce, raise a stale-delivery alarm, or displace wake-triggering items under the byte cap. If recording delivery fails after a POST, the notice stays reserved for that wake until the record commits. A dismissal with a note still wakes the Steward. Evidence is in `src/web/queue-actions.passive-dismiss.test.ts`.

- [x] ISC-25 (#180): Native T3 command approvals and their held pointers show the same risk assessment in the queue. Missing evidence shows as unknown and flagged assessments carry a recommendation. The pointer carries no command text. Evidence is in `src/web/native-approval-risk.test.ts`.

- [x] ISC-24 (#171): The Steward health reading describes the Steward session now running, and its format signal counts the last 20 graded replies across the thread’s recent sessions, so a fresh short session is not read as "No reply samples". Falsifier: a session that differs from the stored reading’s waits for the hourly check; the count skips earlier sessions, reaches past a compaction, or carries their context or rereads into the measured session; measuring early starts a second hand-off for a thread told within the hour; or the panel hides which session was measured and when it began. Evidence: `steward-health.earlier-sessions.test.ts`, `steward-health.fresh-session.test.ts`, `transcript.test.ts`, the engine tick in `engine-steward-context-sample.test.ts`, and `inline-view.session.test.ts`; six isolated mutations failed their tests.
- [x] ISC-23: A Steward compaction verdict uses context measured after the reset. Falsifier: a request sampled in the compaction turn declares success or failure, or a fresh high reading fails to trigger handoff. Evidence: both incident measurements reproduced the false verdict before the fix, then cleared without a handoff after the next request reported the smaller context. A fresh above-limit reading still triggers handoff.

- [x] ISC-22 (#124 fix round): Reproduced compaction, hand-off prompts, capped items, completed-turn alarms, overlapping usage, model provenance, and historical query cases pass through their normal entry points. Falsifier: any of the seven regression probes fails, or a recent usage query scans older state rows. Evidence: eight baseline failures, 102 focused tests passing after fixes, and SQLite's production usage query plan seeks on time.

- [x] ISC-21 (#124 review): Focused tests reject each review mutation across the nine gaps and preserve a valid sample when sessions share timestamps. Falsifier: a mutated build passes its named regression or the new session loses its sample. Evidence: 30 focused tests passed and 12 isolated mutations failed their named regressions. The same-timestamp regression failed before the cache fix.

- [x] ISC-18 (#124): Equivalent T3 turns produce equivalent wake rows and reread counts across drivers, and rereads past the limit hand off only where both kinds are measured (on record, ordinary Stewards elsewhere pass it within hours, 3 to 313 per Steward). Falsifier: a driver switch aliases ordinals, a partial reading becomes zero, transcript and projection totals overlap, a reread count starts a hand-off where self-reads are not measured, a read scans the whole thread for every turn, or a schema change stops the tick. Evidence: `meter.test.ts` and the normal engine housekeeping test replay these cases through the store and health verdict.
- [x] ISC-19 (#124): Health cites the last measured context during an active turn, while the guard acts on current observations and compaction capability. Falsifier: a stale size triggers compaction, a running turn advances the unknown alarm, or a refused or lost compaction repeats. Evidence: `steward.test.ts` and `engine-context-guard.test.ts`. Decisions DOM regression passes. [DEFERRED-VERIFY] Local browser isolation preflight was blocked.
- [x] ISC-26 (#141): The Steward guard queues one compaction at the first exact, over-limit Antigravity request it reads during a running turn when the provider can compact. Health reports the sample's age and timing. Falsifier: a write before the turn supplies current context, compaction waits for idle or repeats, a provider that cannot compact receives the command, or a separately guarded thread compacts during a running turn. A completed turn with an exact running sample must break the unknown streak, and completed turns without readings must still raise an alarm and trigger a hand-off. Running samples cannot determine compaction success or failure. Evidence: `steward-native.test.ts`, `engine-steward-context-sample.test.ts`, and `engine-context-guard.pending.test.ts`.
- [x] ISC-20 (#124): Metering, health and context policy in core remain independent of drivers. Per-turn spend uses the recorded model and complete counts. Evidence: architecture scan, mixed-model pricing and `bun run checks` (4,185 passed). Six isolated mutations failed their respective tests for source deduplication, running-turn exclusion, typed compaction refusal, provider naming, schema drift and partial pricing.

- [x] ISC-12: The context guard uses the active provider thread's latest exact reading or reports why it is unknown. Falsifier: an earlier turn, a retired provider with a higher ordinal, an aggregate usage counter or an invalid native record crosses a context limit or supplies compaction evidence. Evidence: `steward.test.ts` and `steward-native.test.ts`; stale-order and aggregate-input mutations both failed.
- [x] ISC-13: The same configured limit drives Steward health and compaction. Missing readings trigger a completed-turn fallback, and explicitly configured threads compact or raise an alarm. Falsifier: an unknown reading reports OK, fallback repeats, a configured thread is ignored or legacy settings change meaning. Evidence: `engine-context-guard.test.ts` and `engine-steward.compaction-state.test.ts`.
- [x] ISC-14: Idea filing is silent, requires a recommendation plus cost and evidence, and honors all configured caps in the insert transaction. The CLI tests in `src/ask-ideas.test.ts` fail if two concurrent asks take one slot, a refusal leaves a record, or a filing produces a post or wake.
- [x] ISC-15: A new idea checks recent idea dismissals and declines, and every other kind retains the existing settled lookup. The CLI tests in `src/ask-ideas.test.ts` fail if dismissal or decline aging produces the wrong admission outcome.
- [x] ISC-16: Ideas keep a separate count and tab on both queue surfaces. The web tests fail if Waiting counts an idea, a stored idea reads as urgent, or the view key gains additional write authority.
- [x] ISC-17: Worker suggestions arrive labeled in the Steward digest, and idea approvals reach the Steward with predecessor context and instructions to file an issue. The digest and web tests fail if either message loses those details.

- [x] ISC-11: A confirmed quota limit selects the first usable operator-approved backup for the same role and environment. A busy switch or exhausted list preserves the delivery for retry. Evidence: `src/adapters/t3/quota-failover.test.ts` replays 67 queued wakes across restart, including Desk confinement, quota recovery and one outage alarm.

- [x] ISC-1: Every model-dependent surface, including shipped agent launch templates, is inventoried. Falsifier: an unlisted call site in source or hidden setup templates.
- [x] ISC-2: Central configuration owns all supported model selections; unsupported Desk combinations are refused. Falsifier: a runtime provider/model default, an unsupported Desk send, or a webhook destination not verified against the selected server and thread.
- [x] ISC-3: Configured selection and failure behavior pass regression tests. Falsifier: an integration test fails.
- [x] ISC-4: Repository checks pass. Falsifier: `bun run checks` exits nonzero.
- [x] ISC-5: Non-Claude Decisions renders and relays a test answer. Falsifier: missing render or persisted answer evidence.
- [ ] ISC-6: Independent review passes. Falsifier: unresolved reviewer finding.
- [x] ISC-7: A recovered thread does not cause stale provider-failure wake cascades. Falsifier: replaying Claude failure, Grok recovery, then delayed Claude failure produces a new failure wake or retries obsolete work.
- [x] ISC-8: The final source and setup audit contains no active hard-coded model binding. Falsifier: a supported execution or setup path bypasses the documented central selection.
- [ ] ISC-9: The reviewed change ships through the normal release path, with compatible processes installed before live model configuration. Falsifier: a live process rejects the migrated schema or the deployed revision differs from the reviewed release.
- [x] ISC-10: The overhead monitor never holds more than `investigator.maxOpen` investigations or opens more than one per cooldown, even when a launch's outcome is lost, across a restart, a stale thread or a clock jump; an unreadable, missing or non-finite input crosses no limit; and its investigator launches only on the operator's explicit `overhead.investigator.model`. Falsifier: a lost response, a TTL expiry with a live thread, retention under repeated failures, a retry whose preflight is refused while T3 already made the thread, a restart that credits time, a clock reading before the stored launch, a disabled investigator's reconciliation, a missing baseline or fleet host (a host named `constructor` included, for the share and for the managed ratio), a `constructor` model name, a managed overhead ratio over anything short of full coverage (exactly `minCoverage` included), a delayed retry of a pending reservation beside a new reservation (two launch calls in one tick, or two threads inside one cooldown), an unmapped launched butler or investigator feeding a partial numerator into the share or the ratio, an exclusion that is configured and cannot be applied (fleet off, LifeOS unreadable, an id that cannot be looked up), or Steward and classifier spend made for an experiment, yields a second launch or a crossing; or a launch uses a model the operator did not select. Evidence: tick.reservation.test.ts, tick.clock.test.ts, experiments.numerator.test.ts, tick.test.ts, trigger.test.ts, metrics.fail-closed.test.ts, prices.test.ts, collect.test.ts, investigator.test.ts; `bun run checks`.

## Anti-criteria

No silent provider fallback, duplicate execution, lost queued work, weakened isolation, second settings store, or upstream T3 changes. Publication and cutover require the complete model-binding audit, passing checks and independent review.

No new keys written into the live config before the pinned daemon supports them. Live configuration changes occur only through the normal release/cutover path. Checkout tests use isolated configuration directories.

## Test Strategy

ISC-11 includes a turn starting during catalog discovery and a Claude model with only a different model's quota exhausted. The relay must keep the running turn and the selected model, respectively.

| ISC | type | method | tool |
| --- | --- | --- | --- |
| ISC-24 | bun-test | Earlier sessions’ grades, compaction reset, session-change measurement, hand-off pacing, the T3 session list and the panel line | bun test src/core/steward src/adapters/t3/transcript.test.ts src/core/engine/engine-steward-context-sample.test.ts src/web/inline-view.session.test.ts |
| ISC-23 | bun-test | Replay premature verdicts and a genuine failure with synthetic measurements through daemon housekeeping | bun test src/core/engine/engine-steward-context-sample.test.ts |
| ISC-12, ISC-13 | bun-test | Exercise the ask CLI against SQLite, including independent concurrent writers | bun test src/ask-ideas.test.ts |
| ISC-14 | bun-test | Render both tabs, test queue counts and answer a legacy idea with the view key | bun test src/web/ideas-view.test.ts src/web/inline-view.snoozed-tab.test.ts |
| ISC-15 | bun-test | Compose a Steward digest and inspect the approval wake | bun test src/core/delivery/note.test.ts src/web/ideas-view.test.ts |
| ISC-1 | manual | Compare source call sites with inventory | Source audit |
| ISC-2 | bun-test | Configuration and migration integration tests | bun test src/core/llm |
| ISC-3 | bun-test | Regression suite | bun test |
| ISC-4 | manual | All checks | bun run checks |
| ISC-5 | manual | Real T3 render and persisted test answer | bun src/decisions.ts repost |
| ISC-6 | manual | Independent Sol review | Goal and final diff |
| ISC-7 | bun-test | Reordered failure/recovery event and queued delivery regressions | bun test src/adapters/t3 src/core/delivery |
| ISC-8 | manual | Source and setup audit with independent review | rg source audit and Sol review |
| ISC-9 | manual | Release revision and service/config compatibility read-back | Normal release/cutover probes |
| ISC-10 | bun-test | Lost-outcome, restart, stale-thread, clock-jump, retention and fail-closed scenarios, plus launch idempotence against the fake T3 | bun test src/core/overhead src/adapters/t3/investigator.test.ts |
| ISC-11 | bun-test | Role-specific quota pools, approved backup order, project restrictions, two outages and webhook deliveries on the active generation across restart | bun test src/adapters/t3/model-quota.test.ts src/adapters/t3/quota-failover.test.ts |
| ISC-12 | bun-test | Exact measurements and stale or invalid provider records | bun test src/adapters/t3 |
| ISC-13 | bun-test | Shared limits, completed-turn fallback and guarded thread actions | bun test src/core/engine src/core/steward src/core/config |
| ISC-18 | bun-test | Compare each driver shape, missing fields, switched ordinals, coverage gaps and the two source views | bun test src/adapters/t3/meter.test.ts src/core/steward |
| ISC-19 | bun-test | Check that stale context remains display-only and unsupported compaction produces one hand-off | bun test src/adapters/t3/steward.test.ts src/core/engine/engine-context-guard.test.ts src/web/inline-view.test.ts |
| ISC-26 | bun-test | Check running native requests, compaction capability and policy, and completed-turn accounting | bun test src/adapters/t3/steward-native.test.ts src/core/engine/engine-steward-context-sample.test.ts src/core/engine/engine-context-guard.pending.test.ts |
| ISC-20 | bun-test | Provider name scan, mixed-model prices and full tests | bun run checks |
| ISC-21 | bun-test | Review regressions for bounds, trust, timing, session identity and retries | bun test src/adapters/t3/meter.test.ts src/core/engine/engine-context-guard.test.ts src/core/engine/engine-steward-context-sample.test.ts src/core/steward/steward-tokens.review-round-1.test.ts |
| ISC-22 | bun-test | Red-to-green compaction and metering regressions, labeled partial spend and an indexed time seek | bun test src/adapters/t3/meter.test.ts src/core/engine/engine-steward-context-sample.test.ts src/core/store/sqlite-usage.test.ts src/core/overhead |

## Weekly decision distillation (#121)

| Criterion | Falsifier and probe |
| --- | --- |
| DISTILL-1 | A question's ask, answer, dismissal or snooze is counted outside its window or in the wrong bucket, or a secret's text reaches either output format. `bun test src/core/distill` |
| DISTILL-2 | A card outside the PR scope enters a ratio, a ratio that leaves out unplaced cards is given as exact or as zero, a PR outside the scope, an incomplete GitHub read or zero shipped PRs yields a ratio, or a rollup enters the denominator. `bun test src/core/distill src/core/overhead/merged-prs.test.ts` |
| DISTILL-3 | A correction is attributed to a ruling without a decision on the same thread in the window, or is counted twice for that ruling. `bun test src/core/distill` |
| DISTILL-4 | Chat is read without opt-in, a machine message counts, or any chat text enters the report, history or logs. `bun test src/core/distill src/adapters/t3/principal.test.ts` |
| DISTILL-5 | A report changes the ledger, a local week is wrong across a clock change, or a rerun creates a duplicate or overwrites an older definition. The existing ledger and telemetry databases remain readable by older builds. `bun test src/distill.test.ts src/core/distill` |

## Readable decision cards (#125)

| Criterion | Falsifier and probe |
| --- | --- |
| CARD-1 | Either view interprets card text beyond bold and code, changes accessible labels into markup, or changes filed answer text. Run the queue and inline rendering and answer regressions. |
| CARD-2 | Either view omits supplied Details, opens it by default, interprets its contents, or shows a toggle for older cards. Run ask and both rendering suites. |
| CARD-3 | Moving a PR, run or commit reference between context and Details bypasses a prior answer. Run the settled lookup suite with both directions. |
| CARD-4 | A secret's Details is accepted or leaves storage through a redacted view, or the view key gains authority. Run ask, secret redaction and view-key suites. |
| CARD-5 | Readability warnings echo an identifier, change a filed question, miss dense input, or flag everyday references. Run the ask CLI suite. |
| CARD-6 | The ask and Steward instructions omit the field or the short-bullet guidance, or the configuration and glossary disagree. Inspect the documented input contract and run repository checks. |

### Test strategy

| ISC | Type | Probe |
| --- | --- | --- |
| CARD-1 | bun-test | `bun test src/web/readable-cards.test.ts src/web/inline-parity.test.ts` |
| CARD-2 | bun-test | `bun test src/ask.readability.test.ts src/web/readable-cards.test.ts` |
| CARD-3 | bun-test | `bun test src/core/items/settled.test.ts` |
| CARD-4 | bun-test | `bun test src/ask.readability.test.ts src/web/secret-view-redact.test.ts src/web/view-key.test.ts` |
| CARD-5 | bun-test | `bun test src/ask.readability.test.ts` |
| CARD-6 | repository check | `bun run checks` and source review of the ask and Steward instructions |

## Decision quality (#177)

| Criterion | Falsifier and probe |
| --- | --- |
| RISK-1 | `riskFlag` flags anything but undo high, sensitivity high, evidence high or two or more highs, misses one of those, or changes its input. `bun test src/risk/risk.test.ts` |
| RISK-2 | ask files an approval (tag Approval, Release, Deploy or Review, a pointer at a PR, or an outright ask to merge, approve, release or deploy) with no, a partial, an off-scale or a scored declaration, files one on an idea or a secret, or a refusal does not name the fix. `bun test src/ask.decision-quality.test.ts src/core/items/risk.test.ts src/risk/risk.test.ts` |
| RISK-6 | A flagged ask is filed without a recommendation, a `modify` recommendation without what to change, a malformed or secret one is filed, an unflagged ask is refused for lacking one, or either view leaves it out. `bun test src/ask.decision-quality.test.ts src/web/risk-view.test.ts src/web/inline-parity.test.ts` |
| RISK-3 | A flagged item is not urgent, not chipped or not first in its kind; or any declaration makes an item less urgent, later in the ranking, routed elsewhere, off the Waiting list, or read by any module beyond ask, urgency, ranking, the page's view and the brief. `bun test src/core/items/risk-escalation.test.ts` |
| RISK-4 | An overall risk score exists in code, the stored row or the view. `bun test src/core/items/risk-escalation.test.ts src/web/risk-view.test.ts` |
| RISK-5 | Either view leaves out the radar, a dot, a dimension's line, the chip or the tradeoff table, a dot's tap or focus does not read it, or a secret's declaration leaves storage. `bun test src/web/risk-view.test.ts src/web/inline-parity.test.ts` |
| RISK-7 | A file under `src/risk/` (the risk model: dimensions, level words, `riskFlag`, the recommendation, validation, the radar's geometry, the markdown rendering) imports anything outside that folder, or its renderings drop a dimension, the flag or the recommendation, or let a why break the markdown table. `bun test src/risk/` |
| RISK-8 | Asking an open question again by its id keeps any of the old declaration or recommendation, rewrites anything else, drops a declaration, lowers urgency, or a view still shows the old one. `bun test src/ask.risk-closure.test.ts src/web/risk-view.test.ts` |
| TRADE-1 | ask files tradeoffs missing on one option, with different or fewer than 2 or more than 5 concerns, off-scale, with identical rows, or two options with one label. `bun test src/ask.decision-quality.test.ts` |
| TRADE-2 | The Steward brief, `examples/decision-rights.md` or the ask docs omit the risk rule, the owner-only escalation or the option-quality rule. `bun test src/core/steward/brief.decision-quality.test.ts` and review of `docs/CONFIGURATION.md` |

## Wake preparation (#127)

| Criterion | Falsifier and probe |
| --- | --- |
| PREP-1 | A T3 selection or connection failure loses its reason, an unfamiliar failure looks busy, or a gatherer-run Desk requires a model. Run the T3 model and preflight tests. |
| PREP-2 | Refused preparation spends an attempt, changes relay order or generation handling, or logs the same row and reason repeatedly. Run the relay and quota failover tests. |
| PREP-3 | A receiver's ongoing outage alarms twice across restart, a transient failure alarms early, or a successful preflight fails to rearm the alarm. Run the preflight outage tests. |
| PREP-4 | The preparation event, alarm, database or CLI carries raw error text, or the CLI reports an accepted or unconfirmed dispatch as unsent. Run the preflight and Decisions posting tests. |

### Test strategy

| ISC | Type | Probe |
| --- | --- | --- |
| PREP-1 | bun-test | `bun test src/adapters/t3` |
| PREP-2 | bun-test | `bun test src/core/delivery src/adapters/t3/quota-failover.test.ts` |
| PREP-3 | bun-test | `bun test src/core/delivery/relay.preflight-logged.test.ts src/adapters/t3/model-preflight.test.ts` |
| PREP-4 | bun-test | `bun test src/adapters/t3/model-preflight.test.ts src/decisions.test.ts` |

The local relay tests exercise both sides of the alarm threshold across a database reopen, and the T3 fixture exercises all seven reasons through the legacy log, typed event, alarm and recovery. The Decisions probe captures subprocess stderr and verifies an accepted dispatch with a lost reply stays unconfirmed.

## Alert Desk command lock (#136)

| Criterion | Falsifier and probe |
| --- | --- |
| DESK-1 | A wake, a routed answer, an answer to one of its cards, a compaction or a recovery from the daemon or the page reaches the desk thread while the server's catalog does not name a driver with proven control for its next turn, while the wake's webhook is bound to another thread, or while its driver, thread, project or settings cannot be read, with or without a gatherer. `bun test src/adapters/t3/model.test.ts src/adapters/t3/index.test.ts src/adapters/t3/desk-record.test.ts src/core/ops/recover.test.ts` |
| DESK-2 | A hook that is missing, narrower, conditional, in the background, short-lived, of another build, wrapped in a shell, turned off in any settings file, or in a file that holds anything else counts as proof. `bun test src/adapters/t3/desk-hook.test.ts` |
| DESK-3 | A call that ran and the allowlist refuses raises no alarm, a refused call raises one, a refusal is taken from text the hook's driver did not write, a turn with no new records is judged twice, a late turn or record is missed inside the window, or a turn that cannot be replayed is called complete. `bun test src/core/desk/desk-audit.test.ts src/adapters/t3/desk-record.test.ts` |
| DESK-4 | Command, path or alert text reaches an alarm, a log or the database, a pass reads an unbounded record, or a failed audit stops a wake. `bun test src/core/desk/desk-audit.test.ts src/adapters/t3/desk-record.test.ts` |

Evidence: a first review on 18ad6b7 found two senders with no check, stale driver history as proof, settings Claude Code would skip, a quoted name taken as a command, refusal text taken from any tool, unknown record kinds called complete, a cursor that skipped late records, cached operator rules and unbounded reads. Each has a regression test; 53 of 54 reviewer-chosen mutations fail one, and the other is equivalent. A re-check on 1caf92d found an unguarded goal answer, a saved state of another shape that stopped the audit, a record changed in place that was missed, unreadable turns that took every place in a pass, and an unbounded settings read; each has a regression test. Three limits are accepted: a hook that cannot start is only a warning to Claude Code, the audit applies the rules in force when it runs, and a message another thread sends the desk is seen only by the audit. The full checks are pending.

## Rulings scope, until-closed and the auto-offer (#178)

| Criterion | Falsifier and probe |
| --- | --- |
| RULE-1 | After migration 23 an existing ruling has a scope other than `steward`, loses or reorders a history entry, or lacks the one migration line; a `repeat` row leaves the retired state or keeps a reason the new triggers refuse; `repeat` is accepted after it. `bun test src/core/store/sqlite-store.migration-23.test.ts src/core/store/sqlite-store.test.ts` |
| RULE-2 | A ruling in force reaches wider than `steward` without the owner's act: the Steward's CLI widens, `--stated-in-chat` with empty words widens, the view key or a frame reaches `everywhere`; or a narrowing is refused. `bun test src/core/ops/rulings-scope.test.ts src/web/inline-authority.test.ts src/web/view-key.test.ts` |
| RULE-3 | `untilClosed` retires a ruling on anything but a confirmed close or merge (an open item, a failed or missing lookup), or a failed lookup raises no alarm, or the alarm is not cleared once the reference reads again. `bun test src/core/ops/rulings-closed.test.ts` |
| RULE-4 | The save offer with its scope picker is missing from the inline Decisions view or the full page's answer box, or a click-through does not store the ruling with the scope picked, re-read from the store and `/api/rulings`; an unticked offer saves one. `bun test src/web/ruling-offer-clickthrough.test.ts` |
| RULE-5 | The auto-offer saves a ruling; files a question that is urgent, a duplicate of a live ruling or open offer, or settled; files anything in shadow; or makes a model call when off (the default, or the classifier's provider `none`). `bun test src/core/ops/ruling-offer.test.ts src/web/ruling-offer-hear.test.ts` |
| RULE-6 | `rulings --for` returns a `steward` ruling, another repository's, a proposal or an expired ruling, or misses an `everywhere` one; the Steward brief does not tell it to paste that output into builder and butler briefs. `bun test src/core/ops/rulings-scope.test.ts src/core/steward/brief.rulings-scope.test.ts` |
| RULE-7 | CONFIGURATION, README, ARCHITECTURE, SECURITY or GLOSSARY still describe `repeat`, a view key that cannot save a ruling, or omit scope, until-closed or `rulings.autoOffer`. Source review and `bun run checks`. |
| RULE-8 | A proposal at a wider scope than any live ruling with the same words reaches is dropped, retires or rewrites another ruling on filing or confirm, or turns a temporary ruling permanent; the view key's history names a person; or a persistent retirement failure clears and reopens its alarm (#183). `bun test src/core/ops/rulings-widening.test.ts src/core/ops/rulings-closed.test.ts src/web/ruling-offer-clickthrough.test.ts` |

## Decisions

- Direction authorized by the accepted goal. Execution remains inline with an independent final review.
- Changes to mail/config.test.ts and classifier/config.test.ts model-default expectations approved; safety checks preserved. Other existing tests remain read-only.
- Mail is currently a configuration/database seam; no mailbox processing is added.
- Preserve explicit per-role selections; never silently fallback to another provider. Stale failure suppression must inspect the newest run and its recovered state, including work already queued for delivery.
- Decisions fixture and classifier observability enum snapshot updates approved.
- Crash fixtures may use the configured fake T3 model server; the reader HTTP sender and fake server WebSocket sender have scoped scanner approval. Wake sends remain forbidden.
- The live import was unsafe: the pinned daemon rejected the new models key and crashed. The Steward preserved the block in models.wip.json and removed it from live config. Do not write live config before cutover. The compatibility replay is a manual real-reader probe: the installed older parser rejects a synthetic models document, the checkout parser accepts it, and neither writes configuration. The import dry-run regression separately proves byte-for-byte preservation. The WIP file is recovery evidence, never a runtime configuration source.
- Four additional existing-test updates approved: web/links.test.ts, adapters/t3/post.test.ts, classifier/classify.classifyidle.test.ts and modules/index.test.ts. Preserve their security and failure assertions.
- The remaining post.repost.test.ts fixture update is approved. All Decisions entry points now use the same central selection contract; the retired CLI transport is removed.
- Keep the scope in Chamberlain and related adapters. Unsupported Alert Desk providers and unmanaged gatherers must be refused with queued work preserved. No upstream T3 work or follow-up is authorized.
- Publication and gated cutover are conditionally authorized after every in-scope hard-coded model binding is addressed and verified with tests and Sol review. Install compatible code before adding live configuration keys. This supersedes the earlier local-only hold.
- Related code, fixture and contract fixes are authorized as a batch; preserve all safety assertions.
- Reconciliation with current main found that migration 18 now belongs to prepare-pr links. The classifier migration must be 19, preserving both classifier history and prepare-pr links when upgrading an existing version-18 database.
- The CLI-sender architecture assertion is approved to require zero CLI senders; its single RPC sender assertion is unchanged.
- The overhead monitor (`overhead` section, src/core/overhead/) adds no hard-coded model binding: the Steward's tokens are priced for the model `models.steward` names, from the operator's own `overhead.prices` (none shipped), and the investigator thread launches only on `overhead.investigator.model`, an explicit T3 selection parsed by the same `threadModel` check and preflighted by the same `launchSelectionFor` as every pinned thread, with no default and no fallback.
- Audit round 1 of the overhead monitor (PR #109): an investigation is a reservation (`pending`, `open`, `closed`) recorded with its brief before any command goes out, with every id derived from its id so a repeat is the same commands. Only a launch that sent nothing releases it; an unknown outcome counts as launched and is reconciled against T3 (`getThreadProjection`, absent only on T3's "No orchestration projection exists" reply). A stale reservation (past `ttlHours`) stays held until T3 shows the thread idle, archived or gone; no clock alone frees a slot. Closed history is capped, held reservations never are. A missing baseline, a missing fleet host or a non-finite value is unavailable and crosses nothing, price lookup is by own key, and failed reads show an error class, never tool text. This is ISC-10.
- Audit round 2 of the overhead monitor (PR #109): a reservation leaves `pending` only by reconciliation that positively shows no thread for its seed, or shows the thread with its brief; a refused preflight, an error or an unknown answer keeps it held. The cooldown is measured from the launch time stored in Chamberlain's state (round 3 removed the persisted clock and its restart credit: a restart adds nothing, a clock reading before the stored launch means the cooldown is not over, inside one process the larger of the monotonic and wall time is taken unless either is below zero; a real forward wall-clock jump is accepted as time). A disabled investigator reconciles and closes only. Experiments are out of the numerator (Steward rows by session, classifier calls by thread, one read-only lookup that fails to "unavailable"). The managed ratio triggers only at full coverage and with every fleet host reporting, and host lookups use Maps. This is ISC-10.
- Audit round 3 of the overhead monitor (PR #109): the cooldown has no restart credit (above). An exclusion that is configured (`excludeProjects`/`excludeLabels`) and cannot be applied, because `fleet.source` is "off", LifeOS cannot be read or an id cannot be looked up, makes every affected figure unavailable (Steward and classifier spend, the no-op rate) and nothing triggers. Launched butlers and investigators count in the managed coverage: any one with no LifeOS session leaves the caused spend short and blocks a trigger, the ratio still shown as partial. This is ISC-10.
- Audit round 4 of the overhead monitor (PR #109): the launch rule is one rule in one place. `reconcile.ts` `send` is the only door to a launch call and spends the tick's single launch budget; a retry reuses its reservation's key; `decide` (trigger.ts) lets a pending reservation block any new one whatever `maxOpen` is and counts the cooldown from the later of creation and the last launch call (written before the call). `maxOpen` stays the cap on held reservations. When an exclusion cannot be applied the classifier figure is unavailable with every other money figure. An unmapped launched thread makes the caused spend, the share and the managed ratio unavailable. Tests: tick.launch-rule.test.ts (with a seeded property test), trigger.test.ts, experiments.numerator.test.ts, managed.launched.test.ts. This is ISC-10.
- Overhead monitor, experiments excluded (PR #109): `overhead.excludeProjects` and `excludeLabels` (empty by default, no operator name in source) keep experiments such as eval runs out of the fleet total and out of every Chamberlain-caused figure; the headline overhead share is Chamberlain-caused spend over fleet spend with experiments out of both, with the Steward-only share beside it. Tests: experiments.test.ts.
- Overhead monitor, managed overhead ratio (PR #109): Chamberlain-caused spend over the spend of the T3 threads it supervised in the window. A thread is managed when Chamberlain's own database records an action on it (a `fire` event, which carries the server, or a wake or report queued for the Steward naming it), minus the threads it runs itself; their spend is read from LifeOS by `sessions.metadata->>'t3_thread_id'`. A managed thread with no session is unmapped, its spend unknown and never $0; coverage is mapped over managed, below 100% the ratio is partial and only reports (`triggers.managedRatio.minCoverage`, 0.9, is the reporting bar; a trigger needs full coverage and every fleet host reporting). Tests: managed.test.ts, managed-spend.test.ts, managed.collect.test.ts. This is ISC-10.
- Overhead monitor, launched threads by record (PR #109): the butlers and investigators Chamberlain launched are identified by its own launch records (the butler ledger, the investigations in its state) and their spend is read by thread id, never by a project or a title; `fleet.spawnedProjects` and the title-matched investigator slice are gone. A launched thread with no session adds nothing and is said so; a failed read makes the caused spend unavailable.
- Landing #110 after #108 and #109 (2026-11-19, Steward under R110): origin/main was merged in, not rebased. `layout-schema.ts` SECTIONS keeps both `overhead` and `activeHold`, and `daemon.ts` keeps both sides' imports. The two features together took `engine-core-work.ts` past biome's 300-line cap, so `housekeepingChecks` now uses one local `failed` handler for its identical clip-and-log catches. The events, fields and order are unchanged. #109's launch-time fix (44c5db0, `send` reads both clocks at the call) is ISC-10, with its test in tick.clock.test.ts. This merge serves ISC-4. Evidence: `biome check src scripts` and `tsc --noEmit` are clean, and the pre-push suite and CI run on the merge head.

## Status

The expanded setup audit also found initial Steward, Decisions and Desk instructions, plus sweep worker launches, bypassing central selection. All now use the same role-aware launch preflight; workers require explicit models.worker, Desk enforces the same unsupported-driver/gatherer refusals before launch, and its setup installs the hook before the first model turn. Decisions no longer requires Claude's ToolSearch. Steward handoff uses the expanded brief-start output. Final checks and fresh source review are being repeated for this complete setup coverage.

Review of the expanded handoff found that omitting the startup mode promoted a TEST predecessor to live. The template now carries the predecessor's explicit mode into brief start and stops TEST handoffs before live switch checks or trigger retirement. Regression probes verify both rendered modes and retained test isolation.

The committed-head Review.ts gate has a separate false positive: its redactor replaces a valid SECRET_SHAPES.find expression with a placeholder, which the reviewer treats as source syntax. The real D12 test passes (12 tests, 148 assertions) and full type checking passes. Publication remains blocked by that gate; no self-waiver or weakening of redaction is authorized.

Fresh review of f9a8f99 found two missed shipped launch paths: Steward handoff inherited the project's default, and Butler chose a model and machine ad hoc. Both are in scope. The launch templates must consume validated central selections before their first turn, and Butler must require its own explicit models.butler selection. The audit includes hidden command templates; no upstream T3 changes are authorized. Publication remains held for these fixes and a fresh review.

The shipped templates now consume the read-only `models selection` preflight, which returns the authenticated server identity and centrally configured model/options. The existing T3 launch tool retains its permission contract. Handoff retains its current tasks on preflight failure; Butler requires an explicit selection and no longer escalates models/effort or changes machines automatically. Integration tests exercise both roles, switching providers, missing credentials, invalid options, quota, unavailable server identity, and the real CLI output. Copied templates must be updated during release/cutover.

Frozen HEAD 03eb805 passed all 3486 tests, all repository checks, binary smoke, real Grok render/answer relay, and fresh Sol source review (62 independent safety tests). Publication then stopped at the public-content gate because pre-existing hostile-test fixtures contained credential-shaped synthetic strings. Those fixtures must generate obvious dummy credentials at runtime while preserving every redaction assertion; the scanner remains unchanged. Final checks and Sol review also cover that fixture-only release repair.

Release review found that model preparation and webhook delivery could address different servers or threads. Publication is held until Chamberlain verifies the actual pinned URL against the selected server's existing scheduled-task contract, refuses mismatches without spending attempts, and passes fresh checks and review. No upstream change is needed.

Live acceptance also reproduced two catalog timeouts: T3's full configuration request waits for unrelated network discovery. Its existing configuration stream returned the same provider catalog in 954 ms. Model preparation and migration must use that stream, with regression coverage proving an unavailable full-config request cannot block a configured provider. Unknown catalog data still fails closed.

Both adapter fixes are implemented. The mismatched-server control failed before the fix and passes now; destination, redirect, queued-work and compaction regressions pass. The full suite passed 3484 tests after updating only the two switched-thread crash fixtures' fake webhook bindings. The final catalog-stream change then passed 18 focused integration tests and a real configured Grok repost without changing live configuration. Final frozen-tree full checks and independent review remain release gates; their output belongs to the release evidence, not a predicted pass here.

Source scope verified; publication/cutover is separate. `docs/MODELS.md` inventories configuration owners, adapters and capability boundaries. Both `bun test` and `bun run checks` passed 3426 tests with zero failures and 20666 assertions. Final source review by a fresh Sol agent reported `VERDICT: PASS` within the accepted scope. Its nonzero-exit billing and concurrent-import reporting findings were fixed and independently retested.

Real acceptance used the checkout's `bun src/decisions.ts repost` with an isolated central configuration importing the existing explicit Grok selection. The live pinned page remained in service: a Grok run completed `html_render`; the synthetic question was present in its queue API; choosing its test option persisted exactly one view-key answer claim and one delivered relay; the receiving Grok run completed with the requested acceptance acknowledgement. This verifies the checkout's configured repost interoperating with the pinned page, not a deployment of the new page. The live configuration hash stayed unchanged throughout. The older-reader compatibility probe confirms why deployment must precede schema migration.

Safety regressions cover stale recovered-source failures, unreadable source holds, generation switches during preparation, failed-provider work retention, no-tools isolation, missing credentials, quota refusal, encoded capability redaction before truncation, migration preservation and honest null/import reporting. No unsupported Desk operation is silently redirected to Claude. Final command outputs and private live-run evidence are retained outside the public source tree.

## Parked runs already asked about (#172)

| Criterion | Falsifier and probe |
| --- | --- |
| PARK-1 | A one-way-door park that no open question or hold names is not told on the first tick past its age, or stops repeating. `bun test src/core/engine/engine-prepare-pr.quiet.test.ts` |
| PARK-2 | A run that an open question or hold covers (it names the run, or names no run and waits on a linked thread) is told again while its step, status and head are unchanged, its thread settling included. Same test. |
| PARK-3 | A covered run that changes step, status or head is not told, or one whose question and hold have closed while it stays parked is not told again; an idea, an answered or dismissed question, a hold on such a question, a run id that only occurs inside a longer word, or a wait that names another run on the same thread counts as cover. Same test. |

## Parked runs on other hosts (#157, #150)

| Criterion | Falsifier and probe |
| --- | --- |
| PARKHOST-1 | A run parked over 15 minutes in `awaiting_approval` or `fix_review` on a configured host is not told, or is told without its host and PR. `bun test src/core/engine/engine-prepare-pr.hosts.test.ts` |
| PARKHOST-2 | One run, step, status and commit is told again inside two hours, or at all while an open question or hold names the run. Same test. |
| PARKHOST-3 | A host that cannot be read clears its items, reads as clear, is told more than once an outage, or changes what another host (this one included) reports. `bun test src/core/engine/engine-prepare-pr.hosts-read.test.ts` |
| PARKHOST-4 | One malformed run hides another, or is itself not reported. Same test. |
| PARKHOST-5 | The daemon sends another host anything but a `SELECT` to a read-only `sqlite3`, or a host with no `mode` wakes anyone. Both tests. |
| PARKHOST-6 | A bad `hosts` value changes a check that works without it (this host's parked runs, the good entries, the rest of `sweep`), or is not told at the next pass with what is wrong. `bun test src/core/engine/engine-prepare-pr.hosts-config.test.ts` |

## Old wakes after a Steward switch (#212)

| Criterion | Falsifier and probe |
| --- | --- |
| XFER-1 | A wake that landed more than `stewardTransferMaxAgeMs` before the switch, with no receipt, is replayed; one that landed within it expires, a late daemon start included; a replay counts as newer than the newest wake in it; or a wake of the current generation expires. `bun test src/core/steward/steward-transfer-age.test.ts` |
| XFER-2 | A transfer whose unreceipted wakes all expired does not seal and close, a recent one no longer transfers and closes on its receipt, or retention frees a root's id while its transfer is open. `bun test src/core/steward/steward-transfer-age.test.ts src/core/steward/steward-expire.relay.test.ts` |
| XFER-3 | `steward expire` expires anything without `--live`, on a bad argument, for a generation that is not retired, or newer than `--older-than`. `bun test src/core/steward/steward-expire.test.ts src/crash.steward-transfer-age.test.ts` (the second runs the real daemon and command) |
| XFER-4 | The relay makes a first attempt at a replay that carries only expired wakes, held or already composed; an attempted one is cancelled under the relay; a wake still owed is not sent; or a pass judges the whole backlog. `bun test src/core/steward/steward-expire.relay.test.ts` |
| XFER-5 (#242) | An operator release succeeds or writes a receipt after retention prunes its wake and a different wake takes that rowid before the write transaction begins. `bun test src/core/steward/steward-discharge.test.ts` |

## Fresh-context wakes (#151)

| Criterion | Falsifier and probe |
| --- | --- |
| FRESH-1 | The default policy is not `off` (R117: the default stays `off`, the webhook path as before, until the follow-up issue's done-condition is met), a wake under the default is sent fresh or gets the pointer, `every-wake` when configured is not sent with `freshContext`, or `off` still sends one fresh or adds the pointer. `bun test src/core/delivery/relay.fresh-context.test.ts src/core/steward/fresh-context.test.ts` |
| FRESH-2 | A fresh wake is sent without the rights in full, without the live open-loops CLI pointer and recent-conversation file pointer, a hand-off or an unreadable-rights wake goes fresh, or a transport that cannot start fresh is asked. `bun test src/core/delivery/relay.fresh-context.test.ts` |
| FRESH-3 | `threshold` resets under the line, fails to reset at it, or resets on a size nobody read. `bun test src/core/steward/fresh-context.test.ts src/core/delivery/relay.fresh-context.test.ts` |
| FRESH-4 | (#151, #155) A fresh wake is not one immutable command: its thread, text, news, generation or rights stamp changes between two sends of it, a resend is not byte-identical, or a lost reply is answered by polling instead of by sending the identical command again. `bun test src/core/delivery/relay.fresh-lane.test.ts src/adapters/t3/fresh-send.test.ts` |
| FRESH-5 | The state machine has a hole: a crash at any step of a try (killed in the transaction that counts and mints, after it, after T3 committed, before the delivered commit) loses the wake's fresh start or its budget, or sends it by the webhook; a first rejection is taken as proof; a news item is carried twice, or released while a command that may have landed holds it; the claim is missing from any read of the held news. `bun test src/core/delivery/relay.fresh-lane.test.ts src/core/delivery/relay.fresh-lane.faults.test.ts src/crash.fresh.test.ts` (the last kills a real process with SIGKILL) |
| FRESH-9 | The off path is not main's: with `freshContext` off the relay or the Steward's wake is anything but main's own (the transport-record decorator, held off), or the request stream differs from main@816c71f by one byte: a clean run, a run with fresh commands saved in the database, or the three legacy cases (a capped webhook wake with no `attemptedAt` is sent, a capped RPC wake awaiting its receipt waits, a below-cap RPC wake with its receipt is settled); or the off relay creates the fresh RPC lane; or the adapter reads the setting itself instead of the daemon's one frozen value. `bun test src/core/delivery/relay.off-parity.test.ts src/adapters/t3/relay-off-parity.test.ts src/adapters/t3/fresh-wake.test.ts src/adapters/t3/fresh-wake.review.test.ts src/adapters/t3/relay-fresh-wake.test.ts src/adapters/t3/index.test.ts` (goldens `src/core/delivery/off-parity.golden.json` and `src/adapters/t3/off-parity-legacy.golden.json` were captured by running the scenarios on main@816c71f before the change) |
| FRESH-10 | The startup guard is wrong: the daemon starts in a mode that does not match what is in flight (on while a webhook or legacy wake is unsettled, off while an uncancelled wake has an unanswered command), or a refused start writes to the database, exits other than 6, or does not name the exact commands and tell the operator; a clean start in either mode, or a restart in the same mode, is refused; `wakes fresh-check` disagrees with the daemon. `bun test src/core/delivery/relay.fresh-lane.start.test.ts src/crash.fresh-start.test.ts src/core/store/sqlite-fresh.claims.test.ts` (the second starts the real daemon). Ticked for PR #158 round 2 on the code and tests: both refusals, a refused start that changes nothing (the database dump is identical before and after, in the guard test and on the real daemon's tables), and a clean start in each mode; mutations "turning on never refused", "turning off never refused" and "the mode never recorded" each fail these tests. |
| FRESH-11 | A poison wake on either path is not a bounded dead letter with exactly one alarm, blocks the healthy wakes behind it, raises a generic delivery alarm, or its dead-letter transition and budget check are split by a crash; the operator's alert runs before the alarm row commits or in a rolled-back transaction; a stuck command is not alarmed once (per wake and command), whatever the readiness or backoff. `bun test src/core/delivery/relay.fresh-lane.faults.test.ts src/core/engine/engine.alarm-after-commit.test.ts src/crash.fresh.test.ts` |
| FRESH-12 | A model invariant fails over random schedules of the REAL relay and SQLite against a fake T3 that keeps receipts: at most one unresolved command per wake, a news id claimed once, a delivered wake with exactly one landed command and its news, no row ever updated, a news item or wake in two T3 messages, the webhook sending a wake with a live command, a second alert for one episode. 3,200 seeds on the final head. `bun test src/core/delivery/relay.fresh-model.test.ts` (`FRESH_MODEL_SEED`, `FRESH_MODEL_SCHEDULES`) |
| FRESH-13 | The T3 contract the lane rests on differs on the build in use: a replay creates a second message or does not ignore the text, the same command id for another thread is not refused, a rejected command is not "previously rejected" the second time, or the adapter's decoder misreads any of them. Opt-in, on a throwaway thread (never the Steward's): `CHAMBERLAIN_T3_CONTRACT=1 bun test src/adapters/t3/command-contract.test.ts` |
| COMPAT-1 | (#161) `T3_TESTED` claims a build the live checks have not passed on, or the warning fires for a build they have; the live contract test cannot be switched on (the test preload drops its `CHAMBERLAIN_T3_CONTRACT*` switches); a change of T3's `statev2.sqlite` schema that breaks a reader goes unseen (a reader answers "unknown", it never throws); a live test sends to a thread whose title does not say it is scratch, to the Steward's, or reads a token file that is not mode 0600 (`contract-env.test.ts`); the schema loader drops an object silently or runs anything but CREATE; a version string with trailing text reads as a version; or "T3 moved" has no written procedure. Opt-in, scratch threads only: `CHAMBERLAIN_T3_CONTRACT=1 bun test src/adapters/t3/command-contract.test.ts src/adapters/t3/internals-contract.test.ts` (switches in each file's header, procedure in docs/COMPATIBILITY.md "Moving the tested range"). Offline: `bun test src/test-isolation.test.ts src/adapters/t3/contract-env.test.ts src/adapters/t3/internals-probe.test.ts src/adapters/t3/compat.test.ts`. The live run found two things: the preload hid the switches, and on T3 0.1.13 a message to a missing thread leaves no stored rejection (the check now uses a refusal T3 does store). |
| FRESH-14 | A wake gets two transports: T3 proved a command rejected, `freshContext` went off, the webhook accepted the wake and the daemon was killed, and the next start, on, is not refused (a duplicate wake and duplicate news); the lane lets a wake go by the webhook without recording it first; a wake attempted by another path since its rejection is still given a command; or the relay re-sends the news of a webhook wake over RPC. `bun test src/core/delivery/relay.fresh-lane.start.test.ts src/core/delivery/relay.fresh-lane.state.test.ts src/core/delivery/relay.fresh-model.test.ts` |
| FRESH-16 | (#160) An item goes to another wake after webhook acceptance and a crash, cancellation or restoration of the operate token; cancelling an unanswered RPC wake still blocks switching off or frees its items; migration 27 loses an existing claim; a refused mode switch writes to obs.db; a webhook failure that proves nothing was taken (a refused connection, a 503) strands the items or gives the attempt back, or one that does not prove it (a timeout, a reset, a 500, 502 or 504) frees them; a wake ends with items reserved and no alarm names them, in either mode; or `note` or the fleet replenisher misreads a webhook reservation. Evidence in `relay-webhook-claims.test.ts`, `relay.fresh-lane.start.test.ts`, `relay.fresh-model.test.ts`, `sqlite-fresh.claims.test.ts` and `crash.fresh-start.test.ts`. |
| FRESH-15 | The claim on the news is not seen by a lane connection opened before the first command was minted, by the relay that runs the lane, or by `wakes list` (which shows claimed news as waiting); a display-only connection filters claims before opting in; a kill after ANY committed transaction of a fresh try leaves an attempt counted without its command (or the reverse), whether the insert is outside the transaction, after it or before it; an unanswered command is not resent because the webhook has no URL. `bun test src/core/store/sqlite-fresh.claims.test.ts src/core/delivery/relay.fresh-lane.test.ts src/core/delivery/relay.fresh-lane.state.test.ts src/crash.fresh.test.ts` |
| FRESH-6 | A finished RPC wake has no receipt (so a Steward switch replays it), or a message that only looks like one (another id, a forged fence) has. `bun test src/adapters/t3/receipts.rpc-wake.test.ts` |
| FRESH-7 | A digest carrying a transfer, hand-off or prerequisite goes fresh; the RPC prompt differs from T3's webhook render (fences, trailer, word joiners) or rewrites a placeholder inside the message. `bun test src/core/delivery/relay.fresh-context.test.ts src/adapters/t3/wake-render.test.ts` |
| FRESH-8 | The first fresh wake runs before explicit loops cutover (`loops cutover` / `loops cutover --empty`) and `steward-recent-conversation.md` are ready, an empty or whitespace-only file counts as written, an oversized file or one with credential-shaped text (including page keys and URLs with credentials in userinfo) is relied on, a post-cutover recent-conversation error instructs reimporting the legacy file, or any file text reaches a wake, log or alarm. `bun test src/core/steward/fresh-context.test.ts src/core/delivery/relay.fresh-context.test.ts` |
| USAGE-1 | A delivered Claude wake writes no `steward_wake_usage` row, an RPC wake's turn has no delivery id, a Steward with no transcript makes an error, or an unresolvable transcript is reported every minute. `bun test src/core/engine/engine-usage-table.test.ts src/adapters/t3/meter.rpc-wake.test.ts src/core/steward/steward-tokens.idle.test.ts` |
| USAGE-2 | More new Steward sessions than one collector run examines (202 against a page of 200) leave any session uncollected, because the checkpoint passes one not yet examined, or the leftover waits an hour, or any session is written twice (the current one, read on every run, comes in the last page only). `bun test src/core/steward/steward-tokens.paging.test.ts` |

Evidence (#151 rebuilt on immutable commands, replacing the #153/#154/#156 transport records and ledger; PR #158, fix rounds 1 and 2 after the independent reviews): the design is v3 with the design review's four blocking and two material changes folded in. Round 1 restored main's own wake and relay for the off path. Round 2 removed the mode flip itself: freshContext is read once into one frozen value shared by the adapter, the relay and the wake; there is no drain mode and no legacy fence; a start whose mode does not match what is in flight is refused (exit 6, nothing written, exact commands), tested at the guard, through `wakes fresh-check`, and against the real daemon. Each of FRESH-4, 5, 9, 10, 11, 12, 14, 15 has tests that fail on a deliberate mutation (sixteen run on the round 2 head, among them: the insert outside the attempt transaction with the crash points left inside it, which the reviewer showed survived round 1 and which an exhaustive kill after every committed transaction now fails; turning on or off never refused; the mode never recorded; the claim not switched on; `wakes list` without the claim; the webhook's readiness gating an unanswered command; the adapter reading the setting itself). The randomized model found one real bug in this build (seed 163141) and the reviews found its variants across an off period and a mode flip; each is closed by a test and, in round 2, by removing the flip. Not verified live: the contract test (FRESH-13) needs a throwaway T3 thread and was not run; no fresh wake has been sent to a real Steward thread. The default stays `off`.

### Test strategy

| ISC | Type | Probe |
| --- | --- | --- |
| COMPAT-1 | bun-test (offline) and live opt-in | `bun test src/test-isolation.test.ts src/adapters/t3/contract-env.test.ts src/adapters/t3/internals-probe.test.ts src/adapters/t3/compat.test.ts`; the live files as in the criterion |
| FRESH-1..15, USAGE-1 | bun-test | `bun test src/core/delivery src/core/steward src/core/engine/engine-usage-table.test.ts src/adapters/t3 src/crash.fresh.test.ts` |

## T3 read-token renewal (#224)

| Criterion | Evidence |
| --- | --- |
| Configured token ages replace the legacy 25-day alarm, and age and ticket HTTP 401 share one opt-in renewal attempt with capped backoff. | `bun test src/adapters/t3/token-age.test.ts` |
| Manual renewal uses the configured T3 host and managed binary, requests only `orchestration:read` for `3650d`, and replaces the token atomically at mode `0600`. Child output stays private on failure. The watcher loads the replacement on reconnect. | `bun test src/adapters/t3/renew-token.test.ts` |

The CLI also issued a token through the active T3 binary against a disposable data directory. The T3 session list reported one read-only session expiring in 3650 days, and the saved file had mode `0600`. The SSH test uses a stand-in for the remote host.

## Re-settled threads and hook-dropped prompts (#203, #208)

| Criterion | Evidence |
| --- | --- |
| Thread state, goal scans and prepare-pr use the same settlement timestamp comparison. A newer unset wins, equal timestamps count as settled, and malformed timestamps are ignored. | `bun test src/adapters/t3/state.test.ts src/adapters/t3/waiting.secret-or-link-request.test.ts` |
| A hook-drop notice after the latest user message suppresses the resend wake. Silent drops and unrelated notices still count, and a later user message is evaluated on its own. | `bun test src/core/decide/undelivered.test.ts src/adapters/t3/watch.test.ts` |

## Private-name guard test output (#249)

| Criterion | Evidence |
| --- | --- |
| Failed tick assertions on stored records or launch errors and failed managed ratio checks report boolean results. | `bun test src/private-names.guards.test.ts` plants synthetic names in records, errors and defaults and checks the captured Bun output. |
| An unexpected tick or defaults parse failure reports a fixed diagnostic. | The same suite injects exceptions into the ticker and default parser and checks that their messages stay out of the captured output. |
| The source guard scans a checkout whose path contains spaces. Directory read failures report a masked relative path and an error code. | The same suite runs the source guard from a path with spaces and captures a directory failure. |

## Steward receipt scans (#204)

| Criterion | Evidence |
| --- | --- |
| Webhook receipt discovery reads the scheduled-run index once per scope and looks up each input message by ID. Candidates keep their own time window and thread scope. The earliest eligible completion counts, malformed rows do not hide valid receipts, and RPC receipts still count. | `bun test src/adapters/t3/receipts-batch.test.ts` verifies both query plans and batch results, including a thread with 18,000 unrelated scheduled runs. |
| Startup and polling look up receipts in a read-only subprocess. Startup uses both adoption timestamps when they differ and records available receipts before wake delivery begins. Worker failure leaves receipts unseen and startup continues. | `bun test src/adapters/t3/receipts-batch.test.ts src/crash.steward-switch.test.ts` verifies adoption, worker exits and deadlines, and crash recovery. `bun scripts/smoke.ts <release-tarball>` verifies the standalone daemon persists a receipt. |
