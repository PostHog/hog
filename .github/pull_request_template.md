<!-- This has to stand on its own: a reader who opens no files should still know why the PR is necessary and what it does. Aim for 150 words or fewer. Diagrams, code blocks and <details> blocks do not count. A section you have nothing for gets one bullet: "- None." -->

## Problem

<!-- First line: who is affected and what is wrong for them today. A fix says what breaks; a feature names the goal and what stands in the way; a chore says who is blocked. It must stay true under a different solution. -->

<!-- Closes #ISSUE_ID -->

## Changes

<!-- For each change a person can notice, say what they now see or do differently, then the code path. Mark the rest as mechanical. -->
<!-- A change to what hog prints, asks or exits with shows the terminal: one `console` block per changed case, copied from a real run, with the exit code when it isn't 0. Show `-o json` too when agent output changed. -->

## How did you test this code?

<!-- Name the regression each new test catches and the nearest existing test you checked. Don't recite pass counts CI already reports. Say what you did not check. Agents: never claim manual testing you did not do. -->

## Changeset

<!-- Keep one line. -->

- `.sampo/changesets/<name>.md`, `patch` or `minor`
- None: no user-visible change

## 🤖 Agent context

<!-- Fill this section if an agent co-authored or authored this PR. Remove it for fully human-authored PRs. -->

**Autonomy:** Human-driven (agent-assisted) - or - Fully autonomous

**Agent:** tool, model

**Skills:** `/skill`

<!-- Only what the person who directed the work said they read, ran or decided. Write "Not yet checked by the driver" when they stated nothing. -->

**Driver checked:** [what the driver read, ran or decided]

<!-- Rules for agents:
- Title: <type>(<scope>): <description>, type feat|fix|chore, lowercase, no period, under 72 characters.
- The subject of each sentence is the change, never its author: no "I", "me" or "my".
- This repository is public: no internal customers, incidents, Slack quotes or operational numbers, and no credentials anywhere.
- Open new PRs as drafts. Agents never approve or merge their own PRs.
- Invoke /writing-pr-descriptions before writing this body.
-->
