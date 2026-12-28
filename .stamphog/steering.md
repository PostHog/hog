hog is PostHog's command line. It runs on users' machines and in their CI, so a bad release reaches every install that upgrades. AGENTS.md holds the rules below in full.

Refuse when the diff:

- changes what `hog error-tracking` uploads (bytes, content hashes, request bodies or their order) without a passing scenario in `test/upload-hashes/`
- changes a hog-worker request or answer without raising both `PROTOCOL` in `worker/src/main.rs` and `WORKER_PROTOCOL` in `src/error-tracking/worker.ts`
- adds a `nosemgrep` marker, or loosens a rule in `.semgrep/`
- reads `process`, calls `fetch`, or prints from a command's `run`, instead of going through `ctx` and the `human` and `agent` views
- writes a token, an API key or a credential to a log, an error message, telemetry or a file outside the credential store
- starts a `hog-worker` from anywhere but next to hog's own binary, or downloads and runs code that `src/updates/` has not checked

Point out, without refusing:

- a user-visible change with no changeset in `.sampo/changesets/`, or a changeset whose sentence does not tell users what changed
- agent output (`-o json`) that is not one JSON value on stdout, or human output that prints notes before the result
- a list command that reads more than one page, or a new error without a stable `code` and a `hint` that names the next step
- user-facing text in title case or with an em dash

team-error-tracking owns the upload code in `src/error-tracking/`, `src/commands/error-tracking/`, `worker/` and `test/upload-hashes/`, with team-growth. team-growth owns the rest.
