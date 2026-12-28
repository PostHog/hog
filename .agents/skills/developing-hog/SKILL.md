---
name: developing-hog
description: >
    Changes hog, PostHog's command line, and hog-worker, the Rust program in `worker/` that does the
    file work of `hog error-tracking`. Use before writing, fixing, or reviewing any code in this
    repository: commands, output, errors, login and credentials, CI tokens, query, endpoints, schema,
    setup, skills, updates, symbol and source map uploads (dSYM, Hermes, ProGuard), hog-worker and its
    protocol, releases and changesets. Carries the upload hash rules, the test and lint commands, the
    changeset rules, and what a pull request shows. Trigger terms: hog, hog-worker, bun, cargo,
    defineCommand, runHog, upload.ts, upload golden, content_hash_mismatch, sampo changeset, release.
---

# Developing hog

Read `AGENTS.md` before the first edit. It holds the layout, the steps to add a command, and the rules for output, errors, typed boundaries, hog-worker and its protocol.
This skill adds the workflow around them: what to check before you change uploads, how to test, how a change ships, and what the pull request shows.

## Uploads must keep their hashes

PostHog stores a content hash for each chunk ID, and a project uploads the same chunks again from later builds.
hog must keep sending the same bytes, content hashes and requests for the same files, or the second upload fails with `content_hash_mismatch`.
`test/upload-hashes/` guarantees that: it compares every upload with a recorded golden.

- Read `test/upload-hashes/README.md` before changing anything that reaches an upload. The goldens there are the reference: an upload change that breaks one is a bug in the change, not in the golden.
- Some symbol code in `worker/src/` is a copy, and each copied file names its `cli/` source in its first comment. `worker/src/` is the only copy that changes. Don't port a change back.
- A crate that decides a written byte, such as `sourcemap` or `posthog-symbol-data`, is pinned with `=` in `worker/Cargo.toml` to its version in `test/upload-hashes/recording-cli.Cargo.lock`, and `test/upload-hashes/worker-pins.test.ts` fails when they differ. Keep those pins. Raising one changes what hog uploads, so it needs team-error-tracking's and team-growth's agreement first.
- A new artifact type or flag that the recording CLI also has adds scenarios recorded with it. That CLI is frozen, so it never gains a new one.

Stamphog never approves a change to an existing golden or pin: a person reviews it.

## Test

```sh
bun install
bun run unit        # builds hog-worker, then runs every test. Needs a Rust toolchain
bun run typecheck
bun run format      # CI fails on code that isn't formatted
bun run lint
bun test src/commands/query   # one folder, once hog-worker is built

# hog-worker, from worker/
cargo fmt -- --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
```

`cargo test` checks the container goldens. hog's tests and `test/upload-hashes/` run the worker through the real CLI, so a worker change is tested there too.
Tests drive the real CLI with `runHog` from `src/testing.ts`. Its `respond` option fakes PostHog and object storage, so a test can cover a failure without a server.
Use `/writing-tests` before you add or change a test.

After changing what `hog setup` prints or which skills it offers, run the agent evals in `evals/` (see its README).

## Ship a change

Every user-visible change needs a sampo changeset. The "Releases" section of `CONTRIBUTING.md` has the whole flow.

```sh
sampo add --package npm/hog --bump patch --message "Describe the change for users"
```

- Rename the file sampo writes after the change, as in `.sampo/changesets/query-run-wait.md`.
- The sentence tells users what changed, in their words, following `/writing-user-facing-copy`.
- Bump `minor` for a new command or a new capability users can see, and `patch` for anything else.
- Tests, docs and CI changes need no changeset. They ship in the next release with no changelog line.
- A bump of `@posthog/sdk`, which brings hog its API tools and skills, is an ordinary pull request that changes `package.json` and `bun.lock`, with its own changeset.
- Don't push to `chore/release`, push `v*` tags, or run `sampo publish`. The release workflows do that.

## Show the terminal in the PR

A PR that changes what hog prints, asks or exits with shows it in the description.
Add a mockup of the terminal for each case that changed: success, each error, and each prompt, as a person at a terminal sees it.
When agent output (`-o json`) changed, show that too.

- Copy the mockup from a real run, such as `bun run hog <command>`. Write one by hand only for a state you can't reach locally, and say which.
- Put each in a `console` code block that starts with the command, and give the exit code when it isn't 0.
- Every new error code, and every case a review fix adds or changes, gets its mockup in the same push.
- Reviewers judge wording, order and hints from the mockup, so they don't have to check out the branch to see what users get.

## Before you report done

- `bun run unit`, `bun run typecheck`, `bun run format:check` and `bun run lint` pass, `test/upload-hashes/` is green, and the worker's `cargo fmt`, `cargo clippy` and `cargo test` pass when `worker/` changed.
- A user-visible change has a named changeset.
- The PR description follows `.github/pull_request_template.md` and shows the terminal for each changed case.
- The PR title is a conventional commit, such as `feat(query): wait for a running query`.
