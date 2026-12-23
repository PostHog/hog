---
npm/hog: minor
---

`hog api call` now runs the newest version of every tool without a hog update, including queries. Tools that ask for a confirmation in two steps, whose names end in `-prepare` and `-execute`, now work. With telemetry off, `hog api call` keeps using the versions built into hog.
