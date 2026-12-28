# Deploying a source install on merge

A source install (the checkout that `chamberlain.service` and `chamberlain-web.service` run from with `bun`) can deploy itself whenever
its branch moves: `scripts/auto-deploy.ts`, run every two minutes by a systemd user timer. A standalone binary or a Homebrew install
does not use it.

## What one run does

1. **Nothing**, if `origin/<branch>` is where the checkout already is. It only runs `git fetch`.
2. **Refuses** the commit if the checkout has local changes, or if the branch is not a fast-forward of the checkout.
3. **Waits on CI.** It reads the GitHub check runs for that exact commit (the repository is public, so no token is needed). It waits
   while any is running or none is reported, deploys nothing if GitHub cannot be read, and refuses the commit if any check failed.
4. **Backs up the ledger.** A `VACUUM INTO` copy of `chamberlain.db` goes to `backup-pre-deploy/` in the state directory. The newest
   five are kept (`--keep`).
5. **Deploys in the documented order** ([COMPATIBILITY.md](COMPATIBILITY.md), "Deploy order"): it stops the page and the daemon, moves
   the checkout to the commit, runs `bun install --frozen-lockfile` only if `bun.lock` or `package.json` changed, then starts the daemon
   (it migrates) and the page. Each unit gets the settle time (`--settle`, 10 s) and must be active with no restart counted. The page
   must then answer (`--page`; a 401 means it is serving).
6. **Rolls back an unhealthy deploy** to the previous commit, in the same order. If a migration ran, the ledger is restored from the
   backup and the migrated file, with its `-wal` and `-shm`, is moved to `failed-deploy-<time>/`. Nothing is deleted, but every wake,
   claim and answer recorded between the backup and the rollback is in that moved copy, not in the restored ledger.

A refused, rolled-back or failed commit makes the run exit 1 **once**, so the unit's `OnFailure` alert fires once. That commit is
recorded in `auto-deploy.json` beside the ledger and is never tried again. The next commit on the branch is judged on its own. A lock
(`auto-deploy.lock`) keeps a run by hand and the timer from overlapping.

## Turning it on and off

Edit the paths and the page address in `deploy/systemd/chamberlain-deploy.service`, then:

```
cp deploy/systemd/chamberlain-deploy.service deploy/systemd/chamberlain-deploy.timer ~/.config/systemd/user/
systemctl --user daemon-reload && systemctl --user enable --now chamberlain-deploy.timer
```

- **Off:** `systemctl --user disable --now chamberlain-deploy.timer`. Deploy by hand as before.
- **See what it would do:** `bun scripts/auto-deploy.ts --dry-run`, from the checkout. It changes nothing.
- **What it did:** `journalctl --user -u chamberlain-deploy.service`.
- **Try a refused commit again** (after fixing what refused it): delete its line from `auto-deploy.json`.
