# Sampo

This directory stores pending release changesets for `hog`.

Run from the repository root:

```bash
sampo add --package npm/hog --bump patch --message "Describe the change"
```

Each push to main runs `sampo release` on the `chore/release` branch and keeps one pull request, `chore(release): hog v<version>`, open with the version bump, the changelog and the consumed changesets. A team-growth member merges it, and the `Release` workflow publishes the version once someone else approves it.
Any file name works: every pending changeset goes into the next release pull request. Rename the file `sampo add` writes after the change.
A bump of `@posthog/sdk`, which brings hog its built-in API tools and skills, is an ordinary pull request with its own changeset. A change with no changeset still ships in the next release, with no changelog line. The Releases section of `README.md` says whether to bump `patch` or `minor`.

Do not run `sampo publish`, push `v*` tags or push to `chore/release` by hand.
