# Staged patch for #181 — make the Pages deploy job re-run-safe

The bot identity cannot push commits touching `.github/workflows/**` (GitHub App
`workflows` permission), so the fix is staged here as ordinary files for a
maintainer to apply. Nothing under `patches/` is meant to land on `main`.

- **Base**: `416c7f9` (`main`, #174 deps-only bump)
- **Fix commit**: `06db4be` on the bot's local branch `fix/181-pages-deploy-rerun-safe` (never pushed)
- **Files**
  - `181-ci.yml.patch` — `git format-patch` of the fix commit
  - `181-ci.yml.full` — the complete resulting `.github/workflows/ci.yml`

## Apply (pick one)

```bash
# (a) keeps the commit and its message
git checkout main && git pull
git am patches/181-ci.yml.patch

# (b) working tree only, your own commit message
git checkout main && git pull
git apply patches/181-ci.yml.patch
```

Sanity check before pushing (expect no output):

```bash
diff <(git show HEAD:.github/workflows/ci.yml) patches/181-ci.yml.full
```

## What it changes (`.github/workflows/ci.yml` only, +54/-0)

- `deploy` job `permissions`: `+ actions: write` (list + delete this run's artifacts).
- New pre-upload step **Sweep Stale Pages Artifacts** — deletes this run's existing
  `github-pages` artifacts (`continue-on-error: true`, best-effort self-heal).
- New post-upload step **Wait for Artifact Visibility** — polls
  `GET /repos/{repo}/actions/runs/{run_id}/artifacts?name=github-pages` until exactly one
  is visible, bounded 30 s / 2 s; fails loudly on timeout or count > 1 (no `continue-on-error`).

Verified locally: YAML parses (js-yaml), every `run:` block passes `bash -n`, step order is
sweep -> upload -> poll -> deploy-pages.

## Verification after landing on `main` (ticket acceptance)

1. The push run is green including **Landing & Deployment**.
2. **Re-run failed jobs** on that same run at least once (this is what exercises the sweep
   path). Expected in the deploy job log:
   - sweep step: `deleting stale github-pages artifact <id>` (or `no stale github-pages artifacts on this run` on a first attempt),
   - poll step: `github-pages artifact visible`,
   - nowhere: `No artifacts named "github-pages"` or `Multiple artifacts named "github-pages"`.
3. Production site serves the new build (post-landing E2E green).
