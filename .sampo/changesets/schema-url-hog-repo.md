---
npm/hog: patch
---

`posthog.json` files that hog writes now point `$schema` at the schema in the hog repository, so editors keep validating them after the copy in the PostHog repository goes away.
