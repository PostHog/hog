---
npm/hog: patch
---

`hog auth status` in a CI job that PostHog doesn't trust yet now says "Not logged in", names the next command, and exits with code 1, as its help says. It used to fail with exit code 3.
