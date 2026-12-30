---
npm/hog: patch
---

`hog error-tracking upload` and `process` now need a PostHog that signs PUT uploads. PostHog Cloud does. If you self-host a version from before October 2026, hog asks you to upgrade your instance first.
