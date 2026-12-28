---
npm/hog: patch
---

`hog endpoints run` now says when PostHog cut the rows off or an insight has more breakdown values than its limit, and how to get more. `hog query run` and `hog endpoints run` also show the warnings PostHog sends with the results, such as a `LIMIT` above the maximum or a data source that failed to sync. Agents and pipes get one JSON object with `columns`, `rows` and `hasMore`, like `hog query run`, instead of one JSON array per row. This is a breaking change for scripts that read the rows line by line: add `| jq -c '.rows[]'` to get one array per line again.
