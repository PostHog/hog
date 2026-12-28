---
npm/hog: patch
---

hog no longer sends an error report to PostHog when a command stops because it needs `--confirm` or `--yes`. The anonymous usage event still records the error code, and what hog prints and its exit codes stay the same.
