---
npm/hog: patch
---

When a coding agent runs `hog setup --region eu` without `--reason` or `--products`, the command hog suggests now keeps `--region eu`. It used to leave the region out, so the agent could log in to US Cloud.
