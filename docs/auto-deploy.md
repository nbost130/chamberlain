# Deploying a source install on merge

A source install (the checkout that `chamberlain.service` and `chamberlain-web.service` run from with `bun`) can deploy itself whenever
its branch moves: `scripts/auto-deploy.ts`, run every two minutes by a systemd user timer. A standalone binary or a Homebrew install
does not use it.

## What one run does

1. **Nothing**, if `origin/<branch>` is where the checkout already is. It only runs `git fetch`.
2. **Refuses** the commit if the checkout has local changes, if the branch is not a fast-forward of the checkout, or if the commit
   raises `SCHEMA_VERSION` (`src/core/store/schema.ts`). A schema rise rewrites the versioned config files, which the old build then
   refuses to read, so no rollback could undo it: deploy that commit by hand, as [COMPATIBILITY.md](COMPATIBILITY.md) describes.
3. **Waits on CI.** It reads the GitHub check runs for that exact commit (the repository is public, so no token is needed). It reads
   every page of them and uses the latest run of each check, so a re-run that passed supersedes the run that failed. It waits while
   any check is running, none is reported, or the list is shorter than GitHub's count; deploys nothing if GitHub cannot be read; and
   refuses the commit if any check failed.
4. **Backs up the ledger.** A `VACUUM INTO` copy of `chamberlain.db` goes to `backup-pre-deploy/` in the state directory. The newest
   five are kept (`--keep`, at least 1; the copy just taken is always kept). If the copy cannot be made, the commit is refused before
   anything stops.
5. **Deploys in the documented order** ([COMPATIBILITY.md](COMPATIBILITY.md), "Deploy order"): it stops the page and the daemon and
   checks that each is down, moves the checkout to the commit, runs `bun install --frozen-lockfile` only if `bun.lock` or
   `package.json` changed, then starts the daemon (it migrates) and the page. Each unit gets the settle time (`--settle`, 10 s) and must
   be active with no restart counted. The page must then answer at `/api/queue` on config.json's `web` address (`--page` overrides it;
   a 401 means it is serving), and every unit is checked again after that, so one that fell over while the page came up counts.
6. **Rolls back an unhealthy deploy** to the previous commit, in the same order. It reads the migration version only once every unit
   is down, so a migration that finishes as the daemon stops is seen. If a migration ran, the ledger is restored from the backup and
   the migrated file, with its `-wal` and `-shm`, is moved to `failed-deploy-<time>/`. Nothing is deleted, but every wake, claim and
   answer recorded between the backup and the rollback is in that moved copy, not in the restored ledger. A unit that will not stop
   fails the run before anything is checked out or restored, and the units are started again on the commit they were on.

A refused, rolled-back or failed commit makes the run exit 1 **once**, so the unit's `OnFailure` alert fires once. That commit is
recorded in `auto-deploy.json` beside the ledger and is never tried again. The next commit on the branch is judged on its own. A lock
(`auto-deploy.lock`, an `flock` released however the run ends) keeps a run by hand and the timer from overlapping.

The deploy under way is written to `auto-deploy.json` before anything stops. A run killed mid-deploy (a reboot, the unit's timeout)
leaves it there, and the next run finishes the job: it keeps the new commit if the checkout reached it and everything comes up
healthy, and rolls back otherwise, so the units are not left down.

The health check counts the restarts systemd makes while a unit settles, so keep each unit's `RestartSec` at a few seconds or more
(the units in `deploy/systemd/` use 30). A unit that crashed and came back before the deployer first sampled it would look
healthy.

## Turning it on and off

Copy the units first, then change the **installed** copy, never the tracked file: an edit in the checkout is a local change, and the
deployer refuses to deploy over one.

```
cp deploy/systemd/chamberlain-deploy.service deploy/systemd/chamberlain-deploy.timer ~/.config/systemd/user/
systemctl --user edit chamberlain-deploy.service
```

In the drop-in, set `WorkingDirectory=` to the checkout your units run from if it is not `~/chamberlain`, and add your alert under
`[Unit]` (`OnFailure=alert-on-failure@%n.service`, for example). Without an alert, a refusal or a rollback shows only in the journal.
Then:

```
systemctl --user daemon-reload && systemctl --user enable --now chamberlain-deploy.timer
```

- **Off:** `systemctl --user disable --now chamberlain-deploy.timer`. Deploy by hand as before.
- **See what it would do:** `bun scripts/auto-deploy.ts --dry-run`, from the checkout. It runs `git fetch`, which moves
  `origin/<branch>`, and changes nothing else.
- **What it did:** `journalctl --user -u chamberlain-deploy.service`.
- **Try a refused commit again** (after fixing what refused it): delete its line from `auto-deploy.json`.
