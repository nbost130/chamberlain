/**
 * The database's schema, as versioned SQL migrations. Each is applied once, in order, inside one transaction, and
 * recorded in the `migrations` table. A migration is never edited after a release: a change is a new entry here.
 *
 * A database whose newest recorded migration is newer than the last one in this list was written by a newer Chamberlain,
 * and `openStore` refuses it (DatabaseTooNewError), the way migrate.ts refuses a config file from a newer build.
 *
 * Times: item and wake columns are epoch milliseconds (they are compared and added to); ledger columns that were ISO
 * strings in the files (rulings, butlers, decisions, the log) stay ISO strings.
 */
export type Migration = { version: number; name: string; sql: string };

const BASE_MIGRATIONS: readonly Migration[] = [
	{
		version: 1,
		name: "initial schema",
		sql: `
-- The one item system. A sweep finding, a decision-queue question, a dead-man alarm, a record of a wake that went out
-- once, a thing held for the operator's return: each is a row here, and one function (notification.ts,
-- decideNotification) decides when a row notifies.
--   state: PagerDuty's incident states. Whether anyone was notified is notification_count, not a state.
--   mode:  silenced (tracked, never notifies: an Alertmanager silence), shadow (counts what it WOULD have sent, in the
--          shadow_* columns, and notifies nobody), live.
--   dedup_key: stable and unique per source (PagerDuty's dedup_key): observing the same key again is the same item.
CREATE TABLE items (
	id INTEGER PRIMARY KEY,
	source TEXT NOT NULL,
	kind TEXT NOT NULL,
	dedup_key TEXT NOT NULL,
	state TEXT NOT NULL DEFAULT 'triggered' CHECK (state IN ('triggered', 'acknowledged', 'resolved')),
	mode TEXT NOT NULL DEFAULT 'live' CHECK (mode IN ('silenced', 'shadow', 'live')),
	first_seen INTEGER NOT NULL,
	last_seen INTEGER NOT NULL,
	resolved_at INTEGER,
	notification_count INTEGER NOT NULL DEFAULT 0 CHECK (notification_count >= 0),
	next_notification_at INTEGER,
	shadow_notification_count INTEGER NOT NULL DEFAULT 0 CHECK (shadow_notification_count >= 0),
	shadow_next_notification_at INTEGER,
	subject_kind TEXT,
	subject_id TEXT,
	payload TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(payload)),
	UNIQUE (source, dedup_key),
	CHECK ((subject_kind IS NULL) = (subject_id IS NULL))
);
CREATE INDEX items_by_state ON items (source, state);
CREATE INDEX items_by_subject ON items (subject_kind, subject_id) WHERE subject_kind IS NOT NULL;

-- The one-wake ledger. An item's one wake is claimed by inserting its row here; PRIMARY KEY (item_id) is the unique
-- constraint that makes the first claim win across processes. The claim carries the wake text and its delivery id.
CREATE TABLE claims (
	item_id INTEGER PRIMARY KEY REFERENCES items (id) ON DELETE CASCADE,
	owner TEXT NOT NULL,
	delivery_id TEXT NOT NULL UNIQUE,
	message TEXT NOT NULL,
	claimed_at TEXT NOT NULL,
	answer TEXT CHECK (answer IS NULL OR json_valid(answer)),
	ruling TEXT CHECK (ruling IS NULL OR json_valid(ruling)),
	relay TEXT CHECK (relay IS NULL OR json_valid(relay))
);

-- The one direct send of a thread-routed answer: a started row with no outcome is a send cut short.
CREATE TABLE relays (
	item_id INTEGER PRIMARY KEY REFERENCES items (id) ON DELETE CASCADE,
	started_at TEXT NOT NULL,
	outcome TEXT CHECK (outcome IS NULL OR outcome IN ('delivered', 'failed')),
	detail TEXT,
	finished_at TEXT
);

-- Evidence blobs stay files under <cache>/evidence/<item>/; these rows point to them and are all the page serves.
CREATE TABLE evidence (
	item_id INTEGER NOT NULL REFERENCES items (id) ON DELETE CASCADE,
	seq INTEGER NOT NULL,
	type TEXT NOT NULL CHECK (type IN ('image', 'video', 'link')),
	name TEXT,
	url TEXT,
	caption TEXT,
	PRIMARY KEY (item_id, seq)
);

CREATE TABLE rulings (
	id TEXT PRIMARY KEY,
	seq INTEGER NOT NULL UNIQUE,
	date TEXT NOT NULL,
	words TEXT NOT NULL,
	decides TEXT NOT NULL,
	source TEXT NOT NULL CHECK (source IN ('chat', 'card')),
	status TEXT NOT NULL CHECK (status IN ('in-force', 'proposed', 'retired')),
	confirmed INTEGER NOT NULL CHECK (confirmed IN (0, 1)),
	confirmed_at TEXT,
	retired_at TEXT,
	retired_how TEXT CHECK (retired_how IS NULL OR retired_how IN ('retired', 'only this once')),
	item TEXT,
	history TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(history))
);

-- The Steward's self-answers, citing rulings. Append-only.
CREATE TABLE decisions (
	id INTEGER PRIMARY KEY,
	t TEXT NOT NULL,
	thread TEXT NOT NULL,
	decision TEXT NOT NULL,
	ruling TEXT NOT NULL,
	ruling_ids TEXT CHECK (ruling_ids IS NULL OR json_valid(ruling_ids)),
	ref TEXT
);
CREATE INDEX decisions_by_time ON decisions (t);

CREATE TABLE butlers (
	id TEXT PRIMARY KEY,
	thread TEXT NOT NULL,
	machine TEXT NOT NULL,
	model TEXT NOT NULL,
	scope TEXT NOT NULL,
	started TEXT NOT NULL,
	stopped TEXT,
	reason TEXT
);

-- The away record: the row with no exited_at is the current absence, and there is at most one.
CREATE TABLE away (
	id INTEGER PRIMARY KEY,
	entered_at TEXT NOT NULL,
	words TEXT NOT NULL,
	expected_return TEXT,
	spend_note TEXT,
	exited_at TEXT
);
CREATE UNIQUE INDEX away_current ON away ((1)) WHERE exited_at IS NULL;

-- Wakes. Outbox (the transactional outbox pattern): one process's wakes not yet accepted by the transport, written before
-- the first send. delivered_wakes: the shared ledger of accepted wakes, so none is sent twice. held_wakes: wakes waiting for the
-- Steward to go idle, to go out as one digest, shared by the daemon and the page. delivery_id is the wake's message id,
-- stable across retries and sent with it (GitHub's X-GitHub-Delivery is the same kind of id).
CREATE TABLE outbox (
	delivery_id TEXT PRIMARY KEY,
	owner TEXT NOT NULL,
	message TEXT NOT NULL,
	queued_at INTEGER NOT NULL,
	kind TEXT,
	thread TEXT
);
CREATE TABLE delivered_wakes (
	delivery_id TEXT PRIMARY KEY,
	delivered_at INTEGER NOT NULL
);
CREATE TABLE held_wakes (
	seq INTEGER PRIMARY KEY AUTOINCREMENT,
	delivery_id TEXT NOT NULL UNIQUE,
	message TEXT NOT NULL,
	queued_at INTEGER NOT NULL,
	kind TEXT,
	thread TEXT
);

-- The daemon's event log: every wake, skip, alarm and answer. queue-waits.ts and the history tools read it with SQL.
CREATE TABLE events (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	t TEXT NOT NULL,
	event TEXT NOT NULL,
	src TEXT,
	data TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(data)),
	import_key TEXT UNIQUE
);
CREATE INDEX events_by_event ON events (event, t);
CREATE INDEX events_by_time ON events (t);

-- Small named records: the hold store's gate clock, what rights text the Steward last received, the sweep clock, the
-- latest health verdict, the heartbeat.
CREATE TABLE state (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL CHECK (json_valid(value)),
	updated_at INTEGER NOT NULL
);
`,
	},
	{
		version: 2,
		name: "delivery leases",
		sql: `
-- A lease on one outbox row, taken in a transaction before its POST, so two processes that own the same outbox (two daemons)
-- never POST the same wake at once. The holder is a per-instance uuid with its pid and host; the lease ends when it expires, or, on
-- the same host, when the holder's process is gone (so a restart takes over a crashed process's row at once). Removed with its row.
CREATE TABLE delivery_leases (
	delivery_id TEXT PRIMARY KEY REFERENCES outbox (delivery_id) ON DELETE CASCADE,
	holder TEXT NOT NULL,
	pid INTEGER NOT NULL,
	host TEXT NOT NULL,
	expires_at INTEGER NOT NULL
);
`,
	},
	{
		version: 3,
		name: "confirmation challenges",
		sql: `
-- The server-side confirm step for approvals (and goal proposals). Step one issues a single-use, expiring token bound to the card's
-- fingerprint, the chosen decision and the browser session; step two consumes it. Only the token's hash is stored: the database never
-- holds a value that could be presented. A consumed or expired row is terminal and pruned.
CREATE TABLE confirmation_challenges (
	token_hash TEXT PRIMARY KEY,
	card_id TEXT NOT NULL,
	sig TEXT NOT NULL,
	choice INTEGER NOT NULL CHECK (choice >= 0),
	session_hash TEXT NOT NULL,
	issued_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL,
	consumed_at INTEGER
);
CREATE INDEX confirmation_challenges_by_card ON confirmation_challenges (card_id, session_hash);
`,
	},
	{
		version: 4,
		name: "delivery lease boot id",
		sql: `
-- Where a lease holder runs, so a forward jump of the wall clock cannot take a lease from a live holder. The boot id (Linux boot_id; macOS
-- kern.bootsessionuuid or kern.boottime) is NULL for a lease taken before this migration or on a platform that will not say; such a lease
-- is decided by its expiry alone. On the same host and boot a lease is taken over only when its holder's pid is gone.
ALTER TABLE delivery_leases ADD COLUMN boot TEXT;
`,
	},
	{
		version: 5,
		name: "delivery attempts and dead letters",
		sql: `
-- How many times a pending wake has been POSTed, recorded in the same transaction that takes the lease, BEFORE each POST (so a crash or a lost
-- response still counts). After the cap (default 3) with the wake never landed it is not POSTed again: status 'dead_letter', kept, with an alarm,
-- until the operator retries it (back to 'pending', attempts 0) or cancels it ('cancelled': the row stays so a recovered claim cannot queue it again).
-- A POST the transport certainly did not accept (an HTTP answer that is not 2xx, a refused connection) gives its attempt back.
ALTER TABLE outbox ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0);
ALTER TABLE outbox ADD COLUMN status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'dead_letter', 'cancelled'));
ALTER TABLE outbox ADD COLUMN dead_at INTEGER;
`,
	},
	{
		version: 6,
		name: "transactional outbox with one relay",
		sql: `
-- One relay (the daemon) sends every wake; every other process only inserts outbox rows. Leases, the per-process owner, the shared
-- delivered ledger and the hold store's digest records are gone: an outbox row's status is the ledger.
DROP TABLE delivery_leases;
ALTER TABLE outbox RENAME TO outbox_v5;
-- An outbox row is immutable once created: its delivery id, its text and (for a digest) its members are frozen in the transaction that
-- creates it. Only status, attempts and the two times move, and a delivered or cancelled row never changes again.
CREATE TABLE outbox (
	id INTEGER PRIMARY KEY,
	delivery_id TEXT NOT NULL UNIQUE,
	message TEXT NOT NULL,
	kind TEXT,
	thread TEXT,
	created_at INTEGER NOT NULL,
	folded INTEGER NOT NULL DEFAULT 0 CHECK (folded >= 0),
	status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'dead_letter', 'cancelled')),
	attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
	last_attempt_at INTEGER,
	finished_at INTEGER
);
CREATE INDEX outbox_by_status ON outbox (status, id);
-- What each row carries: its own delivery id, or a digest's members. The primary key is the UNIQUE that binds an item to at most one row, ever.
CREATE TABLE outbox_members (
	delivery_id TEXT PRIMARY KEY,
	outbox_id INTEGER NOT NULL REFERENCES outbox (id) ON DELETE CASCADE,
	queued_at INTEGER NOT NULL,
	kind TEXT,
	thread TEXT
);
CREATE INDEX outbox_members_by_row ON outbox_members (outbox_id);
CREATE TRIGGER outbox_frozen BEFORE UPDATE OF delivery_id, message, kind, thread, created_at, folded ON outbox
BEGIN SELECT RAISE(ABORT, 'an outbox row is immutable once created'); END;
CREATE TRIGGER outbox_terminal BEFORE UPDATE ON outbox WHEN OLD.status IN ('delivered', 'cancelled')
BEGIN SELECT RAISE(ABORT, 'a delivered or cancelled outbox row never changes'); END;
CREATE TRIGGER outbox_kept BEFORE DELETE ON outbox WHEN OLD.status IN ('pending', 'dead_letter')
BEGIN SELECT RAISE(ABORT, 'only a delivered or cancelled outbox row is ever deleted'); END;
CREATE TRIGGER outbox_members_frozen BEFORE UPDATE ON outbox_members
BEGIN SELECT RAISE(ABORT, 'an outbox member binding is immutable'); END;
INSERT INTO outbox (delivery_id, message, kind, thread, created_at, status, attempts, finished_at)
	SELECT o.delivery_id, o.message, o.kind, o.thread, o.queued_at, CASE WHEN d.delivery_id IS NULL THEN o.status ELSE 'delivered' END, o.attempts, COALESCE(d.delivered_at, o.dead_at)
	FROM outbox_v5 o LEFT JOIN delivered_wakes d ON d.delivery_id = o.delivery_id ORDER BY o.queued_at, o.rowid;
INSERT INTO outbox (delivery_id, message, created_at, status, finished_at)
	SELECT delivery_id, '', delivered_at, 'delivered', delivered_at FROM delivered_wakes WHERE delivery_id NOT IN (SELECT delivery_id FROM outbox);
INSERT INTO outbox_members (delivery_id, outbox_id, queued_at, kind, thread) SELECT delivery_id, id, created_at, kind, thread FROM outbox;
DELETE FROM held_wakes WHERE delivery_id IN (SELECT delivery_id FROM outbox_members);
DROP TABLE outbox_v5;
DROP TABLE delivered_wakes;
-- The gate clock now lives in the relay. A digest recorded here was never bound: its members are still held and are composed again.
DELETE FROM state WHERE key = 'hold-gate';
`,
	},
	{
		version: 7,
		name: "permanent tombstones for delivered and cancelled wakes",
		sql: `
-- Retention deletes a delivered or cancelled outbox row, and the row's member bindings go with it (ON DELETE CASCADE), which made its ids
-- enqueueable again. One compact row per delivery id that was delivered or cancelled outlives the row: it is never updated or deleted, and
-- enqueue and hold check it, so "an item is bound to one row, ever" holds past retention too.
CREATE TABLE wake_tombstones (
	delivery_id TEXT PRIMARY KEY,
	outcome TEXT NOT NULL CHECK (outcome IN ('delivered', 'cancelled')),
	ended_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TRIGGER wake_tombstones_permanent BEFORE UPDATE ON wake_tombstones
BEGIN SELECT RAISE(ABORT, 'a wake tombstone is permanent'); END;
CREATE TRIGGER wake_tombstones_kept BEFORE DELETE ON wake_tombstones
BEGIN SELECT RAISE(ABORT, 'a wake tombstone is permanent'); END;
-- Written by the database in the same statement that ends the row, for every id the row carries (a digest's members included), so no code path can forget it.
CREATE TRIGGER outbox_tombstone AFTER UPDATE OF status ON outbox WHEN NEW.status IN ('delivered', 'cancelled')
BEGIN
	INSERT OR IGNORE INTO wake_tombstones (delivery_id, outcome, ended_at) SELECT delivery_id, NEW.status, COALESCE(NEW.finished_at, 0) FROM outbox_members WHERE outbox_id = NEW.id;
END;
INSERT OR IGNORE INTO wake_tombstones (delivery_id, outcome, ended_at)
	SELECT m.delivery_id, o.status, COALESCE(o.finished_at, 0) FROM outbox o JOIN outbox_members m ON m.outbox_id = o.id WHERE o.status IN ('delivered', 'cancelled');
`,
	},
	{
		version: 8,
		name: "wake receivers (the Alert Desk lane)",
		sql: `
-- A wake goes to a receiver (Alertmanager's term for the integration a notification is sent to). NULL is the Steward, as every row so far;
-- "desk" is the Alert Desk's own thread, with its own transport and gate in the one relay. A held wake waits for ITS receiver's thread to go idle, and a
-- digest only ever holds one receiver's wakes. The receiver is frozen with the row, like its text.
ALTER TABLE outbox ADD COLUMN receiver TEXT;
ALTER TABLE held_wakes ADD COLUMN receiver TEXT;
DROP TRIGGER outbox_frozen;
CREATE TRIGGER outbox_frozen BEFORE UPDATE OF delivery_id, message, kind, thread, created_at, folded, receiver ON outbox
BEGIN SELECT RAISE(ABORT, 'an outbox row is immutable once created'); END;
CREATE INDEX outbox_by_receiver ON outbox (receiver, status, id);
`,
	},
	{
		version: 9,
		name: "rights stamps on wakes",
		sql: `
-- A wake's rights text records which Steward (thread and session) and which rights hash it was composed for: a JSON array of stamps, one per
-- rights text it carries (a digest may carry several), NULL for a wake with none. A "full" stamp (the whole block) writes the rights record when
-- its row is delivered; a pointer stamp makes the relay send a standalone full-rights prerequisite (<id>:rights-first:<state key>) first unless
-- the record shows the Steward there now holds the rights in force now, then the row as it is. Frozen with the row, like its text.
ALTER TABLE outbox ADD COLUMN rights_for TEXT;
ALTER TABLE held_wakes ADD COLUMN rights_for TEXT;
DROP TRIGGER outbox_frozen;
CREATE TRIGGER outbox_frozen BEFORE UPDATE OF delivery_id, message, kind, thread, created_at, folded, receiver, rights_for ON outbox
BEGIN SELECT RAISE(ABORT, 'an outbox row is immutable once created'); END;
`,
	},
	{
		version: 10,
		name: "undelivered Steward wakes from before the rights stamps",
		sql: `
-- A wake queued before migration 9 has no stamp, whatever pointer line (or none) its text carries, and the relay checks only stamped rows, so
-- after an upgrade and a Steward replacement such a wake could tell a Steward that never had the rights that they are unchanged. Every
-- UNDELIVERED Steward wake (receiver NULL: a pending or dead-lettered row, or a held wake) that has no stamp is stamped "legacy-unstamped",
-- WHATEVER ITS TEXT: no text is matched, because the daemon wrote more pointer forms than any list remembers. Which Steward it was composed
-- for is unknown, so it depends on the rights record like a pointer: the relay sends the full-rights prerequisite ahead of it unless the record
-- shows the Steward there now holds the rights in force now, then the row as it is.
-- Its text is never changed; only the stamp column is set, with the freeze trigger lifted for these two statements and restored in the same
-- transaction. A database already at 9 has stamped every pointer since; any other unstamped Steward wake it holds is marked too, and costs at
-- most one extra full-rights wake.
-- Unreleased, and edited in place while its branch was open: a development database that ran an earlier draft of 10 is not upgraded again
-- and must be rebuilt (delete chamberlain.db and its -wal and -shm files, then start again).
DROP TRIGGER outbox_frozen;
UPDATE outbox SET rights_for = '[{"hash":"","legacy":"unstamped"}]'
	WHERE rights_for IS NULL AND receiver IS NULL AND status IN ('pending', 'dead_letter');
UPDATE held_wakes SET rights_for = '[{"hash":"","legacy":"unstamped"}]'
	WHERE rights_for IS NULL AND receiver IS NULL;
CREATE TRIGGER outbox_frozen BEFORE UPDATE OF delivery_id, message, kind, thread, created_at, folded, receiver, rights_for ON outbox
BEGIN SELECT RAISE(ABORT, 'an outbox row is immutable once created'); END;
`,
	},
	{
		version: 11,
		name: "ruling expiry, supersession and housekeeping retirements",
		sql: `
-- A ruling can now be time-bound and can replace others. expires: an ISO date (through the end of that day, UTC) or date-time, after which the ruling is no
-- longer in force (it is read against a clock, never rewritten by a timer; the row stays). until_event: a time bound only a person can judge ("until the
-- launch"), shown and never enforced. supersedes: the ids a ruling replaces (a JSON array). superseded_by and retired_why say, for a ruling that left force
-- for a housekeeping reason, which ruling took its place and why.
-- The housekeeping reason itself (superseded, duplicate, expired, repeat) goes in retired_reason, on a row whose retired_how is 'retired'. retired_how and its
-- CHECK are left exactly as they are: SQLite cannot change a CHECK in place, and rebuilding the table would drop any index or trigger added to it and, with
-- foreign keys on, delete the rows of any table that references it ON DELETE CASCADE. So this migration only adds: columns (NULL for every row already
-- there) and two triggers that hold retired_reason to its four values, which a plain CREATE TRIGGER can add.
-- Unreleased, and edited in place while its branch was open. DEVELOPMENT DATABASES ONLY: a database that ran an earlier draft of 10 or 11 (11's draft
-- rebuilt the table) records version 11 and is never upgraded again, so it must be rebuilt (delete chamberlain.db and its -wal and -shm files, then start
-- again). The reverse is not caught either: a draft build that knew an earlier 11 opens a database this 11 made, because the
-- version number is the same, so do not point a draft build at it. A database migrated only by released builds has neither problem.
ALTER TABLE rulings ADD COLUMN retired_reason TEXT;
ALTER TABLE rulings ADD COLUMN retired_why TEXT;
ALTER TABLE rulings ADD COLUMN superseded_by TEXT;
ALTER TABLE rulings ADD COLUMN supersedes TEXT CHECK (supersedes IS NULL OR json_valid(supersedes));
ALTER TABLE rulings ADD COLUMN expires TEXT;
ALTER TABLE rulings ADD COLUMN until_event TEXT;
CREATE TRIGGER rulings_retired_reason_insert BEFORE INSERT ON rulings
	WHEN NEW.retired_reason IS NOT NULL AND (NEW.retired_reason NOT IN ('superseded', 'duplicate', 'expired', 'repeat') OR NEW.retired_how IS NOT 'retired')
BEGIN SELECT RAISE(ABORT, 'retired_reason must be superseded, duplicate, expired or repeat, on a retired row'); END;
CREATE TRIGGER rulings_retired_reason_update BEFORE UPDATE OF retired_reason, retired_how ON rulings
	WHEN NEW.retired_reason IS NOT NULL AND (NEW.retired_reason NOT IN ('superseded', 'duplicate', 'expired', 'repeat') OR NEW.retired_how IS NOT 'retired')
BEGIN SELECT RAISE(ABORT, 'retired_reason must be superseded, duplicate, expired or repeat, on a retired row'); END;
`,
	},
	{
		version: 12,
		name: "the store's monotonic sequence",
		sql: `
-- One durable counter, taken in a transaction (Store.sequence.next): every value is greater than every value taken before it, by any
-- process, whatever the wall clock says. A card hold records the value when it is written and the card reconciler takes a new one before
-- each read, so "this read started after this hold was written" compares two sequence values, never two clock readings (a clock that
-- rolls back cannot reorder them). One row, created here at 0; triggers refuse a second row, a delete, and any update that does not raise
-- the value. Additive only: nothing existing changes. A build that knows only migrations up to 11 refuses this database.
CREATE TABLE store_sequence (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	value INTEGER NOT NULL CHECK (value >= 0)
);
INSERT INTO store_sequence (id, value) VALUES (1, 0);
CREATE TRIGGER store_sequence_one_row BEFORE INSERT ON store_sequence
BEGIN SELECT RAISE(ABORT, 'the store sequence has exactly one row'); END;
CREATE TRIGGER store_sequence_no_delete BEFORE DELETE ON store_sequence
BEGIN SELECT RAISE(ABORT, 'the store sequence has exactly one row'); END;
CREATE TRIGGER store_sequence_monotonic BEFORE UPDATE ON store_sequence
	WHEN NEW.value <= OLD.value OR NEW.id IS NOT OLD.id
BEGIN SELECT RAISE(ABORT, 'the store sequence only increases'); END;
`,
	},
	{
		version: 13,
		name: "idle-thread classifier dispositions",
		sql: `
-- The idle-thread classifier's cache (docs/design/thread-state-classifier.md). It answers only "have we already classified this exact
-- message with this exact bank?": the key is the thread, the hash of its last message, and the bank version (a hash of the bank, the
-- thresholds, the provider and its model, and the send and redact settings). It is NOT a second dedupe: the item system alone decides
-- what notifies (the idle-parents finding is keyed by thread and message hash, as before).
-- No message text is stored. answers ({question id: probability}) and reasons (the question ids that decided the action) explain a
-- decision; the text is in the thread. sent_chars and redactions record what left the machine. feedback and corrected_action let the
-- Steward or the operator mark a disposition right or wrong: those rows are the next evaluation set, and housekeeping keeps them.
-- action 'unknown' (with error set) is a classification that failed; it is retried on a later run, and never silences the report.
-- Additive only: nothing existing changes. A build that knows only migrations up to 12 refuses this database.
CREATE TABLE thread_dispositions (
	server TEXT NOT NULL,
	thread_id TEXT NOT NULL,
	message_hash TEXT NOT NULL,
	bank_version TEXT NOT NULL,
	classified_at INTEGER NOT NULL,
	provider TEXT NOT NULL CHECK (provider IN ('rules', 'jev', 'haiku')),
	model TEXT,
	mode TEXT NOT NULL CHECK (mode IN ('shadow', 'live')),
	action TEXT NOT NULL CHECK (action IN ('escalate', 'nudge', 'settle', 'ignore', 'unknown')),
	reasons TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(reasons)),
	answers TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(answers)),
	idle_minutes INTEGER NOT NULL,
	sent_chars INTEGER NOT NULL DEFAULT 0 CHECK (sent_chars >= 0),
	redactions INTEGER NOT NULL DEFAULT 0 CHECK (redactions >= 0),
	input_tokens INTEGER,
	cost_usd REAL,
	latency_ms INTEGER,
	error TEXT,
	feedback TEXT CHECK (feedback IS NULL OR feedback IN ('right', 'wrong')),
	corrected_action TEXT CHECK (corrected_action IS NULL OR corrected_action IN ('escalate', 'nudge', 'settle', 'ignore')),
	PRIMARY KEY (server, thread_id, message_hash, bank_version),
	CHECK ((action = 'unknown') = (error IS NOT NULL))
);
CREATE INDEX thread_dispositions_by_time ON thread_dispositions (classified_at);
`,
	},
	{
		version: 14,
		name: "the Steward's token usage per wake",
		sql: `
-- What the Steward spent on each wake, read from its own Claude Code transcript (src/core/steward/steward-tokens.ts), for the optional token metric
-- (config key stewardTokens). One row per transcript segment, keyed by the Steward's session and the wake's delivery id (or, for a wake from
-- before delivery ids and any other prompt, the prompt row's uuid). The four columns of the API's usage object are summed over the segment's
-- distinct model requests. No text is kept: a key, a kind and numbers. Rows are upserted, so a backfill run twice writes the same rows.
-- Additive only: nothing existing changes. A build that knows only migrations up to 13 refuses this database.
CREATE TABLE steward_wake_usage (
	session TEXT NOT NULL,
	wake_key TEXT NOT NULL,
	kind TEXT NOT NULL,
	variant TEXT,
	delivery_id TEXT,
	started_at INTEGER NOT NULL,
	ended_at INTEGER NOT NULL,
	requests INTEGER NOT NULL CHECK (requests >= 0),
	input_tokens INTEGER NOT NULL CHECK (input_tokens >= 0),
	cache_read_input_tokens INTEGER NOT NULL CHECK (cache_read_input_tokens >= 0),
	cache_creation_input_tokens INTEGER NOT NULL CHECK (cache_creation_input_tokens >= 0),
	output_tokens INTEGER NOT NULL CHECK (output_tokens >= 0),
	context_start INTEGER,
	context_end INTEGER,
	context_peak INTEGER,
	compactions INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (session, wake_key)
) WITHOUT ROWID;
CREATE INDEX steward_wake_usage_started ON steward_wake_usage (started_at);
`,
	},
	{
		version: 15,
		name: "Steward switch protocol: generations, receipts, transfers",
		sql: `
-- Generations of the Steward wake target. Current is MAX(gen). Gen 0 is reserved ("legacy, destination unknown") and has no row.
-- A ref is a path under secrets/; URLs never appear in SQLite. Rows are immutable after insert.
CREATE TABLE steward_gens (
	gen INTEGER PRIMARY KEY CHECK (gen >= 1),
	thread TEXT NOT NULL,
	wake_ref TEXT NOT NULL,
	compact_ref TEXT,
	created_at INTEGER NOT NULL
);
CREATE TABLE steward_switches (
	id TEXT PRIMARY KEY,
	from_gen INTEGER NOT NULL,
	to_thread TEXT NOT NULL,
	rollback_of INTEGER,
	phase TEXT NOT NULL CHECK (phase IN ('preparing', 'committed', 'mirrored', 'aborted')),
	prepared_at INTEGER NOT NULL,
	to_gen INTEGER
);
CREATE UNIQUE INDEX one_open_switch ON steward_switches ((1)) WHERE phase = 'preparing';
-- Ledger: which generation a Steward-lane outbox row belongs to, and how it entered the ledger.
CREATE TABLE steward_deliveries (
	outbox_id INTEGER PRIMARY KEY REFERENCES outbox (id) ON DELETE CASCADE,
	gen INTEGER NOT NULL,
	origin TEXT NOT NULL CHECK (origin IN ('live', 'adopted', 'unrecoverable'))
);
-- A receipt discharges an outbox row (and, for a digest, its members) when a completed T3 run had that delivery as input, or an operator releases it.
CREATE TABLE steward_receipts (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	outbox_id INTEGER NOT NULL UNIQUE,
	kind TEXT NOT NULL CHECK (kind IN ('t3-run', 'operator')),
	run_id TEXT,
	thread TEXT,
	recorded_at INTEGER NOT NULL
);
CREATE TABLE steward_transfers (
	from_gen INTEGER PRIMARY KEY,
	to_gen INTEGER NOT NULL,
	receipt_hw INTEGER NOT NULL,
	notice_id TEXT NOT NULL,
	opened_at INTEGER NOT NULL,
	sealed_at INTEGER,
	closed_at INTEGER
);
CREATE TABLE transfer_items (
	item_id TEXT PRIMARY KEY,
	from_gen INTEGER NOT NULL,
	orig_outbox_id INTEGER NOT NULL,
	root_outbox_id INTEGER NOT NULL,
	UNIQUE (from_gen, orig_outbox_id)
);
-- Steward lane only: stamped at attempt, cleared on refusal, kept on delivery. Used to seal a transfer.
ALTER TABLE outbox ADD COLUMN attempt_gen INTEGER;
`,
	},
	{
		version: 16,
		name: "historical adoption origin and exact pre-v2 delivered set",
		sql: `
-- #67: widen steward_deliveries.origin for adopted-historical (SQLite cannot alter a CHECK in place; nothing else references this table).
-- Exact membership: when applyMigrations sets steward.adopt.pre_v2_upgrade (this open started at schema ≤14), record the JSON array of
-- Steward-lane delivered outbox ids that lack attempt_gen at this instant into steward.adopt.historical_ids. Pending and dead_letter rows
-- are excluded. A database already at schema 15 gets the CHECK rebuild only — no id set — so live late-lands keep the v2 transfer path.
-- applyMigrations runs every pending migration (15 and 16 together on a ≤14 open) inside one BEGIN EXCLUSIVE, so a crash or failure
-- after 15's SQL cannot leave schema 15 without the set, and no other writer can insert between 15 and 16.
CREATE TABLE steward_deliveries_v16 (
	outbox_id INTEGER PRIMARY KEY REFERENCES outbox (id) ON DELETE CASCADE,
	gen INTEGER NOT NULL,
	origin TEXT NOT NULL CHECK (origin IN ('live', 'adopted', 'unrecoverable', 'adopted-historical'))
);
INSERT INTO steward_deliveries_v16 (outbox_id, gen, origin) SELECT outbox_id, gen, origin FROM steward_deliveries;
DROP TABLE steward_deliveries;
ALTER TABLE steward_deliveries_v16 RENAME TO steward_deliveries;
INSERT INTO state (key, value, updated_at)
SELECT 'steward.adopt.historical_ids',
	COALESCE((
		SELECT json_group_array(id) FROM (
			SELECT id FROM outbox
			WHERE receiver IS NULL AND status = 'delivered' AND attempt_gen IS NULL
			ORDER BY id
		)
	), '[]'),
	CAST(strftime('%s', 'now') AS INTEGER) * 1000
WHERE EXISTS (SELECT 1 FROM state WHERE key = 'steward.adopt.pre_v2_upgrade' AND value = 'true')
	AND NOT EXISTS (SELECT 1 FROM state WHERE key = 'steward.adopt.historical_ids');
DELETE FROM state WHERE key = 'steward.adopt.pre_v2_upgrade';
DELETE FROM state WHERE key = 'steward.adopt.historical_hi';
`,
	},
	{
		version: 17,
		name: "queued-run handoff persistence",
		sql: `
-- #76: a LIVE→LIVE queued-run handoff (completed run, causing successor, disposition) survives a daemon restart.
-- The process Map in the watcher is a cache; this table is the durable record. disposition is pending until confirmed
-- (wake sent, or the fire decided with no wake), or rejected-human / rejected-not-completed for a permanent skip.
-- Housekeeping prunes rows older than 30 days, including aged pending. Additive only: nothing existing changes. A build
-- that knows only migrations up to 16 refuses this database.
CREATE TABLE run_handoffs (
	server TEXT NOT NULL,
	thread_id TEXT NOT NULL,
	run_id TEXT NOT NULL,
	successor_id TEXT NOT NULL,
	disposition TEXT NOT NULL CHECK (disposition IN ('pending', 'confirmed', 'rejected-human', 'rejected-not-completed')),
	observed_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	PRIMARY KEY (server, thread_id, run_id)
);
CREATE INDEX run_handoffs_by_updated ON run_handoffs (updated_at);
CREATE INDEX run_handoffs_pending ON run_handoffs (server, disposition);
`,
	},
	{
		version: 18,
		name: "prepare-pr thread↔run links",
		sql: `
-- prepare-pr sweep: Steward (or \`chamberlain prepare-pr link\`) records which T3 thread launched a no-mistakes run.
-- Sweep emits an extra finding when the linked thread is settled but the run is still awaiting_approval / running.
-- Interim: table may be empty; parked-run findings still fire without links.
CREATE TABLE prepare_pr_links (
	thread_id TEXT NOT NULL,
	run_id TEXT NOT NULL,
	repo TEXT NOT NULL,
	started_at INTEGER NOT NULL,
	cleared_at INTEGER,
	PRIMARY KEY (thread_id, run_id)
);
CREATE INDEX prepare_pr_links_by_run ON prepare_pr_links (run_id);
CREATE INDEX prepare_pr_links_open ON prepare_pr_links (repo) WHERE cleared_at IS NULL;
`,
	},
];

// Rebuild with the original schema and all its constraints, changing only the provider enumeration.
const dispositionsSchema = BASE_MIGRATIONS.find((m) => m.version === 13)?.sql;
if (!dispositionsSchema) throw Error("missing disposition schema");
export const MIGRATIONS: readonly Migration[] = [
	...BASE_MIGRATIONS,
	{
		version: 19,
		name: "provider-neutral classifier",
		sql: `ALTER TABLE thread_dispositions RENAME TO old_thread_dispositions;
DROP INDEX thread_dispositions_by_time;
${dispositionsSchema.replace("('rules', 'jev', 'haiku')", "('rules', 'jev', 'haiku', 'model')")}
INSERT INTO thread_dispositions SELECT * FROM old_thread_dispositions;
DROP TABLE old_thread_dispositions;`,
	},
	{
		version: 20,
		name: "per-turn tool counts",
		sql: `
-- The Steward's tool calls per turn, and how many of them read another thread (t3_thread_read, peek): the verification reads a
-- digest makes it do. NULL for a turn measured before this migration.
ALTER TABLE steward_wake_usage ADD COLUMN tool_calls INTEGER;
ALTER TABLE steward_wake_usage ADD COLUMN thread_reads INTEGER;
`,
	},
	{
		version: 21,
		name: "parked wakes",
		sql: `
-- A question card in a thread the principal is driving waits for them (activeHold) instead of waking the Steward at once. It is kept as a held
-- wake with this column set: JSON {releaseAt, lastWriteAt, server, requestIds}. A parked wake is never composed into a digest; the engine's
-- tick turns it into an ordinary pending row once releaseAt has passed (or drops it when the card was answered). NULL is every held wake so far.
ALTER TABLE held_wakes ADD COLUMN parked TEXT CHECK (parked IS NULL OR json_valid(parked));
`,
	},
	{
		version: 22,
		name: "fresh wake commands",
		sql: `
-- #151: a fresh-context wake is sent as one IMMUTABLE command (T3 de-duplicates by command id). Both tables are insert-only: a row is never
-- updated. wake_command freezes everything a send is made of (thread, generation, the whole text, the news it carries, the full-rights stamp);
-- wake_command_result records what T3 proved (landed, or previously rejected). A command with no result is unresolved: its news stays claimed
-- (the held-wakes reads leave it out) and the next try sends the very same command again. Additive only; unused while freshContext is off.
CREATE TABLE wake_command (
	command_id TEXT PRIMARY KEY,
	delivery_id TEXT NOT NULL,
	seq INTEGER NOT NULL CHECK (seq >= 1),
	thread_id TEXT NOT NULL,
	gen INTEGER NOT NULL,
	text TEXT NOT NULL,
	news_ids TEXT NOT NULL CHECK (json_valid(news_ids)),
	news_row TEXT CHECK (news_row IS NULL OR json_valid(news_row)),
	stamp TEXT CHECK (stamp IS NULL OR json_valid(stamp)),
	created_at INTEGER NOT NULL,
	UNIQUE (delivery_id, seq)
);
CREATE TABLE wake_command_result (
	command_id TEXT PRIMARY KEY REFERENCES wake_command (command_id),
	outcome TEXT NOT NULL CHECK (outcome IN ('landed', 'rejected')),
	at INTEGER NOT NULL,
	-- The time of the wake's last attempt when T3's rejection was recorded. A later attempt by any other path (the webhook, while freshContext was off and the
	-- lane could write nothing) changes it, and the wake is then never given another command.
	last_attempt_at INTEGER
);
-- A wake whose commands were all proven rejected may still go by the webhook (freshContext turned off, or it does not fit). The webhook can accept a post
-- and its reply be lost, so from the moment the relay lets such a wake go that way it is never given another command: one transport after that.
CREATE TABLE wake_command_left (
	delivery_id TEXT PRIMARY KEY,
	at INTEGER NOT NULL
);
`,
	},
	{
		version: 23,
		name: "ruling scope and until-closed",
		sql: `
-- #178. scope: who a ruling reaches, 'steward' (the Steward alone, what every ruling so far has been), 'everywhere', or 'repo:<owner>/<name>'.
-- Every existing row takes 'steward', so behaviour is unchanged, and gets one history line saying so. until_closed: an issue or PR
-- ('<owner>/<repo>#<n>') the ruling lasts until; the daemon retires it as 'until-closed' once that is confirmed closed or merged.
-- The housekeeping reasons change: 'until-closed' is added and 'repeat' (declared, never produced) is taken out. Only the two triggers that
-- hold retired_reason to its values are replaced; the table is not rebuilt (see 11). A row still carrying 'repeat' could not be saved
-- again under the new triggers, so any such row first becomes a plain retirement, its reason kept in retired_why and a history line.
ALTER TABLE rulings ADD COLUMN scope TEXT NOT NULL DEFAULT 'steward'
	CHECK (scope IN ('steward', 'everywhere') OR (scope GLOB 'repo:?*/?*' AND scope NOT GLOB '*[^A-Za-z0-9._/:-]*'));
ALTER TABLE rulings ADD COLUMN until_closed TEXT CHECK (until_closed IS NULL OR until_closed GLOB '?*/?*#[1-9]*');
UPDATE rulings SET history = json_insert(history, '$[#]',
	json_object('t', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'what', 'scope steward (migration 23 added scopes; this ruling reaches the Steward alone, as before)'));
DROP TRIGGER rulings_retired_reason_insert;
DROP TRIGGER rulings_retired_reason_update;
UPDATE rulings SET retired_why = COALESCE(retired_why, 'repeat of a rule the decision rights state'), retired_reason = NULL,
	history = json_insert(history, '$[#]', json_object('t', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'what', 'retired as repeat; migration 23 keeps it retired, the reason in its note'))
	WHERE retired_reason = 'repeat';
CREATE TRIGGER rulings_retired_reason_insert BEFORE INSERT ON rulings
	WHEN NEW.retired_reason IS NOT NULL AND (NEW.retired_reason NOT IN ('superseded', 'duplicate', 'expired', 'until-closed') OR NEW.retired_how IS NOT 'retired')
BEGIN SELECT RAISE(ABORT, 'retired_reason must be superseded, duplicate, expired or until-closed, on a retired row'); END;
CREATE TRIGGER rulings_retired_reason_update BEFORE UPDATE OF retired_reason, retired_how ON rulings
	WHEN NEW.retired_reason IS NOT NULL AND (NEW.retired_reason NOT IN ('superseded', 'duplicate', 'expired', 'until-closed') OR NEW.retired_how IS NOT 'retired')
BEGIN SELECT RAISE(ABORT, 'retired_reason must be superseded, duplicate, expired or until-closed, on a retired row'); END;
`,
	},
	{
		version: 24,
		name: "reported content signature tracking",
		sql: `
-- Cross-tick "already reported" ledger on the one item system: tracks the last reported content signature
-- and timestamp separately for live vs shadow mode so unchanged items suppress per RepeatPolicy while
-- material content changes re-arm immediately.
ALTER TABLE items ADD COLUMN reported_sig TEXT;
ALTER TABLE items ADD COLUMN shadow_reported_sig TEXT;
ALTER TABLE items ADD COLUMN last_reported_at INTEGER;
ALTER TABLE items ADD COLUMN shadow_last_reported_at INTEGER;
`,
	},
	{
		version: 25,
		name: "expired Steward deliveries",
		sql: `
-- #212. expired_at: when a delivery to a retired Steward generation, never seen to be handled, was given up as too old to replay to the next
-- one (the age cutoff on a transfer, or \`steward expire\`). NULL for every row so far: not expired. The row keeps its origin.
ALTER TABLE steward_deliveries ADD COLUMN expired_at INTEGER;
`,
	},
	{
		version: 26,
		name: "allow split transfer items per original digest",
		sql: `
-- #219. A pre-existing unacknowledged multi-item digest near the 24,000-byte replay bound cannot be wrapped whole with a transfer header,
-- so it splits into several transfer_items rows sharing (from_gen, orig_outbox_id). SQLite cannot drop a UNIQUE constraint in place, so
-- rebuild transfer_items with a non-unique index on (from_gen, orig_outbox_id).
CREATE TABLE transfer_items_v26 (
	item_id TEXT PRIMARY KEY,
	from_gen INTEGER NOT NULL,
	orig_outbox_id INTEGER NOT NULL,
	root_outbox_id INTEGER NOT NULL
);
INSERT INTO transfer_items_v26 (item_id, from_gen, orig_outbox_id, root_outbox_id)
SELECT item_id, from_gen, orig_outbox_id, root_outbox_id FROM transfer_items;
DROP TABLE transfer_items;
ALTER TABLE transfer_items_v26 RENAME TO transfer_items;
CREATE INDEX idx_transfer_items_from_orig ON transfer_items (from_gen, orig_outbox_id);
`,
	},
	{
		version: 27,
		name: "wake item claims",
		sql: `
CREATE TABLE wake_item_claims (
	item_delivery_id TEXT PRIMARY KEY NOT NULL,
	wake_delivery_id TEXT NOT NULL,
	rpc_command_id TEXT REFERENCES wake_command(command_id),
	claimed_at INTEGER NOT NULL
);
CREATE INDEX wake_item_claims_by_command ON wake_item_claims (rpc_command_id);
INSERT INTO wake_item_claims (item_delivery_id, wake_delivery_id, rpc_command_id, claimed_at)
SELECT j.value, c.delivery_id, c.command_id, c.created_at
FROM wake_command c JOIN json_each(c.news_ids) j
WHERE NOT EXISTS (SELECT 1 FROM wake_command_result r WHERE r.command_id = c.command_id);
`,
	},
];
const lastMigration = MIGRATIONS.at(-1);
if (!lastMigration) throw Error("MIGRATIONS lists no migration");
export const LATEST_MIGRATION = lastMigration.version;
