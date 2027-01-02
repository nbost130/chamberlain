# Chamberlain

Chamberlain watches your coding-agent threads and wakes one of them, the **Steward**, only when something needs it; whatever the Steward
cannot decide goes to you on a **decision queue**. It runs with [T3 Code](#your-first-wake), or with
[Claude Code and the Claude Desktop app](#using-chamberlain-with-claude-code-or-the-claude-desktop-app) alone.

- **No model calls while threads work.** Plain code does the watching, so the Steward spends tokens only when it is woken. (One optional
  feature, the idle-thread classifier, can ask a small model to sort idle threads; it is off by default: [configuration](docs/CONFIGURATION.md#the-idle-thread-classifier).)
- **A wake is not lost.** Each one is written to the database with a fixed id and sent at least once, a crash included; the Steward
  ignores a repeat by its id.
- **The authority is in your words.** The Steward's decision rights are a file you write, repeated in every wake, and nothing becomes a
  standing rule until you confirm it.

## Install

You need either a T3 Code server on the machine and its `t3` command, or Claude Code. Today, install from source with [Bun](https://bun.sh) 1.4 or newer:

```sh
git clone https://github.com/nbost130/chamberlain && cd chamberlain && bun install
bun src/cli.ts --version
```

Wherever this README says `chamberlain <command>`, run `bun src/cli.ts <command>` (or `alias chamberlain='bun '"$PWD"'/src/cli.ts'`).
[CONTRIBUTING.md](CONTRIBUTING.md) has the rest of working from a checkout.

**From the next release**, the same command will come two other ways, with no Bun and no checkout:

```sh
brew install nbost130/tap/chamberlain
```

or a standalone binary from the [releases page](https://github.com/nbost130/chamberlain/releases): pick
`chamberlain-<version>-<os>-<arch>.tar.gz` for `linux-x64`, `linux-arm64`, `darwin-arm64` or `darwin-x64`, check it against `SHA256SUMS`,
and put the `chamberlain` inside on your `PATH`:

```sh
sha256sum -c --ignore-missing SHA256SUMS      # macOS: shasum -a 256 -c --ignore-missing SHA256SUMS
mkdir -p ~/.local/bin
tar -xzf chamberlain-<version>-<os>-<arch>.tar.gz && install chamberlain ~/.local/bin/
chamberlain --version
```

The macOS binaries are not notarized. If Gatekeeper stops one that a browser downloaded, run `xattr -d com.apple.quarantine chamberlain`.

## Your first wake

**1. Configure and start the Steward.** Make the two directories private. Configure the server, its existing operate-token grant and `models.steward` in `config.json` using [model configuration](docs/MODELS.md). Run `chamberlain models selection steward`; use its `launch.environmentId` and exact `launch.modelSelection`, including all options, with T3's existing launch tool and a project on that environment. A failed preflight or unavailable destination stops setup, with no alternate machine or model. Use the first message printed below for that launch. The Steward then creates its wake webhook and registers itself.

```sh
umask 077 && mkdir -p ~/.config/chamberlain ~/.local/state/chamberlain
chamberlain brief start
```

**2. Give the daemon a read-only token, and write your rules.** The token can read threads and nothing else. The rules are what the
Steward may decide and what it must ask you, in your own words; start from [`examples/decision-rights.md`](examples/decision-rights.md).

```sh
install -d -m 700 ~/.config/chamberlain ~/.config/chamberlain/secrets
chamberlain tokens renew
$EDITOR ~/.config/chamberlain/decision-rights.md
```

The command issues a read-only token with a `3650d` lifetime and writes it with mode `0600`. Set `tokenMaxAgeDays` to `3645` on the server entry for this lifetime, or set `autoRenewTokens` to `true` to use that threshold and renew on HTTP 401. See [server configuration](docs/CONFIGURATION.md).

**3. Configure each pinned thread's model.** In the same `config.json`, select its provider instance, model and supported options under `models.steward`, `models.decisions` and, if used, `models.desk`. Selection needs an existing operate-token grant for the configured server, separate from the watcher's read-only token. Follow [model configuration](docs/MODELS.md) for the schema and capability limits. On an upgraded installation, `chamberlain models import <server>` preserves the threads' existing selections; upgrade every process sharing the configuration before importing.

**4. Run the daemon, and send one test wake.**

```sh
chamberlain daemon                     # with Homebrew: brew services start chamberlain
chamberlain debug synthetic-wake       # queues one wake; the running daemon sends it and the Steward answers it
```

To watch without sending anything first, run `CHAMBERLAIN_DRY=1 CHAMBERLAIN_VERBOSE=1 chamberlain daemon`. The page where you answer the
Steward's questions is `chamberlain web`; [docs/CONFIGURATION.md](docs/CONFIGURATION.md) says how to set it up. The page serves nothing without its
key (a random token made on first start): `chamberlain web link` prints the link to open once on each of your devices, and
[docs/web-access.md](docs/web-access.md) covers rotating it and upgrading an install that had no key.

## Using Chamberlain with Claude Code or the Claude Desktop app

No T3 Code and no token. Chamberlain reads the session transcripts Claude Code writes, from the `claude` CLI and from the Desktop app's
Code tab alike, and wakes the Steward by resuming one session of its own with `claude -p --resume`. You need the `claude` command on the
machine, signed in. Install Chamberlain from source as [above](#install); the released builds do not have this adapter yet.

**1. Configure.** Pick the Steward's session id now and put it in `config.json`:

```sh
umask 077 && mkdir -p ~/.config/chamberlain ~/.local/state/chamberlain
id=$(uuidgen | tr A-Z a-z)
cat > ~/.config/chamberlain/config.json <<EOF
{ "schemaVersion": 1,
  "threads": { "steward": "$id" },
  "servers": [ { "name": "mac", "adapter": "claude-code" } ] }
EOF
$EDITOR ~/.config/chamberlain/decision-rights.md      # mode 0600; start from examples/decision-rights.md
```

A server of this kind has two keys of its own, both optional: `claudeBin` (default `claude`, found on `PATH`; give the full path that
`command -v claude` prints when the daemon runs under launchd or systemd) and `projectsDir` (default `~/.claude/projects`).

**2. Install the hooks.** Without them Chamberlain still sees turns start, finish, fail and ask a question, but not a session waiting at a
permission prompt. The first command only prints what it would add to `~/.claude/settings.json`. The second merges it in, keeps your other
settings and hooks, and copies the file as it was beside it.

```sh
chamberlain hook install
chamberlain hook install --write
```

**3. Start the Steward**, once and interactively, in a directory of its own, so you can answer the trust and permission prompts:

```sh
mkdir -p ~/chamberlain-steward && cd ~/chamberlain-steward
claude --session-id "$id" "$(chamberlain brief start)"
```

A wake runs with nobody there to approve anything: whatever the Steward has not been allowed is refused. It needs its Chamberlain commands,
so allow those for this directory when Claude Code asks, then exit the session. A wake carries text from your other sessions, and whatever
the Steward is allowed runs with no one watching, so keep that list short. That includes rules and a permissive default permission mode in
your own `~/.claude/settings.json`, which apply to wakes too.

**4. Run the daemon, and send one test wake.**

```sh
chamberlain daemon                                  # and `chamberlain web` for the decision-queue page
chamberlain note --from test 'synthetic wake'       # in another terminal, a minute later
```

A note is news, so it waits `wakeDebounceMs` (3 minutes) for company before it wakes the Steward.

**Reading along.** `claude --desktop --resume <id>` opens the Steward in the Desktop app (`claude --resume <id>` in a terminal). **Treat it
as read-only, and never type in it while a wake is running**: two writers on one session can lose messages. For the same reason, do not
restart the daemon in the middle of a wake. To tell the Steward something, use `chamberlain note` or answer on the queue page.

**What differs from T3.**

- Chamberlain cannot send into your other sessions or answer their prompts, and the page does not mirror them.
- Every top-level session that finishes a turn is reported, including `claude -p` runs of your own scripts and hooks. One that runs during
  every Steward turn (a `Stop` hook that calls `claude -p`, say) wakes the Steward again each time, without end: give such a command
  `--no-session-persistence`. To ignore a session you keep, list its id under `exclude` in `config.json`.
- A new question is not posted into a chat: it waits on the queue page, and `alertCmd`, if set, is told.
- There is no model selection (`chamberlain models`), Alert Desk, automatic hand-off or context-size check for the Steward.

## How a wake travels

```mermaid
flowchart LR
  subgraph T3["T3 Code server"]
    SS["shell stream<br/>(read-only token)"]
    WH["scheduled-task webhook"]
    ST(["Steward thread"])
  end

  SS -->|thread.updated| DEC["pure rules, no model"]
  DEC -->|needs input / failed / turn ended| GATE{"Steward<br/>busy?"}
  GATE -->|idle| POST["outbox row<br/>(the daemon's relay POSTs it)"]
  GATE -->|busy| HOLD["held, then one digest"]
  HOLD --> POST
  POST -->|"POST {deliveryId, message}"| WH
  WH --> ST

  ST -->|"chamberlain ask '&lt;json&gt;'"| Q[("chamberlain.db")]
  Q --> PAGE["decision-queue page<br/>(loopback / Tailscale only)"]
  PAGE -->|you answer| CLAIM["one claim per question"]
  CLAIM -->|"answer wake row"| POST
```

Command approvals, secret requests and machine-link requests never take this route: the daemon records them, the page lists them, and
nobody is woken. [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) has the layers, and [docs/DELIVERY.md](docs/DELIVERY.md) the delivery rules.

## Rulings

A ruling is a standing decision of yours that the Steward cites by its ID instead of asking you again. Nothing becomes one until you
confirm it: the Steward may only propose, and a question can carry a `proposedRuling` you save with one tick as you answer, on the full
page or on each item of Accept all. A tick in the Decisions view only proposes it, at the wording and scope you picked there (that view's
key is copied into the thread, where builders can read it): it is in force once you Confirm it on the full page. One table holds them (`chamberlain ruling list`, the rulings page).

- **Scope** says who a ruling binds: the Steward alone (the default), one repository's builders and butlers too, or every agent
  (`everywhere`). Widening is your act only (a tap, or your quoted words in chat); the Steward may propose or narrow a scope, never widen
  one, and the Decisions view only proposes, at any scope. A builder's brief carries `chamberlain rulings --for <owner/repo> --render`,
  read from the same table, so nothing is copied into another file.
- **Lifetime**: `expires` (a date), `until` (a note only a person can judge), and `untilClosed` (`owner/repo#n`): the daemon retires the
  ruling once that issue closes or that PR merges, and keeps it in force, with an alarm, when GitHub cannot be read.
- **The auto-offer** (`rulings.autoOffer`, off by default) asks the idle-thread classifier's provider whether words you wrote in a note, a
  Direction or chat state a lasting rule, and files a question that can wait if so. It never saves a ruling.

[docs/CONFIGURATION.md](docs/CONFIGURATION.md#rulings-the-auto-offer) has the settings and commands.

## Design choices

- **T3's database is read read-only, and only for versions it was tested against.** T3 has no supported "is this thread busy?" call, so
  the adapter reads its state database; outside the tested range it warns, and a table that changed reads as busy rather than guessed
  at ([docs/upstream-asks.md](docs/upstream-asks.md) lists the API that would replace it).
- **A wake is an outbox row.** It is written in the same transaction as what caused it and sent by one relay, so a crash can neither lose
  it nor make a second, different one.
- **One adapter seam.** Everything specific to a backend is in its folder (`src/adapters/t3/`, `src/adapters/claude-code/`) behind a small
  contract, and a test fails if anything outside `src/adapters/` but the registry imports one, so another backend is a new folder
  ([docs/ADAPTERS.md](docs/ADAPTERS.md)).
- **Bun only.** State is one `bun:sqlite` file, the page is `Bun.serve`, and Bun compiles the whole thing to one binary: no Node build,
  native addon or second service to install.
- **One config file, one folder of secrets.** Settings are in `config.json`; a token or webhook URL is a file in `secrets/` that must be
  mode 0600, because it can read or wake every thread, so Chamberlain refuses to start on one that is looser, instead of warning.

## Documentation

| | |
| --- | --- |
| [docs/CONFIGURATION.md](docs/CONFIGURATION.md) | `config.json`, `secrets/`, the state directory, environment variables and commands |
| [docs/config-migration.md](docs/config-migration.md) | Upgrading from the file-per-setting layout: where every old file and variable went |
| [docs/SECURITY.md](docs/SECURITY.md) | What the daemon and the page can do, and what they refuse |
| [docs/web-access.md](docs/web-access.md) | The page's key: getting a link, rotating it, and upgrading an install that had none |
| [docs/auto-deploy.md](docs/auto-deploy.md) | A source install that deploys itself on merge: green CI only, rolled back if unhealthy |
| [docs/DELIVERY.md](docs/DELIVERY.md) | The outbox, the relay, retries and dead letters |
| [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md) | The T3 versions it is tested against, what it relies on, known limits |
| [docs/alert-desk.md](docs/alert-desk.md) | The optional desk that explains your monitoring alerts |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [docs/ADAPTERS.md](docs/ADAPTERS.md), [docs/GLOSSARY.md](docs/GLOSSARY.md), [docs/ROADMAP.md](docs/ROADMAP.md) | How it is built, how to write an adapter, what each name means, what is next |
| [CONTRIBUTING.md](CONTRIBUTING.md), [CHANGELOG.md](CHANGELOG.md) | Developing it, and what changed |

MIT licensed: see [LICENSE](LICENSE).
