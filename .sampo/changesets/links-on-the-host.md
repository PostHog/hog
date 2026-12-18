---
npm/hog: patch
---

`hog ci setup` and `hog endpoints open` now use a link from PostHog only when it is on the host hog talks to. A link on another address fails with `unexpected_response`, and hog doesn't open or print it.
