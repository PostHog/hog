---
npm/hog: patch
---

`hog endpoints push`, `diff` and `pull` now print control characters in an endpoint name or a file path in escaped form, such as `\x1b`, as they already do for descriptions and queries. An endpoint file whose `name` has control characters is skipped as invalid. `hog api info`, `hog api refresh`, `hog api access`, `hog config check` and `hog schema pull` escape them in the same way.
