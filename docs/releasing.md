# Releasing NEXORA

NEXORA uses [semantic versioning](https://semver.org/) from 2.1.0. A release is three things that
must agree: the `version` in `package.json`, a dated section in [`CHANGELOG.md`](../CHANGELOG.md),
and a `vX.Y.Z` tag with a GitHub Release.

The two older hand-made tags are not semantic versions. `Nexora-Guard` ("V.1.0.0.0") is ignored;
`v2.0` ("Patch and feature buff") counts as 2.0.0 until the first `vX.Y.Z` tag exists.

## Keep `[Unreleased]` up to date in every PR

Every PR that changes what customers see or rely on adds a line under `## [Unreleased]` in
`CHANGELOG.md`, in the right group: `### Added`, `### Security`, `### Changed` or `### Fixed`
(create the heading if it is not there yet).

- Start the entry with a bold, customer-facing headline that states the benefit, then one or two
  plain sentences. The headline becomes a bullet in the LinkedIn and X drafts.
- Describe what is in the code. Do not call anything verified unless
  `docs/verification-ledger.yaml` records it as `RUNTIME_VERIFIED`.
- Never put secrets, hostnames, database or run ids, file paths or status codes such as
  `NOT_VERIFIED` in an entry. The announcement script leaves out any entry that contains them.
- End an entry with `<!-- not-for-announcement -->` if it belongs in the changelog but not in the
  social posts (internal tooling, for example).
- Internal-only changes (docs, ledger updates, CI tweaks) need no entry.

## Cutting a release

1. **Open a PR that bumps the version and the changelog.**
   - Pick the version: patch for fixes only, minor for new features, major for breaking changes.
   - Set `"version"` in `package.json`. No lockfile change is needed; check with
     `bun install --frozen-lockfile`.
   - Rename `## [Unreleased]` to `## [X.Y.Z] - YYYY-MM-DD`, optionally add a one-sentence summary
     under it (used as the hook of the posts), and add a fresh empty `## [Unreleased]` above it.
   - Update the compare links at the bottom of `CHANGELOG.md`.
   - Preview the posts with `bun run release:announce -- X.Y.Z` and read `release-announcement.md`
     (gitignored, do not commit it). `bun run test:release` must pass.
2. **Merge the PR into `main`** and wait for the CI workflow on `main` to pass. The release
   workflow refuses a commit without a successful CI run.
3. **Run Actions → Release → Run workflow** on `main` with `version` = `X.Y.Z`. Tick `dry_run` first
   if you want to check everything without creating anything. The workflow:
   - checks out the current head of `main`;
   - fails unless `package.json` has that version, `CHANGELOG.md` has a dated `[X.Y.Z]` section,
     the version is newer than the latest release tag, and neither the tag nor a release for it
     exists;
   - fails unless the CI workflow passed for that exact commit;
   - creates the tag `vX.Y.Z` on that commit and the GitHub Release in one call (body: the
     CHANGELOG section followed by GitHub's generated notes), marked as latest;
   - attaches `release-announcement.md` to the release and keeps it as a workflow artifact.
4. **Copy the LinkedIn text** from the job summary (or the `release-announcement.md` release
   asset, which also has the X post and a newsletter blurb). Review it and post it yourself.
   Nothing is ever posted automatically.

## Announcement drafts

`scripts/release-announcement.mjs` is a fixed template; it makes no network or AI calls.

| Draft           | Limit            | Contents                                                                             |
| --------------- | ---------------- | ------------------------------------------------------------------------------------ |
| LinkedIn        | 1,300 characters | Hook (summary line), 3–5 highlights, who it's for, link to the live site, 4 hashtags |
| X / Twitter     | 280 characters   | Version line, up to 3 highlights that fit, link, 2 hashtags                          |
| Changelog blurb | 600 characters   | Version and date, summary, up to 4 highlights, for the website or a newsletter       |

Highlights are the bold headlines of the section's entries, in the order Added, Security,
Changed, Fixed. Highlights are dropped from the end until each draft fits; the script fails rather
than cut a sentence. Any entry or summary that contains a secret-looking value, a hostname other
than the public site, a UUID, a run or commit id, an environment-variable or status code, a file
path, an email address or in-progress wording is left out, and the finished drafts are checked
again before they are written.

The link is `vars.NEXORA_HOST` in the workflow, or the `Live site:` line in `README.md` when that
variable is not set. It must be a public `https` origin.

## Branch protection

`main` is not protected today (`repository_controls.main_branch_protection` in
`docs/verification-ledger.yaml`). The release workflow never pushes a commit, so it keeps working
unchanged when protection is enabled: the bump goes through a normal PR, and creating a tag on an
existing commit is not a push to `main`. If a tag ruleset is added later that restricts `v*` tags,
allow GitHub Actions to create them or the release step will be refused.

## If something goes wrong

- **A check fails:** nothing was created. Fix the cause (usually a PR to correct `package.json` or
  the changelog) and run the workflow again.
- **The release was created but the asset upload failed:** download the `release-announcement-*`
  workflow artifact and attach it to the release by hand. Do not rerun the workflow; it will
  refuse because the tag exists.
- **Wrong release:** delete the release and its tag in GitHub, fix the changelog in a PR, and run
  the workflow again. Never move a published tag to a different commit.
