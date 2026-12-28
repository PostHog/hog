---
name: writing-tests
description: >
    Gates whether a new test should exist in hog and keeps it cheap and honest. Use before any change
    to what a Bun test or a hog-worker cargo test asserts or sets up, down to one fixture or one
    assertion added to an existing block. Every test catches a realistic regression no existing test
    catches; extend the nearest test with your case; drive the real CLI with runHog and assert what a
    caller observes (output, exit code, requests, files); break the guarded line and watch the test go
    red. Covers runHog and its fakes, temporary folders for error tracking, upload goldens, and
    determinism (no sleeps, no real network, no unpinned dates).
---

# Writing tests worth keeping

## The gate

Answer questions 1 and 2 in one sentence each before you write the test, and question 3 before you commit it.
A question you can't answer stops the test.

### 1. Does it earn its place?

> **What realistic regression does this test catch that no existing test already catches?**

Name the bug, the code path, and the input that would break it.
"Increases coverage" and "the function exists" are not answers.
A good answer sounds like _"if `hog query run` stops passing `--limit` to PostHog, this fails"_ or _"a 403 on upload start used to print a stack trace; this locks in the hint."_

### 2. Where does it go?

Find the test that covers the nearest behavior, usually in `src/commands/<group>/<group>.test.ts`, and answer:

> **Why can't this be a case in that test?**

When your case is a variation of that behavior, add a `test.each` row or a case to the existing `describe`.
Write a standalone test only when the setup differs, the behavior belongs to a different unit, or no relevant test exists.
Extending adds your case, not the neighbor's habits: when the nearest test spies on an internal helper, give your case real input and assert an outcome.

### 3. Does it go red?

Break the line the test guards: drop the condition, flip it, or return early.
Run the test, and watch it fail for the reason you named in question 1. Then restore the line.
For a bug fix, the code before the fix is the broken line.
A test that stays green guards nothing: rewrite it to assert an outcome, or delete it.

## What counts as an outcome

A test runs hog the way a caller does and asserts what that caller sees:

- the exit code, compared with the named constant from `@/core/errors` (`EXIT_SUCCESS`, `EXIT_USAGE`, `EXIT_NEEDS_PERSON`), never a bare number
- the agent output, through `result.json()`, or the human output a person reads
- the error's stable `code` and its hint
- the requests hog sent, from `result.requests`: URL, method, headers and body
- the files a command wrote or changed

A call to your own helper, its call count, or its arguments is not an outcome.

## How hog tests run

- `runHog(argv, options)` from `src/testing.ts` runs the real command tree with a fake runtime: no process, no network, no keychain.
- `respond` answers every request hog sends, so a test can return a 403, a slow reply (`delayMs`) or a malformed body from PostHog or object storage. Without it every request gets HTTP 500. Return the real response shape PostHog sends, so the test also checks the parsing.
- `env` sets the environment, such as an agent variable (`CLAUDECODE: '1'`) to get agent output, or CI variables for `src/ci/`.
- `files`, `stdin`, `answers` (prompt answers, in order) and `keychain` set up what the command reads. `TEST_CREDENTIALS` stands in for a login. Never put a real token in a test or a fixture, even an expired one.
- Code under `src/error-tracking/` walks real folders and hog-worker reads real files, so those tests write to a temporary folder and remove it afterwards.
- `test/upload-hashes/` guarantees that a change doesn't break the hashes hog uploads. A new upload scenario is recorded with the recording CLI its README names, never written from hog's own output. Read `test/upload-hashes/README.md` first.
- hog-worker's own tests are `cargo test` in `worker/`. Prefer a hog test through `runHog` for anything a command does, and a worker test for byte-level behavior of one request.

## Tests that guard nothing

- **Library behavior.** That zod parses a schema, that commander splits options, that `fetch` sends a body.
- **Change detectors.** Asserting which internal functions ran, in what order. They fail on every refactor and catch no bug.
- **Near-duplicates.** Ten tests on the same path with different data are one `test.each`.
- **Coverage-chasing.** An uncovered line is information. When the coverage report is the only reason to test a branch, the branch probably needs no test, or it is dead code to delete.
- **Source scraping.** A test that reads another file's source with a regex. Give both sides one source of truth instead.

## Determinism

- No `setTimeout` waits or fixed sleeps. The fake runtime has its own clock: `now` sets when the run starts, and a reply's `delayMs` arrives that much later on it.
- No real network. Every request goes through `respond`, and a request it does not answer gets HTTP 500, never a live call.
- An absolute date is a time bomb when the code compares it with now, such as a token expiry or the daily update check. Write it relative to the run's `now`, which defaults to 2026-01-01, rather than to the wall clock.
- Pass a time budget the code reads from config explicitly, large enough that it cannot bind, so the test does not measure how fast the CI runner is.
- Tests pass in any order and alone. Each sets up the state it reads.
- Never commit `test.only`. A skipped test carries a reason and a linked issue, or it is deleted.

## Shape

- Put a blank line between the phases of a test: setup, the run, the assertions.
- Name values the test compares against, such as exit codes and URLs, as constants rather than repeating literals.
- Assert the whole agent output object when it is small, with `toEqual`, so a new field shows up in the diff of a failing run.

## Before you open the PR

Under "How did you test this code?" in the PR, write one line per group of tests: the regression it catches, the nearest existing test you checked, and why it could not be extended.
If you can't write that line, the test does not belong in the PR.
