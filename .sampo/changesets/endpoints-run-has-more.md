---
npm/hog: patch
---

`hog endpoints run` now says when PostHog cut the results off, and how to get the rest. Agents and pipes get one JSON object with `columns`, `rows` and `hasMore`, like `hog query run`, instead of one JSON array per row. A script that reads the rows line by line now reads them from `rows`.
