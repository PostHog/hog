---
npm/hog: patch
---

A key in `HOG_PERSONAL_API_KEY` without `HOG_HOST` now goes to the PostHog Cloud region `posthog.json` names, as a CI job's token already does. Before, hog sent it to `https://us.i.posthog.com` and stopped with `host_mismatch` when `posthog.json` named `https://us.posthog.com` or `https://eu.posthog.com`. A self-hosted host in `posthog.json` still needs `HOG_HOST`. Telemetry now follows `posthog.json` the same way, so it never sends a key to a host a command wouldn't.
