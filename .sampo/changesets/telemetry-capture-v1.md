---
npm/hog: patch
---

hog sends its usage telemetry and `hog feedback` through PostHog's capture v1 endpoint. `hog feedback` fails with `feedback_refused` when PostHog doesn't accept the feedback.
