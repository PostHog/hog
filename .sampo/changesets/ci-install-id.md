---
npm/hog: patch
---

In CI, the anonymous usage data now identifies the project with a hash of its ID at the CI provider, or of its git remote, instead of a new random ID for each job. hog never sends the ID or the remote itself. Turn usage data off with `--no-telemetry` or `HOG_NO_TELEMETRY=1`.
