---
npm/hog: patch
---

`hog endpoints push`, `diff` and `pull` now compare the `schedule` of an endpoint that isn't materialized, where it sets how long PostHog caches the results. A file with `enabled: false` and a `schedule` now shows as changed when its schedule differs from PostHog, and `push` sends it. `pull` writes the schedule of an endpoint that isn't materialized when it isn't the default `24hour`, and updates a file that has no schedule.
