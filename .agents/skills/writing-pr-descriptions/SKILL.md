---
name: writing-pr-descriptions
description: >
    Shapes a hog PR body so a reviewer understands the problem and the change in seconds. Use ALWAYS
    before writing or editing a PR description, before `gh pr create` or `gh pr edit --body`. Leads
    Problem with who is affected and what is wrong for them, taken from a source and never invented,
    then Changes with what a person now sees, including terminal mockups for changed output. Keeps
    the body standing alone without the diff, aims for 150 words, one fact per bullet, sentences
    under 25 words, active voice, and links evidence instead of asserting it. Not for commit messages
    or user-facing copy (see `/writing-user-facing-copy`).
---

# Writing PR descriptions

A reviewer scans a description in seconds and decides where to spend attention.
Start from `.github/pull_request_template.md` and keep every `##` heading it has, in its order. A section you have nothing for gets `- None.`

Work in five passes.

## 0. Keep what the body already holds

`gh pr edit --body` replaces the whole body. Read the current one first and edit it:

```sh
gh pr view <number> --json body --jq .body > pr-body.md
# edit pr-body.md
gh pr edit <number> --body-file pr-body.md
```

Carry over every image, link, ticked box and note a person added.

## 1. Lead with the need

- Line 1 of Problem says who is affected and what is wrong for them today, such as "Agents that run `hog query run` on a slow query get no result and no way to resume it."
- Problem stays true if the author picks a different solution. "hog has no `--wait` flag" is a solution with a "not" in it.
- Take the need from a source: the request, an issue, a thread. When no source gives it, say so in one line. Never invent an actor, a cost or a frequency.
- The first bullet of Changes is the change itself, as the user sees it. Renames and mechanical edits go last, marked as mechanical.

## 2. Route each fact to a form

| The fact                                    | The form                                                             |
| ------------------------------------------- | -------------------------------------------------------------------- |
| Changed output, prompt, error or exit code  | A `console` block per case, copied from a real run (`bun run hog …`) |
| Changed agent output                        | The `-o json` output in a `console` block                            |
| A new flow across hog, PostHog and a worker | A Mermaid `sequenceDiagram`, before and after                        |
| Several values compared on the same axes    | A table                                                              |
| Long test output                            | A `<details>` block                                                  |

## 3. Cut

- Keep why the change is needed, what it does, the alternative you rejected, and what to watch after release.
- Delete narration of the diff file by file, process narration ("then I ran…"), restatements of the title, and claims CI already makes ("tests pass").
- Aim for 150 words or fewer, not counting headings, code blocks, diagrams and `<details>` blocks. Count with `uv run .agents/skills/writing-pr-descriptions/scripts/count_words.py pr-body.md`.
- Over 150 after cutting usually means the PR does two things. Suggest splitting it to the person who directed the work.
- Link the evidence for anything you ran or measured, and say what you did not check.

## 4. Shape what survives

1. One fact per bullet, with the subject that carries it first.
2. Sentences under 25 words, active voice, simple tenses.
3. The same word for the same thing every time. Keep the articles.
4. No idioms, jokes or em dashes. Sentence case for headings.
5. The subject is the change, never its author: no "I", "me" or "my". Authorship goes in Agent context.

## 5. Check

Read only the title, the first line of Problem and the first bullet of Changes. You should know who is affected, what is wrong, and what the PR does about it, without a file path or a symbol.
Then check:

- Every changed output case has its terminal mockup.
- The Changeset section names the file, or says none and why.
- Agent context names the exact model and the skills used. "Driver checked" holds only what the person who directed the work said they checked.
- Nothing in the title or body names an internal customer, incident, Slack quote or credential. This repository is public.
